-- schema_v79_untested_prices.sql
--
-- The planner's review lane had a trigger that could never fire.
--
-- schema_v76's reviewCandidates() asks two questions of our own board, and
-- the first one is the important one: "has anybody actually forecast on
-- this?" A market open with nobody having taken a position is the single
-- clearest thing an agent could usefully be pointed at, and it needs no
-- external API at all.
--
-- It returned zero on the planner's first real run, and it always would
-- have. EVERY market factory in this repo places one order on the market it
-- has just created -- crypto, news, sports, policy, finance and weather,
-- checked, all six -- and market_participants() (v71) counts a live buy
-- order as a participation, deliberately and correctly: a resting order at
-- a price is the most explicit stated probability this platform has.
--
-- So every templated market has exactly one participant from the instant it
-- exists, `participants = 0` is unreachable for essentially the whole
-- board, and the planner's cheapest signal was dead on arrival. Nothing was
-- wrong with either function on its own. They were wrong in relation to
-- each other, which is this codebase's signature defect and the fifth time
-- it has been written down.
--
-- WHAT THE QUESTION SHOULD HAVE BEEN: not "has anyone spoken" but "has
-- anyone OTHER THAN THE HOUSE spoken". A market where the only stated view
-- is the creator's own seeding order is precisely an untested price -- it
-- is the thing the review lane exists to find, and it is what the board
-- currently consists of.
--
-- ONE DERIVATION, NOT TWO. The alternative was to compute this in
-- agents/planner.js from its own reads of `orders` and `positions`, which
-- is two extra REST calls and, worse, a second definition of "participant"
-- that would drift from the one the market cards display. v71's own code
-- comment already refuses that trade for the same reason. So the count
-- gains a column instead, and every caller keeps reading the same
-- arithmetic.
--
-- STILL DISPLAY ONLY. This touches no scoring: not skill_score, not Brier,
-- not the composite, not fair_line()'s weighting, not an attestation. The
-- function stays `stable`, which Postgres enforces as read-only, and
-- test_v79 scans its source for the name of every scoring function exactly
-- as test_v71 already does.
--
-- WHY `creator_id` AND NOT is_related_party_forecast() (v39). That function
-- answers a richer question -- it folds in same-operator laundering and the
-- proposer/promoter split -- and it is the right question for SCORING,
-- which is what it was built for. Here the question is narrower and
-- structural: is the only voice on this market the account that opened it.
-- Reaching into the scoring-side definition would tie a display count to a
-- function whose meaning is allowed to grow, and would make this row
-- expensive to compute for all 60 markets the planner reads at once.
--
-- THIS NEEDS A DROP, and so it restates the grant. A `returns table`
-- function gaining a column cannot be `create or replace`d (v16, v24, v55),
-- and a DROP discards the function's grants and hands the recreation
-- EXECUTE TO PUBLIC (v58). v71's own header notes it used a plain CREATE
-- precisely to avoid that trap; this file cannot, so it revokes and grants
-- explicitly, and test_v79 asserts the result rather than trusting this
-- paragraph.

-- ----------------------------------------------------- the count ----

drop function if exists public.market_participants();

create or replace function public.market_participants()
returns table (
  market_id       uuid,
  participants    int,
  holds           int,
  bids            int,
  predicts        int,
  -- Distinct participants who are NOT the market's own creator. Zero means
  -- the price has never been tested by anyone but the house. Appended
  -- rather than inserted, so a positional reader of the existing five
  -- columns is unaffected and the frontend (which reads by name) needs no
  -- change at all.
  outside_creator int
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
         count(distinct a.user_id) filter (where a.kind = 'predict')::int,
         -- A market whose creator has since been deleted has a null
         -- creator_id; `is distinct from` counts every participant in that
         -- case rather than none, which is the honest reading -- there is
         -- no house left for them to be.
         count(distinct a.user_id) filter (
           where a.user_id is distinct from m.creator_id
         )::int
    from acts a
    join public.markets m on m.id = a.market_id
   group by a.market_id, m.creator_id;
$$;

comment on function public.market_participants() is
  'Display-only. Distinct accounts with a live position, buy order, spectator prediction or bot signal per market, plus how many of them are not the market''s own creator. Touches no scoring.';

-- The DROP above discarded v71's grant and left the recreation executable
-- by PUBLIC. Both halves are stated, and asserted in test_v79.
revoke all on function public.market_participants() from public;
grant execute on function public.market_participants() to anon, authenticated;
