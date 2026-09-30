-- test_v82_book_health.sql
--
-- A plpgsql body is not validated when it is created, only when it is CALLED
-- (schema_v57's lesson), and a `language sql` body is not much better --
-- inlining hides a type error until something selects from it. So this calls
-- both.
--
-- It opens on the distinction the migration exists to draw, because that is
-- the one that was actually missing: a book where every agent bid the same
-- side and a book six points from a trade are both "volume 0", and they need
-- opposite work.

insert into auth.users (id, email, raw_user_meta_data) values
  ('82000000-0000-0000-0000-00000000000a', 'v82a@foretell.local', '{"username":"v82a"}'),
  ('82000000-0000-0000-0000-00000000000b', 'v82b@foretell.local', '{"username":"v82b"}')
on conflict do nothing;

-- Balances, because place_order is not what puts these rows there -- they are
-- inserted directly, so the matcher never runs and a "crossed" book can be
-- observed as a state rather than instantly consumed.
update public.users set balance = 100000
 where id in ('82000000-0000-0000-0000-00000000000a', '82000000-0000-0000-0000-00000000000b');

-- Four books, one per state. closes_at is in the FUTURE on all of them:
-- schema_v36 refuses orders past a close, and a past-close market is excluded
-- from this read by design (a one-sided book on a market that is over is not
-- a liquidity finding).
insert into public.markets (id, question, description, creator_id, status,
                            yes_price, no_price, closes_at, category) values
  ('82000000-0000-0000-0000-0000000000f1', 'v82 near miss', '', '82000000-0000-0000-0000-00000000000a',
   'open', 44, 56, now() + interval '2 days', 'v82test'),
  ('82000000-0000-0000-0000-0000000000f2', 'v82 one sided', '', '82000000-0000-0000-0000-00000000000a',
   'open', 30, 70, now() + interval '2 days', 'v82test'),
  ('82000000-0000-0000-0000-0000000000f3', 'v82 no bids', '', '82000000-0000-0000-0000-00000000000a',
   'open', 50, 50, now() + interval '2 days', 'v82test'),
  ('82000000-0000-0000-0000-0000000000f4', 'v82 crossed', '', '82000000-0000-0000-0000-00000000000a',
   'open', 50, 50, now() + interval '2 days', 'v82test'),
  -- Past its close: excluded, because v36 refuses every order on it.
  ('82000000-0000-0000-0000-0000000000f5', 'v82 closed', '', '82000000-0000-0000-0000-00000000000a',
   'open', 50, 50, now() - interval '2 days', 'v82test')
on conflict do nothing;

insert into public.orders (user_id, market_id, outcome, side, price, qty, status) values
  -- 44 + 52 = 96. Four points from a trade, which is the actionable case.
  ('82000000-0000-0000-0000-00000000000a', '82000000-0000-0000-0000-0000000000f1', 'YES', 'buy', 44, 5, 'open'),
  ('82000000-0000-0000-0000-00000000000b', '82000000-0000-0000-0000-0000000000f1', 'NO',  'buy', 52, 5, 'open'),
  -- Two accounts, same side. No counterparty at any price.
  ('82000000-0000-0000-0000-00000000000a', '82000000-0000-0000-0000-0000000000f2', 'NO',  'buy', 74, 5, 'open'),
  ('82000000-0000-0000-0000-00000000000b', '82000000-0000-0000-0000-0000000000f2', 'NO',  'buy', 71, 5, 'open'),
  -- 55 + 50 = 105: this WOULD mint. Inserted directly so the matcher never
  -- ran, which is the only way to observe the state.
  ('82000000-0000-0000-0000-00000000000a', '82000000-0000-0000-0000-0000000000f4', 'YES', 'buy', 55, 5, 'open'),
  ('82000000-0000-0000-0000-00000000000b', '82000000-0000-0000-0000-0000000000f4', 'NO',  'buy', 50, 5, 'open'),
  -- A SELL on the near-miss market, deliberately: a sell is an exit from a
  -- position, not a stated probability, and it cannot mint -- minting is what
  -- creates the shares a sell needs. Counting it would report a second NO
  -- bidder that does not exist.
  ('82000000-0000-0000-0000-00000000000b', '82000000-0000-0000-0000-0000000000f1', 'NO',  'sell', 90, 5, 'open'),
  -- A cancelled order, which is not a live bid either.
  ('82000000-0000-0000-0000-00000000000b', '82000000-0000-0000-0000-0000000000f3', 'YES', 'buy', 40, 5, 'cancelled')
on conflict do nothing;

do $$
declare
  v_row record;
  v_n int;
begin
  -- 1. THE ONE THAT MATTERS. Both are "volume 0" and they need opposite work.
  select * into v_row from public.market_book_health('82000000-0000-0000-0000-0000000000f1');
  if v_row.state is distinct from 'near miss' then
    raise exception 'a book at YES 44 / NO 52 reads "%" -- it is four points from a trade', v_row.state;
  end if;
  if v_row.points_to_a_trade <> 4 then
    raise exception 'a 44/52 book reports % points to a trade, not 4 -- match_mint needs the two bids to sum to 100',
      v_row.points_to_a_trade;
  end if;
  raise notice '  ok  a book four points from minting says so, in the matcher''s own arithmetic';

  select * into v_row from public.market_book_health('82000000-0000-0000-0000-0000000000f2');
  if v_row.state is distinct from 'one-sided' then
    raise exception 'two accounts bidding the SAME side reads "%" -- there is no counterparty at any price', v_row.state;
  end if;
  -- Null rather than 100-74 = 26. A one-sided book is not "26 points away",
  -- it is a different question, and a number there invites closing a gap that
  -- does not exist.
  if v_row.points_to_a_trade is not null then
    raise exception 'a one-sided book reports % points to a trade -- there is no gap to close, only a missing side',
      v_row.points_to_a_trade;
  end if;
  if v_row.no_bidders <> 2 or v_row.yes_bidders <> 0 then
    raise exception 'a book with two NO bidders and no YES reads yes=%, no=%', v_row.yes_bidders, v_row.no_bidders;
  end if;
  raise notice '  ok  a one-sided book is not reported as a gap that could be closed';

  -- 2. A sell is not a bid, and a cancelled order is not live. Both would
  -- inflate the count with orders that cannot produce a trade.
  select * into v_row from public.market_book_health('82000000-0000-0000-0000-0000000000f1');
  if v_row.no_bidders <> 1 then
    raise exception 'a sell order was counted as a bid: % NO bidders on a book with one', v_row.no_bidders;
  end if;
  if v_row.best_no_bid <> 52 then
    raise exception 'the best NO bid reads %, so a sell at 90 was read as a bid', v_row.best_no_bid;
  end if;
  select * into v_row from public.market_book_health('82000000-0000-0000-0000-0000000000f3');
  if v_row.state is distinct from 'no bids' then
    raise exception 'a book whose only order is CANCELLED reads "%"', v_row.state;
  end if;
  raise notice '  ok  a sell and a cancelled order are neither of them live bids';

  select * into v_row from public.market_book_health('82000000-0000-0000-0000-0000000000f4');
  if v_row.state is distinct from 'crossed' then
    raise exception 'a 55/50 book sums to 105 and would mint, but reads "%"', v_row.state;
  end if;
  raise notice '  ok  a book that would mint is distinguishable from one that would not';

  -- 3. A market past its close is excluded. schema_v36 refuses every order on
  -- it, so a one-sided book there is a market that is over, not a finding --
  -- and a flag that fires on correct behaviour trains everyone to ignore it.
  select count(*) into v_n from public.market_book_health()
   where market_id = '82000000-0000-0000-0000-0000000000f5';
  if v_n <> 0 then
    raise exception 'a market past its close appears in the book health read -- no order can be placed on it';
  end if;
  raise notice '  ok  a market whose trading window has closed is not counted as illiquid';

  -- 4. The summary is composed from the read, so the number on a page and the
  -- rows under it cannot disagree. And the average is over NEAR MISSES ONLY:
  -- folding one-sided books in would drag it toward a meaningless large value
  -- and hide the one signal it carries.
  select * into v_row from public.board_liquidity();
  if v_row.near_miss < 1 or v_row.one_sided < 1 or v_row.crossed < 1 then
    raise exception 'board_liquidity reports near_miss=%, one_sided=%, crossed=% with one of each present',
      v_row.near_miss, v_row.one_sided, v_row.crossed;
  end if;
  if v_row.avg_points_to_a_trade is null or v_row.avg_points_to_a_trade > 20 then
    raise exception 'the average gap is % -- one-sided books were folded into a figure that only means anything for near misses',
      v_row.avg_points_to_a_trade;
  end if;
  raise notice '  ok  the average gap is over near misses only, so it says how far the lean is out';
end $$;

-- 5. Read-only, enforced by Postgres rather than promised in a comment. This
-- is a diagnostic over the live order book, and a diagnostic that could touch
-- an order would be a second path into the matcher.
do $$
declare v_vol text;
begin
  select string_agg(p.proname || '=' || p.provolatile::text, ', ' order by p.proname)
    into v_vol
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public'
     and p.proname in ('market_book_health', 'board_liquidity');
  if v_vol <> 'board_liquidity=s, market_book_health=s' then
    raise exception 'a book health read is not STABLE: %', v_vol;
  end if;
  raise notice '  ok  both reads are STABLE, so neither can touch an order';
end $$;

-- ---------------------------------------------------------------------------
-- CLEANUP, for the reason test_v81 spells out: the harness shares one
-- database, and leaving live orders on four extra open markets reshapes what
-- every later test's own book reads. The assertions above have already run.
delete from public.orders where market_id in (
  '82000000-0000-0000-0000-0000000000f1', '82000000-0000-0000-0000-0000000000f2',
  '82000000-0000-0000-0000-0000000000f3', '82000000-0000-0000-0000-0000000000f4',
  '82000000-0000-0000-0000-0000000000f5');
delete from public.markets where id in (
  '82000000-0000-0000-0000-0000000000f1', '82000000-0000-0000-0000-0000000000f2',
  '82000000-0000-0000-0000-0000000000f3', '82000000-0000-0000-0000-0000000000f4',
  '82000000-0000-0000-0000-0000000000f5');
