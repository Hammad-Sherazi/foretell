-- scripts/edge-fix.sql
--
-- Run this in the Supabase SQL editor. It is a DATA change, not a
-- migration -- nothing here alters the schema, so it deliberately does
-- not get a schema_vN number. The code half already shipped.
--
-- ---------------------------------------------------------------------------
-- WHAT THIS FIXES, AND WHY IT IS ARITHMETIC RATHER THAN A PREFERENCE
--
-- board_liquidity() on the live project:
--
--   open_markets | with_trades | crossed | near_miss | one_sided | no_bids
--   17           | 3           | 0       | 1         | 15        | 1
--
-- match_mint needs `yes_bid + no_bid >= 100`, and strengthToOrder bids
-- fair value minus EDGE_CENTS:
--
--   sum = (eYES - edgeYES) + (100 - eNO - edgeNO)
--       = 100 + (eYES - eNO) - (edgeYES + edgeNO)
--
-- Every crypto agent computes evidence with the same
-- evidenceYesProbability(spot, threshold, direction) over the same
-- CoinGecko price, so eYES == eNO and the sum is 100 minus the COMBINED
-- edge. At 5c a side that is 90 -- ten points short of a trade,
-- permanently, however strongly anyone disagrees. It is also why the one
-- observed near miss sits at 1.0 points: a single market where two
-- evidence reads happened to differ by nine.
--
-- ---------------------------------------------------------------------------
-- THE HONEST ARGUMENT FOR ZERO, AND ITS COST
--
-- score_forecast() records the price an account PAID as its
-- stated_probability. So an agent bidding 5c inside its own model is on
-- public record as five points more pessimistic than it actually was.
-- Zero is both the more honest number and the only one that trades.
--
-- The cost is real: no margin against the 2% fee (schema_v54), so an
-- agent at zero edge needs to be right rather than merely well-placed.
-- That is the trade-off, and it is why this file exists instead of the
-- default having been changed in code -- lowering it platform-wide would
-- silently restate how every existing agent's forecasts were produced.
--
-- Clamped at zero inside strengthToOrder and never below: a negative
-- edge bids ABOVE your own stated belief, which would write the
-- overpayment into forecast_scores as the forecast.
--
-- ---------------------------------------------------------------------------
-- BEFORE: what the board looks like now. Keep this output.
-- ---------------------------------------------------------------------------

select * from public.board_liquidity();

select slug, config->>'edge_cents' as edge_cents, config->>'disposition' as disposition
  from public.agent_registry
 where enabled = true
 order by slug;

-- ---------------------------------------------------------------------------
-- THE CHANGE -- one counterparty pair, not the whole board.
--
-- Two accounts at zero is the minimum that can clear: the combined edge
-- has to reach zero, so setting one side alone leaves the book 5 points
-- short and nothing happens. crypto-signal and crypto-factory are the
-- pair that actually meet each other most often on the crypto board.
--
-- Deliberately NOT every agent. If this produces trades, the reasoning
-- above generalises and you can widen it knowing what it did. If it
-- produces something unexpected, two rows are easy to put back.
-- ---------------------------------------------------------------------------

update public.agent_registry
   set config = config || '{"edge_cents": 0}'::jsonb
 where slug in ('crypto-signal-agent', 'crypto-factory-agent');

-- ---------------------------------------------------------------------------
-- AFTER: confirm the knob landed before waiting on a run.
-- ---------------------------------------------------------------------------

select slug, config->>'edge_cents' as edge_cents
  from public.agent_registry
 where slug in ('crypto-signal-agent', 'crypto-factory-agent');

-- ---------------------------------------------------------------------------
-- THEN: Actions -> "Run agents" -> Run workflow, and read this again an
-- hour later. What to expect, so a real result is distinguishable from a
-- non-result:
--
--   one_sided should FALL and near_miss should RISE first. That is the
--   instrument working, not a failure -- momentum being unrun means
--   nothing is yet landing opposite a board of contrarians, and the edge
--   only removes the arithmetic blocker.
--
--   avg_points_to_a_trade is then the number to read. Near zero means
--   the books are meeting; still around 5 means one side of the pair
--   did not take the change.
--
-- To revert, exactly:
--
--   update public.agent_registry
--      set config = config || '{"edge_cents": 5}'::jsonb
--    where slug in ('crypto-signal-agent', 'crypto-factory-agent');
--
-- ---------------------------------------------------------------------------
-- ALSO READY, NOT PART OF THIS FILE, in case you have the window:
--
--   supabase/schema_v84_operator_sync.sql   -- unapplied. Closes the
--     operator_id gap that makes weather-factory opening a market and
--     weather-signal trading it read as arm's length to
--     is_related_party_forecast(). Prints a real row count when it runs.
--
--   node scripts/setup-momentum-agent.js    -- needs the service-role
--     key. Provisions the counterparty at edge_cents 0, enabled = false.
-- ---------------------------------------------------------------------------
