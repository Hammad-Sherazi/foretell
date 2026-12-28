-- test_v121_no_self_match.sql
insert into auth.users (id, email, raw_user_meta_data) values
  ('12100000-0000-0000-0000-00000000000a', 'v121a@foretell.local', '{"username":"v121a"}'),
  ('12100000-0000-0000-0000-00000000000b', 'v121b@foretell.local', '{"username":"v121b"}')
on conflict do nothing;
update public.users set verified_at = now(), balance = 100000, created_at = now() - interval '30 days'
 where id::text like '12100000%';
insert into public.markets (id, question, creator_id, status, closes_at, yes_price, no_price)
select ('12100000-0000-0000-0000-0000000000f' || i)::uuid, 'v121 market ' || i,
       '12100000-0000-0000-0000-00000000000b', 'open', now() + interval '7 days', 50, 50
  from generate_series(1, 4) i
on conflict do nothing;

do $$
declare
  a uuid := '12100000-0000-0000-0000-00000000000a';
  b uuid := '12100000-0000-0000-0000-00000000000b';
  m uuid := '12100000-0000-0000-0000-0000000000f1';
  v_old public.orders; v_new public.orders; v_n int; v_price int; v_a bigint; v_b bigint; v_total bigint; v_res int; v_sh int;
begin
  perform set_config('request.jwt.claim.sub', a::text, true);
  v_old := public.place_order(m, 'YES', 'buy', 80, 5);
  v_new := public.place_order(m, 'NO', 'buy', 30, 3);
  select status into v_old.status from public.orders where id = v_old.id;
  select count(*) into v_n from public.trades where market_id = m;
  select yes_price into v_price from public.markets where id = m;
  select balance into v_a from public.users where id = a;
  if v_n <> 0 or v_price <> 50 then raise exception 'FAIL (v121): matched itself (% trades, price %)', v_n, v_price; end if;
  if v_old.status <> 'cancelled' or v_new.status <> 'open' then raise exception 'FAIL (v121): old %, new %', v_old.status, v_new.status; end if;
  if v_a <> 100000 - 30 * 3 then raise exception 'FAIL (v121): balance % after the older order was withdrawn', v_a; end if;
  raise notice '  ok  the newer view replaces the older one, its balance comes back, the chance does not move';

  perform set_config('request.jwt.claim.sub', b::text, true);
  perform public.place_order(m, 'YES', 'buy', 70, 3);
  select count(*) into v_n from public.trades where market_id = m and yes_user_id = b and no_user_id = a;
  select yes_price into v_price from public.markets where id = m;
  if v_n <> 1 or v_price <> 70 then raise exception 'FAIL (v121): a different account could not match (% trades, price %)', v_n, v_price; end if;
  raise notice '  ok  a different account still matches it, and that moves the chance';

  -- Partly filled, then a change of mind: only what is left comes back.
  m := '12100000-0000-0000-0000-0000000000f2';
  perform set_config('request.jwt.claim.sub', a::text, true);
  select balance into v_a from public.users where id = a;
  perform public.place_order(m, 'YES', 'buy', 60, 10);
  perform set_config('request.jwt.claim.sub', b::text, true);
  perform public.place_order(m, 'NO', 'buy', 40, 4);
  perform set_config('request.jwt.claim.sub', a::text, true);
  perform public.place_order(m, 'NO', 'buy', 45, 2);
  select balance into v_b from public.users where id = a;
  -- 5 is the marketplace fee (v54): 2% of the 240 spent, rounded.
  if v_a - v_b <> 60 * 4 + 5 + 45 * 2 then raise exception 'FAIL (v121): a partly filled order returned the wrong amount (%)', v_a - v_b; end if;
  raise notice '  ok  a partly filled order returns only what was left';

  -- Quotes that do not meet are both kept.
  m := '12100000-0000-0000-0000-0000000000f3';
  perform public.place_order(m, 'YES', 'buy', 45, 1);
  perform public.place_order(m, 'NO', 'buy', 50, 1);
  select count(*) into v_n from public.orders where market_id = m and status = 'open';
  if v_n <> 2 then raise exception 'FAIL (v121): % of 2 quotes left', v_n; end if;
  raise notice '  ok  quotes on both sides that do not meet are left alone';

  -- Selling: a waiting sale and a new buy, then the other way round.
  m := '12100000-0000-0000-0000-0000000000f2';
  perform public.place_order(m, 'YES', 'sell', 65, 3);
  perform public.place_order(m, 'YES', 'buy', 54, 1);
  select reserved into v_res from public.positions where user_id = a and market_id = m and outcome = 'YES';
  if v_res <> 3 then raise exception 'FAIL (v121): a sale that did not meet the buy was withdrawn (% reserved)', v_res; end if;
  perform public.place_order(m, 'YES', 'buy', 65, 1);
  select reserved, shares into v_res, v_sh from public.positions where user_id = a and market_id = m and outcome = 'YES';
  if v_res <> 0 or v_sh <> 4 then raise exception 'FAIL (v121): % reserved, % shares after withdrawing a sale', v_res, v_sh; end if;
  select balance into v_a from public.users where id = a;
  perform public.place_order(m, 'YES', 'sell', 50, 2);
  select balance into v_b from public.users where id = a;
  select count(*) into v_n from public.orders where market_id = m and user_id = a and side = 'buy' and outcome = 'YES' and status = 'open';
  if v_n <> 0 or v_b - v_a <> 54 + 65 then raise exception 'FAIL (v121): % buys left, % returned', v_n, v_b - v_a; end if;
  raise notice '  ok  the same holds between a buy and a sale, and reserved shares are released';

  select count(*) into v_n from public.trades where market_id::text like '12100000%'
    and coalesce(yes_user_id, buy_user_id) = coalesce(no_user_id, sell_user_id);
  if v_n <> 0 then raise exception 'FAIL (v121): % trades with one account on both sides', v_n; end if;
  -- Balances, what waiting buys hold, $1 a pair and the fees taken must add up to the start.
  select (select sum(balance) from public.users where id in (a, b))
       + (select coalesce(sum(price::bigint * (qty - filled)), 0) from public.orders where market_id::text like '12100000%' and side = 'buy' and status = 'open')
       + (select coalesce(sum(qty), 0) * 100 from public.trades where market_id::text like '12100000%' and kind = 'mint')
       + (select coalesce(sum(collected_cents), 0) from public.platform_fees where user_id in (a, b))
    into v_total;
  if v_total <> 200000 then raise exception 'FAIL (v121): balances add up to %, not 200000', v_total; end if;
  raise notice '  ok  nothing was created or lost';
  perform set_config('request.jwt.claim.sub', '', true);
end $$;
