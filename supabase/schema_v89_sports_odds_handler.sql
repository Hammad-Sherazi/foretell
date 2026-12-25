-- schema_v89_sports_odds_handler.sql
--
-- apply: applied -- applied 2026-11-01. Harmless while sports-odds-signal has no account and
-- no agent_registry row: the lane is mapped and nothing runs in it.
--
-- THIS FILE CARRIED `-- apply: deferred` AND THAT WAS FALSE. The marker
-- was added later, by reasoning about whether this SHOULD be applied
-- rather than checking whether it HAD been -- and public.schema_migrations
-- says it was, weeks earlier. A comment making a false claim about live
-- state is the drift schema_v87 exists to report, occurring in the
-- readiness mechanism built alongside it. The ledger is evidence; a
-- comment is not.
--
-- The original reasoning, kept because it is still why this shipped
-- early rather than when a season exists:
-- agent_registry row, so the handler this maps is not running. Applying it
-- changes nothing until that agent is provisioned; see the CONFIDENCE note
-- in agents/lib/oddsapi.js, which has never made a real request.
-- 
-- One row, and the reason it is a migration rather than a config change.
-- 
-- `agents/sports-odds-signal.js` scopes itself to `category = sports`, which
-- means schema_v67's stall flag must be measured over sports markets and
-- nothing else. `signal_handler_categories()` (v70) is what tells it which
-- denominator to use, and a handler missing from that map falls through to
-- the `platform` reach -- every open market platform-wide, including the
-- crypto, news and weather ones it can never touch.
-- 
-- v70's own header records what that costs, because it happened: policy-
-- signal's "ten untaken chances" were markets in other categories, which
-- carried it past the >= 3 guard and flagged an agent that had behaved
-- correctly. A flag that fires on correct behaviour trains everyone to
-- ignore it, which is the one failure mode a flag cannot survive (v68).
-- 
-- So the map is a list in SQL describing code in JavaScript -- this
-- codebase's most repeated bug shape -- and that is exactly why
-- `scripts/test-handler-lanes.js` compares the two in BOTH directions and
-- refused to pass the moment the handler landed without this row. The check
-- did its job before the bug could exist, which is the only reason this
-- migration was written at all.
-- 
-- Re-emitted from v70's real deployed text with ONE pair added. Every
-- pre-existing row is byte-for-byte identical: schema_v64 re-transcribed two
-- settled functions from memory and got four things wrong in each, and v85
-- avoided repeating that by splicing rather than retyping.
-- 
-- `factory_handlers()` is deliberately untouched. This agent creates no
-- market -- it reacts to fixtures sports-factory already opened -- so its
-- chances are open markets, not its own cap.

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
         ('generic-crypto-signal', 'crypto')
$$;

-- create or replace keeps a function's grants, so these are a restatement
-- rather than a repair (v58's DROP hazard does not apply here). Restated
-- anyway because v70 stated them, and a reader comparing the two files
-- should not have to work out whether the omission meant anything.
revoke all on function public.signal_handler_categories() from public;
grant execute on function public.signal_handler_categories() to anon, authenticated, service_role;

select public.record_migration('schema_v89_sports_odds_handler.sql');
