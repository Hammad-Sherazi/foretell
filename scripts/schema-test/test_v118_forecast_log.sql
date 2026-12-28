-- test_v118_forecast_log.sql
--
-- What is logged, what is left out, and the arithmetic, against figures worked
-- out by hand.

insert into auth.users (id, email, raw_user_meta_data) values
  ('11800000-0000-0000-0000-00000000000a', 'v118a@foretell.local', '{"username":"v118a"}'),
  ('11800000-0000-0000-0000-00000000000b', 'v118b@foretell.local', '{"username":"v118b"}'),
  ('11800000-0000-0000-0000-00000000000c', 'v118c@foretell.local', '{"username":"v118c"}'),
  ('11800000-0000-0000-0000-00000000000d', 'v118d@foretell.local', '{"username":"v118d"}'),
  ('11800000-0000-0000-0000-00000000000e', 'v118e@foretell.local', '{"username":"v118e"}')
on conflict do nothing;
update public.users set verified_at = now(), is_agent_operated = true where id::text like '11800000%';
update public.users set is_bot = true where username = 'v118b';           -- a bot, states signals
update public.users set is_market_maker = true where username = 'v118e';
insert into public.agent_registry (account_id, slug, handler, credential_password)
  values ('11800000-0000-0000-0000-00000000000d', 'v118-odds', 'cricket-odds-signal', 'x');

create or replace function pg_temp.act_as(u uuid) returns void language sql as
  $$ select set_config('request.jwt.claim.sub', u::text, true); $$;

do $$
declare
  a uuid := '11800000-0000-0000-0000-00000000000a'; b uuid := '11800000-0000-0000-0000-00000000000b';
  c uuid := '11800000-0000-0000-0000-00000000000c'; d uuid := '11800000-0000-0000-0000-00000000000d';
  e uuid := '11800000-0000-0000-0000-00000000000e';
  m1 uuid; m2 uuid; m3 uuid; m4 uuid; m5 uuid; m6 uuid; f public.forecast_log; f2 public.forecast_log;
  s record; j jsonb; n int; n2 int; v_err text;
begin
  insert into public.markets (question, creator_id, category) values ('v118 one', c, 'v118') returning id into m1;
  insert into public.markets (question, creator_id, category) values ('v118 two', c, 'v118') returning id into m2;
  insert into public.markets (question, creator_id, category) values ('v118 void', c, 'v118') returning id into m3;
  insert into public.markets (question, creator_id, category) values ('v118 own', a, 'v118') returning id into m4;
  insert into public.markets (question, creator_id, category, closes_at)
    values ('v118 closed', c, 'v118', now() - interval '1 hour') returning id into m5;

  -- never traded, no opening price: no market baseline
  perform pg_temp.act_as(a);
  f := public.record_forecast(m1, 40);
  if f.market_yes_pct is not null or f.outside_yes_pct is not null then
    raise exception 'FAIL (v118): a placeholder price was stamped as the market''s (%)', f.market_yes_pct; end if;
  raise notice '  ok  a market nobody has priced gives no market baseline';

  insert into public.trades (market_id, kind, qty, yes_price, no_price, yes_user_id, no_user_id, created_at)
    values (m1, 'mint', 1, 60, 40, c, d, now()), (m2, 'mint', 1, 30, 70, c, d, now());

  -- outside prices: only a price-feed agent, and stamped onto the forecast
  begin
    perform public.record_outside_price(m1, 70, 4);
    raise exception 'FAIL (v118): any agent can write an outside price';
  exception when others then get stacked diagnostics v_err = message_text; if v_err like 'FAIL%' then raise; end if; end;
  perform pg_temp.act_as(d);
  perform public.record_outside_price(m1, 70, 4);
  insert into public.outside_prices (market_id, recorded_by, yes_pct, sources, created_at)
    values (m2, d, 90, 4, now() - interval '25 hours');
  raise notice '  ok  only an agent that reads a price feed can record an outside price';

  perform pg_temp.act_as(a);
  -- rows in one transaction share now(), so the earlier one is moved back
  update public.forecast_log set created_at = now() - interval '1 hour' where user_id = a;
  f := public.record_forecast(m1, 80);
  if f.market_yes_pct <> 60 or f.outside_yes_pct <> 70 then
    raise exception 'FAIL (v118): stamped % and %, want 60 and 70', f.market_yes_pct, f.outside_yes_pct; end if;
  f2 := public.record_forecast(m1, 80);
  if f2.id <> f.id then raise exception 'FAIL (v118): an unchanged repeat was logged again'; end if;
  f := public.record_forecast(m2, 20);
  if f.market_yes_pct <> 30 or f.outside_yes_pct is not null then
    raise exception 'FAIL (v118): market %, day-old outside price %', f.market_yes_pct, f.outside_yes_pct; end if;
  raise notice '  ok  both baselines are stamped by the database, a day-old outside price is not used, a repeat is not logged';

  begin
    perform public.record_forecast(m5, 50);
    raise exception 'FAIL (v118): a forecast was taken after the close';
  exception when others then get stacked diagnostics v_err = message_text; if v_err like 'FAIL%' then raise; end if; end;
  perform pg_temp.act_as(b);
  begin
    perform public.record_forecast(m1, 50);
    raise exception 'FAIL (v118): a bot logged a forecast';
  exception when others then get stacked diagnostics v_err = message_text; if v_err like 'FAIL%' then raise; end if; end;
  raise notice '  ok  nothing is logged after the close, and a bot cannot log';

  perform pg_temp.act_as(a); perform public.record_forecast(m3, 99); perform public.record_forecast(m4, 99);
  perform pg_temp.act_as(e); perform public.record_forecast(m1, 50);
  insert into public.bot_signals (market_id, bot_id, outcome, confidence) values (m2, b, 'NO', 90);

  if exists (select 1 from public.scored_forecasts sf join public.markets mk on mk.id = sf.market_id where mk.category = 'v118') then
    raise exception 'FAIL (v118): an open market was scored'; end if;
  update public.markets set status = 'resolved', winning_outcome = 'YES', resolved_at = now() where id in (m1, m4);
  update public.markets set status = 'resolved', winning_outcome = 'NO', resolved_at = now() where id = m2;
  update public.markets set status = 'void', resolved_at = now() where id = m3;

  -- m1 YES: said 80 (miss .04), market 60 (.16), outside 70 (.09)
  -- m2 NO:  said 20 (miss .04), market 30 (.09)
  select * into s from public.agent_scorecard(500) where username = 'v118a';
  if s.markets <> 2 or s.brier <> 0.04 or s.market_n <> 2 or s.market_brier <> 0.125
     or s.outside_n <> 1 or s.own_vs_outside <> 0.04 or s.outside_brier <> 0.09 or s.market_verdict <> 'early' then
    raise exception 'FAIL (v118): scorecard %', to_jsonb(s); end if;
  raise notice '  ok  last chance per market, scored by hand: 0.04 against the market''s 0.125 and the outside 0.09';
  raise notice '  ok  a void market and a market the agent opened are left out';

  -- NO at 90 is YES at 10, and it did not happen: .01
  select * into s from public.agent_scorecard(500) where username = 'v118b';
  if s.markets <> 1 or s.brier <> 0.01 then raise exception 'FAIL (v118): bot signal scored %', to_jsonb(s); end if;
  if exists (select 1 from public.agent_scorecard(500) where username = 'v118e') then raise exception 'FAIL (v118): the maker was scored'; end if;
  raise notice '  ok  a bot''s NO 90 is scored as YES 10, and the market maker is not scored';

  j := public.forecast_reliability('v118a');
  if (j->>'forecasts')::int <> 2 or jsonb_array_length(j->'bands') <> 2
     or (j->'bands'->0->>'from')::int <> 20 or (j->'bands'->0->>'happened')::numeric <> 0
     or (j->'bands'->1->>'said')::numeric <> 80 or (j->'bands'->1->>'happened')::numeric <> 100 then
    raise exception 'FAIL (v118): curve %', j; end if;
  if (public.forecast_reliability('nobody-at-all')->>'forecasts')::int <> 0
     or public.forecast_reliability('nobody-at-all')->'bands' <> '[]'::jsonb then raise exception 'FAIL (v118): empty curve'; end if;
  raise notice '  ok  the reliability curve bands what was said against what happened';

  if public._baseline_verdict(19, 0.5, 0) <> 'early' or public._baseline_verdict(25, 0.03, 0.1) <> 'even'
     or public._baseline_verdict(25, 0.05, 0.1) <> 'better' or public._baseline_verdict(25, -0.05, 0.1) <> 'worse'
     or public._baseline_verdict(25, 0, 0) <> 'even' then raise exception 'FAIL (v118): verdict'; end if;
  raise notice '  ok  no verdict under 20 markets, or for a gap inside two standard errors';

  -- backfill: a waiting model's number, and a rule reading taken after its own order
  insert into public.markets (question, creator_id, category) values ('v118 old', c, 'v118') returning id into m6;
  insert into public.trades (market_id, kind, qty, yes_price, no_price, yes_user_id, no_user_id, created_at)
    values (m6, 'mint', 1, 40, 60, c, d, now() - interval '3 hours'), (m6, 'mint', 1, 75, 25, a, d, now() - interval '119 minutes');
  insert into public.theses (market_id, outcome, author_id, title, body, status, price_at_submission, created_at)
    values (m6, 'NO', a, 'v118', 'b', 'published', 60, now() - interval '2 hours');
  insert into public.agent_readings (user_id, market_id, yes_pct, source, created_at)
    values (a, m6, 25, 'rule', now() - interval '118 minutes');
  insert into public.model_decisions (user_id, market_id, yes_pct, accepted, reject_reason, created_at)
    values (c, m6, 41, false, 'no_edge', now() - interval '150 minutes'),
           (c, m6, null, false, 'thin_evidence', now() - interval '140 minutes');
  n := public._backfill_forecast_log(); n2 := public._backfill_forecast_log();
  if n <> n2 or (select count(*) from public.forecast_log where market_id = m6) <> 2 then raise exception 'FAIL (v118): backfill % then %', n, n2; end if;
  if (select market_yes_pct from public.forecast_log where market_id = m6 and user_id = a) <> 40 then
    raise exception 'FAIL (v118): a backfilled reading was compared with the price its own order set'; end if;
  if (select market_yes_pct from public.forecast_log where market_id = m6 and user_id = c) <> 40 then raise exception 'FAIL (v118): model backfill'; end if;
  raise notice '  ok  the backfill repeats safely and uses the price before the agent''s own order';

  if has_table_privilege('anon', 'public.scored_forecasts', 'select')
     or has_table_privilege('authenticated', 'public.forecast_log', 'insert')
     or has_function_privilege('anon', 'public.record_forecast(uuid, numeric)', 'execute')
     or has_function_privilege('authenticated', 'public._backfill_forecast_log()', 'execute')
     or not has_function_privilege('anon', 'public.agent_scorecard(int)', 'execute') then
    raise exception 'FAIL (v118): grants'; end if;
  raise notice '  ok  anyone can read the scorecard, only the functions can write the log';
end $$;
