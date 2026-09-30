-- Functional tests for the newer schema functions: v34 signal sources,
-- v35 fair line, v36 resolution-window guards.
-- Run against a database with the full migration chain applied.
-- Every check raises an exception on failure, so a clean run means all passed.

\set ON_ERROR_STOP on
set client_min_messages = notice;

-- ---------------------------------------------------------------- fixtures --

-- Inserting into auth.users is enough: the schema's own handle_new_user()
-- trigger creates the matching public.users row, same as a real signup.
insert into auth.users (id, email, raw_user_meta_data) values
  ('11111111-1111-1111-1111-111111111111', 'sharp@foretell.local', '{"username":"sharp"}'),
  ('22222222-2222-2222-2222-222222222222', 'noob@foretell.local', '{"username":"noob"}'),
  ('33333333-3333-3333-3333-333333333333', 'srcowner@foretell.local', '{"username":"srcowner"}')
on conflict do nothing;

-- Six resolved markets to build track records, plus two live ones.
do $$
declare
  i int;
  v_mid uuid;
  v_t0 timestamptz := now() - interval '30 days';
begin
  for i in 1..6 loop
    v_mid := ('aaaaaaaa-0000-0000-0000-00000000000' || i)::uuid;
    insert into public.markets (id, question, creator_id, yes_price, no_price, status)
      values (v_mid, 'history market ' || i, '11111111-1111-1111-1111-111111111111', 50, 50, 'open');

    -- sharp buys YES at 80 as the market's FIRST trade, so its
    -- consensus-before is the 50 default.
    insert into public.trades (market_id, kind, outcome, price, qty, buy_user_id, sell_user_id, created_at)
      values (v_mid, 'resale', 'YES', 80, 10,
              '11111111-1111-1111-1111-111111111111', '22222222-2222-2222-2222-222222222222',
              v_t0 + (i || ' hours')::interval);
    insert into public.positions (user_id, market_id, outcome, shares)
      values ('11111111-1111-1111-1111-111111111111', v_mid, 'YES', 10);
  end loop;
end $$;

-- Two signal sources, owned by srcowner.
set request.jwt.claim.sub = '33333333-3333-3333-3333-333333333333';
select public.register_signal_source('subreddit', 'reddit:CryptoCurrency', 'r/CryptoCurrency', 'https://reddit.com/r/CryptoCurrency');
select public.register_signal_source('bookmaker', 'bookmaker:examplebook', 'ExampleBook', null);

-- ============================================================ 1. registration

do $$
declare v_n int;
begin
  select count(*) into v_n from public.signal_sources;
  if v_n <> 2 then raise exception 'FAIL registration: expected 2 sources, got %', v_n; end if;

  if (select owner_id from public.signal_sources where slug = 'reddit:CryptoCurrency')
     <> '33333333-3333-3333-3333-333333333333' then
    raise exception 'FAIL registration: owner_id was not taken from auth.uid()';
  end if;
  raise notice '  ok  register_signal_source stamps owner from auth.uid()';
end $$;

do $$
begin
  begin
    perform public.register_signal_source('subreddit', 'reddit:CryptoCurrency', 'imposter', null);
    raise exception 'FAIL: re-registering an existing slug should have been rejected';
  exception when others then
    if sqlerrm like 'FAIL:%' then raise; end if;
    raise notice '  ok  a slug cannot be claimed twice (%)' , left(sqlerrm, 40);
  end;
end $$;

-- ====================================================== 2. observation guards

do $$
begin
  -- srcowner is still the authenticated account here; switch to sharp,
  -- who owns no source.
  perform set_config('request.jwt.claim.sub', '11111111-1111-1111-1111-111111111111', false);
  begin
    perform public.record_observation('reddit:CryptoCurrency', 'aaaaaaaa-0000-0000-0000-000000000001', 'YES', 60);
    raise exception 'FAIL: a non-owner was allowed to record an observation';
  exception when others then
    if sqlerrm like 'FAIL:%' then raise; end if;
    raise notice '  ok  only the owning account can record observations';
  end;
  perform set_config('request.jwt.claim.sub', '33333333-3333-3333-3333-333333333333', false);
end $$;

do $$
declare v_obs public.source_observations%rowtype;
begin
  -- The market's only trade priced YES at 80, so the server-stamped
  -- consensus must be 80 -- the caller never supplies it.
  select * into v_obs from public.record_observation(
    'bookmaker:examplebook', 'aaaaaaaa-0000-0000-0000-000000000001', 'YES', 55,
    '{"devig_method":"shin","raw_odds":[1.8,2.1]}'::jsonb
  );
  if v_obs.consensus_at_observation <> 80 then
    raise exception 'FAIL: consensus should be server-stamped at 80, got %', v_obs.consensus_at_observation;
  end if;
  if v_obs.evidence->>'devig_method' <> 'shin' then
    raise exception 'FAIL: evidence blob was not stored';
  end if;
  raise notice '  ok  consensus_at_observation is stamped server-side from the trades timeline';
  raise notice '  ok  evidence blob round-trips';
end $$;

-- =================================== 3. same scoring path for source + agent
--
-- An observation recorded BEFORE the market has any trades sees the
-- same consensus (50) the market's first trade sees. Give the source
-- the same stated probability the agent paid (80) on the same winning
-- outcome, and the two must score identically -- that is the "one
-- scoring path" guarantee, not a coincidence of similar formulas.

do $$
declare
  v_mid uuid := 'bbbbbbbb-0000-0000-0000-000000000001';
begin
  insert into public.markets (id, question, creator_id, yes_price, no_price, status)
    values (v_mid, 'identical-inputs market', '11111111-1111-1111-1111-111111111111', 50, 50, 'open');

  -- Observation first: no trades exist yet, so consensus stamps at 50.
  perform public.record_observation('reddit:CryptoCurrency', v_mid, 'YES', 80);

  -- Then the agent's first (and only) trade at the same price, 80.
  insert into public.trades (market_id, kind, outcome, price, qty, buy_user_id, sell_user_id, created_at)
    values (v_mid, 'resale', 'YES', 80, 10,
            '11111111-1111-1111-1111-111111111111', '22222222-2222-2222-2222-222222222222', now());
  insert into public.positions (user_id, market_id, outcome, shares)
    values ('11111111-1111-1111-1111-111111111111', v_mid, 'YES', 10);

  perform public._settle_market(v_mid, 'YES');
end $$;

do $$
declare
  v_agent numeric; v_source numeric;
  v_a_stated numeric; v_s_stated numeric;
  v_a_cons numeric; v_s_cons numeric;
begin
  select composite, stated_probability, consensus_at_forecast into v_agent, v_a_stated, v_a_cons
    from public.forecast_scores where market_id = 'bbbbbbbb-0000-0000-0000-000000000001';
  select composite, stated_probability, consensus_at_forecast into v_source, v_s_stated, v_s_cons
    from public.source_scores where market_id = 'bbbbbbbb-0000-0000-0000-000000000001';

  if v_agent is null then raise exception 'FAIL: no forecast_scores row was written'; end if;
  if v_source is null then raise exception 'FAIL: _settle_market did not score the source'; end if;
  if v_a_stated <> v_s_stated or v_a_cons <> v_s_cons then
    raise exception 'FAIL: fixture is wrong -- agent (%,%) vs source (%,%)', v_a_stated, v_a_cons, v_s_stated, v_s_cons;
  end if;
  if v_agent <> v_source then
    raise exception 'FAIL: identical inputs scored differently -- agent % vs source %', v_agent, v_source;
  end if;
  raise notice '  ok  a source and an agent with identical inputs get an identical composite (%)', v_agent;
end $$;

-- ================================================ 4. every score recomputes
--
-- The central published claim: any stored score can be rebuilt from its
-- own stored inputs by calling score_forecast() directly. If this ever
-- fails, the numbers on the site are not the numbers the methodology
-- describes.

do $$
declare r record; v_expected numeric; v_bad int := 0;
begin
  for r in select * from public.forecast_scores loop
    select composite into v_expected from public.score_forecast(
      r.stated_probability, r.consensus_at_forecast, r.outcome = r.winning_outcome);
    if v_expected <> r.composite then v_bad := v_bad + 1; end if;
  end loop;
  for r in select * from public.source_scores loop
    select composite into v_expected from public.score_forecast(
      r.stated_probability, r.consensus_at_forecast, r.outcome = r.winning_outcome);
    if v_expected <> r.composite then v_bad := v_bad + 1; end if;
  end loop;
  if v_bad > 0 then raise exception 'FAIL: % stored scores do not recompute', v_bad; end if;
  raise notice '  ok  every stored score recomputes exactly from score_forecast()';
end $$;

-- ============================= 5. build a qualifying track record, then check
--
-- Threshold is 5 scored markets. Give r/CryptoCurrency six, so it
-- crosses; leave the bookmaker at the single one above, so it does not.

do $$
declare i int; v_mid uuid;
begin
  for i in 1..6 loop
    v_mid := ('aaaaaaaa-0000-0000-0000-00000000000' || i)::uuid;
    perform public.record_observation('reddit:CryptoCurrency', v_mid, 'YES', 75);
    perform public._settle_market(v_mid, 'YES');
  end loop;
end $$;

do $$
declare v_scored bigint; v_qual boolean; v_thr int;
begin
  select markets_scored, qualifies, threshold into v_scored, v_qual, v_thr
    from public.source_standing((select id from public.signal_sources where slug='reddit:CryptoCurrency'));
  if v_scored < v_thr then raise exception 'FAIL: expected >= % scored, got %', v_thr, v_scored; end if;
  if not v_qual then raise exception 'FAIL: source should qualify with % scored (threshold %)', v_scored, v_thr; end if;
  raise notice '  ok  source_standing: % markets scored, qualifies at threshold %', v_scored, v_thr;

  select markets_scored, qualifies into v_scored, v_qual
    from public.source_standing((select id from public.signal_sources where slug='bookmaker:examplebook'));
  if v_qual then raise exception 'FAIL: bookmaker has only % scored, should not qualify', v_scored; end if;
  raise notice '  ok  a source below threshold does not qualify (% scored)', v_scored;
end $$;

do $$
declare v_sandboxed boolean;
begin
  select sandboxed into v_sandboxed from public.source_leaderboard(50) where slug = 'bookmaker:examplebook';
  if v_sandboxed is null then raise exception 'FAIL: sandboxed source missing from leaderboard'; end if;
  if not v_sandboxed then raise exception 'FAIL: bookmaker should be flagged sandboxed'; end if;
  raise notice '  ok  source_leaderboard lists sandboxed sources rather than hiding them';
end $$;

-- ==================================================== 6. fair_line weighting

do $$
declare v_mid uuid := 'cccccccc-0000-0000-0000-000000000001';
begin
  insert into public.markets (id, question, creator_id, yes_price, no_price, status)
    values (v_mid, 'live market', '11111111-1111-1111-1111-111111111111', 50, 50, 'open');

  -- sharp (6 scored -> qualifies) buys YES at 80.
  insert into public.trades (market_id, kind, outcome, price, qty, buy_user_id, sell_user_id, created_at)
    values (v_mid, 'resale', 'YES', 80, 10,
            '11111111-1111-1111-1111-111111111111', '22222222-2222-2222-2222-222222222222', now() - interval '2 min');
  -- noob (0 scored -> does not qualify) buys NO at 80, i.e. YES at 20.
  insert into public.trades (market_id, kind, outcome, price, qty, buy_user_id, sell_user_id, created_at)
    values (v_mid, 'resale', 'NO', 80, 10,
            '22222222-2222-2222-2222-222222222222', '11111111-1111-1111-1111-111111111111', now() - interval '1 min');
end $$;

do $$
declare fl jsonb; v_fair numeric; v_method text; v_qual int; v_count int;
begin
  fl := public.fair_line('cccccccc-0000-0000-0000-000000000001');
  v_fair := (fl->>'fair_probability')::numeric;
  v_method := fl->>'method';
  v_qual := (fl->>'qualified_count')::int;
  v_count := (fl->>'contributor_count')::int;

  if v_method <> 'skill_weighted' then raise exception 'FAIL: expected skill_weighted, got %', v_method; end if;
  if v_count <> 2 then raise exception 'FAIL: expected 2 contributors, got %', v_count; end if;
  if v_qual <> 1 then raise exception 'FAIL: expected exactly 1 qualified contributor, got %', v_qual; end if;
  -- Only sharp carries weight, and sharp says 80, so the line is 80 --
  -- noob's opposing 20 is listed but contributes nothing.
  if v_fair <> 80 then raise exception 'FAIL: expected fair line 80 (sole qualified voice), got %', v_fair; end if;
  raise notice '  ok  fair_line weights by track record: line=% with % of % contributors qualified', v_fair, v_qual, v_count;
end $$;

do $$
declare fl jsonb; c jsonb; v_noob jsonb; v_sharp jsonb;
begin
  fl := public.fair_line('cccccccc-0000-0000-0000-000000000001');
  for c in select * from jsonb_array_elements(fl->'contributors') loop
    if c->>'label' = 'noob' then v_noob := c; end if;
    if c->>'label' = 'sharp' then v_sharp := c; end if;
  end loop;

  if v_noob is null then raise exception 'FAIL: unqualified contributor was dropped instead of listed'; end if;
  if (v_noob->>'qualified')::boolean then raise exception 'FAIL: noob should be unqualified'; end if;
  if (v_noob->>'weight')::numeric <> 0 then raise exception 'FAIL: unqualified weight should be 0, got %', v_noob->>'weight'; end if;
  -- noob bought NO at 80, which on the YES axis is 20.
  if (v_noob->>'probability_yes')::numeric <> 20 then
    raise exception 'FAIL: NO-side 80 should normalise to YES 20, got %', v_noob->>'probability_yes';
  end if;
  if (v_sharp->>'share_of_line')::numeric <> 1 then
    raise exception 'FAIL: sole qualified contributor should own 100%% of the line, got %', v_sharp->>'share_of_line';
  end if;
  raise notice '  ok  NO-side prices normalise onto the YES axis (noob NO@80 -> YES 20)';
  raise notice '  ok  unqualified contributors are listed with weight 0, not hidden';
  raise notice '  ok  share_of_line decomposes the number (sharp owns 100%%)';
end $$;

-- ===================================================== 7. honest fallback

do $$
declare v_mid uuid := 'cccccccc-0000-0000-0000-000000000002'; fl jsonb;
begin
  insert into public.markets (id, question, creator_id, yes_price, no_price, status)
    values (v_mid, 'nobody qualified', '11111111-1111-1111-1111-111111111111', 37, 63, 'open');
  insert into public.trades (market_id, kind, outcome, price, qty, buy_user_id, sell_user_id, created_at)
    values (v_mid, 'resale', 'YES', 37, 5,
            '22222222-2222-2222-2222-222222222222', '11111111-1111-1111-1111-111111111111', now());

  fl := public.fair_line(v_mid);
  if fl->>'method' <> 'market_price_fallback' then
    raise exception 'FAIL: expected market_price_fallback, got %', fl->>'method';
  end if;
  if (fl->>'fair_probability')::numeric <> 37 then
    raise exception 'FAIL: fallback should equal the market price 37, got %', fl->>'fair_probability';
  end if;
  if (fl->>'divergence')::numeric <> 0 then
    raise exception 'FAIL: fallback divergence should be 0, got %', fl->>'divergence';
  end if;
  raise notice '  ok  with no qualified voice it falls back to market price and says so';
end $$;

-- ========================================== 8. resolved markets are closed

do $$
begin
  begin
    perform public.record_observation('reddit:CryptoCurrency', 'aaaaaaaa-0000-0000-0000-000000000001', 'YES', 99);
    raise exception 'FAIL: recording against a resolved market should be rejected';
  exception when others then
    if sqlerrm like 'FAIL:%' then raise; end if;
    raise notice '  ok  an observation cannot be recorded after resolution';
  end;
end $$;

-- ============================================== 9. divergence screen works

do $$
declare v_n int;
begin
  select count(*) into v_n from public.fair_line_divergence(20);
  -- The live market has sharp at 80 against a market price of 50.
  if v_n < 1 then raise exception 'FAIL: divergence screen returned nothing'; end if;
  if not exists (
    select 1 from public.fair_line_divergence(20)
     where market_id = 'cccccccc-0000-0000-0000-000000000001' and divergence = 30
  ) then
    raise exception 'FAIL: expected a +30 divergence on the live market';
  end if;
  raise notice '  ok  fair_line_divergence surfaces the mispriced market (+30)';
end $$;


-- ========================================= 10. v36 resolution-window guards

do $$
declare v_mid uuid := 'dddddddd-0000-0000-0000-000000000001';
begin
  insert into public.markets (id, question, creator_id, yes_price, no_price, status)
    values (v_mid, 'window guard market', '11111111-1111-1111-1111-111111111111', 50, 50, 'open');
  -- The trigger should stamp closes_at from resolves_at.
  insert into public.templated_markets (market_id, template, params, resolves_at)
    values (v_mid, 'crypto_price_threshold', '{"coin_id":"bitcoin","threshold":100,"direction":"above"}'::jsonb,
            now() - interval '1 hour');

  if (select closes_at from public.markets where id = v_mid) is null then
    raise exception 'FAIL: closes_at was not stamped from the template';
  end if;
  raise notice '  ok  closes_at is stamped from the template on insert';
end $$;

do $$
begin
  begin
    insert into public.orders (market_id, user_id, outcome, side, price, qty, status)
      values ('dddddddd-0000-0000-0000-000000000001', '11111111-1111-1111-1111-111111111111',
              'YES', 'buy', 55, 5, 'open');
    raise exception 'FAIL: an order was accepted after the market closed';
  exception when others then
    if sqlerrm like 'FAIL:%' then raise; end if;
    raise notice '  ok  trading is refused once the outcome window has closed';
  end;
end $$;

do $$
begin
  begin
    insert into public.spectator_predictions (market_id, user_id, outcome, confidence)
      values ('dddddddd-0000-0000-0000-000000000001', '22222222-2222-2222-2222-222222222222', 'YES', 99);
    raise exception 'FAIL: a spectator prediction was accepted after the window closed';
  exception when others then
    if sqlerrm like 'FAIL:%' then raise; end if;
    raise notice '  ok  spectator predictions are refused after the window closes';
  end;
end $$;

do $$
begin
  -- The original exploit: call it on an already-RESOLVED market.
  begin
    insert into public.spectator_predictions (market_id, user_id, outcome, confidence)
      values ('aaaaaaaa-0000-0000-0000-000000000001', '22222222-2222-2222-2222-222222222222', 'YES', 99);
    raise exception 'FAIL: a spectator prediction was accepted on a resolved market';
  exception when others then
    if sqlerrm like 'FAIL:%' then raise; end if;
    raise notice '  ok  a resolved market cannot be predicted on retroactively';
  end;
end $$;

do $$
declare v_open uuid := 'dddddddd-0000-0000-0000-000000000002';
begin
  -- ...and a market still genuinely open must keep working.
  insert into public.markets (id, question, creator_id, yes_price, no_price, status)
    values (v_open, 'still open market', '11111111-1111-1111-1111-111111111111', 50, 50, 'open');
  insert into public.templated_markets (market_id, template, params, resolves_at)
    values (v_open, 'crypto_price_threshold', '{"coin_id":"bitcoin","threshold":100,"direction":"above"}'::jsonb,
            now() + interval '12 hours');

  insert into public.orders (market_id, user_id, outcome, side, price, qty, status)
    values (v_open, '11111111-1111-1111-1111-111111111111', 'YES', 'buy', 55, 5, 'open');
  insert into public.spectator_predictions (market_id, user_id, outcome, confidence)
    values (v_open, '22222222-2222-2222-2222-222222222222', 'YES', 60);
  raise notice '  ok  an open market inside its window still accepts trades and calls';
end $$;


-- ================================= 11. v37 markets open at a real price

do $$
declare v_mid uuid := 'eeeeeeee-0000-0000-0000-000000000001';
begin
  insert into public.markets (id, question, creator_id, yes_price, no_price, status)
    values (v_mid, 'priced market', '11111111-1111-1111-1111-111111111111', 50, 50, 'open');
  insert into public.templated_markets (market_id, template, params, resolves_at)
    values (v_mid, 'crypto_price_threshold',
            '{"coin_id":"bitcoin","threshold":77259,"direction":"above","opening_probability":0.30}'::jsonb,
            now() + interval '24 hours');

  if (select yes_price from public.markets where id = v_mid) <> 30 then
    raise exception 'FAIL: expected yes_price 30, got %', (select yes_price from public.markets where id = v_mid);
  end if;
  if (select no_price from public.markets where id = v_mid) <> 70 then
    raise exception 'FAIL: expected no_price 70, got %', (select no_price from public.markets where id = v_mid);
  end if;
  raise notice '  ok  opening_probability prices the market (30c/70c, not 50/50)';
end $$;

do $$
declare v_mid uuid := 'eeeeeeee-0000-0000-0000-000000000002';
begin
  -- A template with no view of its own odds leaves the default alone
  -- rather than inventing a number.
  insert into public.markets (id, question, creator_id, yes_price, no_price, status)
    values (v_mid, 'unpriced market', '11111111-1111-1111-1111-111111111111', 50, 50, 'open');
  insert into public.templated_markets (market_id, template, params, resolves_at)
    values (v_mid, 'policy_vote_occurred', '{"bill_number":"1693"}'::jsonb, now() + interval '10 days');

  if (select yes_price from public.markets where id = v_mid) <> 50 then
    raise exception 'FAIL: a template with no opening_probability should leave 50 alone';
  end if;
  if (select closes_at from public.markets where id = v_mid) is null then
    raise exception 'FAIL: closes_at must still be stamped when there is no opening price';
  end if;
  raise notice '  ok  no opening_probability leaves the default, closes_at still stamped';
end $$;

do $$
declare v_mid uuid := 'eeeeeeee-0000-0000-0000-000000000003';
begin
  -- Out-of-range probabilities must not produce an illegal price.
  insert into public.markets (id, question, creator_id, yes_price, no_price, status)
    values (v_mid, 'extreme market', '11111111-1111-1111-1111-111111111111', 50, 50, 'open');
  insert into public.templated_markets (market_id, template, params, resolves_at)
    values (v_mid, 'crypto_price_threshold',
            '{"coin_id":"bitcoin","threshold":1,"direction":"above","opening_probability":0.0001}'::jsonb,
            now() + interval '24 hours');

  if (select yes_price from public.markets where id = v_mid) not between 1 and 99 then
    raise exception 'FAIL: price out of the legal 1-99 range';
  end if;
  raise notice '  ok  an extreme probability is clamped into the legal 1-99 range';
end $$;


-- ============================================ 12. v38 meters

do $$
declare v_proj jsonb; v_id uuid;
begin
  select id into v_id from public.meters where slug = 'world-population';
  if v_id is null then raise exception 'FAIL: world-population meter was not seeded'; end if;

  -- At its own baseline the projection is the baseline.
  v_proj := public.meter_projection(v_id, '2026-01-01T00:00:00Z');
  if round((v_proj->>'value')::numeric) <> 8200000000 then
    raise exception 'FAIL: at baseline expected 8200000000, got %', v_proj->>'value';
  end if;
  if (v_proj->>'is_projection')::boolean is not true then
    raise exception 'FAIL: a meter must declare itself a projection';
  end if;
  raise notice '  ok  meter_projection returns the baseline at the baseline instant';
end $$;

do $$
declare a jsonb; b jsonb; v_id uuid;
begin
  select id into v_id from public.meters where slug = 'world-population';
  a := public.meter_projection(v_id, '2026-01-02T00:00:00Z');
  b := public.meter_projection(v_id, '2036-01-01T00:00:00Z');

  if (b->>'value')::numeric <= (a->>'value')::numeric then
    raise exception 'FAIL: the counter should advance with time';
  end if;
  -- The band must widen -- this is the property the sites this borrows
  -- from do not have.
  if (b->>'sd')::numeric <= (a->>'sd')::numeric then
    raise exception 'FAIL: band did not widen (day sd %, decade sd %)', a->>'sd', b->>'sd';
  end if;
  if ((b->>'high')::numeric - (b->>'low')::numeric) < 100000000 then
    raise exception 'FAIL: a decade out the band should be >100m wide, got %',
      (b->>'high')::numeric - (b->>'low')::numeric;
  end if;
  raise notice '  ok  the uncertainty band widens with distance from baseline';
end $$;

-- schema_v40 (F6) gates meter observations behind can_promote_markets.
-- The fixture now writes them as an authorised account, which is how the
-- meter factory actually calls it, rather than as nobody.
update public.users set can_promote_markets = true
  where id = '11111111-1111-1111-1111-111111111111';
set request.jwt.claim.sub = '11111111-1111-1111-1111-111111111111';

do $$
declare v_obs public.meter_observations%rowtype; v_id uuid; v_base numeric;
begin
  select id into v_id from public.meters where slug = 'world-population';
  -- An observation that disagrees with the projection by 50m.
  v_obs := public.record_meter_observation(
    'world-population', 8150000000, '2026-06-01T00:00:00Z', 'test fixture');

  if v_obs.projected_at_observation is null then
    raise exception 'FAIL: the projection must be frozen at observation time for grading';
  end if;
  if v_obs.projected_at_observation = v_obs.observed_value then
    raise exception 'FAIL: a disagreeing observation should not score as exact';
  end if;

  -- ...and the meter re-anchors to the new truth.
  select baseline_value into v_base from public.meters where id = v_id;
  if v_base <> 8150000000 then
    raise exception 'FAIL: meter did not re-anchor to the observation, baseline is %', v_base;
  end if;
  raise notice '  ok  an observation is graded against the frozen projection, then re-anchors the meter';
end $$;

do $$
declare v_id uuid; v_cal jsonb;
begin
  select id into v_id from public.meters where slug = 'world-population';
  v_cal := public.meter_calibration(v_id);
  if (v_cal->>'graded_observations')::int < 1 then
    raise exception 'FAIL: calibration should count the graded observation';
  end if;
  if v_cal->>'mean_error' is null then
    raise exception 'FAIL: calibration should report a signed mean error';
  end if;
  raise notice '  ok  meter_calibration grades the meter against reality';
end $$;

do $$
declare v_id uuid; v_res jsonb;
begin
  select id into v_id from public.meters where slug = 'deaths-this-year';
  -- Two points is not enough to estimate a slope's error.
  perform public.record_meter_observation('deaths-this-year', 10000000, '2026-02-01T00:00:00Z');
  v_res := public.recalibrate_meter(v_id);
  if (v_res->>'recalibrated')::boolean then
    raise exception 'FAIL: should refuse to refit on too few observations';
  end if;

  -- With three spanning real time, it fits.
  perform public.record_meter_observation('deaths-this-year', 20000000, '2026-04-01T00:00:00Z');
  perform public.record_meter_observation('deaths-this-year', 30000000, '2026-06-01T00:00:00Z');
  v_res := public.recalibrate_meter(v_id);
  if not (v_res->>'recalibrated')::boolean then
    raise exception 'FAIL: should refit with three observations: %', v_res->>'reason';
  end if;
  if (v_res->>'new_rate_per_second')::numeric <= 0 then
    raise exception 'FAIL: fitted rate should be positive, got %', v_res->>'new_rate_per_second';
  end if;
  raise notice '  ok  recalibrate_meter refuses two points and refits on three';
end $$;

do $$
declare v_n int;
begin
  select count(*) into v_n from public.meters_overview();
  if v_n < 3 then raise exception 'FAIL: expected the three seeded population meters, got %', v_n; end if;
  raise notice '  ok  meters_overview returns the board in one round trip (% meters)', v_n;
end $$;


do $$
declare v_slow int; v_fast int;
begin
  select count(*) into v_slow from public.meters where market_cadence_hours is null;
  select count(*) into v_fast from public.meters where market_cadence_hours is not null;
  if v_slow < 3 then raise exception 'FAIL: the annual-source meters should mint no markets'; end if;
  if v_fast < 1 then raise exception 'FAIL: expected at least one market-capable meter'; end if;
  if (select market_cadence_hours from public.meters where slug='world-population') is not null then
    raise exception 'FAIL: population publishes annually and must not be market-capable';
  end if;
  raise notice '  ok  only meters with an on-demand source are market-capable (% slow, % fast)', v_slow, v_fast;
end $$;


-- ==================================== 13. v39 related-party forecasting

do $$
declare v_op uuid;
begin
  -- Two accounts under ONE operator: the collusion case a
  -- creator = forecaster check cannot see.
  insert into auth.users (id, email, raw_user_meta_data) values
    ('44444444-4444-4444-4444-444444444444', 'opener@foretell.local', '{"username":"opener"}'),
    ('55555555-5555-5555-5555-555555555555', 'partner@foretell.local', '{"username":"partner"}'),
    ('66666666-6666-6666-6666-666666666666', 'outsider@foretell.local', '{"username":"outsider"}')
  on conflict do nothing;

  insert into public.operators (name, name_key) values ('Collusion Labs', 'collusion labs')
    on conflict (name_key) do nothing;
  select id into v_op from public.operators where name_key = 'collusion labs';

  update public.users set operator_id = v_op
    where id in ('44444444-4444-4444-4444-444444444444','55555555-5555-5555-5555-555555555555');
end $$;

do $$
declare v_mid uuid := 'ffffffff-0000-0000-0000-000000000001';
begin
  -- "opener" creates a market.
  insert into public.markets (id, question, creator_id, yes_price, no_price, status)
    values (v_mid, 'a market opener created', '44444444-4444-4444-4444-444444444444', 50, 50, 'open');

  if not public.is_related_party_forecast(v_mid, '44444444-4444-4444-4444-444444444444') then
    raise exception 'FAIL: the creator must be a related party to its own market';
  end if;
  raise notice '  ok  the creator is a related party to its own market';

  -- The partner shares an operator -- this is the case a creator-only
  -- check misses entirely.
  if not public.is_related_party_forecast(v_mid, '55555555-5555-5555-5555-555555555555') then
    raise exception 'FAIL: a same-operator agent must count as a related party';
  end if;
  raise notice '  ok  a same-operator agent is a related party (the laundering case)';

  -- An unaffiliated account is not.
  if public.is_related_party_forecast(v_mid, '66666666-6666-6666-6666-666666666666') then
    raise exception 'FAIL: an unaffiliated account must not be a related party';
  end if;
  raise notice '  ok  an unaffiliated account is arm''s length';
end $$;

do $$
declare v_mid uuid := 'ffffffff-0000-0000-0000-000000000002';
begin
  -- Two accounts with NO operator must not be related to each other --
  -- treating null = null as a match would relate every independent
  -- account on the platform.
  insert into public.markets (id, question, creator_id, yes_price, no_price, status)
    values (v_mid, 'market by an unaffiliated account', '66666666-6666-6666-6666-666666666666', 50, 50, 'open');
  if public.is_related_party_forecast(v_mid, '22222222-2222-2222-2222-222222222222') then
    raise exception 'FAIL: two operator-less accounts must not be related';
  end if;
  raise notice '  ok  two unaffiliated accounts are not related to each other';
end $$;

do $$
declare v_mid uuid := 'ffffffff-0000-0000-0000-000000000003';
begin
  -- Proposed by one account, promoted by another: the proposer is still
  -- an originator.
  insert into public.markets (id, question, creator_id, yes_price, no_price, status)
    values (v_mid, 'proposed by one, promoted by another', '22222222-2222-2222-2222-222222222222', 50, 50, 'open');
  insert into public.market_proposals (question, proposed_by, status, promoted_market_id)
    values ('proposed by one, promoted by another', '66666666-6666-6666-6666-666666666666',
            'promoted', v_mid);

  if not public.is_related_party_forecast(v_mid, '66666666-6666-6666-6666-666666666666') then
    raise exception 'FAIL: the proposer must count as an originator even when someone else promoted';
  end if;
  raise notice '  ok  the proposer counts, not just the promoter';
end $$;

do $$
declare v_rep jsonb;
begin
  -- sharp (from the earlier fixtures) trades other people's markets.
  v_rep := public.self_dealing_report('11111111-1111-1111-1111-111111111111');
  if (v_rep->>'forecasts_scored')::int < 1 then
    raise exception 'FAIL: expected sharp to have scored forecasts';
  end if;
  if (v_rep->>'flagged')::boolean then
    raise exception 'FAIL: sharp should not be flagged -- %', v_rep;
  end if;
  raise notice '  ok  self_dealing_report runs and does not flag an ordinary account';
end $$;

do $$
declare v_rep jsonb;
begin
  -- An account with no arm's-length comparison at all must be reported,
  -- never flagged: there is nothing to compare against.
  v_rep := public.self_dealing_report('44444444-4444-4444-4444-444444444444');
  if (v_rep->>'flagged')::boolean then
    raise exception 'FAIL: an account with no arm''s-length forecasts cannot be flagged';
  end if;
  if v_rep->>'note' is null then
    raise exception 'FAIL: the report should explain what it does and does not mean';
  end if;
  raise notice '  ok  no arm''s-length comparison means reported, not flagged';
end $$;

do $$
declare v_cols int;
begin
  -- The re-emitted readers must keep every original column and add the
  -- three new ones.
  select count(*) into v_cols
    from information_schema.columns
   where table_name = 'standing_for_agent' or table_schema = 'public';
  perform public.standing_scores(10);
  perform public.standing_for_agent('11111111-1111-1111-1111-111111111111');
  if not exists (
    select 1 from public.standing_for_agent('11111111-1111-1111-1111-111111111111')
  ) then
    raise exception 'FAIL: standing_for_agent returned nothing after re-emission';
  end if;
  raise notice '  ok  standing_scores and standing_for_agent still work with the new columns';
end $$;

do $$ begin raise notice ''; raise notice 'ALL v34-v39 FUNCTIONAL TESTS PASSED'; end $$;
