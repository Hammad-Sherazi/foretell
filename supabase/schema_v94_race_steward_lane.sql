-- schema_v94: the race steward is not a forecaster.
--
-- agents/race-steward.js opens races, records results and resolves the
-- forecast market on each one. It submits a thesis stating its own
-- opening line and DELIBERATELY places no order and no bot signal, for
-- the reason its own header gives: it reads sealed seeds, and
-- agents/lib/race.js is deterministic, so a seed in hand is the winner.
--
-- schema_v67 judges an agent on whether it is still making calls, in two
-- lanes -- `order` for an account that trades, `signal` for a bot, which
-- cannot. schema_v69 added a third, `none`, after finding three agents
-- in neither: an account that does not forecast has no answer to "how
-- long since its last forecast", so no threshold is right and the
-- question is wrong rather than the number. Without this row the steward
-- would read `stalled` forever while doing exactly its job -- and
-- schema_v68's rule is that a flag firing on correct behaviour is the
-- one failure mode a flag cannot survive.
--
-- The list is a constant in SQL describing code in JavaScript, which is
-- this codebase's most repeated bug shape, so
-- scripts/test-handler-lanes.js compares the two in BOTH directions and
-- refused to pass the moment the handler landed without this row. The
-- check fired before the bug could exist, which is the only reason this
-- migration was written rather than discovered weeks later.
--
-- Re-emitted from v85's exact text with one entry appended; nothing else
-- changes.

create or replace function public.non_forecasting_handlers()
returns text[]
language sql
immutable
as $$ select array[
  'ecosystem-scout', 'performance-reporter', 'platform-volume', 'arena-digest', 'planner', 'aviation-observer',
  'race-steward'
] $$;

select public.record_migration('schema_v94_race_steward_lane.sql');
