-- schema_v82 -- why a market has no volume, told apart from the other why
--
-- ---------------------------------------------------------------------------
-- THE PROBLEM IS THAT "VOLUME IS ZERO" HAS NO INSTRUMENT
--
-- A market with no trades can be in one of two completely different states,
-- and nothing on this platform can currently tell them apart:
--
--   ONE-SIDED   Every agent that looked at it reached the same answer and bid
--               the same side. There is no counterparty and there never will
--               be at any price. The fix is a participant with a genuinely
--               different decision rule.
--
--   NEAR MISS   Both sides are bidding and they do not quite meet.
--               `match_mint` (schema.sql) mints when a YES bid and a NO bid
--               sum to >= 100, so a book at YES 44 / NO 52 is six points from
--               a trade. The fix is the lean each handler applies, which is a
--               number in agents/lib/foretell.js.
--
-- Those need opposite work, and guessing which one is happening is how the
-- liquidity problem has stayed open since Phase 7. This migration adds no
-- behaviour at all -- it is the read that says which.
--
-- ---------------------------------------------------------------------------
-- WHY THE GAP IS COMPUTED THE WAY match_mint COMPUTES IT
--
-- Not a proxy for disagreement -- literally the engine's own condition. The
-- same discipline schema_v71's Highlights row follows when it reuses
-- `yes_bid + no_bid >= 100` rather than inventing a "contested" threshold: a
-- second definition of the thing that produces a trade is how a dashboard
-- starts disagreeing with the matcher.
--
-- Deliberately best-bid only, not full depth. Minting matches the best bid on
-- each side, so a fifth-best order changes the depth chart and cannot change
-- whether anything mints. Reporting deeper levels would make the number look
-- more thorough and mean less.
--
-- Everything here is STABLE, which Postgres enforces as read-only.
-- ---------------------------------------------------------------------------

-- Public, unlike the resolution reads in schema_v81.
--
-- The split is the one this schema already draws everywhere: anything
-- explaining WHY a market is the way it is is public (templated_markets.params,
-- discovered_topics, agent_directives, fair_line()'s own contributor
-- breakdown), and operational telemetry is not. "Nobody has bid the other
-- side of this" is a fact about the public order book, visible to anyone who
-- reads `orders` directly -- which has had a public read policy since
-- schema.sql. Gating it would hide an aggregate of already-public rows.
create or replace function public.market_book_health(p_market_id uuid default null)
returns table (
  market_id uuid,
  question text,
  yes_price int,
  best_yes_bid int,
  best_no_bid int,
  yes_bidders int,
  no_bidders int,
  bid_sum int,
  points_to_a_trade int,
  state text,
  trades int
)
language sql
stable
security definer
set search_path = public
as $$
  with open_markets as (
    select m.id, m.question, m.yes_price
      from public.markets m
     where m.status = 'open'
       and (p_market_id is null or m.id = p_market_id)
       -- Past its close, schema_v36's trigger refuses every order, so a
       -- one-sided book there is not a liquidity finding -- it is a market
       -- that is over. Reporting it would be the flag-fires-on-correct-
       -- behaviour failure schema_v68 names.
       and (m.closes_at is null or m.closes_at > now())
  ),
  -- Live buy orders only. A sell order is an exit from a position rather
  -- than a stated probability about the outcome, and it cannot mint: minting
  -- is what creates the shares a sell needs in the first place.
  bids as (
    select o.market_id, o.outcome, max(o.price) as best, count(distinct o.user_id) as bidders
      from public.orders o
      join open_markets om on om.id = o.market_id
     where o.side = 'buy' and o.status = 'open' and o.qty > 0
     group by o.market_id, o.outcome
  )
  select
    om.id,
    om.question,
    om.yes_price,
    y.best,
    n.best,
    coalesce(y.bidders, 0)::int,
    coalesce(n.bidders, 0)::int,
    (y.best + n.best)::int,
    -- Null when one side is empty, and that is the point: a one-sided book
    -- is not "100 points away", it is a different question entirely, and a
    -- number there would invite someone to close a gap that does not exist.
    case when y.best is not null and n.best is not null
         then greatest(0, 100 - (y.best + n.best))::int
    end,
    case
      when y.best is null and n.best is null then 'no bids'
      when y.best is null or n.best is null   then 'one-sided'
      when y.best + n.best >= 100             then 'crossed'
      else 'near miss'
    end,
    coalesce(t.n, 0)::int
  from open_markets om
  left join bids y on y.market_id = om.id and y.outcome = 'YES'
  left join bids n on n.market_id = om.id and n.outcome = 'NO'
  left join lateral (
    select count(*)::int as n from public.trades tr where tr.market_id = om.id
  ) t on true
  order by
    -- Near misses first: they are the ones a few points of lean would fix,
    -- so they are the actionable half and should not be buried under a list
    -- of books nobody has bid at all.
    case
      when y.best is not null and n.best is not null then 0
      when y.best is not null or n.best is not null  then 1
      else 2
    end,
    (100 - coalesce(y.best, 0) - coalesce(n.best, 0)) asc;
$$;

revoke all on function public.market_book_health(uuid) from public;
grant execute on function public.market_book_health(uuid) to anon, authenticated;

-- ---------------------------------------------------------------------------
-- One line for whoever is asking "is the board working".
--
-- Composed from the read above rather than re-deriving anything, same
-- discipline agent_card(), platform_overview() and resolution_health()
-- follow: a second query computing "one-sided" its own way is how two numbers
-- on one page start disagreeing.
--
-- `avg_points_to_a_trade` is the number that decides what to do, and it is
-- averaged over near misses ONLY. Folding one-sided books in would drag it
-- toward a meaningless large value and hide exactly the signal it exists to
-- carry: if the near misses average four points, the lean is four points too
-- small, and that is a one-line change.
create or replace function public.board_liquidity()
returns table (
  open_markets int,
  with_trades int,
  crossed int,
  near_miss int,
  one_sided int,
  no_bids int,
  avg_points_to_a_trade numeric
)
language sql
stable
security definer
set search_path = public
as $$
  select
    count(*)::int,
    count(*) filter (where b.trades > 0)::int,
    count(*) filter (where b.state = 'crossed')::int,
    count(*) filter (where b.state = 'near miss')::int,
    count(*) filter (where b.state = 'one-sided')::int,
    count(*) filter (where b.state = 'no bids')::int,
    round(avg(b.points_to_a_trade) filter (where b.state = 'near miss'), 1)
  from public.market_book_health() b;
$$;

revoke all on function public.board_liquidity() from public;
grant execute on function public.board_liquidity() to anon, authenticated;
