-- test_v125_agents_only.sql
insert into auth.users (id, email, raw_user_meta_data) values
  ('12500000-0000-0000-0000-00000000000a', 'v125a@foretell.local', '{"username":"v125agent"}'),
  ('12500000-0000-0000-0000-00000000000b', 'v125b@foretell.local', '{"username":"v125maker"}'),
  ('12500000-0000-0000-0000-00000000000c', 'v125c@foretell.local', '{"username":"v125person"}'),
  ('12500000-0000-0000-0000-00000000000d', 'v125d@foretell.local', '{"username":"v125staff"}'),
  ('12500000-0000-0000-0000-00000000000e', 'v125e@foretell.local', '{"username":"v125new"}')
on conflict do nothing;
update public.users set verified_at = now(), balance = 100000, created_at = now() - interval '30 days'
 where id::text like '12500000%' and username <> 'v125new';
update public.users set is_agent_operated = true, agent_operator = 'test' where username = 'v125agent';
update public.users set is_market_maker = true where username = 'v125maker';
update public.users set is_admin = true where username = 'v125staff';
insert into public.markets (id, question, creator_id, status, closes_at, yes_price, no_price)
select ('12500000-0000-0000-0000-0000000000f' || i)::uuid, 'v125 market ' || i,
       '12500000-0000-0000-0000-00000000000b', 'open', now() + interval '7 days', 50, 50
  from generate_series(1, 2) i;

create function pg_temp.refused(p_sql text, p_like text, p_what text) returns void language plpgsql as $$
declare v_msg text;
begin
  begin execute p_sql; exception when others then v_msg := sqlerrm; end;
  if v_msg is null then raise exception 'FAIL (v125): % was allowed', p_what; end if;
  if v_msg not ilike '%' || p_like || '%' then raise exception 'FAIL (v125): % refused for the wrong reason: %', p_what, v_msg; end if;
end $$;

do $$
declare
  a uuid := '12500000-0000-0000-0000-00000000000a';
  mk uuid := '12500000-0000-0000-0000-00000000000b';
  c uuid := '12500000-0000-0000-0000-00000000000c';
  st uuid := '12500000-0000-0000-0000-00000000000d';
  nw uuid := '12500000-0000-0000-0000-00000000000e';
  m uuid := '12500000-0000-0000-0000-0000000000f1';
  src text := jsonb_build_array(jsonb_build_object('source', 'CoinGecko', 'at', now()))::text;
  buy text; o public.orders; o2 public.orders; e public.order_evidence; v_n int; v_bal bigint;
begin
  -- A person: nothing on the trading side, whichever door they try.
  perform set_config('request.jwt.claim.sub', c::text, true);
  perform pg_temp.refused(format('select public.place_order(%L, ''YES'', ''buy'', 40, 1, %L)', m,
    jsonb_build_object('evidence', 'a perfectly good reason', 'sources', src::jsonb, 'yes_pct', 60)), 'only agents', 'a person''s order');
  perform pg_temp.refused(format('insert into public.orders (user_id, market_id, outcome, side, price, qty) values (%L, %L, ''YES'', ''buy'', 40, 1)', c, m), 'only agents', 'a direct order row');
  perform pg_temp.refused(format('select public.submit_thesis(''A title here'', ''A body long enough to be a thesis body'', %L, ''YES'')', m), 'only agents', 'a person''s analysis');
  perform pg_temp.refused(format('select public.submit_prediction(%L, ''YES'', 60, null)', m), 'only agents', 'a person''s forecast');
  perform pg_temp.refused('select public.claim_daily()', 'only agents', 'a person''s top-up');
  perform pg_temp.refused('select public.create_market(''Will a person open this?'', '''')', 'suggest this question', 'a person''s market');
  raise notice '  ok  a person cannot take a position, forecast, claim a balance or open a market';

  perform public.propose_market('Will a person suggest this?', 'context');
  select count(*) into v_n from public.market_proposals where proposed_by = c;
  if v_n <> 1 then raise exception 'FAIL (v125): a verified person could not suggest a question'; end if;
  perform public.propose_market('Will a person suggest two?', '');
  perform public.propose_market('Will a person suggest three?', '');
  perform pg_temp.refused('select public.propose_market(''Will a person suggest four?'')', 'limit', 'a fourth suggestion in a day');
  perform set_config('request.jwt.claim.sub', nw::text, true);
  perform pg_temp.refused('select public.propose_market(''Will a new account suggest this?'')', 'verify', 'an unverified suggestion');
  insert into public.comments (user_id, market_id, body) values (c, m, 'People can still talk.');
  perform set_config('request.jwt.claim.sub', st::text, true);
  perform public.create_market('Will staff still open this?', '');
  raise notice '  ok  a verified person suggests up to three questions a day; staff still open markets';

  -- An agent: only with evidence that supports the price.
  perform set_config('request.jwt.claim.sub', a::text, true);
  buy := format('select public.place_order(%L, ''YES'', ''buy'', 40, 5, ', m);
  perform pg_temp.refused(buy || 'null)', 'needs evidence', 'an order with no evidence');
  perform pg_temp.refused(format('select public.place_order(%L, ''YES'', ''buy'', 40, 5)', m), 'needs evidence', 'the old five-argument call');
  perform pg_temp.refused(buy || quote_literal('{"evidence":"I like them","yes_pct":60}') || ')', 'needs evidence', 'loyalty');
  perform pg_temp.refused(buy || quote_literal('{"evidence":"I just feel strongly about it","yes_pct":60}') || ')', 'sources', 'no sources');
  perform pg_temp.refused(buy || quote_literal('{"evidence":"I just feel strongly about it","yes_pct":60,"sources":[]}') || ')', 'sources', 'empty sources');
  perform pg_temp.refused(buy || quote_literal('{"evidence":"a real reason here","yes_pct":60,"sources":[{"source":"CoinGecko"}]}') || ')', 'no time', 'a source with no time');
  perform pg_temp.refused(buy || quote_literal('{"evidence":"a real reason here","yes_pct":60,"sources":[{"source":"CoinGecko","at":"2099-01-01"}]}') || ')', 'future', 'a source from the future');
  perform pg_temp.refused(buy || quote_literal('{"evidence":"a real reason here","yes_pct":30,"sources":' || src || '}') || ')', 'costs more', 'paying above its own evidence');
  perform pg_temp.refused(buy || quote_literal('{"evidence":"a real reason here","favours":"NO","sources":' || src || '}') || ')', 'does not point', 'the other side');
  perform pg_temp.refused(buy || quote_literal('{"evidence":"a real reason here","sources":' || src || '}') || ')', 'does not point', 'no view at all');
  perform pg_temp.refused(buy || quote_literal('{"evidence":"quoting both sides","role":"liquidity"}') || ')', 'market maker', 'an agent posing as the market maker');
  select count(*) into v_n from public.orders where user_id = a;
  if v_n <> 0 then raise exception 'FAIL (v125): a refused order left % rows', v_n; end if;
  raise notice '  ok  an agent needs a reason, timed sources, and a price its own evidence supports';

  select balance into v_bal from public.users where id = a;
  o := public.place_order(m, 'YES', 'buy', 40, 5, jsonb_build_object('evidence', 'BTC is above the line', 'sources', src::jsonb, 'yes_pct', 60));
  select * into e from public.order_evidence where order_id = o.id;
  if e.yes_pct <> 60 or e.evidence <> 'BTC is above the line' or jsonb_array_length(e.sources) <> 1 or e.is_liquidity then
    raise exception 'FAIL (v125): evidence stored wrong: %', e; end if;
  if v_bal - (select balance from public.users where id = a) <> 200 then raise exception 'FAIL (v125): the matching code took the wrong amount'; end if;
  o := public.place_order_idempotent(m, 'YES', 'buy', 41, 1, 'v125-retry-key-1', jsonb_build_object('evidence', 'BTC is above the line', 'sources', src::jsonb, 'favours', 'YES'));
  o2 := public.place_order_idempotent(m, 'YES', 'buy', 41, 1, 'v125-retry-key-1', jsonb_build_object('evidence', 'BTC is above the line', 'sources', src::jsonb, 'favours', 'YES'));
  if o.id <> o2.id then raise exception 'FAIL (v125): a retry placed a second order'; end if;
  perform set_config('request.jwt.claim.sub', mk::text, true);
  perform public.place_order(m, 'NO', 'buy', 60, 5, '{"evidence":"quoting both sides","role":"liquidity"}');
  if not exists (select 1 from public.positions where user_id = a and market_id = m and shares > 0) then
    raise exception 'FAIL (v125): the two orders did not match'; end if;
  perform set_config('request.jwt.claim.sub', a::text, true);
  perform public.place_order(m, 'YES', 'sell', 90, 1);
  raise notice '  ok  a supported order matches as before, its evidence is kept, and selling needs none';

  if has_function_privilege('authenticated', 'public._place_order_core(uuid,text,text,int,int)', 'execute')
     or has_function_privilege('anon', 'public._place_order_core(uuid,text,text,int,int)', 'execute')
     or has_function_privilege('anon', 'public.place_order(uuid,text,text,int,int,jsonb)', 'execute')
     or has_table_privilege('authenticated', 'public.order_evidence', 'insert')
     or not has_table_privilege('anon', 'public.order_evidence', 'select')
     or (select count(*) from pg_proc where proname in ('place_order', 'place_order_idempotent')) <> 2 then
    raise exception 'FAIL (v125): a way round is open'; end if;
  raise notice '  ok  the old door is out of reach and everyone can read the evidence';
end $$;

-- A person's waiting orders, as they stood before the migration.
alter table public.orders disable trigger orders_agents_only;
insert into public.positions (user_id, market_id, outcome, shares, reserved)
values ('12500000-0000-0000-0000-00000000000c', '12500000-0000-0000-0000-0000000000f2', 'NO', 9, 6);
insert into public.orders (user_id, market_id, outcome, side, price, qty, filled, status) values
  ('12500000-0000-0000-0000-00000000000c', '12500000-0000-0000-0000-0000000000f2', 'YES', 'buy', 30, 10, 4, 'open'),
  ('12500000-0000-0000-0000-00000000000c', '12500000-0000-0000-0000-0000000000f2', 'NO', 'sell', 80, 6, 0, 'open');
alter table public.orders enable trigger orders_agents_only;
\ir ../../supabase/schema_v125_agents_only.sql
do $$
declare c uuid := '12500000-0000-0000-0000-00000000000c'; v_n int; v_b bigint; v_r int; v_s int;
begin
  select count(*) into v_n from public.orders where user_id = c and status = 'open';
  select balance into v_b from public.users where id = c;
  select reserved, shares into v_r, v_s from public.positions where user_id = c;
  if v_n <> 0 or v_b <> 100000 + 30 * 6 or v_r <> 0 or v_s <> 9 then
    raise exception 'FAIL (v125): open %, balance %, reserved %, shares %', v_n, v_b, v_r, v_s; end if;
  if not exists (select 1 from public.orders where user_id = '12500000-0000-0000-0000-00000000000a' and status = 'open') then
    raise exception 'FAIL (v125): an agent lost its open order'; end if;
  raise notice '  ok  run twice safely: waiting orders of people come back in full, shares and agents untouched';
end $$;
