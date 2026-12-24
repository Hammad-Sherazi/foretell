-- schema_v104: cricket-signal's lane.
--
-- schema_v67 flags an agent that has stopped forecasting, and schema_v70
-- measures its chances over the category it actually queries -- because
-- counting markets it queries `category=eq.<other>` for was calling them
-- chances it had passed on, and flagging an agent for behaving correctly
-- is the one failure mode a flag cannot survive (schema_v68).
--
-- A handler missing from this map falls through to the `platform` reach:
-- every open market platform-wide, including every crypto and race market
-- cricket-signal can never touch. On a board where cricket is a handful
-- of markets and crypto is most of them, that reads as an agent ignoring
-- dozens of chances while it is in fact doing its job.
--
-- scripts/test-handler-lanes.js compares this map against agents/*.js in
-- both directions and REFUSED TO PASS the moment the handler landed
-- without this row. The check did its job before the bug could exist.
--
-- Spliced from schema_v95's deployed text: one row added, every other
-- line byte-identical, asserted by the generator rather than typed.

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
         ('race-forecaster', 'race'),
         ('cricket-signal', 'cricket')
$$;
revoke all on function public.signal_handler_categories() from public;
grant execute on function public.signal_handler_categories() to anon, authenticated, service_role;

select public.record_migration('schema_v104_cricket_signal_lane.sql');
