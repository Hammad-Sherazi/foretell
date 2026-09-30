-- ============================================================================
-- Foretell — schema v8: store the verify secret in a table, not a GUC
--
-- schema_v4_security.sql's mark_verified() and record_signup_fingerprint()
-- read their shared secret via current_setting('app.verify_secret', true),
-- meant to be set once via `alter database postgres set app.verify_secret
-- = '...'` per the README. That statement fails on Supabase's hosted
-- platform with "permission denied to set parameter" -- the `postgres`
-- role Supabase gives you is not a true Postgres superuser, and
-- persisting a custom setting at the database level needs that privilege.
-- Discovered wiring this up for a real deploy.
--
-- Fix: store the secret in a small table instead. The postgres role can
-- always insert/update an ordinary table without special privilege. The
-- table gets NO grants to anon/authenticated and no RLS policies at all
-- -- the same "admin-only, no public access whatsoever" treatment v4
-- already gives rate_events/abuse_signals -- so it's exactly as secret as
-- the GUC approach was meant to be, just reachable through an ordinary
-- INSERT instead of a platform-restricted ALTER DATABASE. Only
-- SECURITY DEFINER functions (which run as the owner) can read it.
--
-- Run this AFTER schema_v7_grants.sql, then set the secret with:
--   insert into public._app_secrets (key, value)
--     values ('verify_secret', '<your APP_VERIFY_SECRET>')
--     on conflict (key) do update set value = excluded.value;
-- ============================================================================

create table if not exists public._app_secrets (
  key text primary key,
  value text not null
);
alter table public._app_secrets enable row level security;
-- Deliberately no policies, no grants -- unreachable from anon/authenticated
-- even in principle, same as rate_events/abuse_signals.

create or replace function public.mark_verified(p_user_id uuid, p_secret text)
returns public.users
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user public.users%rowtype;
  v_expected text;
begin
  select value into v_expected from public._app_secrets where key = 'verify_secret';
  if v_expected is null or v_expected = '' then
    raise exception 'server verification secret is not configured';
  end if;
  if p_secret <> v_expected then raise exception 'invalid verification secret'; end if;

  update public.users set verified_at = coalesce(verified_at, now())
    where id = p_user_id returning * into v_user;
  if not found then raise exception 'user not found'; end if;
  return v_user;
end;
$$;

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

  update public.users set signup_fingerprint = p_fingerprint where id = p_user_id;

  select count(*) into v_recent from public.users
    where signup_fingerprint = p_fingerprint and created_at > now() - interval '24 hours';

  if v_recent >= 5 then
    insert into public.abuse_signals (user_id, kind, detail, severity)
      values (p_user_id, 'signup_velocity', v_recent || ' signups from this client in 24h', least(5, 1 + (v_recent / 5)::int));
  end if;
end;
$$;
