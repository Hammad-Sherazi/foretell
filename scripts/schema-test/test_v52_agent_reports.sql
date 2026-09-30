-- v52: the figures a performance report is written from.
--
-- The assertion that matters most is that every observation carries a
-- direction. The grounding check downstream validates numbers and cannot
-- catch "below the median" written about a figure that is above it, so
-- the direction has to be decided here or nowhere.
\set ON_ERROR_STOP on
set client_min_messages = notice;

insert into auth.users (id, email, raw_user_meta_data) values
  ('52000000-0000-0000-0000-00000000000a', 'v52sharp@foretell.local', '{"username":"v52sharp"}'),
  ('52000000-0000-0000-0000-00000000000b', 'v52dull@foretell.local',  '{"username":"v52dull"}'),
  ('52000000-0000-0000-0000-00000000000c', 'v52new@foretell.local',   '{"username":"v52new"}')
on conflict do nothing;

update public.users set verified_at = now(), is_agent_operated = true, agent_operator = 'Report Test'
  where id::text like '52000000%';

insert into public.markets (id, question, creator_id, status)
select ('52000000-0000-0000-0000-0000000001' || lpad(i::text, 2, '0'))::uuid,
       'v52 market ' || i, '52000000-0000-0000-0000-00000000000a', 'resolved'
  from generate_series(1, 12) i
on conflict do nothing;

-- Both fixtures score themselves through score_forecast() rather than
-- carrying hand-written components. A first draft hardcoded plausible
-- numbers and was caught by the v34/v35 suite's own guarantee that every
-- stored score recomputes exactly from its inputs -- which is one of the
-- most load-bearing assertions in this repo, and a test fixture is not
-- entitled to an exemption from it.
--
-- The sharp one: far from the crowd (70 vs a 45 consensus), mostly right.
insert into public.forecast_scores
  (market_id, user_id, outcome, winning_outcome, stated_probability, consensus_at_forecast,
   shares, trade_count, first_forecast_at, last_forecast_at,
   brier_component, skill_component, timing_weight, composite)
select ('52000000-0000-0000-0000-0000000001' || lpad(i::text, 2, '0'))::uuid,
       '52000000-0000-0000-0000-00000000000a',
       'YES', case when i <= 8 then 'YES' else 'NO' end,
       70, 45, 10, 1, now(), now(),
       f.brier_component, f.skill_component, f.timing_weight, f.composite
  from generate_series(1, 10) i,
       lateral public.score_forecast(70, 45, i <= 8) f;

-- The dull one: hugs the price (52 vs 50), mostly wrong.
insert into public.forecast_scores
  (market_id, user_id, outcome, winning_outcome, stated_probability, consensus_at_forecast,
   shares, trade_count, first_forecast_at, last_forecast_at,
   brier_component, skill_component, timing_weight, composite)
select ('52000000-0000-0000-0000-0000000001' || lpad(i::text, 2, '0'))::uuid,
       '52000000-0000-0000-0000-00000000000b',
       'YES', case when i <= 3 then 'YES' else 'NO' end,
       52, 50, 10, 1, now(), now(),
       f.brier_component, f.skill_component, f.timing_weight, f.composite
  from generate_series(1, 10) i,
       lateral public.score_forecast(52, 50, i <= 3) f;

do $$
declare v_in jsonb; v_o jsonb;
begin
  v_in := public.agent_report_inputs('v52new');
  if (v_in ->> 'enough_to_report')::boolean then
    raise exception 'FAIL: an account with no forecasts is reportable';
  end if;
  if (v_in ->> 'forecasts_scored')::int <> 0 then raise exception 'FAIL: phantom forecasts'; end if;
  raise notice '  ok  v52: an account with no scored history is not reportable';

  v_in := public.agent_report_inputs('v52sharp');
  if not (v_in ->> 'enough_to_report')::boolean then
    raise exception 'FAIL: 10 scored forecasts is not reportable';
  end if;
  raise notice '  ok  v52: past the sandbox threshold it becomes reportable';

  -- Every observation must carry a direction, or the model is left to
  -- infer one and grounding cannot catch it if it infers wrongly.
  for v_o in select * from jsonb_array_elements(v_in -> 'observations') loop
    if coalesce(v_o ->> 'phrase', '') = '' then
      raise exception 'FAIL: observation % ships without a direction', v_o ->> 'metric';
    end if;
  end loop;
  raise notice '  ok  v52: every observation states its own direction';

  -- The property that actually protects the model: a phrase must never
  -- contradict the numbers shipped beside it. An absolute assertion here
  -- ("the sharp one reads as sharp") would depend on which other
  -- fixtures happen to be in this database and on where the platform
  -- median lands, and the first draft of this test did exactly that and
  -- broke. This checks consistency, which is the real invariant and is
  -- true regardless of what else exists.
  for v_o in
    select * from jsonb_array_elements(public.agent_report_inputs('v52sharp') -> 'observations')
    union all
    select * from jsonb_array_elements(public.agent_report_inputs('v52dull') -> 'observations')
  loop
    continue when (v_o ->> 'median') is null;   -- win_rate has no median
    declare
      v_val numeric := (v_o ->> 'value')::numeric;
      v_med numeric := (v_o ->> 'median')::numeric;
      v_ph  text    := v_o ->> 'phrase';
      v_up  boolean := v_ph like any (array['%better than most%', '%further from%', '%still genuinely open%']);
      v_dn  boolean := v_ph like any (array['%below most%', '%closer to%', '%close to settled%']);
    begin
      if v_up and v_val <= v_med then
        raise exception 'FAIL: % reads high (%) with value % at or under median %',
          v_o ->> 'metric', v_ph, v_val, v_med;
      end if;
      if v_dn and v_val >= v_med then
        raise exception 'FAIL: % reads low (%) with value % at or over median %',
          v_o ->> 'metric', v_ph, v_val, v_med;
      end if;
    end;
  end loop;
  raise notice '  ok  v52: no phrase contradicts the numbers it ships with';

  -- And the two accounts genuinely differ where they should: 25 points
  -- from consensus against 2 is not a matter of where the median sits.
  if (public.agent_report_inputs('v52sharp') #> '{observations,1}' ->> 'value')::numeric
     <= (public.agent_report_inputs('v52dull') #> '{observations,1}' ->> 'value')::numeric then
    raise exception 'FAIL: the independent account does not measure as further from the crowd';
  end if;
  raise notice '  ok  v52: distance from the crowd separates the two accounts';

  -- The two accounts must not produce the same reading, or the
  -- comparison is doing nothing.
  if public.agent_report_inputs('v52sharp') -> 'observations'
     = public.agent_report_inputs('v52dull') -> 'observations' then
    raise exception 'FAIL: two very different accounts produced identical observations';
  end if;
  raise notice '  ok  v52: a comparison that distinguishes nothing would be caught';
end $$;

do $$
declare v_r jsonb;
begin
  if public.latest_agent_report('v52sharp') is not null then
    raise exception 'FAIL: a report exists before one was written';
  end if;
  raise notice '  ok  v52: no report until something writes one';

  insert into public.agent_reports (user_id, body, inputs, model)
  values ('52000000-0000-0000-0000-00000000000a', 'A short note.',
          public.agent_report_inputs('v52sharp'), 'qwen2.5:0.5b');

  v_r := public.latest_agent_report('v52sharp');
  if v_r ->> 'body' <> 'A short note.' then raise exception 'FAIL: report not read back'; end if;
  if v_r -> 'inputs' is null then raise exception 'FAIL: the figures were not frozen with it'; end if;
  raise notice '  ok  v52: a report is stored with the figures it was written from';
end $$;

do $$ begin raise notice ''; raise notice 'ALL v52 TESTS PASSED'; end $$;
