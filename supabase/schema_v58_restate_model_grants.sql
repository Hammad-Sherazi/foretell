-- schema_v58: restate the grants schema_v55 silently discarded.
--
-- `create or replace function` keeps a function's existing grants.
-- `drop function` does not -- it discards them, and the CREATE that
-- follows gets Postgres's own default, which is EXECUTE TO PUBLIC.
--
-- schema_v55 added token columns to model_call_stats() and
-- model_usage_by_agent(). Both are `returns table` functions gaining a
-- column, which `create or replace` cannot do, so both had to be
-- dropped first -- the same dance schema_v16 and schema_v24 needed. The
-- drop was correct. What went unnoticed is that schema_v49 and
-- schema_v50 had each ended with an explicit
--
--     grant execute on function ... to authenticated;
--
-- and nothing restated it, so both functions came back granted to
-- PUBLIC instead: anon included.
--
-- **This was not an exposure.** Both check `is_admin` as their first
-- real statement, so an anon caller got "admin only" and no data. But
-- the stated intent was silently inverted, and the second layer of
-- defence was gone -- exactly what schema_v56 found and fixed for the
-- tables schema_v13's default-privileges rule had quietly granted
-- SELECT on. Same lesson, different object type.
--
-- The lasting fix is the test, not this file:
-- scripts/schema-test/test_v58_function_grants.sql asserts that any
-- function anon can execute either carries an auth gate or does not
-- mutate. The grant default is fail-open, so forgetting a gate produces
-- a world-callable function and no error anywhere; that test is the
-- error.

revoke all on function public.model_call_stats(int) from public, anon;
grant execute on function public.model_call_stats(int) to authenticated;

revoke all on function public.model_usage_by_agent(int) from public, anon;
grant execute on function public.model_usage_by_agent(int) to authenticated;
