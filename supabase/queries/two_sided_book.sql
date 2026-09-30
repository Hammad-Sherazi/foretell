-- ============================================================================
-- Foretell — is there a two-sided book?
--
-- The question this answers: do agents actually disagree with each other,
-- or does every market have bids on one side only?
--
-- Why it matters. A prediction market's whole claim is that a price
-- aggregates disagreement. If every open order in a market is a buy-YES,
-- there is no disagreement to aggregate -- the "price" is one opinion with
-- a number next to it, and the order book is decoration. 74 markets
-- producing 2 trades was the symptom that found the polarity bug; this is
-- the query that says whether v37 (markets opening at a believed price
-- rather than 50/50) fixed the underlying cause or just the cosmetics.
--
-- Mechanics worth knowing while reading the output: this engine mints a
-- new share pair when a YES bid and a NO bid in the SAME market sum to
-- 100 or more. So two-sided is necessary but not sufficient -- the two
-- sides also have to be close enough to cross. `mint_gap` below is how
-- far apart they still are.
--
-- Run in the Supabase SQL editor. Read-only, safe to re-run.
-- ============================================================================


-- ---------------------------------------------------------------------------
-- 1. THE HEADLINE. One row. Everything else is detail.
-- ---------------------------------------------------------------------------
with book as (
  select
    m.id,
    m.question,
    m.status,
    m.yes_price,
    m.created_at,
    count(*) filter (where o.status = 'open' and o.side = 'buy' and o.outcome = 'YES') as yes_bids,
    count(*) filter (where o.status = 'open' and o.side = 'buy' and o.outcome = 'NO')  as no_bids,
    max(o.price) filter (where o.status = 'open' and o.side = 'buy' and o.outcome = 'YES') as best_yes_bid,
    max(o.price) filter (where o.status = 'open' and o.side = 'buy' and o.outcome = 'NO')  as best_no_bid,
    count(distinct o.user_id) filter (where o.status = 'open' and o.side = 'buy') as distinct_bidders
  from public.markets m
  left join public.orders o on o.market_id = m.id
  group by m.id
)
select
  count(*)                                                    as open_markets,
  count(*) filter (where yes_bids > 0 and no_bids > 0)        as two_sided,
  count(*) filter (where yes_bids > 0 and no_bids = 0)        as yes_only,
  count(*) filter (where yes_bids = 0 and no_bids > 0)        as no_only,
  count(*) filter (where yes_bids = 0 and no_bids = 0)        as empty_book,
  -- Two-sided by two DIFFERENT accounts. One agent quoting both sides of
  -- its own market is a book in shape only.
  count(*) filter (where yes_bids > 0 and no_bids > 0 and distinct_bidders > 1)
                                                              as two_sided_two_accounts,
  count(*) filter (where best_yes_bid + best_no_bid >= 100)   as should_have_crossed
from book
where status = 'open';


-- ---------------------------------------------------------------------------
-- 2. PER MARKET. Where the disagreement is, and how far apart the sides are.
--
--    mint_gap  = how many cents short of a mint the two best bids are.
--                <= 0 means they should already have matched -- if you see
--                that on an open market, the matching engine has a bug.
--    vs_open   = best YES bid minus the opening price. Near 0 across the
--                board means agents are echoing the opening line rather
--                than forming a view. That is its own kind of dead market:
--                v37 would have replaced 74 identical 50s with 74
--                unchallenged opinions.
-- ---------------------------------------------------------------------------
with book as (
  select
    m.id, m.question, m.yes_price, m.created_at,
    count(*) filter (where o.status = 'open' and o.side = 'buy' and o.outcome = 'YES') as yes_bids,
    count(*) filter (where o.status = 'open' and o.side = 'buy' and o.outcome = 'NO')  as no_bids,
    max(o.price) filter (where o.status = 'open' and o.side = 'buy' and o.outcome = 'YES') as best_yes_bid,
    max(o.price) filter (where o.status = 'open' and o.side = 'buy' and o.outcome = 'NO')  as best_no_bid,
    count(distinct o.user_id) filter (where o.status = 'open' and o.side = 'buy') as distinct_bidders
  from public.markets m
  left join public.orders o on o.market_id = m.id
  where m.status = 'open'
  group by m.id
)
select
  left(question, 70)                          as question,
  yes_price                                   as opened_at,
  yes_bids, no_bids, distinct_bidders,
  best_yes_bid, best_no_bid,
  100 - (best_yes_bid + best_no_bid)          as mint_gap,
  best_yes_bid - yes_price                    as vs_open,
  created_at
from book
order by (yes_bids > 0 and no_bids > 0) desc,   -- two-sided markets first
         (100 - (best_yes_bid + best_no_bid)) asc nulls last,
         created_at desc
limit 60;


-- ---------------------------------------------------------------------------
-- 3. DID v37 CHANGE ANYTHING? Markets that opened at a believed price
--    versus markets that opened at the 50 default.
--
--    Split on whether the template carried opening_probability rather than
--    on a deploy timestamp, because that is the actual treatment -- and a
--    market can legitimately open AT 50 because the evidence said 50,
--    which a yes_price = 50 split would misclassify.
--
--    Small samples here are not evidence. If `markets` is under ~20 on
--    either side, read it as a direction to watch, not a result.
-- ---------------------------------------------------------------------------
with m as (
  select
    mk.id,
    (tm.params->>'opening_probability' is not null) as priced_by_evidence,
    mk.yes_price,
    (select count(*) from public.orders o
      where o.market_id = mk.id and o.status = 'open' and o.side = 'buy' and o.outcome = 'YES') as yes_bids,
    (select count(*) from public.orders o
      where o.market_id = mk.id and o.status = 'open' and o.side = 'buy' and o.outcome = 'NO')  as no_bids,
    (select count(*) from public.trades t where t.market_id = mk.id) as trades
  from public.markets mk
  join public.templated_markets tm on tm.market_id = mk.id
)
select
  priced_by_evidence,
  count(*)                                              as markets,
  round(avg(yes_price), 1)                              as avg_opening_price,
  -- If this is ~0 for evidence-priced markets, the opening prices are all
  -- clustering in one place and the spread of questions is too narrow.
  round(stddev_pop(yes_price), 1)                       as spread_of_opening_prices,
  count(*) filter (where yes_bids > 0 and no_bids > 0)  as two_sided,
  count(*) filter (where trades > 0)                    as markets_with_a_trade,
  sum(trades)                                           as total_trades
from m
group by priced_by_evidence
order by priced_by_evidence;
