-- schema_v95: the race forecaster reads one lane, and is measured on it.
--
-- agents/race-forecaster.js scopes itself to the `race` category.
-- schema_v70 exists because `opportunities` counted every open market
-- platform-wide while each signal handler queries only its own category
-- -- so policy-signal was flagged for going quiet while being refused by
-- the re-entry gate on all three policy markets it had already entered.
-- A handler that scopes itself and is absent from this map falls back to
-- the platform reach and gets the same wrong verdict, silently, for that
-- one agent.
--
-- HOW THIS MIGRATION CAME TO BE WRITTEN is the part worth recording.
-- scripts/test-handler-lanes.js compares this map against agents/*.js in
-- both directions, and it PASSED with the handler already written and
-- unmapped. The handler says `category: CATEGORY` with
-- `const CATEGORY = 'race'` at the top; the scan matched only a literal
-- `category: 'race'`. A module constant is exactly as static a claim
-- about one lane as the literal is -- just indirected -- so the scan had
-- a blind spot and the first new handler to use the indirect form walked
-- through it. The scan now resolves a const initialised from a literal,
-- and an interpolated runtime value is still deliberately not counted.
--
-- Re-emitted from v89's exact text with one row appended.

create or replace function public.signal_handler_categories()
returns table (handler text, category text)
language sql
immutable
as $$
  values ('crypto-signal', 'crypto'),
         ('finance-signal', 'finance'),
         ('news-signal', 'news'),
         ('policy-signal', 'policy'),
         ('sports-signal', 'sports'),
         ('sports-odds-signal', 'sports'),
         ('weather-signal', 'weather'),
         ('weather', 'weather'),
         ('generic-crypto-signal', 'crypto'),
         ('race-forecaster', 'race')
$$;
revoke all on function public.signal_handler_categories() from public;
grant execute on function public.signal_handler_categories() to anon, authenticated, service_role;

select public.record_migration('schema_v95_race_forecaster_lane.sql');
