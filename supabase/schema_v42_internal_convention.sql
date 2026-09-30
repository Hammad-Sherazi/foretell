-- ============================================================================
-- Foretell — schema v42: make the underscore convention actually hold
--
-- An underscore-prefixed function name means "internal, not part of the
-- client API" everywhere in this schema. Nothing enforced that, which is
-- how _settle_market sat client-executable through six re-emissions until
-- the September audit found it.
--
-- v40 revoked the named offenders. This closes the rest, and the schema
-- test now asserts the convention holds for any function added later --
-- which is the guard v40's `alter default privileges` line was supposed
-- to be and demonstrably is not (see the correction note in that file).
--
-- HONEST SCOPE. These four all `returns trigger`. Postgres refuses to
-- call a trigger function directly, and PostgREST does not expose
-- functions returning trigger, so none of them was reachable and nothing
-- was actually exploitable here. This is defence in depth and a
-- convention made checkable -- not a vulnerability being closed. It is
-- worth doing because the alternative is a guard with four permanent
-- exceptions, and a guard with exceptions is a guard nobody trusts.
--
-- Revoking EXECUTE does not stop the triggers firing: trigger function
-- execution is not permission-checked against the invoking user. The
-- existing suite depends on all four -- rate limiting, season locking,
-- contrarian notifications, user tombstoning -- so if this were wrong,
-- those assertions would fail rather than pass quietly.
--
-- Run this AFTER schema_v41_fingerprint_side_table.sql.
-- ============================================================================

do $$
declare r record;
begin
  for r in
    select p.oid::regprocedure as sig
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public' and p.proname ~ '^_'
  loop
    execute format('revoke all on function %s from public, anon, authenticated', r.sig);
  end loop;
end $$;
