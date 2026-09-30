-- ============================================================================
-- Foretell — schema v11: restore full service_role access, for good
--
-- schema_v10 granted service_role access to agent_registry after the
-- orchestrator's first run failed with "permission denied." The very
-- next run failed again, on public.users this time (PostgREST needs
-- SELECT on it to resolve the orchestrator's users(username) embed) --
-- confirming this isn't a per-table issue, it's systemic: this Supabase
-- project's service_role has zero table grants across the board, the
-- same broken bootstrap schema_v7_grants.sql found and fixed for
-- anon/authenticated, just never caught for service_role because
-- everything that used it before the orchestrator only ever called
-- SECURITY DEFINER functions (which run as the function owner and never
-- touch the caller's grants).
--
-- A correctly-provisioned Supabase project has service_role with full
-- access to every table by design -- it's the trusted backend key, kept
-- secret, used only in server code (Vercel env vars, GitHub Actions
-- secrets), never exposed to a browser. Restoring that isn't widening
-- access in any way that matters: anyone holding the service_role key
-- already bypasses RLS entirely, so table-level grants were never the
-- thing actually protecting anything from it. This fixes the root cause
-- once, plus a default-privileges rule so every table created after
-- this one (calibration scoring, snapshots, theses, follows -- all
-- still coming) gets the same access automatically, instead of
-- rediscovering this gap table by table for the rest of the build-out.
--
-- Run this AFTER schema_v10_registry_service_grant.sql (which this
-- supersedes -- redundant but harmless to also re-run v10).
-- ============================================================================

grant usage on schema public to service_role;
grant all on all tables in schema public to service_role;
grant all on all sequences in schema public to service_role;

alter default privileges for role postgres in schema public
  grant all on tables to service_role;
alter default privileges for role postgres in schema public
  grant all on sequences to service_role;
