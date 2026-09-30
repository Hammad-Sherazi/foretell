-- ============================================================================
-- Foretell — schema v41: undo v40's column-level revoke properly
--
-- v40 closed F9 by replacing the table-wide SELECT grant on public.users
-- with a per-column one that omitted signup_fingerprint.
--
-- That worked, and it broke the site.
--
-- Postgres requires SELECT on EVERY column a query references, and `*`
-- references all of them. public/app.js does `from('users').select('*')`
-- in three places, one of which is api.me() -- the call that establishes
-- who is signed in. So after v40 every signed-in read of one's own row
-- failed with a permission error: no user object, no verify prompt, no
-- session state. Reported as "I am not getting the prompt to verify".
--
-- The audit offered two options: move the column off the public table, or
-- revoke it at column level. I took the second because it was smaller. It
-- was smaller because it was wrong -- a column-level grant is not a drop-in
-- for a table-level one, and I did not check what `select *` would do to
-- it.
--
-- So: take the first option. The fingerprint moves to its own table that
-- no client role can read at all, users goes back to a plain table grant,
-- and `select *` works again. This is also strictly stronger than v40 --
-- the value is now unreachable rather than merely unselected.
--
-- Run this AFTER schema_v40_audit_fixes.sql.
-- ============================================================================

create table if not exists public.signup_fingerprints (
  user_id uuid primary key references public.users(id) on delete cascade,
  fingerprint text not null,
  recorded_at timestamptz not null default now()
);

create index if not exists signup_fingerprints_value_idx
  on public.signup_fingerprints (fingerprint);

comment on table public.signup_fingerprints is
  'sha256(ip | user-agent) taken at signup, for abuse review. Deliberately NOT on public.users: that table is world-readable, and a readable fingerprint lets anyone cluster accounts by device -- handing out the exact signal this exists to give the operator. No client role can read this table; it is written by record_signup_fingerprint() and read by the maintenance cron.';

-- RLS on with no policy at all: service_role bypasses it, everyone else
-- gets nothing. There is no legitimate client read of this.
alter table public.signup_fingerprints enable row level security;
revoke all on public.signup_fingerprints from anon, authenticated;

-- Carry across whatever v4 already collected, then drop the column.
insert into public.signup_fingerprints (user_id, fingerprint, recorded_at)
  select id, signup_fingerprint, coalesce(created_at, now())
    from public.users
   where signup_fingerprint is not null
  on conflict (user_id) do nothing;

drop index if exists public.users_fingerprint_idx;
alter table public.users drop column if exists signup_fingerprint;

-- And restore the ordinary table grant, which is what `select *` needs.
-- Safe now: the column it was hiding no longer exists here.
grant select on public.users to anon, authenticated;

-- Rewritten against the new table. Same secret gate, same velocity check,
-- same abuse_signals row -- only the storage moved.
create or replace function public.record_signup_fingerprint(p_user_id uuid, p_fingerprint text, p_secret text)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_expected text;
  v_recent bigint;
begin
  select value into v_expected from public._app_secrets where key = 'verify_secret';
  if v_expected is null or p_secret <> v_expected then raise exception 'invalid secret'; end if;

  insert into public.signup_fingerprints (user_id, fingerprint)
    values (p_user_id, p_fingerprint)
    on conflict (user_id) do update set fingerprint = excluded.fingerprint, recorded_at = now();

  select count(*) into v_recent
    from public.signup_fingerprints f
    join public.users u on u.id = f.user_id
   where f.fingerprint = p_fingerprint and u.created_at > now() - interval '24 hours';

  if v_recent >= 5 then
    insert into public.abuse_signals (user_id, kind, detail, severity)
      values (p_user_id, 'signup_velocity', v_recent || ' signups from this client in 24h', least(5, 1 + (v_recent / 5)::int));
  end if;
end;
$$;

revoke execute on function public.record_signup_fingerprint(uuid, text, text) from public, anon, authenticated;
grant execute on function public.record_signup_fingerprint(uuid, text, text) to service_role;
