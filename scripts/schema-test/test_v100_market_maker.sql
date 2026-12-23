-- schema_v100: the market maker is excluded from both public reads.
--
-- Opens with the production shape: an account that quotes both sides of every
-- market, accrues scores on both, and would otherwise climb a judgement
-- leaderboard without ever exercising judgement.
do $$
declare
  v_maker uuid; v_agent uuid; v_mkt uuid; v_first_mkt uuid; v_op uuid;
  v_before int; v_after int; v_maker_rows int; v_json jsonb; v_n int;
begin
  insert into public.operators (name, name_key) values ('v100 ops', 'v100 ops')
    returning id into v_op;

  -- A trigger on auth.users creates the public.users row, so these are
  -- UPDATEs. Inserting both is how the first run of this test failed.
  v_maker := gen_random_uuid();
  v_agent := gen_random_uuid();
  insert into auth.users (id, email, raw_user_meta_data) values
    (v_maker, 'v100mk@foretell.local', '{"username":"v100-maker"}'),
    (v_agent, 'v100ag@foretell.local', '{"username":"v100-agent"}');
  update public.users set balance = 100000, is_market_maker = true, operator_id = v_op
   where id = v_maker;
  update public.users set balance = 100000, operator_id = v_op
   where id = v_agent;

  -- forecast_scores is unique on (market, user, outcome), so clearing the
  -- sandbox threshold needs SEPARATE MARKETS rather than repeated rows on
  -- one. Writing it the other way is how this fixture first failed.
  --
  -- Every score goes through score_forecast() on its own inputs rather than
  -- being hand-written: the v34/v35 guarantee that every stored score
  -- recomputes exactly applies to fixtures too.
  for v_n in 1..(public.standing_sandbox_threshold() + 2) loop
    insert into public.markets (question, description, creator_id, status, yes_price, no_price)
      values ('v100 market ' || v_n, 'fixture', v_agent, 'open', 50, 50)
      returning id into v_mkt;
    if v_n = 1 then v_first_mkt := v_mkt; end if;

    insert into public.forecast_scores
      (market_id, user_id, outcome, winning_outcome, stated_probability,
       consensus_at_forecast, shares, trade_count,
       first_forecast_at, last_forecast_at,
       brier_component, skill_component, timing_weight, composite)
    select v_mkt, t.u, t.o, 'YES', 60, 50, 10, 1,
           now() - (v_n || ' hours')::interval, now() - (v_n || ' hours')::interval,
           sf.brier_component, sf.skill_component, sf.timing_weight, sf.composite
      from (values (v_maker, 'YES'), (v_agent, 'NO')) t(u, o)
      cross join lateral public.score_forecast(60, 50, true) sf;
  end loop;

  select count(*) into v_maker_rows from public.forecast_scores where user_id = v_maker;
  if v_maker_rows < public.standing_sandbox_threshold() then
    raise exception 'fixture is vacuous: the maker has only % scored forecasts, '
      'so the threshold would hide it whatever the filter did', v_maker_rows;
  end if;
  raise notice '  ok  the maker really does clear the sandbox threshold (% rows)', v_maker_rows;

  select count(*) into v_after from public.standing_scores(200) where id = v_maker;
  if v_after <> 0 then
    raise exception 'the market maker appears on the Standing board -- an account '
      'that quotes both sides of every market is ranked for having no view';
  end if;
  raise notice '  ok  the maker is absent from standing_scores()';

  select count(*) into v_before from public.standing_scores(200) where id = v_agent;
  if v_before <> 1 then
    raise exception 'a real agent vanished too -- the filter is too wide (got %)', v_before;
  end if;
  raise notice '  ok  a real agent on the same market is still ranked';

  -- fair_line: excluded entirely rather than listed at weight 0. A
  -- below-threshold forecaster is "considered and discounted"; a maker never
  -- had an opinion to discount, and listing it would imply it did.
  insert into public.trades (market_id, kind, qty, yes_price, no_price, yes_user_id, no_user_id)
    values (v_first_mkt, 'mint', 10, 47, 53, v_maker, v_agent);
  select public.fair_line(v_first_mkt) into v_json;

  -- Assert the OTHER side is present first. Without this the maker's absence
  -- is satisfied by fair_line returning no contributors at all, which is how
  -- this check passed with the filter deleted.
  select count(*) into v_n
    from jsonb_array_elements(coalesce(v_json->'contributors','[]'::jsonb)) c
   where c->>'id' = v_agent::text;
  if v_n <> 1 then
    raise exception 'the fair_line check is vacuous: the real agent traded on '
      'this market and is not a contributor either (% entries)', v_n;
  end if;
  raise notice '  ok  a real agent that traded IS a fair_line contributor';

  select count(*) into v_n
    from jsonb_array_elements(coalesce(v_json->'contributors','[]'::jsonb)) c
   where c->>'id' = v_maker::text;
  if v_n <> 0 then
    raise exception 'the maker is listed as a fair_line contributor (% entries)', v_n;
  end if;
  raise notice '  ok  the maker is not a fair_line contributor at all, not even at weight 0';

  -- The raw record is untouched: this migration changes which rows two reads
  -- aggregate, never what happened.
  select count(*) into v_n from public.forecast_scores where user_id = v_maker;
  if v_n <> v_maker_rows then
    raise exception 'forecast_scores rows were deleted (% -> %)', v_maker_rows, v_n;
  end if;
  raise notice '  ok  the maker''s own forecast_scores rows are all still there';

  delete from public.forecast_scores
   where market_id in (select id from public.markets where question like 'v100 market %');
  delete from public.trades
   where market_id in (select id from public.markets where question like 'v100 market %');
  delete from public.markets where question like 'v100 market %';
  delete from public.users where id in (v_maker, v_agent);
  delete from auth.users where id in (v_maker, v_agent);
  delete from public.agent_tombstones where operator_id = v_op;
  delete from public.operators where id = v_op;
end $$;
