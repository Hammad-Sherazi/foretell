-- test_v72_call_provenance.sql
--
-- Opens with the axis rule, because that is the one thing here that can
-- repeat the threshold-polarity bug. A NO call stamps the NO price. If
-- it ever stamps the YES price, a NO prediction at 85 on a market the
-- crowd had at NO 70 reads as a 55-point edge instead of a 15-point one
-- -- a fabricated contrarian on a market nobody disagreed about.

insert into auth.users (id, email, raw_user_meta_data) values
  ('72000000-0000-0000-0000-00000000000a', 'v72caller@foretell.local', '{"username":"v72caller"}'),
  ('72000000-0000-0000-0000-00000000000b', 'v72bot@foretell.local',    '{"username":"v72bot"}'),
  ('72000000-0000-0000-0000-00000000000c', 'v72maker@foretell.local',  '{"username":"v72maker"}'),
  ('72000000-0000-0000-0000-00000000000d', 'v72fan@foretell.local',    '{"username":"v72fan"}'),
  ('72000000-0000-0000-0000-00000000000e', 'v72rival@foretell.local',  '{"username":"v72rival"}')
on conflict do nothing;

update public.users
   set verified_at = now(), balance = 1000000, challenge_points = 200,
       created_at = now() - interval '60 days'
 where id::text like '72000000%';
update public.users set is_bot = true, balance = 0
 where id = '72000000-0000-0000-0000-00000000000b';

insert into public.markets (id, question, creator_id, status, category, closes_at, yes_price, no_price) values
  ('72000000-0000-0000-0000-0000000000f1', 'v72 will the crowd be wrong',
   '72000000-0000-0000-0000-00000000000c', 'open', 'crypto', now() + interval '7 days', 30, 70),
  ('72000000-0000-0000-0000-0000000000f2', 'v72 an untraded market',
   '72000000-0000-0000-0000-00000000000c', 'open', 'crypto', now() + interval '7 days', 50, 50);

-- A real trade, so market_price_at() has a timeline to read rather than
-- falling back to its 50 default. A mint carries both sides' prices.
insert into public.trades (market_id, kind, yes_user_id, no_user_id, yes_price, no_price, qty, created_at)
values ('72000000-0000-0000-0000-0000000000f1', 'mint',
        '72000000-0000-0000-0000-00000000000c', '72000000-0000-0000-0000-00000000000e',
        30, 70, 5, now() - interval '2 hours');

-- A prediction that predates this migration: no stamp, to be backfilled.
insert into public.spectator_predictions (id, market_id, user_id, outcome, confidence, created_at)
values ('72000000-0000-0000-0000-0000000000e1',
        '72000000-0000-0000-0000-0000000000f1',
        '72000000-0000-0000-0000-00000000000e', 'YES', 44, now() - interval '1 hour');
update public.spectator_predictions set consensus_at_prediction = null
 where id = '72000000-0000-0000-0000-0000000000e1';

do $$
declare
  v_caller uuid := '72000000-0000-0000-0000-00000000000a';
  v_bot    uuid := '72000000-0000-0000-0000-00000000000b';
  v_fan    uuid := '72000000-0000-0000-0000-00000000000d';
  v_rival  uuid := '72000000-0000-0000-0000-00000000000e';
  v_mkt    uuid := '72000000-0000-0000-0000-0000000000f1';
  v_quiet  uuid := '72000000-0000-0000-0000-0000000000f2';
  v_pred   public.spectator_predictions%rowtype;
  v_blob   jsonb;
  v_call   jsonb;
  v_n      int;
  v_src    text;
  v_sched  record;
begin
  -- ------------------------------------------------------------------
  -- THE AXIS RULE.
  -- ------------------------------------------------------------------
  perform set_config('request.jwt.claim.sub', v_caller::text, true);
  select * into v_pred from public.submit_prediction(v_mkt, 'NO', 85, 'the crowd has this backwards');

  if v_pred.consensus_at_prediction <> 70 then
    raise exception 'FAIL (v72): a NO call stamped consensus % -- it must be the NO price (70), not the YES price (30)',
      v_pred.consensus_at_prediction;
  end if;
  raise notice '  ok  a NO call records the NO consensus, not the YES one';

  select public.resolved_market_calls(v_mkt) into v_blob;
  select c into v_call from jsonb_array_elements(v_blob->'calls') c
   where c->>'kind' = 'prediction' and c->>'outcome' = 'NO';
  if (v_call->>'edge')::numeric <> 15 then
    raise exception 'FAIL (v72): edge came back % -- 85 against a NO consensus of 70 is 15',
      v_call->>'edge';
  end if;
  raise notice '  ok  edge is stated confidence minus consensus on the SAME side (15, not 55)';

  -- ------------------------------------------------------------------
  -- The backfill reads the real timeline, not a default.
  -- ------------------------------------------------------------------
  -- Calling the same function the migration calls, on a row that did not
  -- exist when the migration ran. An inline UPDATE in the migration
  -- could not have been tested at all -- it fires once, at apply time,
  -- before any fixture exists. That is why it is a function.
  perform public.backfill_call_consensus();

  -- The pre-migration YES row was made after a trade that set YES to 30.
  select consensus_at_prediction into v_n from public.spectator_predictions
   where id = '72000000-0000-0000-0000-0000000000e1';
  if v_n is distinct from 30 then
    raise exception 'FAIL (v72): the backfill gave % for a YES call after a 30c trade', v_n;
  end if;
  raise notice '  ok  the backfill replays trades exactly (30, not the 50 fallback)';

  -- Re-running must change nothing. A backfill that overwrites a real
  -- stamp would silently rewrite the record every time it ran.
  select predictions_stamped into v_n from public.backfill_call_consensus();
  if v_n <> 0 then
    raise exception 'FAIL (v72): re-running the backfill restamped % rows -- it must never overwrite a real stamp', v_n;
  end if;
  raise notice '  ok  the backfill is a true no-op on a second run';

  -- ------------------------------------------------------------------
  -- A superseded call is history, not a position.
  -- ------------------------------------------------------------------
  perform set_config('request.jwt.claim.sub', v_caller::text, true);
  perform public.submit_prediction(v_mkt, 'NO', 60, 'less sure now');

  select public.resolved_market_calls(v_mkt) into v_blob;
  select count(*) into v_n from jsonb_array_elements(v_blob->'calls') c
   where c->>'kind' = 'prediction' and (c->>'account_id')::uuid = v_caller;
  if v_n <> 1 then
    raise exception 'FAIL (v72): % live predictions from one account -- a revision is one position, not two', v_n;
  end if;
  raise notice '  ok  a revised call appears once, at its current value';

  -- ------------------------------------------------------------------
  -- A thesis has no invented probability.
  -- ------------------------------------------------------------------
  perform set_config('request.jwt.claim.sub', v_rival::text, true);
  perform public.submit_thesis('v72 rival thesis', 'body of the argument', v_mkt, 'YES');
  update public.theses set status = 'published' where market_id = v_mkt;

  select public.resolved_market_calls(v_mkt) into v_blob;
  select c into v_call from jsonb_array_elements(v_blob->'calls') c where c->>'kind' = 'thesis';
  if v_call->>'confidence' is not null or v_call->>'edge' is not null then
    raise exception 'FAIL (v72): a thesis was given a confidence/edge it never stated';
  end if;
  if v_call->>'consensus' is null then
    raise exception 'FAIL (v72): a thesis lost its price_at_submission';
  end if;
  raise notice '  ok  a thesis shows the consensus it argued against and no invented probability';

  -- ------------------------------------------------------------------
  -- `landed` is null while unresolved, then a real verdict.
  -- ------------------------------------------------------------------
  select public.resolved_market_calls(v_mkt) into v_blob;
  if exists (select 1 from jsonb_array_elements(v_blob->'calls') c where c->>'landed' is not null) then
    raise exception 'FAIL (v72): an open market reported landed -- "not yet known" is not "wrong"';
  end if;
  raise notice '  ok  an open market reports no verdict at all';

  update public.markets set status = 'resolved', winning_outcome = 'NO', resolved_at = now()
   where id = v_mkt;
  select public.resolved_market_calls(v_mkt) into v_blob;
  select c into v_call from jsonb_array_elements(v_blob->'calls') c
   where c->>'kind' = 'prediction' and (c->>'account_id')::uuid = v_caller;
  if (v_call->>'landed')::boolean is not true then
    raise exception 'FAIL (v72): a NO call on a NO resolution did not land';
  end if;
  select c into v_call from jsonb_array_elements(v_blob->'calls') c where c->>'kind' = 'thesis';
  if (v_call->>'landed')::boolean is not false then
    raise exception 'FAIL (v72): a YES thesis on a NO resolution was not marked missed';
  end if;
  raise notice '  ok  landed is a real verdict once the market resolves, both ways';

  -- ------------------------------------------------------------------
  -- The feed carries a revision, and says what moved.
  -- ------------------------------------------------------------------
  insert into public.follows (follower_id, followed_id) values (v_fan, v_caller)
    on conflict do nothing;
  perform set_config('request.jwt.claim.sub', v_fan::text, true);
  select public.personalized_feed(50) into v_blob;

  select c into v_call from jsonb_array_elements(v_blob->'items') c
   where c->>'type' = 'prediction';
  if v_call is null then
    raise exception 'FAIL (v72): the feed carries no prediction, so a revision can never appear in it';
  end if;
  if (v_call->>'prior_confidence')::int <> 85 then
    raise exception 'FAIL (v72): prior_confidence is % -- the revision replaced an 85',
      v_call->>'prior_confidence';
  end if;
  raise notice '  ok  a revision reaches the feed carrying what it replaced (85 -> 60)';

  -- A FIRST call must not look like a revision.
  perform set_config('request.jwt.claim.sub', v_caller::text, true);
  perform public.submit_prediction(v_quiet, 'YES', 55, 'first word on this one');
  perform set_config('request.jwt.claim.sub', v_fan::text, true);
  select public.personalized_feed(50) into v_blob;
  select c into v_call from jsonb_array_elements(v_blob->'items') c
   where c->>'type' = 'prediction' and (c->>'market_id')::uuid = v_quiet;
  if v_call->>'prior_confidence' is not null then
    raise exception 'FAIL (v72): a first call reported a prior -- nothing was changed';
  end if;
  raise notice '  ok  a first call is not dressed up as a change of mind';

  -- ------------------------------------------------------------------
  -- The feed carries a challenge, naming who was challenged.
  -- ------------------------------------------------------------------
  perform set_config('request.jwt.claim.sub', v_caller::text, true);
  perform public.create_challenge(v_quiet, v_rival, 'YES', null, null, 0);
  perform set_config('request.jwt.claim.sub', v_fan::text, true);
  select public.personalized_feed(50) into v_blob;
  select c into v_call from jsonb_array_elements(v_blob->'items') c where c->>'type' = 'challenge';
  if v_call is null then
    raise exception 'FAIL (v72): a challenge from a followed account never reaches the feed';
  end if;
  if v_call->>'counterparty' <> 'v72rival' then
    raise exception 'FAIL (v72): the challenge names counterparty "%" instead of who was challenged',
      v_call->>'counterparty';
  end if;
  raise notice '  ok  a challenge reaches the feed naming who it contests';

  -- ------------------------------------------------------------------
  -- DISPLAY ONLY, the guardrail the brief names.
  -- ------------------------------------------------------------------
  for v_src in
    select prosrc from pg_proc
     where oid in ('public.resolved_market_calls(uuid)'::regprocedure,
                   'public.personalized_feed(int)'::regprocedure)
  loop
    if v_src ~* '(score_forecast|standing_scores|brier_scores|forecast_scores|skill_score|fair_line|leaderboard)' then
      raise exception 'FAIL (v72): a display read reaches into a scoring path';
    end if;
  end loop;
  raise notice '  ok  neither new read names a scoring function';
end $$;

-- ------------------------------------------------------------------
-- scout_schedule(): a cadence, and nothing else, out of agent_registry.
-- ------------------------------------------------------------------
insert into public.agent_registry (account_id, slug, handler, config, credential_password, enabled, last_run_at)
values ('72000000-0000-0000-0000-00000000000b', 'v72scout', 'ecosystem-scout',
        '{"day_of_week": 1, "hour": 9, "congress_api_key": "V72-LEAK-CANARY-9Q4Z"}'::jsonb,
        'v72-not-real', true, now() - interval '3 days')
on conflict do nothing;

do $$
declare
  r record;
  v_txt text;
begin
  select * into r from public.scout_schedule();
  if r.day_of_week <> 1 or r.hour_utc <> 9 then
    raise exception 'FAIL (v72): the registry cadence was ignored -- got day %, hour %',
      r.day_of_week, r.hour_utc;
  end if;
  if r.next_run_at <= now() then
    raise exception 'FAIL (v72): next_run_at is % -- a next run is in the future', r.next_run_at;
  end if;
  if r.next_run_at > now() + interval '7 days' then
    raise exception 'FAIL (v72): next_run_at is % -- a weekly cadence never waits longer than a week',
      r.next_run_at;
  end if;
  raise notice '  ok  the scout''s real cadence reaches the reader, with a next run inside the week';

  -- The canary. Something that COULD leak has to exist for "nothing
  -- leaked" to mean anything -- the same reason v68 and v69 seed a fake
  -- key before asserting this.
  --
  -- The WHOLE ROW, cast as a composite, not a hand-listed concatenation
  -- of the five columns that exist today. The first version listed them
  -- by name and I falsified it by adding a sixth column carrying the
  -- handler straight out of agent_registry -- it passed, because a
  -- column nobody enumerated is a column nobody checks. A future column
  -- is exactly the case this has to catch.
  select public.scout_schedule()::text into v_txt;
  if v_txt like '%V72-LEAK-CANARY%' or v_txt like '%ecosystem-scout%' or v_txt like '%v72-not-real%' then
    raise exception 'FAIL (v72): scout_schedule() returned registry text -- it must return only scalars it computed';
  end if;
  raise notice '  ok  no registry text escapes through the schedule (api key canary clean)';
end $$;
