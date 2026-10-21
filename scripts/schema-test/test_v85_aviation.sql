-- test_v85_aviation.sql
--
-- Opens on the rule the migration exists for: a gap in our own observing
-- must NOT resolve as NO. Resolving on absence of evidence is the
-- threshold-polarity class of defect -- a silently wrong outcome that pays
-- real balances and writes a permanent forecast_scores row.
--
-- Second-most important: the SNA case from the real capture. All four
-- events in the live FAA response were standing administrative NOTAMs
-- (LAX/SAN carrying an 8,782-hour general-aviation restriction, SNA's
-- nightly noise curfew, Aspen's overnight limit). A market settled on
-- "is there a notice" resolves YES every single day at SNA.

insert into auth.users (id, email, raw_user_meta_data) values
  ('85000000-0000-0000-0000-00000000000a', 'v85observer@foretell.local', '{"username":"v85observer"}'),
  ('85000000-0000-0000-0000-00000000000b', 'v85nobody@foretell.local',   '{"username":"v85nobody"}'),
  ('85000000-0000-0000-0000-00000000000c', 'v85admin@foretell.local',    '{"username":"v85admin"}')
on conflict do nothing;

do $$
declare
  v_obs    uuid := '85000000-0000-0000-0000-00000000000a';
  v_nobody uuid := '85000000-0000-0000-0000-00000000000b';
  v_admin  uuid := '85000000-0000-0000-0000-00000000000c';
  v_t      timestamptz := now();
  v_cov record;
  v_rate record;
  v_hit boolean;
  v_id uuid;
  v_ok boolean;
  v_msg text;
  v_n int;
begin
  update public.users set is_admin = true where id = v_admin;

  -- ------------------------------------------------------------------
  -- 1. The capability gate.
  -- ------------------------------------------------------------------
  perform set_config('request.jwt.claim.sub', v_nobody::text, true);
  begin
    perform public.record_aviation_observation('EWR');
    raise exception 'TEST FAILED: an account without can_observe_aviation recorded an observation';
  exception when others then
    if position('not authorized' in sqlerrm) = 0 then raise; end if;
  end;
  raise notice '  ok  an account without the capability cannot record an observation';

  -- admin_set_capability learned the new flag in this migration. This
  -- also regression-tests the re-emit: if the splice broke any existing
  -- branch, or dropped agent_label, or lost the 'no such user' guard,
  -- these calls change behaviour.
  perform set_config('request.jwt.claim.sub', v_admin::text, true);
  perform public.admin_set_capability(v_obs, 'observe_aviation', true);
  select can_observe_aviation into v_ok from public.users where id = v_obs;
  if not v_ok then raise exception 'TEST FAILED: observe_aviation was not granted'; end if;
  raise notice '  ok  admin_set_capability grants observe_aviation';

  perform public.admin_set_capability(v_obs, 'propose_markets', true);
  select can_propose_markets into v_ok from public.users where id = v_obs;
  if not v_ok then raise exception 'TEST FAILED: the re-emit broke an existing capability branch'; end if;
  perform public.admin_set_capability(v_obs, 'promote_markets', true);
  raise notice '  ok  the pre-existing capability branches still work after the re-emit';

  begin
    perform public.admin_set_capability(v_obs, 'not_a_capability', true);
    raise exception 'TEST FAILED: an unknown capability was accepted';
  exception when others then
    if position('unknown capability' in sqlerrm) = 0 then raise; end if;
  end;
  raise notice '  ok  an unknown capability is still refused';

  -- ------------------------------------------------------------------
  -- 2. observed_at is the database's, not the caller's.
  -- ------------------------------------------------------------------
  -- There is deliberately no p_observed_at parameter: a caller who could
  -- name its own observation time could backdate a row to make a market
  -- resolve its way. schema_v34's integrity property in a new place.
  if exists (
    select 1 from information_schema.parameters
     where specific_schema = 'public'
       and specific_name in (
         select specific_name from information_schema.routines
          where routine_schema = 'public'
            and routine_name = 'record_aviation_observation')
       and parameter_name ilike '%observed%')
  then
    raise exception 'TEST FAILED: record_aviation_observation takes an observed_at argument -- a caller can backdate';
  end if;
  raise notice '  ok  record_aviation_observation has no observed_at argument';

  -- ------------------------------------------------------------------
  -- 3. A FULLY COVERED, quiet window resolves NO.
  -- ------------------------------------------------------------------
  -- Hourly all-clear rows across six hours. The all-clear row is the
  -- valuable one: without it "no row" would mean both "no ground stop"
  -- and "we were not looking".
  insert into public.aviation_observations (airport, observed_at, ground_stop, program_count)
  select 'BOS', v_t - make_interval(mins => g * 60), false, 0
    from generate_series(0, 6) g;

  select * into v_cov from public.aviation_window_coverage('BOS', v_t - interval '6 hours', v_t);
  if not v_cov.covered then
    raise exception 'TEST FAILED: seven hourly observations across six hours is not covered (gap %)', v_cov.max_gap_minutes;
  end if;
  v_hit := public.aviation_ground_stop_in_window('BOS', v_t - interval '6 hours', v_t);
  if v_hit is distinct from false then
    raise exception 'TEST FAILED: a covered quiet window should be false, got %', v_hit;
  end if;
  raise notice '  ok  a covered quiet window reads false, not null';

  -- ------------------------------------------------------------------
  -- 4. A covered window containing a ground stop reads true.
  -- ------------------------------------------------------------------
  insert into public.aviation_observations (airport, observed_at, ground_stop, program_count, worst_delay_minutes)
  select 'EWR', v_t - make_interval(mins => g * 60), g = 3, case when g = 3 then 1 else 0 end,
         case when g = 3 then 75 else null end
    from generate_series(0, 6) g;

  v_hit := public.aviation_ground_stop_in_window('EWR', v_t - interval '6 hours', v_t);
  if v_hit is not true then
    raise exception 'TEST FAILED: a real ground stop in a covered window should be true, got %', v_hit;
  end if;
  raise notice '  ok  a ground stop in a covered window reads true';

  -- worst_delay_minutes is null, never 0, when nothing stated minutes --
  -- the Number(null) === 0 trap, in SQL. An airport with a ground stop
  -- and no stated delay is not an airport running on time.
  if exists (select 1 from public.aviation_observations
              where airport = 'EWR' and not ground_stop and worst_delay_minutes = 0) then
    raise exception 'TEST FAILED: a quiet observation recorded 0 minutes rather than null';
  end if;
  raise notice '  ok  worst_delay_minutes is null when unstated, never 0';

  -- ------------------------------------------------------------------
  -- 5. THE RULE. A gap is not an answer.
  -- ------------------------------------------------------------------
  -- Observed at the edges only, with a five-hour hole in the middle --
  -- the shape of a run of failed hourly workflows. Nothing recorded a
  -- ground stop, and we are not entitled to say there wasn't one.
  insert into public.aviation_observations (airport, observed_at, ground_stop)
  values ('SFO', v_t - interval '6 hours', false),
         ('SFO', v_t,                      false);

  select * into v_cov from public.aviation_window_coverage('SFO', v_t - interval '6 hours', v_t);
  if v_cov.covered then
    raise exception 'TEST FAILED: a six-hour window with a five-hour hole reads as covered (gap %)', v_cov.max_gap_minutes;
  end if;

  v_hit := public.aviation_ground_stop_in_window('SFO', v_t - interval '6 hours', v_t);
  if v_hit is not null then
    raise exception 'TEST FAILED: an uncovered window answered % -- absence of evidence became evidence', v_hit;
  end if;
  raise notice '  ok  an uncovered window answers null, not false';

  -- A window SHORTER than the gap tolerance, with nothing in it at all.
  -- The first draft of aviation_window_coverage called this covered: with
  -- no observations the only gap it measured was the whole window, and a
  -- 2-hour window is under the 150-minute tolerance. So the ground-stop
  -- read answered `false` for a window nobody had looked at.
  select * into v_cov from public.aviation_window_coverage('MIA', v_t - interval '2 hours', v_t);
  if v_cov.observations <> 0 then
    raise exception 'TEST FAILED: fixture error, MIA should have no observations';
  end if;
  if v_cov.covered then
    raise exception 'TEST FAILED: a 2-hour window with ZERO observations reads as covered -- any window shorter than the tolerance inverts the guard';
  end if;
  if public.aviation_ground_stop_in_window('MIA', v_t - interval '2 hours', v_t) is not null then
    raise exception 'TEST FAILED: an unobserved short window answered instead of returning null';
  end if;
  raise notice '  ok  a short window with no observations is not covered';

  -- ------------------------------------------------------------------
  -- 6. Coverage counts the EDGES, not just the interior.
  -- ------------------------------------------------------------------
  -- A window observed only in its middle hour is not covered. Measuring
  -- interior gaps alone would call this fully observed.
  insert into public.aviation_observations (airport, observed_at, ground_stop)
  values ('LGA', v_t - interval '3 hours', false);
  select * into v_cov from public.aviation_window_coverage('LGA', v_t - interval '6 hours', v_t);
  if v_cov.covered then
    raise exception 'TEST FAILED: one observation in the middle of a six-hour window reads as covered';
  end if;
  raise notice '  ok  coverage counts the leading and trailing edges';

  -- ------------------------------------------------------------------
  -- 7. The SNA case: a notice is not a program.
  -- ------------------------------------------------------------------
  -- John Wayne's nightly noise curfew arrived under airportClosure in the
  -- real capture, with the same inner shape as three freeForm NOTAMs. A
  -- market keyed on notices resolves YES every day.
  insert into public.aviation_observations (airport, observed_at, ground_stop, program_count, notice_count)
  select 'SNA', v_t - make_interval(mins => g * 60), false, 0, 1
    from generate_series(0, 6) g;

  v_hit := public.aviation_ground_stop_in_window('SNA', v_t - interval '6 hours', v_t);
  if v_hit is not false then
    raise exception 'TEST FAILED: a standing curfew NOTAM produced %, not false', v_hit;
  end if;
  raise notice '  ok  a daily curfew NOTAM does not read as a ground stop';

  -- ------------------------------------------------------------------
  -- 8. The base rate refuses to price without covered history.
  -- ------------------------------------------------------------------
  select * into v_rate from public.aviation_base_rate('ZZZ', 6, 14);
  if v_rate.windows_evaluated <> 0 or v_rate.rate is not null then
    raise exception 'TEST FAILED: an airport with no history reported % windows and rate % -- a factory would price a market on nothing',
      v_rate.windows_evaluated, v_rate.rate;
  end if;
  raise notice '  ok  an airport with no observed history has no base rate (null, not 0)';

  -- And with real covered history it reports a real frequency over the
  -- windows it could actually evaluate.
  select * into v_rate from public.aviation_base_rate('EWR', 2, 14);
  if v_rate.windows_evaluated = 0 then
    raise exception 'TEST FAILED: EWR has seven hourly observations and evaluated no windows';
  end if;
  if v_rate.rate is null or v_rate.rate <= 0 then
    raise exception 'TEST FAILED: EWR had a real ground stop and its base rate is %', v_rate.rate;
  end if;
  raise notice '  ok  a covered airport reports a real empirical base rate (% over % windows)',
    v_rate.rate, v_rate.windows_evaluated;

  -- ------------------------------------------------------------------
  -- 9. The resolver refuses rather than resolving NO on a gap.
  -- ------------------------------------------------------------------
  perform set_config('request.jwt.claim.sub', v_obs::text, true);

  insert into public.markets (id, creator_id, question, description, status, closes_at, category)
  values ('85000000-0000-0000-0000-0000000000f1', v_obs,
          'Will EWR have a ground stop in the next 6 hours?', 'v85 fixture',
          'open', v_t + interval '1 hour', 'aviation')
  on conflict do nothing;

  insert into public.templated_markets (market_id, template, params, resolves_at)
  values ('85000000-0000-0000-0000-0000000000f1', 'aviation_ground_stop',
          jsonb_build_object('airport', 'SFO',
                             'window_from', (v_t - interval '6 hours')::text),
          v_t - interval '1 minute')
  on conflict do nothing;

  v_msg := null;
  begin
    perform public.resolve_templated_market('85000000-0000-0000-0000-0000000000f1');
  exception when others then
    v_msg := sqlerrm;
  end;

  if v_msg is null then
    raise exception 'TEST FAILED: the resolver settled a market whose window we never observed';
  end if;
  if position('absence of evidence' in v_msg) = 0 then
    raise exception 'TEST FAILED: the resolver failed for the wrong reason: %', v_msg;
  end if;
  raise notice '  ok  the resolver refuses a market whose window has an observation gap';

  -- Repointed at the covered airport, the same market resolves for real.
  update public.templated_markets
     set params = jsonb_build_object('airport', 'EWR',
                                     'window_from', (v_t - interval '6 hours')::text)
   where market_id = '85000000-0000-0000-0000-0000000000f1';

  perform public.resolve_templated_market('85000000-0000-0000-0000-0000000000f1');
  select status = 'pending_resolution' into v_ok
    from public.markets where id = '85000000-0000-0000-0000-0000000000f1';
  if not v_ok then
    raise exception 'TEST FAILED: a covered aviation market did not reach pending_resolution';
  end if;
  raise notice '  ok  a covered aviation market resolves through propose_resolution';

  -- ------------------------------------------------------------------
  -- 10. Grants. schema_v58's rule: anon-executable means gated or
  --     non-mutating. The writer mutates, so anon must not hold it.
  -- ------------------------------------------------------------------
  -- Resolved from pg_proc rather than written out, because the argument
  -- list is allowed to change in a later migration and this test tracks
  -- what is DEPLOYED, not what v85 shipped. schema_v86 adds four
  -- parameters, which needs a DROP -- and a DROP is exactly what silently
  -- discards the revoke below (v58's finding about v55), so hardcoding a
  -- signature here would have turned the check that catches it into a
  -- hard error that masks it.
  select count(*) into v_n from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname = 'record_aviation_observation';
  if v_n = 0 then
    raise exception 'TEST FAILED: record_aviation_observation does not exist -- this check is vacuous';
  end if;
  if exists (
    select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public' and p.proname = 'record_aviation_observation'
       and has_function_privilege('anon', p.oid, 'execute'))
  then
    raise exception 'TEST FAILED: anon can execute record_aviation_observation, which mutates';
  end if;
  if not has_function_privilege('authenticated',
       'public.aviation_base_rate(text,numeric,int,int)', 'execute') then
    raise exception 'TEST FAILED: authenticated lost execute on aviation_base_rate';
  end if;
  raise notice '  ok  the writer is revoked from anon and the reads are public';

  -- The three reads must be STABLE, which Postgres enforces as read-only:
  -- a measurement surface must not be able to change what it measures.
  if exists (
    select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public'
       and p.proname in ('aviation_window_coverage','aviation_ground_stop_in_window','aviation_base_rate')
       and p.provolatile = 'v')
  then
    raise exception 'TEST FAILED: an aviation read is VOLATILE and could write';
  end if;
  raise notice '  ok  every aviation read is STABLE, so it cannot write';

  perform set_config('request.jwt.claim.sub', '', true);
end $$;
