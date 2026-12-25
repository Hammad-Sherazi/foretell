-- schema_v106..v109, in one transaction that leaves nothing behind.
begin;
do $$
declare
  a uuid := gen_random_uuid(); b uuid := gen_random_uuid(); mk uuid := gen_random_uuid();
  h uuid := gen_random_uuid();
  v_m uuid; v_quiet uuid; v_b jsonb; v_row jsonb; v_n int; v_s uuid; v_op uuid; v_house uuid;
  r jsonb; v_before int; i int; t uuid; x numeric; y numeric;
begin
  insert into auth.users (id, email, raw_user_meta_data) values
    (a, 'v106a@t', '{"username":"v106_a"}'), (b, 'v106b@t', '{"username":"v106_b"}'),
    (mk, 'v106m@t', '{"username":"v106_maker"}'), (h, 'v106h@t', '{"username":"v106_house"}');
  update public.users set balance = 10000000 where id in (a, b, mk, h);

  -- ---- v106 ----------------------------------------------------------
  insert into public.markets (question, creator_id, yes_price, no_price, category)
    values ('v106 busy', a, 64, 36, 'livetest') returning id into v_m;
  insert into public.markets (question, creator_id, category)
    values ('v106 quiet', a, 'livetest') returning id into v_quiet;

  -- 2,500 trades: more than the 2,000 the browser fetched, and more than
  -- the 1,000 rows an API response is usually cut to.
  insert into public.trades (market_id, kind, outcome, price, qty, buy_user_id, sell_user_id, created_at)
    select v_m, 'resale', 'YES', 40, 2, a, b, now() - interval '3 days' + (g || ' seconds')::interval
      from generate_series(1, 2499) g;
  insert into public.trades (market_id, kind, outcome, price, qty, buy_user_id, sell_user_id, created_at)
    values (v_m, 'resale', 'NO', 36, 5, a, b, now() - interval '1 minute');

  v_b := public.market_board(200, v_m);
  v_row := v_b -> 'markets' -> 0;
  if (v_row ->> 'volume')::int <> 5003 then
    raise exception 'volume is % for 5003 shares -- the board is losing trades again', v_row ->> 'volume';
  end if;
  raise notice '  ok  volume counts every trade, past any response limit';

  -- A NO sale at 36 puts YES at 64, not 36.
  if (v_row -> 'spark' -> -1)::int <> 64 then
    raise exception 'the newest point is % -- a NO trade at 36 means YES 64', v_row -> 'spark' -> -1;
  end if;
  if (v_row ->> 'yes_24h_ago')::int <> 40 then
    raise exception 'the price 24h ago reads %, expected 40', v_row ->> 'yes_24h_ago';
  end if;
  if jsonb_array_length(v_row -> 'spark') not between 20 and 41 then
    raise exception 'the line has % points', jsonb_array_length(v_row -> 'spark');
  end if;
  raise notice '  ok  the price line ends on the newest price, on the YES side';

  v_row := public.market_board(200, v_quiet) -> 'markets' -> 0;
  if (v_row ->> 'volume')::int <> 0 or v_row ->> 'yes_24h_ago' is not null then
    raise exception 'an untraded market reports a change it cannot have';
  end if;
  raise notice '  ok  an untraded market has no 24h change, rather than a change of zero';

  -- More open markets than one API response usually holds, or the check
  -- below could not see a cap.
  insert into public.markets (question, creator_id, category)
    select 'v106 fill ' || g, a, 'livetest' from generate_series(1, 1100) g;
  v_b := public.market_board(0);
  if exists (select 1 from jsonb_array_elements(v_b -> 'markets') e where e ->> 'status' = 'resolved') then
    raise exception 'a settled limit of 0 returned settled markets';
  end if;
  select count(*) into v_n from public.markets where status <> 'resolved';
  if jsonb_array_length(v_b -> 'markets') <> v_n then
    raise exception '% of % unsettled markets returned -- none may ever be dropped',
      jsonb_array_length(v_b -> 'markets'), v_n;
  end if;
  raise notice '  ok  every unsettled market is always on the board';

  if not has_function_privilege('anon', 'public.market_board(int, uuid)', 'execute') then
    raise exception 'a visitor cannot read the board';
  end if;

  -- ---- v107 ----------------------------------------------------------
  insert into public.operators (name, name_key) values ('v107 team', 'v107 team') returning id into v_op;
  update public.users set is_market_maker = true where id = mk;
  update public.users set operator_id = v_op where id in (a, mk);
  update public.users set is_agent_operated = true where id in (a, mk);

  for i in 1..6 loop
    insert into public.markets (question, creator_id, category)
      values ('v107 ' || i, b, 'v107cat') returning id into t;
    -- the judge is good, the maker is poor
    insert into public.forecast_scores (market_id, user_id, outcome, stated_probability,
        consensus_at_forecast, winning_outcome, shares, trade_count, brier_component, skill_component, timing_weight, composite,
        first_forecast_at, last_forecast_at)
      select t, u, 'YES', p, 50, 'YES', 5, 1, s.brier_component, s.skill_component, s.timing_weight, s.composite, now(), now()
        from (values (a, 90::numeric), (mk, 20::numeric)) w(u, p),
             lateral public.score_forecast(p, 50, true) s;
    insert into public.resolution_snapshots (market_id, user_id, outcome, shares, implied_price, winning_outcome)
      values (t, a, 'YES', 5, 90, 'YES'), (t, mk, 'YES', 5, 99, 'YES');
  end loop;

  if exists (select 1 from public.brier_scores(1000) where id = mk) then
    raise exception 'the market maker is on the Accuracy board';
  end if;
  if exists (select 1 from public.brier_scores_by_category('v107cat', 100) where id = mk) then
    raise exception 'the market maker can hold a category badge';
  end if;
  if not exists (select 1 from public.brier_scores_by_category('v107cat', 100) where id = a) then
    raise exception 'the filter removed a real forecaster';
  end if;
  raise notice '  ok  the market maker is off the Accuracy board and out of the badges';

  insert into public.seasons (name, starts_at, ends_at, rules_text)
    values ('v107 season', now() - interval '1 day', now() + interval '1 day', 'r') returning id into v_s;
  select avg_composite into x from public.season_leaderboard(v_s, 1000) where operator_id = v_op;
  select round(avg(composite), 4) into y from public.forecast_scores where user_id = a;
  if x is distinct from y then
    raise exception 'the team scores % and its only forecaster scores % -- the maker is moving it', x, y;
  end if;
  raise notice '  ok  a season scores a team on its forecasters, not its market maker';

  if exists (select 1 from public.benchmark_candidates(20) where username = 'v106_maker') then
    raise exception 'the market maker is offered for comparison';
  end if;
  if position('is_market_maker' in pg_get_functiondef('public.crown_season_champion(uuid)'::regprocedure)) = 0 then
    raise exception 'the trophy would be picked by a different rule than the board';
  end if;
  raise notice '  ok  the trophy and the comparison table follow the same rule';

  -- ---- v108 ----------------------------------------------------------
  select count(*) into v_n from public.signal_handler_categories();
  if v_n < 13 then raise exception 'the map holds % rows, expected at least 13', v_n; end if;
  raise notice '  ok  both new lanes are mapped and none was lost';

  -- ---- v109 ----------------------------------------------------------
  r := public.season_readiness();
  v_before := (r ->> 'teams_ready')::int;
  if not exists (select 1 from jsonb_array_elements(r -> 'teams') e
                  where e ->> 'name' = 'v107 team' and (e ->> 'forecasts')::int = 6) then
    raise exception 'an outside team with six forecasts is not counted as six: %', r;
  end if;
  update public.operators set is_house = true where id = v_op;
  if (public.season_readiness() ->> 'teams_ready')::int <> v_before - 1 then
    raise exception 'our own team still counts as outside competition';
  end if;
  raise notice '  ok  our own agents never count as competition';

  if exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
              where n.nspname = 'public' and p.prosrc ~* 'is_house\s*=\s*(true|p_)') then
    raise exception 'a function can mark a team as ours or not';
  end if;
  if (select provolatile from pg_proc where oid = 'public.season_readiness()'::regprocedure) <> 's' then
    raise exception 'season_readiness must be read-only';
  end if;
  raise notice '  ok  readiness only reads, and nothing in the app can change who is ours';
end $$;
rollback;
