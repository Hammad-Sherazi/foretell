-- schema_v102: what each source is actually producing.
do $$
declare
  v_u uuid; v_a uuid; v_m1 uuid; v_m2 uuid; v_m3 uuid; v_n int; v_s numeric; v_t text;
begin
  v_u := gen_random_uuid(); v_a := gen_random_uuid();
  insert into auth.users (id, email, raw_user_meta_data) values
    (v_u, 'v102a@foretell.local', '{"username":"v102a"}'),
    (v_a, 'v102b@foretell.local', '{"username":"v102b"}');

  -- Two markets from one source, one traded; one market from another
  -- source, untraded; one with no template at all.
  insert into public.markets (question, description, creator_id, status, yes_price, no_price)
    values ('v102 traded', 'f', v_u, 'open', 50, 50) returning id into v_m1;
  insert into public.markets (question, description, creator_id, status, yes_price, no_price)
    values ('v102 untraded', 'f', v_u, 'open', 50, 50) returning id into v_m2;
  insert into public.markets (question, description, creator_id, status, yes_price, no_price)
    values ('v102 no template', 'f', v_u, 'open', 50, 50) returning id into v_m3;

  insert into public.templated_markets (market_id, template, params, resolves_at)
    values (v_m1, 'v102_alpha', '{}'::jsonb, now() + interval '1 day'),
           (v_m2, 'v102_alpha', '{}'::jsonb, now() + interval '1 day');

  -- Two trades on ONE market: the count must be of markets, not trades.
  insert into public.trades (market_id, kind, qty, yes_price, no_price, yes_user_id, no_user_id)
    values (v_m1, 'mint', 5, 50, 50, v_u, v_a),
           (v_m1, 'mint', 5, 51, 49, v_u, v_a);

  select markets_created, markets_traded, traded_share
    into v_n, v_s, v_s
    from public.source_coverage(30) where source = 'v102_alpha';
  select markets_created into v_n from public.source_coverage(30) where source = 'v102_alpha';
  if v_n <> 2 then raise exception 'expected 2 markets from v102_alpha, got %', v_n; end if;
  raise notice '  ok  markets are counted per source';

  select markets_traded into v_n from public.source_coverage(30) where source = 'v102_alpha';
  if v_n <> 1 then
    raise exception 'two trades on ONE market counted as % traded markets -- the metric '
      'counts trades rather than markets', v_n;
  end if;
  raise notice '  ok  two trades on one market count as one traded market';

  select traded_share into v_s from public.source_coverage(30) where source = 'v102_alpha';
  if v_s is null or abs(v_s - 0.5) > 0.0001 then
    raise exception 'traded_share is %, expected 0.5 -- the share nobody traded is the '
      'number that matters and it is wrong', v_s;
  end if;
  raise notice '  ok  traded_share is markets traded over markets created (0.5000)';

  -- A market with no template is part of the board and must be reported.
  select count(*) into v_n from public.source_coverage(30) where source = 'untemplated';
  if v_n < 1 then
    raise exception 'untemplated markets are omitted -- a coverage report that silently '
      'drops part of the board reads as complete when it is not';
  end if;
  raise notice '  ok  untemplated markets are their own row, not dropped';

  -- The window really filters.
  update public.markets set created_at = now() - interval '90 days' where id = v_m2;
  select markets_created into v_n from public.source_coverage(30) where source = 'v102_alpha';
  if v_n <> 1 then raise exception 'the day window does not filter (got %)', v_n; end if;
  raise notice '  ok  the lookback window filters by creation date';
  update public.markets set created_at = now() where id = v_m2;

  -- The quietest source is the one producing markets nobody trades.
  select quietest_source into v_t from public.source_coverage_totals(30);
  if v_t is null then
    raise exception 'no quietest source named while a source has untraded markets';
  end if;
  raise notice '  ok  the totals name a quietest source (%)', v_t;

  -- Display only. A test that this never becomes an input to a rank.
  select count(*) into v_n from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname in ('source_coverage','source_coverage_totals')
     and p.prosrc ~* '(score_forecast|standing_scores|brier_scores|leaderboard|fair_line|skill_score)';
  if v_n <> 0 then
    raise exception 'source coverage reaches into a scoring function -- it is a display '
      'number and must never become an input to a rank';
  end if;
  raise notice '  ok  neither read touches any scoring function';

  select count(*) into v_n from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname in ('source_coverage','source_coverage_totals')
     and p.provolatile = 's';
  if v_n <> 2 then raise exception 'both reads must be STABLE, so Postgres refuses them a write'; end if;
  raise notice '  ok  both reads are STABLE';

  delete from public.trades where market_id = v_m1;
  delete from public.templated_markets where market_id in (v_m1, v_m2);
  delete from public.markets where id in (v_m1, v_m2, v_m3);
  delete from public.users where id in (v_u, v_a);
  delete from auth.users where id in (v_u, v_a);
end $$;
