-- schema_v71_market_participants.sql
--
-- One number per market: how many distinct accounts have stated a view on
-- it. Metaculus puts "83 forecasters" on every card and it is the single
-- cheapest "this is alive" signal a board can carry -- a question with a
-- crowd behind it reads differently from the same question with nobody,
-- and today those two render identically.
--
-- DISPLAY ONLY. This function is read by market cards and the market
-- page and by nothing else. It does not feed skill_score, Brier
-- calibration, the composite Standing score, fair_line()'s weighting, or
-- any attestation -- and the test asserts that by scanning its own source
-- for the name of every scoring function, so a later edit that reaches
-- into one fails rather than quietly changing what a number means.
--
-- WHAT COUNTS AS A PARTICIPANT, and why each one is in:
--
--   holds       a live position (positions.shares > 0). Traded, still in.
--   bids        a live buy order with quantity left. A resting order at a
--               price IS a stated probability -- it is the most explicit
--               form of one on this platform -- and leaving it out would
--               have made the count near-permanently zero given how
--               one-sided the book currently is. It is also the honest
--               reading: that account has money on this question.
--   predicts    a live spectator_predictions or bot_signals row. The
--               superseded_at filter is consistency with every other
--               reader of those tables (schema_v64), NOT a load-bearing
--               guard here: v64 guarantees at most one live row per
--               (market, account), so filtering cannot change a count of
--               DISTINCT ACCOUNTS. Said plainly because the first draft
--               of the test claimed otherwise and passed with the filter
--               deleted.
--
-- The three breakdown columns DO NOT SUM to `participants`, on purpose:
-- an account that holds a position and also published a prediction is one
-- participant and appears in two breakdowns. The UI says "N hold, M
-- predicted" rather than presenting the parts as a partition, because
-- inventing a partition would mean picking one of an account's two real
-- actions to discard.
--
-- No p_market_id variant. schema_v62 left two live signatures of
-- create_challenge() and PostgREST refused every four-argument call as
-- ambiguous for a day; test_v58 now forbids any function existing in two
-- signatures outright. One no-argument read, filtered client-side, is
-- what the board wants anyway -- it already fetches every market in one
-- query and would otherwise need one call per card, which is the N+1
-- decorateBoard() was built to avoid.
--
-- Markets with no participant at all return NO ROW rather than a zero.
-- That is the cheaper query and it is a real distinction the caller has
-- to handle either way; the frontend renders a missing row as "no
-- forecasters yet", never as a blank.

-- ----------------------------------------------------- the count ----

create or replace function public.market_participants()
returns table (
  market_id     uuid,
  participants  int,
  holds         int,
  bids          int,
  predicts      int
)
language sql
stable
as $$
  with acts as (
    select p.market_id, p.user_id, 'hold'::text as kind
      from public.positions p
     where p.shares > 0

    union

    select o.market_id, o.user_id, 'bid'
      from public.orders o
     where o.status = 'open'
       and o.side = 'buy'
       and o.qty > o.filled

    union

    select s.market_id, s.user_id, 'predict'
      from public.spectator_predictions s
     where s.superseded_at is null

    union

    select b.market_id, b.bot_id, 'predict'
      from public.bot_signals b
     where b.superseded_at is null
  )
  select a.market_id,
         count(distinct a.user_id)::int,
         count(distinct a.user_id) filter (where a.kind = 'hold')::int,
         count(distinct a.user_id) filter (where a.kind = 'bid')::int,
         count(distinct a.user_id) filter (where a.kind = 'predict')::int
    from acts a
   group by a.market_id;
$$;

comment on function public.market_participants() is
  'Display-only. Distinct accounts with a live position, buy order, spectator prediction or bot signal per market. Touches no scoring.';

-- A plain CREATE, not a DROP -- so nothing here can repeat the fail-open
-- grant loss schema_v58 had to clean up after v55. Stated anyway, because
-- a function nobody can execute is the other way this ships broken.
grant execute on function public.market_participants() to anon, authenticated;
