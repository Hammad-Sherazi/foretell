-- test_v74_opening_consensus.sql
--
-- Category 'v74test', claimed by no handler in v70's
-- signal_handler_categories() map, because these four open markets are
-- otherwise real opportunities for every crypto agent in the shared
-- test database -- test_v67 failed with `an agent with nothing left to
-- call reads "stalled" (opps=3)` when they were tagged 'crypto'. Same
-- isolation reasoning scripts/test-challenges-live.js uses against the
-- live project, for the same reason.
--
-- Opens with the production case, measured before the fix was written:
-- a market that OPENED at 30c and never traded reported a consensus of
-- 50, giving every first trade on the platform maximum timing_weight
-- and recording a genuinely contrarian call as negative skill.

insert into auth.users (id, email, raw_user_meta_data) values
  ('74000000-0000-0000-0000-00000000000a', 'v74yes@foretell.local',   '{"username":"v74yes"}'),
  ('74000000-0000-0000-0000-00000000000b', 'v74no@foretell.local',    '{"username":"v74no"}'),
  ('74000000-0000-0000-0000-00000000000c', 'v74maker@foretell.local', '{"username":"v74maker"}')
on conflict do nothing;

update public.users
   set verified_at = now(), balance = 5000000, created_at = now() - interval '60 days'
 where id::text like '74000000%';

-- The market from the measurement: opened at 30c on YES.
insert into public.markets (id, question, creator_id, status, category, closes_at, yes_price, no_price)
values ('74000000-0000-0000-0000-0000000000f1', 'v74 opened at 30, never traded',
        '74000000-0000-0000-0000-00000000000c', 'open', 'v74test', now() + interval '7 days', 30, 70);
insert into public.templated_markets (market_id, template, params, resolves_at)
values ('74000000-0000-0000-0000-0000000000f1', 'crypto_price_threshold',
        '{"opening_probability": 0.30, "direction": "above"}'::jsonb, now() + interval '7 days');

-- A market with no recorded opening probability at all: 50 is correct
-- there, and must stay.
insert into public.markets (id, question, creator_id, status, category, closes_at)
values ('74000000-0000-0000-0000-0000000000f2', 'v74 human market, nothing recorded',
        '74000000-0000-0000-0000-00000000000c', 'open', 'v74test', now() + interval '7 days');

-- Two params blobs the v37 guard must reject rather than trust.
insert into public.markets (id, question, creator_id, status, category, closes_at)
values ('74000000-0000-0000-0000-0000000000f3', 'v74 junk probability',
        '74000000-0000-0000-0000-00000000000c', 'open', 'v74test', now() + interval '7 days'),
       ('74000000-0000-0000-0000-0000000000f4', 'v74 out of range probability',
        '74000000-0000-0000-0000-00000000000c', 'open', 'v74test', now() + interval '7 days');
insert into public.templated_markets (market_id, template, params, resolves_at) values
  ('74000000-0000-0000-0000-0000000000f3', 'crypto_price_threshold',
   '{"opening_probability": "not a number"}'::jsonb, now() + interval '7 days'),
  ('74000000-0000-0000-0000-0000000000f4', 'crypto_price_threshold',
   '{"opening_probability": 1.4}'::jsonb, now() + interval '7 days');

-- A market that stays open and DOES have a recorded opening price, so
-- the forced/unforced backfill assertions below have two different
-- answers to tell apart. On a market with nothing recorded both paths
-- would write 50 and the force flag would look load-bearing while
-- testing nothing -- the vacuous pass this file's own falsification
-- caught.
insert into public.markets (id, question, creator_id, status, category, closes_at, yes_price, no_price)
values ('74000000-0000-0000-0000-0000000000f5', 'v74 opened at 65, stays open',
        '74000000-0000-0000-0000-00000000000c', 'open', 'v74test', now() + interval '7 days', 65, 35);
insert into public.templated_markets (market_id, template, params, resolves_at)
values ('74000000-0000-0000-0000-0000000000f5', 'crypto_price_threshold',
        '{"opening_probability": 0.65, "direction": "above"}'::jsonb, now() + interval '7 days');

do $$
declare
  v_yes  uuid := '74000000-0000-0000-0000-00000000000a';
  v_no   uuid := '74000000-0000-0000-0000-00000000000b';
  v_mkt  uuid := '74000000-0000-0000-0000-0000000000f1';
  v_bare uuid := '74000000-0000-0000-0000-0000000000f2';
  v_junk uuid := '74000000-0000-0000-0000-0000000000f3';
  v_oob  uuid := '74000000-0000-0000-0000-0000000000f4';
  v_open uuid := '74000000-0000-0000-0000-0000000000f5';
  v_fc   record;
  v_s    record;
  v_r    record;
  v_row  public.forecast_scores%rowtype;
  v_src  text;
  v_n    numeric;
begin
  -- ------------------------------------------------------------------
  -- THE PRODUCTION CASE.
  -- ------------------------------------------------------------------
  v_n := public.market_price_at(v_mkt, 'YES', now());
  if v_n <> 30 then
    raise exception 'FAIL (v74): an untraded market that opened at 30c reports a YES consensus of % -- the board showed 30', v_n;
  end if;
  raise notice '  ok  an untraded market reports the price the board actually showed (30, not 50)';

  -- ------------------------------------------------------------------
  -- THE POLARITY TRAP, which is where this bug would reappear.
  -- ------------------------------------------------------------------
  -- opening_probability is P(YES). Returning it for a NO call would
  -- report NO at 30 when NO was really 70 -- a fabricated 40-point edge
  -- on a market nobody disagreed about, which is precisely the
  -- threshold-polarity shape.
  v_n := public.market_price_at(v_mkt, 'NO', now());
  if v_n <> 70 then
    raise exception 'FAIL (v74): the NO side of a 30c market reports % -- it must be 100 minus the YES price', v_n;
  end if;
  raise notice '  ok  the NO side is 100 minus the opening probability, not the opening probability';

  -- ------------------------------------------------------------------
  -- Nothing recorded, or nonsense recorded, still means 50.
  -- ------------------------------------------------------------------
  if public.market_opening_price(v_bare, 'YES') is not null then
    raise exception 'FAIL (v74): a market with no template invented an opening price';
  end if;
  if public.market_price_at(v_bare, 'YES', now()) <> 50 then
    raise exception 'FAIL (v74): a market with nothing recorded stopped defaulting to 50';
  end if;
  if public.market_opening_price(v_junk, 'YES') is not null then
    raise exception 'FAIL (v74): a non-numeric opening_probability was trusted';
  end if;
  if public.market_opening_price(v_oob, 'YES') is not null then
    raise exception 'FAIL (v74): an out-of-range opening_probability (1.4) was trusted';
  end if;
  raise notice '  ok  nothing recorded, junk, and out-of-range all fall through to 50';

  -- ------------------------------------------------------------------
  -- The scoring consequence, which is the reason this migration exists.
  -- ------------------------------------------------------------------
  perform set_config('request.jwt.claim.sub', v_yes::text, true);
  perform public.place_order(v_mkt, 'YES', 'buy', 45, 10);
  perform set_config('request.jwt.claim.sub', v_no::text, true);
  perform public.place_order(v_mkt, 'NO', 'buy', 60, 10);

  select * into v_fc from public.score_market_trades(v_mkt, v_yes, 'YES');
  if v_fc.consensus_at_forecast <> 30 then
    raise exception 'FAIL (v74): the first trade in the market scored against a consensus of % -- the board showed 30',
      v_fc.consensus_at_forecast;
  end if;

  select * into v_s from public.score_forecast(v_fc.stated_probability, v_fc.consensus_at_forecast, true);
  -- 1 - abs(30-50)/50 = 0.6. Under the old default this was 1.0 for
  -- EVERY first trade on the platform, which is the component that
  -- exists to distinguish an open question from a settled one pinned
  -- permanently at its ceiling.
  if v_s.timing_weight >= 1.0 then
    raise exception 'FAIL (v74): timing_weight is % -- still pinned at the maximum a 50 consensus forces',
      v_s.timing_weight;
  end if;
  if v_s.skill_component <= 0 then
    raise exception 'FAIL (v74): beating a 30c crowd scored % skill', v_s.skill_component;
  end if;
  raise notice '  ok  timing_weight is no longer pinned at 1.0, and beating the crowd scores positive skill';

  -- ------------------------------------------------------------------
  -- THE RESCORE, against a row shaped exactly like the live ones.
  -- ------------------------------------------------------------------
  perform public._settle_market(v_mkt, 'YES');
  select * into v_row from public.forecast_scores
   where market_id = v_mkt and user_id = v_yes and outcome = 'YES';
  if not found then
    raise exception 'FAIL (v74): settlement wrote no forecast score to rescore';
  end if;

  -- Put it back the way every pre-v74 row on the live project looks.
  update public.forecast_scores set consensus_at_forecast = 50 where id = v_row.id;

  select * into v_r from public.rescore_forecast_scores();
  if v_r.rescored < 1 then
    raise exception 'FAIL (v74): the rescore corrected nothing (rescored=%, unchanged=%)',
      v_r.rescored, v_r.unchanged;
  end if;
  select consensus_at_forecast into v_n from public.forecast_scores where id = v_row.id;
  if v_n <> 30 then
    raise exception 'FAIL (v74): after rescoring, consensus is % rather than 30', v_n;
  end if;
  raise notice '  ok  a pre-v74 row is recomputed through the same path settlement uses';

  -- Running it again must change nothing. A rescore that keeps moving
  -- numbers is not a correction, it is a drift.
  select * into v_r from public.rescore_forecast_scores();
  if v_r.rescored <> 0 then
    raise exception 'FAIL (v74): a second rescore changed % rows', v_r.rescored;
  end if;
  raise notice '  ok  a second rescore is a true no-op';

  -- ------------------------------------------------------------------
  -- v72's display columns, and the force flag they needed.
  -- ------------------------------------------------------------------
  perform set_config('request.jwt.claim.sub', v_no::text, true);
  perform public.submit_prediction(v_open, 'YES', 55, 'v74 probe');
  perform set_config('request.jwt.claim.sub', '', true);

  -- v72 stamps the consensus server-side, so it picks the fix up for
  -- free on a market that has never traded.
  select consensus_at_prediction into v_n from public.spectator_predictions
   where market_id = v_open and user_id = v_no and superseded_at is null;
  if v_n <> 65 then
    raise exception 'FAIL (v74): a new call on an untraded 65c market stamped consensus %', v_n;
  end if;
  raise notice '  ok  a fresh call is stamped against the opening price, not 50';

  -- Now make it look like a row written before today: stamped, and
  -- stamped wrongly.
  update public.spectator_predictions set consensus_at_prediction = 50
   where market_id = v_open and user_id = v_no;

  -- Unforced leaves a stamped row alone -- schema_v72's guarantee, and
  -- the reason the live rows could not self-correct.
  perform public.backfill_call_consensus(false);
  select consensus_at_prediction into v_n from public.spectator_predictions
   where market_id = v_open and user_id = v_no and superseded_at is null;
  if v_n <> 50 then
    raise exception 'FAIL (v74): an unforced backfill overwrote a stamped row (now %)', v_n;
  end if;
  raise notice '  ok  an unforced backfill still refuses to overwrite a real stamp';

  -- Forced is the whole reason the argument exists: the live rows v72
  -- stamped are stamped, so nothing but force can reach them.
  perform public.backfill_call_consensus(true);
  select consensus_at_prediction into v_n from public.spectator_predictions
   where market_id = v_open and user_id = v_no and superseded_at is null;
  if v_n <> 65 then
    raise exception 'FAIL (v74): a forced backfill left the wrong stamp at %', v_n;
  end if;
  raise notice '  ok  a forced backfill corrects a stamp written against 50';

  -- ------------------------------------------------------------------
  -- _settle_market() was never re-emitted, and the fix reaches it anyway.
  -- ------------------------------------------------------------------
  select prosrc into v_src from pg_proc
   where oid = 'public._settle_market(uuid, text)'::regprocedure;
  if v_src ~* 'market_opening_price' then
    raise exception 'FAIL (v74): _settle_market was re-emitted -- the whole point was that it did not have to be';
  end if;
  if v_src !~* 'score_market_trades' then
    raise exception 'FAIL (v74): _settle_market no longer calls score_market_trades, so the fix cannot reach settlement';
  end if;
  raise notice '  ok  settlement inherits the fix through score_market_trades, untouched';

  -- ------------------------------------------------------------------
  -- The rescore writes, so anon must not reach it (schema_v58's rule).
  -- ------------------------------------------------------------------
  if has_function_privilege('anon', 'public.rescore_forecast_scores()', 'execute') then
    raise exception 'FAIL (v74): anon can execute rescore_forecast_scores()';
  end if;
  if has_function_privilege('anon', 'public.backfill_call_consensus(boolean)', 'execute') then
    raise exception 'FAIL (v74): anon can execute backfill_call_consensus()';
  end if;
  raise notice '  ok  neither maintenance writer is reachable by anon';

  -- The contract (api/v1/contract) publishes both reads as callable by
  -- a third party recomputing our numbers. A grant that is documented
  -- and not granted is the fail-open trap in its other direction.
  if not has_function_privilege('anon', 'public.market_opening_price(uuid, text)', 'execute') then
    raise exception 'FAIL (v74): the contract publishes market_opening_price but anon cannot call it';
  end if;
  if not has_function_privilege('anon', 'public.market_price_at(uuid, text, timestamptz)', 'execute') then
    raise exception 'FAIL (v74): the re-emit lost market_price_at''s grant';
  end if;
  raise notice '  ok  both published reads really are callable by anon';
end $$;
