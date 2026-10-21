-- test_v86_aviation_programs.sql
--
-- Opens on the production case, the way the congress, moltbook and
-- threshold suites do: the live observer recorded BOS with a ground delay
-- at ~12:00Z on 2026-10-21 for a programme that did not start until
-- 17:00Z. Presence in the feed is not the fact the market is about.
--
-- Then the deduction this migration exists for, and its limits. The
-- asymmetry is the whole design and each half has its own assertion:
--
--   YES  a bracketing programme proves disruption at an unpolled instant,
--        with no coverage requirement at all.
--   NO   still requires real polling coverage. Absence of evidence is
--        never evidence of absence.
--
-- Airport codes here are deliberately disjoint from test_v85's (BOS, EWR,
-- SFO, MIA, LGA, SNA): the harness runs every test against ONE shared
-- database, which is what test_v67 was passing on luck for.

insert into auth.users (id, email, raw_user_meta_data) values
  ('86000000-0000-0000-0000-00000000000a', 'v86observer@foretell.local', '{"username":"v86observer"}'),
  ('86000000-0000-0000-0000-00000000000b', 'v86nobody@foretell.local',   '{"username":"v86nobody"}')
on conflict do nothing;

do $$
declare
  v_obs    uuid := '86000000-0000-0000-0000-00000000000a';
  v_nobody uuid := '86000000-0000-0000-0000-00000000000b';
  v_t      timestamptz := now();
  v_row record;
  v_hit boolean;
  v_n int;
  v_cov record;
begin
  update public.users set can_observe_aviation = true where id = v_obs;

  -- ------------------------------------------------------------------
  -- 1. The capability gate, on the new writer too.
  -- ------------------------------------------------------------------
  perform set_config('request.jwt.claim.sub', v_nobody::text, true);
  begin
    perform public.record_aviation_programs('[]'::jsonb);
    raise exception 'TEST FAILED: an account without can_observe_aviation recorded programmes';
  exception when others then
    if position('not authorized' in sqlerrm) = 0 then raise; end if;
  end;
  raise notice '  ok  an account without the capability cannot record programmes';

  perform set_config('request.jwt.claim.sub', v_obs::text, true);

  -- ------------------------------------------------------------------
  -- 2. THE IDENTITY. Two sightings of one programme are one row.
  -- ------------------------------------------------------------------
  -- The real measurement: the same BOS programme came back as
  -- f308c058-... from nasstatus and d7ba7245-... from the alpha host in
  -- the same minute, while its stated start was identical on both. If
  -- identity were keyed on the feed's `id`, every poll would mint a new
  -- row, no two sightings would ever be the same programme, and the
  -- bracketing below could never fire -- a silent no-op.
  v_n := public.record_aviation_programs(jsonb_build_array(jsonb_build_object(
    'airport', 'ORD', 'kind', 'ground_stop', 'in_effect', true,
    'program_id', 'f308c058-8524-4a34-aef5-4fb5c9e83bd3',
    'starts_at_raw', '2026-10-21T17:00:00Z',
    'issued_at_raw', '2026-10-21T11:34:53Z',
    'avg_delay_minutes', 55, 'max_delay_minutes', 279,
    'impacting_condition', 'runway construction',
    'program_type', 'GDP', 'center', 'ZBW',
    'advisory_url', 'https://www.fly.faa.gov/adv/x')));
  if v_n <> 1 then raise exception 'TEST FAILED: the first sighting recorded % rows', v_n; end if;

  v_n := public.record_aviation_programs(jsonb_build_array(jsonb_build_object(
    'airport', 'ORD', 'kind', 'ground_stop', 'in_effect', true,
    -- A DIFFERENT surrogate id for the identical programme.
    'program_id', 'd7ba7245-4eae-46d2-82ee-85e05c05981f',
    'starts_at_raw', '2026-10-21T17:00:00Z',
    'issued_at_raw', '2026-10-21T11:34:53Z',
    'avg_delay_minutes', 61, 'max_delay_minutes', 279)));

  select count(*) into v_n from public.aviation_programs where airport = 'ORD';
  if v_n <> 1 then
    raise exception 'TEST FAILED: two sightings of one programme produced % rows -- the feed id is being treated as a handle', v_n;
  end if;

  select * into v_row from public.aviation_programs where airport = 'ORD';
  if v_row.sightings <> 2 then
    raise exception 'TEST FAILED: sightings is %, not 2', v_row.sightings;
  end if;
  if array_length(v_row.feed_ids, 1) <> 2 then
    raise exception 'TEST FAILED: both surrogate ids should be recorded as evidence, got %', v_row.feed_ids;
  end if;
  if not v_row.anchored then
    raise exception 'TEST FAILED: a programme with a stated start is anchored';
  end if;
  if v_row.avg_delay_minutes <> 61 then
    raise exception 'TEST FAILED: the FAA revises delay figures as a programme runs; latest should win, got %', v_row.avg_delay_minutes;
  end if;
  if v_row.impacting_condition is distinct from 'runway construction' then
    raise exception 'TEST FAILED: a figure absent from the later sighting was blanked rather than kept, got %', v_row.impacting_condition;
  end if;
  raise notice '  ok  two sightings of one programme are one row, and both feed ids are kept';

  -- ------------------------------------------------------------------
  -- 3. ANNOUNCED IS NOT IN EFFECT.
  -- ------------------------------------------------------------------
  -- The production bug. A filed programme must not start the interval we
  -- vouch for, or the bracket would claim a delay across the five and a
  -- half hours BOS ran normally before its GDP began.
  v_n := public.record_aviation_programs(jsonb_build_array(jsonb_build_object(
    'airport', 'DFW', 'kind', 'ground_stop', 'in_effect', false,
    'starts_at_raw', '2026-10-21T17:00:00Z',
    'issued_at_raw', '2026-10-21T11:34:53Z')));
  select * into v_row from public.aviation_programs where airport = 'DFW';
  if v_row.first_in_effect_at is not null or v_row.last_in_effect_at is not null then
    raise exception 'TEST FAILED: a filed programme started the in-effect interval';
  end if;
  if v_row.sightings <> 1 or v_row.in_effect_sightings <> 0 then
    raise exception 'TEST FAILED: a filed sighting must be counted, just not as in-effect';
  end if;
  if public.aviation_program_bracketed('DFW', 'ground_stop', v_t - interval '1 hour', v_t) then
    raise exception 'TEST FAILED: a programme that was never in effect bracketed a window';
  end if;
  -- AND THE CASE THAT ACTUALLY SEPARATES THE TWO RULES. The one above
  -- does not: a single sighting taken now fails a bracket on timing
  -- alone, so bracketing on plain sightings instead of in-effect ones
  -- passed it. This is the real BOS shape -- a programme polled
  -- repeatedly across the five and a half hours it sat filed and had not
  -- started. Bracketing on sightings would claim a ground stop across an
  -- afternoon the airport ran normally.
  insert into public.aviation_observations (airport, observed_at, ground_stop)
  values ('IAH', v_t - interval '6 hours', false),
         ('IAH', v_t,                      false);

  insert into public.aviation_programs (
    program_key, program_ref, anchored, airport, kind,
    first_seen_at, last_seen_at, first_in_effect_at, last_in_effect_at,
    sightings, in_effect_sightings)
  values ('IAH:ground_stop:filed', 'filed', true, 'IAH', 'ground_stop',
          v_t - interval '6 hours', v_t, null, null, 5, 0);

  if public.aviation_program_bracketed('IAH', 'ground_stop',
       v_t - interval '5 hours', v_t - interval '1 hour') then
    raise exception 'TEST FAILED: a programme seen filed on both sides of a window bracketed it -- announced became in effect';
  end if;
  v_hit := public.aviation_ground_stop_in_window(
    'IAH', v_t - interval '5 hours', v_t - interval '1 hour');
  if v_hit is not null then
    raise exception 'TEST FAILED: a filed-only programme answered % for an uncovered window', v_hit;
  end if;
  raise notice '  ok  a programme seen filed across a whole window still vouches for nothing';

  raise notice '  ok  a filed programme is recorded but vouches for nothing';

  -- ------------------------------------------------------------------
  -- 4. THE HEADLINE. A bracket proves YES across a hole in the polling.
  -- ------------------------------------------------------------------
  -- The real cadence. Measured over eleven consecutive hourly workflow
  -- runs the mean gap was 4.9h and the MINIMUM 2.7h, so under v85 every
  -- window read uncovered and the resolver refused every market.
  --
  -- Here we polled at the window's edges and not in between, and on both
  -- of those polls the SAME ground stop was in effect. It was therefore
  -- in effect throughout -- a deduction from two of our own sightings,
  -- with no appeal to the feed's endTime, which can be cancelled early.
  insert into public.aviation_observations (airport, observed_at, ground_stop, program_count)
  values ('DEN', v_t - interval '6 hours', true, 1),
         ('DEN', v_t,                      true, 1);

  insert into public.aviation_programs (
    program_key, program_ref, anchored, airport, kind,
    first_seen_at, last_seen_at, first_in_effect_at, last_in_effect_at,
    sightings, in_effect_sightings)
  values ('DEN:ground_stop:anchor', 'anchor', true, 'DEN', 'ground_stop',
          v_t - interval '6 hours', v_t, v_t - interval '6 hours', v_t, 2, 2);

  -- Precondition, so the headline cannot pass for the wrong reason: the
  -- window really is NOT covered by polling alone.
  select * into v_cov from public.aviation_window_coverage(
    'DEN', v_t - interval '5 hours', v_t - interval '1 hour');
  if v_cov.covered then
    raise exception 'TEST FAILED: fixture error -- this window is covered, so it proves nothing about bracketing';
  end if;

  v_hit := public.aviation_ground_stop_in_window(
    'DEN', v_t - interval '5 hours', v_t - interval '1 hour');
  if v_hit is not true then
    raise exception 'TEST FAILED: a bracketing programme did not prove the unpolled window, got %', v_hit;
  end if;
  raise notice '  ok  a bracketing programme proves YES across a hole in the polling';

  -- ------------------------------------------------------------------
  -- 5. THE ASYMMETRY. It only ever proves YES.
  -- ------------------------------------------------------------------
  -- Same uncovered shape, no programme. This must still be null. If
  -- bracketing were allowed to settle the negative case too, a quiet
  -- programme table would turn every hole into a NO -- the exact defect
  -- schema_v85 exists to prevent, reintroduced by its own improvement.
  insert into public.aviation_observations (airport, observed_at, ground_stop)
  values ('SEA', v_t - interval '6 hours', false),
         ('SEA', v_t,                      false);

  v_hit := public.aviation_ground_stop_in_window(
    'SEA', v_t - interval '5 hours', v_t - interval '1 hour');
  if v_hit is not null then
    raise exception 'TEST FAILED: an uncovered window with no programme answered % -- absence became evidence', v_hit;
  end if;
  raise notice '  ok  with no programme, an uncovered window is still null, never false';

  -- ------------------------------------------------------------------
  -- 6. A cancelled programme cannot vouch for the rest of its window.
  -- ------------------------------------------------------------------
  -- This is why endTime is never evidence on its own: gsCancelReceivedTs
  -- exists precisely because a ground stop can be lifted early.
  insert into public.aviation_observations (airport, observed_at, ground_stop)
  values ('CLT', v_t - interval '6 hours', true),
         ('CLT', v_t,                      false);

  insert into public.aviation_programs (
    program_key, program_ref, anchored, airport, kind,
    first_seen_at, last_seen_at, first_in_effect_at, last_in_effect_at,
    sightings, in_effect_sightings, cancelled_at)
  values ('CLT:ground_stop:anchor', 'anchor', true, 'CLT', 'ground_stop',
          v_t - interval '6 hours', v_t, v_t - interval '6 hours', v_t, 2, 2,
          v_t - interval '4 hours');

  if public.aviation_program_bracketed('CLT', 'ground_stop',
       v_t - interval '5 hours', v_t - interval '1 hour') then
    raise exception 'TEST FAILED: a programme cancelled mid-window still bracketed it';
  end if;
  -- And the bracket before the cancellation is still good.
  if not public.aviation_program_bracketed('CLT', 'ground_stop',
       v_t - interval '5 hours', v_t - interval '4 hours') then
    raise exception 'TEST FAILED: the interval before the cancellation should still bracket';
  end if;
  raise notice '  ok  a cancelled programme vouches only up to its cancellation';

  -- ------------------------------------------------------------------
  -- 7. No anchor, no deduction.
  -- ------------------------------------------------------------------
  -- A programme the feed gave neither a start nor a publication time
  -- cannot be known to be the SAME programme across two sightings rather
  -- than two consecutive ones, so bracketing on it would invent evidence.
  v_n := public.record_aviation_programs(jsonb_build_array(jsonb_build_object(
    'airport', 'PHL', 'kind', 'ground_stop', 'in_effect', true,
    'program_id', 'some-surrogate')));
  select * into v_row from public.aviation_programs where airport = 'PHL';
  if v_row.anchored then
    raise exception 'TEST FAILED: a programme with no stated start or issue time was marked anchored';
  end if;
  update public.aviation_programs
     set first_in_effect_at = v_t - interval '6 hours', last_in_effect_at = v_t
   where airport = 'PHL';
  if public.aviation_program_bracketed('PHL', 'ground_stop',
       v_t - interval '5 hours', v_t - interval '1 hour') then
    raise exception 'TEST FAILED: an unanchored programme bracketed a window';
  end if;
  raise notice '  ok  an unanchored programme is recorded and may never bracket';

  -- ------------------------------------------------------------------
  -- 8. v85's behaviour is unchanged where it was right.
  -- ------------------------------------------------------------------
  -- aviation_ground_stop_in_window was REWRITTEN here rather than spliced
  -- -- the order of its checks is the asymmetry -- so the three answers
  -- it already gave correctly are asserted rather than assumed.
  insert into public.aviation_observations (airport, observed_at, ground_stop, program_count)
  select 'DCA', v_t - make_interval(mins => g * 60), false, 0 from generate_series(0, 6) g;
  if public.aviation_ground_stop_in_window('DCA', v_t - interval '6 hours', v_t) is not false then
    raise exception 'TEST FAILED: a covered quiet window no longer reads false';
  end if;

  insert into public.aviation_observations (airport, observed_at, ground_stop, program_count)
  select 'ATL', v_t - make_interval(mins => g * 60), g = 3, case when g = 3 then 1 else 0 end
    from generate_series(0, 6) g;
  if public.aviation_ground_stop_in_window('ATL', v_t - interval '6 hours', v_t) is not true then
    raise exception 'TEST FAILED: an in-window observation no longer reads true';
  end if;
  raise notice '  ok  covered-quiet still false and in-window still true after the rewrite';

  -- The base rate reads through the same function, so it inherits the
  -- bracketing automatically. ONE definition, not two that can drift.
  select count(*) into v_n from public.aviation_base_rate('DEN', 4, 1) r
   where r.windows_evaluated > 0;
  if v_n <> 1 then
    raise exception 'TEST FAILED: the base rate evaluated no windows for a bracketed airport';
  end if;
  raise notice '  ok  the empirical base rate reads through the same window function';

  -- ------------------------------------------------------------------
  -- 9. The promoted columns: avg and max are different markets.
  -- ------------------------------------------------------------------
  perform public.record_aviation_observation(
    p_airport => 'ORD', p_ground_delay => true,
    p_worst_delay_minutes => 279, p_avg_delay_minutes => 55,
    p_max_delay_minutes => 279, p_impacting_condition => 'runway construction',
    p_program_count => 1, p_announced_count => 2);

  select * into v_row from public.aviation_observations
   where airport = 'ORD' order by observed_at desc limit 1;
  if v_row.avg_delay_minutes <> 55 or v_row.max_delay_minutes <> 279 then
    raise exception 'TEST FAILED: avg and max were not stored apart (% / %)',
      v_row.avg_delay_minutes, v_row.max_delay_minutes;
  end if;
  if v_row.avg_delay_minutes = v_row.max_delay_minutes then
    raise exception 'TEST FAILED: fixture error -- this proves nothing unless the two figures differ';
  end if;
  if v_row.impacting_condition is distinct from 'runway construction' then
    raise exception 'TEST FAILED: the feed''s own stated cause was not stored';
  end if;
  if v_row.announced_count <> 2 or v_row.program_count <> 1 then
    raise exception 'TEST FAILED: announced programmes were folded into program_count';
  end if;
  raise notice '  ok  avg, max and the stated cause are columns, and announced is kept apart';

  -- ------------------------------------------------------------------
  -- 10. Health: can this airport carry a market yet?
  -- ------------------------------------------------------------------
  select * into v_row from public.aviation_observer_health(8) h where h.airport = 'DCA';
  if v_row.airport is null then
    raise exception 'TEST FAILED: observer health reported nothing for an airport with observations';
  end if;
  if not v_row.covered then
    raise exception 'TEST FAILED: hourly observations across eight hours should read covered, gap %',
      v_row.max_gap_minutes;
  end if;
  select * into v_row from public.aviation_observer_health(8) h where h.airport = 'SEA';
  if v_row.covered then
    raise exception 'TEST FAILED: two observations six hours apart should not read covered';
  end if;
  raise notice '  ok  observer health distinguishes a watched airport from a barely-watched one';

  perform set_config('request.jwt.claim.sub', '', true);
end $$;

-- ------------------------------------------------------------------
-- 11. Structural rules this migration had to obey.
-- ------------------------------------------------------------------
do $$
declare v_n int;
begin
  -- schema_v62: an argument-list change needs a DROP. `create or replace`
  -- with extra parameters leaves the old signature live beside the new
  -- one and PostgREST then refuses every call as ambiguous.
  select count(*) into v_n from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname = 'record_aviation_observation';
  if v_n <> 1 then
    raise exception 'TEST FAILED: record_aviation_observation exists in % signatures', v_n;
  end if;
  raise notice '  ok  the writer was dropped before being recreated, not overloaded';

  -- schema_v58: a DROP discards grants and the recreation defaults to
  -- EXECUTE TO PUBLIC. Both writers mutate, so anon must not hold them.
  if has_function_privilege('anon',
       'public.record_aviation_observation(text,boolean,boolean,boolean,boolean,boolean,numeric,int,int,jsonb,numeric,numeric,text,int)',
       'EXECUTE') then
    raise exception 'TEST FAILED: the DROP lost record_aviation_observation''s revoke -- anon can execute a writer';
  end if;
  if has_function_privilege('anon', 'public.record_aviation_programs(jsonb)', 'EXECUTE') then
    raise exception 'TEST FAILED: anon can execute record_aviation_programs';
  end if;
  if not has_function_privilege('authenticated',
       'public.record_aviation_observation(text,boolean,boolean,boolean,boolean,boolean,numeric,int,int,jsonb,numeric,numeric,text,int)',
       'EXECUTE') then
    raise exception 'TEST FAILED: authenticated lost the writer entirely';
  end if;
  if not has_function_privilege('anon',
       'public.aviation_program_bracketed(text,text,timestamptz,timestamptz)', 'EXECUTE') then
    raise exception 'TEST FAILED: the reads must stay public -- recomputability is the premise';
  end if;
  raise notice '  ok  the writers are revoked from anon and the reads stay public';
end $$;
