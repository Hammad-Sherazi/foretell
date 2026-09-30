-- ============================================================================
-- Foretell — schema v13: default SELECT privileges for anon/authenticated
--
-- schema_v7_grants.sql granted SELECT to anon/authenticated on every
-- table that existed at the time, and schema_v11_service_role_grants.sql
-- added an ALTER DEFAULT PRIVILEGES rule so service_role automatically
-- gets full access to every table created after it -- but v7 only ever
-- did a one-time grant, with no equivalent default-privileges rule for
-- anon/authenticated. That means every table created since v7 needs its
-- own explicit SELECT grant, or public reads silently fail exactly like
-- agent_registry's service_role gap did.
--
-- This sets the same kind of default-privileges rule v11 set for
-- service_role, scoped to SELECT only (not the full access service_role
-- gets) -- so every future publicly-readable table (market categories,
-- calibration scores, snapshots, theses, follows -- all still ahead)
-- gets anon/authenticated read access automatically. INSERT/UPDATE/
-- DELETE stay explicit per-table grants (same as comments' today), or
-- function-only, per table -- this only closes the SELECT gap, it
-- doesn't change the "every mutation goes through a function" invariant.
--
-- Run this AFTER schema_v12_agent_disclosure.sql.
-- ============================================================================

alter default privileges for role postgres in schema public
  grant select on tables to anon, authenticated;
