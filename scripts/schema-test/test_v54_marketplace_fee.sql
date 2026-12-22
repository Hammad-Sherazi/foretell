-- v54: the 2% marketplace fee, charged on both sides, to a house account.
--
-- The assertions that matter are not "does 2% arithmetic work". They are:
--
--   1. the fee never changes what a trade RECORDS, because every Standing
--      score in this schema is reconstructed from trades.price;
--   2. a mint's collateral is untouched, so a market can still pay its
--      winners $1 a share after the fee has been taken;
--   3. the payout fee collects in full, which is only true because its
--      trigger is DEFERRED -- _settle_market() inserts the snapshot
--      BEFORE it credits the payout, so an immediate trigger would take
--      the fee out of a balance the money had not reached yet.
\set ON_ERROR_STOP on
set client_min_messages = notice;

insert into auth.users (id, email, raw_user_meta_data) values
  ('54000000-0000-0000-0000-00000000000a', 'v54buyer@foretell.local',  '{"username":"v54buyer"}'),
  ('54000000-0000-0000-0000-00000000000b', 'v54seller@foretell.local', '{"username":"v54seller"}'),
  ('54000000-0000-0000-0000-00000000000c', 'v54broke@foretell.local',  '{"username":"v54broke"}')
on conflict do nothing;

update public.users set verified_at = now() where id::text like '54000000%';

do $$
declare
  v_market uuid;
  v_trade uuid;
  v_bal_buyer bigint; v_bal_seller bigint;
  v_fee record; v_total record;
  v_price int; v_yes int; v_no int;
begin
  insert into public.markets (question, description, creator_id, status, category)
    values ('v54 fee market', 'fee test', '54000000-0000-0000-0000-00000000000a', 'open', 'crypto')
    returning id into v_market;

  -- ------------------------------------------------------------------
  -- 1. A resale charges the buyer for what they spent and the seller
  --    for what they earned. 40c x 10 = 400c gross, 2% = 8c each.
  -- ------------------------------------------------------------------
  update public.users set balance = 100000 where id::text like '54000000%';

  insert into public.trades (market_id, kind, outcome, price, qty, buy_user_id, sell_user_id)
    values (v_market, 'resale', 'YES', 40, 10,
            '54000000-0000-0000-0000-00000000000a', '54000000-0000-0000-0000-00000000000b')
    returning id into v_trade;

  select * into v_fee from public.platform_fees
    where trade_id = v_trade and basis = 'buy';
  if v_fee.gross_cents <> 400 or v_fee.assessed_cents <> 8 or v_fee.collected_cents <> 8 then
    raise exception 'buy-side fee wrong: gross % assessed % collected %',
      v_fee.gross_cents, v_fee.assessed_cents, v_fee.collected_cents;
  end if;

  select * into v_fee from public.platform_fees
    where trade_id = v_trade and basis = 'sell';
  if v_fee.gross_cents <> 400 or v_fee.collected_cents <> 8 then
    raise exception 'sell-side fee wrong: gross % collected %', v_fee.gross_cents, v_fee.collected_cents;
  end if;

  select balance into v_bal_buyer from public.users where id = '54000000-0000-0000-0000-00000000000a';
  select balance into v_bal_seller from public.users where id = '54000000-0000-0000-0000-00000000000b';
  if v_bal_buyer <> 99992 or v_bal_seller <> 99992 then
    raise exception 'balances not debited once each: buyer % seller %', v_bal_buyer, v_bal_seller;
  end if;
  raise notice '  ok  a resale charges the buyer for spending and the seller for earning';

  -- ------------------------------------------------------------------
  -- 2. THE RULE EVERYTHING ELSE IS ARRANGED AROUND: the recorded trade
  --    price is untouched, so score_market_trades() reconstructs the
  --    same stated_probability it would have before this migration.
  -- ------------------------------------------------------------------
  select price into v_price from public.trades where id = v_trade;
  if v_price <> 40 then
    raise exception 'the fee altered trades.price (% instead of 40) -- every Standing score just moved', v_price;
  end if;
  raise notice '  ok  trades.price is untouched, so no score is rewritten by a fee';

  -- ------------------------------------------------------------------
  -- 3. A mint charges BOTH buyers and nobody else -- the pair is created
  --    from collateral, and there is no seller to charge.
  -- ------------------------------------------------------------------
  insert into public.trades (market_id, kind, yes_price, no_price, qty, yes_user_id, no_user_id)
    values (v_market, 'mint', 55, 50, 10,
            '54000000-0000-0000-0000-00000000000a', '54000000-0000-0000-0000-00000000000b')
    returning id into v_trade;

  if (select count(*) from public.platform_fees where trade_id = v_trade) <> 2 then
    raise exception 'a mint should produce exactly two fees, one per buyer';
  end if;
  if (select count(*) from public.platform_fees where trade_id = v_trade and basis <> 'buy') <> 0 then
    raise exception 'a mint produced a sell-side fee -- nobody sold anything';
  end if;

  select assessed_cents into v_yes from public.platform_fees
    where trade_id = v_trade and user_id = '54000000-0000-0000-0000-00000000000a';
  select assessed_cents into v_no from public.platform_fees
    where trade_id = v_trade and user_id = '54000000-0000-0000-0000-00000000000b';
  -- 55c x 10 = 550 -> 11c; 50c x 10 = 500 -> 10c.
  if v_yes <> 11 or v_no <> 10 then
    raise exception 'mint fees charged on the wrong side: yes % no %', v_yes, v_no;
  end if;
  raise notice '  ok  a mint charges both buyers, each on its own price, and no seller';

  -- ------------------------------------------------------------------
  -- 4. Rounding. A 30c gross is 0.6c of fee. Rounding that down to zero
  --    would exempt exactly the small trades this board has most of.
  -- ------------------------------------------------------------------
  insert into public.trades (market_id, kind, outcome, price, qty, buy_user_id, sell_user_id)
    values (v_market, 'resale', 'YES', 30, 1,
            '54000000-0000-0000-0000-00000000000a', '54000000-0000-0000-0000-00000000000b')
    returning id into v_trade;
  select assessed_cents into v_yes from public.platform_fees
    where trade_id = v_trade and basis = 'buy';
  if v_yes <> 1 then
    raise exception 'a 30c trade was charged % rather than rounding 0.6c up to 1c', v_yes;
  end if;
  raise notice '  ok  a sub-cent fee rounds up rather than exempting the trade';

  -- ------------------------------------------------------------------
  -- 5. A balance is never driven negative, and the shortfall is recorded
  --    rather than forced -- which is the number a revenue rehearsal
  --    actually wants.
  -- ------------------------------------------------------------------
  update public.users set balance = 3 where id = '54000000-0000-0000-0000-00000000000c';
  insert into public.trades (market_id, kind, outcome, price, qty, buy_user_id)
    values (v_market, 'resale', 'YES', 100, 10, '54000000-0000-0000-0000-00000000000c')
    returning id into v_trade;

  select * into v_fee from public.platform_fees where trade_id = v_trade and basis = 'buy';
  if v_fee.assessed_cents <> 20 or v_fee.collected_cents <> 3 then
    raise exception 'shortfall not recorded honestly: assessed % collected %',
      v_fee.assessed_cents, v_fee.collected_cents;
  end if;
  if (select balance from public.users where id = '54000000-0000-0000-0000-00000000000c') <> 0 then
    raise exception 'a fee drove a balance negative';
  end if;
  raise notice '  ok  a fee larger than the balance is recorded in full and collected in part';

  -- ------------------------------------------------------------------
  -- 6. The house account adds up, including what it could not take.
  -- ------------------------------------------------------------------
  -- Scoped to THIS fixture's own trade fees. The uncollected figure was
  -- a hardcoded 17 over the whole table, which held only while nothing
  -- else ever wrote to platform_fees -- schema_v99 added 'listing' and
  -- 'prediction' bases and the figure moved, through no fault of this
  -- migration. Same correction v80 had to make when its absolute counts
  -- broke on a shared database: assert the fixture, not the global.
  select * into v_total from public.platform_fee_total();
  if v_total.collected_cents <> (select sum(collected_cents) from public.platform_fees) then
    raise exception 'house account does not reconcile: collected % against a table sum of %',
      v_total.collected_cents, (select sum(collected_cents) from public.platform_fees);
  end if;
  if (select sum(assessed_cents - collected_cents) from public.platform_fees
       where basis in ('buy', 'sell', 'payout')
         and user_id in (
           '54000000-0000-0000-0000-00000000000a'::uuid,
           '54000000-0000-0000-0000-00000000000b'::uuid,
           '54000000-0000-0000-0000-00000000000c'::uuid)) <> 17 then
    raise exception 'this fixture''s own uncollected trade fees do not reconcile to 17';
  end if;
  if v_total.rate_bps <> 200 then
    raise exception 'the house account reports a rate of % bp, not 200', v_total.rate_bps;
  end if;
  raise notice '  ok  the house account reconciles, and reports what it could not collect';
end $$;

-- ------------------------------------------------------------------
-- 7. The payout fee, and the ordering bug the DEFERRED trigger exists
--    for. _settle_market() inserts resolution_snapshots BEFORE it
--    credits the payout, so an immediate trigger would take the fee out
--    of a balance the money had not reached yet.
--
--    Which is why the settle and the assertion are separate statements
--    here. psql autocommits each one, so the deferred trigger fires at
--    the end of the settle -- the same sequence production gets, where
--    finalize_resolution() commits. An earlier draft asserted inside the
--    same DO block and found no fee at all, because the trigger had not
--    run yet. The test was wrong; the deferral was right.
--
--    This account is left at a zero balance on purpose: an immediate
--    trigger would find nothing there and collect nothing, so a full
--    collection is itself the proof that it deferred.
-- ------------------------------------------------------------------
insert into public.markets (id, question, description, creator_id, status, category)
  values ('54000000-1111-0000-0000-000000000001', 'v54 payout market', 'payout fee test',
          '54000000-0000-0000-0000-00000000000a', 'pending_resolution', 'crypto');

update public.users set balance = 0 where id = '54000000-0000-0000-0000-00000000000b';

insert into public.positions (market_id, user_id, outcome, shares)
  values ('54000000-1111-0000-0000-000000000001', '54000000-0000-0000-0000-00000000000b', 'YES', 10);

select public._settle_market('54000000-1111-0000-0000-000000000001', 'YES');

do $$
declare v_fee record; v_bal bigint;
begin
  select * into v_fee from public.platform_fees
    where market_id = '54000000-1111-0000-0000-000000000001' and basis = 'payout';
  if v_fee is null then
    raise exception 'a winning payout was not charged at all';
  end if;
  if v_fee.gross_cents <> 1000 or v_fee.assessed_cents <> 20 then
    raise exception 'payout fee assessed wrongly: gross % assessed %',
      v_fee.gross_cents, v_fee.assessed_cents;
  end if;
  if v_fee.collected_cents <> 20 then
    raise exception 'payout fee collected only % of 20 -- the trigger fired before the payout landed, which is what DEFERRABLE INITIALLY DEFERRED is for',
      v_fee.collected_cents;
  end if;

  select balance into v_bal from public.users where id = '54000000-0000-0000-0000-00000000000b';
  if v_bal <> 980 then
    raise exception 'balance after payout and fee is % rather than 1000 - 20', v_bal;
  end if;
  raise notice '  ok  a winning payout is charged in full, because the trigger defers past the credit';

  if exists (
    select 1 from public.platform_fees f
    join public.resolution_snapshots rs
      on rs.market_id = f.market_id and rs.user_id = f.user_id
    where f.market_id = '54000000-1111-0000-0000-000000000001'
      and f.basis = 'payout' and rs.outcome <> rs.winning_outcome
  ) then
    raise exception 'a losing position was charged a payout fee on money it never received';
  end if;
  raise notice '  ok  a losing position is charged nothing, having earned nothing';
end $$;

-- ------------------------------------------------------------------
-- 8. The collateral rule. A mint is backed by exactly $1 per pair and
--    settlement owes the winner exactly $1 per share. If the fee came
--    out of collateral rather than the trader's own balance, a market
--    would be short at settlement. Asserted as the property itself: the
--    payout credited is the full 100c per share, fee or no fee.
-- ------------------------------------------------------------------
insert into public.markets (id, question, description, creator_id, status, category)
  values ('54000000-1111-0000-0000-000000000002', 'v54 collateral market', 'collateral',
          '54000000-0000-0000-0000-00000000000a', 'pending_resolution', 'crypto');

update public.users set balance = 50000 where id = '54000000-0000-0000-0000-00000000000a';

insert into public.positions (market_id, user_id, outcome, shares)
  values ('54000000-1111-0000-0000-000000000002', '54000000-0000-0000-0000-00000000000a', 'NO', 7);

select public._settle_market('54000000-1111-0000-0000-000000000002', 'NO');

do $$
declare v_bal_after bigint; v_fee bigint;
begin
  select balance into v_bal_after from public.users where id = '54000000-0000-0000-0000-00000000000a';
  select collected_cents into v_fee from public.platform_fees
    where market_id = '54000000-1111-0000-0000-000000000002' and basis = 'payout';

  -- Paid 700c in full out of collateral, then charged 14c from the
  -- account's own balance: 50000 + 700 - 14.
  if v_fee <> 14 or v_bal_after <> 50686 then
    raise exception 'collateral was raided: balance % fee % (expected 50686 and 14)',
      v_bal_after, v_fee;
  end if;
  raise notice '  ok  the winner is paid the full $1 a share, and the fee comes from the balance after';
end $$;

-- ------------------------------------------------------------------
-- 9. Per-account visibility. A leaderboard row that slid should be
--    explicable by its holder, not just observed.
-- ------------------------------------------------------------------
do $$
declare v_r record;
begin
  select * into v_r from public.account_fees_paid('54000000-0000-0000-0000-00000000000a');
  if v_r.fee_count < 3 or v_r.collected_cents <= 0 then
    raise exception 'account_fees_paid reported nothing for an account that paid fees';
  end if;
  if v_r.payout_cents <> 14 then
    raise exception 'payout fees not attributed to the account that paid them (%)', v_r.payout_cents;
  end if;
  raise notice '  ok  an account can see what it paid, split by what it was charged for';
end $$;
