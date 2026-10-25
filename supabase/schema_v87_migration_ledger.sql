-- Foretell -- schema v87: the database records which migrations have run
--
-- ---------------------------------------------------------------------------
-- THE MOST REPEATED FAILURE IN THIS PROJECT, AND IT HAD NO DEFENCE AT ALL
--
-- A migration file existing in supabase/ has never been proof that it ran.
-- AGENTS.md states that rule repeatedly and the rule has been broken four
-- separate times, each for weeks:
--
--   schema_v27   sat unapplied while later migrations went in on top of it;
--                surfaced as a runtime PGRST202.
--   schema_v24   this file described both as "live-reconciled" while the
--   schema_v25   deployed leaderboard() was still pre-v24.
--   schema_v79   unapplied; the planner's review lane was dead and the
--   schema_v80   intake token panel read empty, both silently.
--   schema_v86   shipped 21 October sending four new arguments. Applied the
--                25th. For four days every aviation observation answered
--                PGRST202, 21 runs reported "0 failures", and four days of
--                FAA observations that cannot be re-requested were lost.
--
-- Every one of those was invisible until a person went looking. There is
-- no test for it, because the local harness applies every file by
-- construction -- it answers "does this apply", never "did this apply to
-- the project we actually run on".
--
-- ---------------------------------------------------------------------------
-- WHAT THIS RECORDS, AND WHAT IT DELIBERATELY DOES NOT
--
-- Filename and time. NOT a content hash, and that is a decision rather
-- than an omission: a migration that records its own hash changes its own
-- hash by doing so. The alternatives are hashing a file minus one line
-- (fragile) or a hash typed by hand (rots immediately). Every failure
-- above was a MISSING migration, never an edited one -- and this schema's
-- convention already forbids editing a shipped file, so the case the hash
-- would catch is one we have never had.
--
-- NO BACKFILL of v1..v86. This migration cannot know whether they ran, and
-- writing rows claiming they did would be exactly the false paper trail
-- this exists to end. Anything numbered below 87 reports as `pre-ledger`,
-- which is honest, and every migration from here on records itself.
--
-- ---------------------------------------------------------------------------
-- VISIBILITY
--
-- Operational telemetry, so private -- the same treatment cron_runs (v28)
-- and model_calls (v49) get: RLS on, zero policies, and the SELECT grant
-- that schema_v13's ALTER DEFAULT PRIVILEGES hands every new table
-- explicitly revoked. schema_v56 found that v13's rule had silently
-- granted SELECT on both of those while their own headers claimed "zero
-- grants", so this one revokes rather than assuming.
-- ---------------------------------------------------------------------------

create table if not exists public.schema_migrations (
  filename    text primary key,
  applied_at  timestamptz not null default now()
);

alter table public.schema_migrations enable row level security;

-- v13's default-privileges rule grants SELECT to anon/authenticated on
-- every table created after it. Revoked here so the claim above is true,
-- not merely intended -- schema_v56's finding, applied at the point of
-- creation rather than five migrations later.
revoke all on public.schema_migrations from anon, authenticated;

-- ---------------------------------------------------------------------------
-- The writer.
--
-- Deliberately NOT granted to anon or authenticated at all. It is called
-- by a migration file, running as the project owner in the SQL editor --
-- never by a session. That makes schema_v58's rule ("a function anon can
-- execute must either be gated or not mutate") true by construction
-- rather than by an in-body check.
-- ---------------------------------------------------------------------------

create or replace function public.record_migration(p_filename text)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_name text := btrim(coalesce(p_filename, ''));
begin
  if v_name = '' then
    raise exception 'record_migration needs the migration filename';
  end if;

  -- Migrations in this schema are idempotent to re-run, so re-applying
  -- one moves its timestamp rather than erroring. The check below is
  -- about whether a file ever ran, not how many times.
  insert into public.schema_migrations (filename, applied_at)
  values (v_name, now())
  on conflict (filename) do update set applied_at = now();
end;
$$;

revoke all on function public.record_migration(text) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- The read, for the admin panel. The orchestrator reads the table
-- directly at service-role trust instead -- an is_admin gate would refuse
-- a service-role call, since auth.uid() is null there.
-- ---------------------------------------------------------------------------

create or replace function public.migration_status()
returns table (filename text, applied_at timestamptz)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_is_admin boolean;
begin
  select is_admin into v_is_admin from public.users where id = auth.uid();
  if not coalesce(v_is_admin, false) then raise exception 'admin only'; end if;

  return query
    select m.filename, m.applied_at
      from public.schema_migrations m
     order by m.filename;
end;
$$;

revoke all on function public.migration_status() from public, anon;
grant execute on function public.migration_status() to authenticated;

-- ---------------------------------------------------------------------------
-- And this migration records itself. Every numbered file from here on
-- ends with the same line -- that is the whole convention.
-- ---------------------------------------------------------------------------

select public.record_migration('schema_v87_migration_ledger.sql');
