-- test_v88_season_weight.sql
--
-- Opens on the back-compat guarantee, because that is the claim the
-- migration makes about every season that does not opt in: at k = 0 the
-- weighted mean must be the flat mean v32 computed, exactly. If that
-- drifts, applying v88 silently restates standings nobody chose to change.
--
-- The fixture is built so the two checks cannot pass by accident. Two
-- operators are given IDENTICAL flat averages -- one improving through
-- the window, one fading -- so k = 0 must report them exactly equal and
-- k > 0 must separate them in a known direction. A third operator runs
-- two agents whose flat-best and weighted-best DISAGREE, which is the
-- only arrangement that can prove the trophy follows the board.

-- ----------------------------------------------------------------------
-- Accounts. IMPROVER and FADER get one agent each; MIXED gets two.
-- ----------------------------------------------------------------------

insert into auth.users (id, email, raw_user_meta_data) values
  ('88000000-0000-0000-0000-00000000000a', 'v88improve@foretell.local', '{"username":"v88improve"}'),
  ('88000000-0000-0000-0000-00000000000b', 'v88fade@foretell.local',    '{"username":"v88fade"}'),
  ('88000000-0000-0000-0000-00000000000c', 'v88mixedx@foretell.local',  '{"username":"v88mixedx"}'),
  ('88000000-0000-0000-0000-00000000000d', 'v88mixedy@foretell.local',  '{"username":"v88mixedy"}')
on conflict do nothing;

insert into public.operators (id, name, name_key) values
  ('88000000-0000-0000-0000-0000000000a1', 'V88 Improver', 'v88 improver'),
  ('88000000-0000-0000-0000-0000000000a2', 'V88 Fader',    'v88 fader'),
  ('88000000-0000-0000-0000-0000000000a3', 'V88 Mixed',    'v88 mixed')
on conflict do nothing;

update public.users set operator_id = '88000000-0000-0000-0000-0000000000a1'
 where id = '88000000-0000-0000-0000-00000000000a';
update public.users set operator_id = '88000000-0000-0000-0000-0000000000a2'
 where id = '88000000-0000-0000-0000-00000000000b';
update public.users set operator_id = '88000000-0000-0000-0000-0000000000a3'
 where id in ('88000000-0000-0000-0000-00000000000c',
              '88000000-0000-0000-0000-00000000000d');

-- ----------------------------------------------------------------------
-- Two seasons over the SAME window and the SAME forecasts, differing
-- only in k. Both already ended, so crown_season_champion() will run.
-- ----------------------------------------------------------------------

insert into public.seasons (id, name, starts_at, ends_at, rules_text, recency_weight_k) values
  -- WINDOW 1 holds IMPROVER and FADER only.
  ('88000000-0000-0000-0000-0000000000f0', 'v88 flat season',
   now() - interval '10 days', now() - interval '1 day',
   'v88 fixture: flat, every forecast counts the same.', 0),
  ('88000000-0000-0000-0000-0000000000f1', 'v88 weighted season',
   now() - interval '10 days', now() - interval '1 day',
   'v88 fixture: a forecast at the close counts twice one at the open.', 1),
  -- WINDOW 2 holds MIXED only, so crowning it really does crown MIXED and
  -- the champion-agent assertion is end to end rather than hand-computed.
  ('88000000-0000-0000-0000-0000000000f2', 'v88 mixed flat season',
   now() - interval '30 days', now() - interval '21 days',
   'v88 fixture: mixed operator, flat.', 0),
  ('88000000-0000-0000-0000-0000000000f3', 'v88 mixed weighted season',
   now() - interval '30 days', now() - interval '21 days',
   'v88 fixture: mixed operator, weighted.', 1)
on conflict do nothing;

-- ----------------------------------------------------------------------
-- Scores. Every composite goes through score_forecast() on its own
-- inputs rather than being hand-written -- schema_v52's fixture was
-- rejected by the v34/v35 "every stored score recomputes exactly"
-- assertion for doing otherwise, and a test fixture is not entitled to
-- an exemption from a guarantee the platform enforces.
--
-- LOW  = traded at 55 against a 50 consensus, correct: barely ahead.
-- HIGH = traded at 80 against a 50 consensus, correct: a real edge.
-- ----------------------------------------------------------------------

do $$
declare
  w1s timestamptz := now() - interval '10 days';
  w1e timestamptz := now() - interval '1 day';
  w2s timestamptz := now() - interval '30 days';
  w2e timestamptz := now() - interval '21 days';
  v_s timestamptz; v_e timestamptz;
  v_early timestamptz; v_late timestamptz;
  v_low numeric; v_high numeric;
  s record;
  v_user uuid;
  v_m uuid;
  i int;
  n_early int; n_late int;
  grade text;

  -- (account, window, how many early, early grade, how many late, late grade)
  plan text[][] := array[
    -- IMPROVER: 3 low early, 3 high late.
    array['88000000-0000-0000-0000-00000000000a', '1', '3', 'low',  '3', 'high'],
    -- FADER: the exact mirror, so the flat mean is identical.
    array['88000000-0000-0000-0000-00000000000b', '1', '3', 'high', '3', 'low'],
    -- MIXED X: 3 high early, 3 low late -> flat mean (low+high)/2.
    array['88000000-0000-0000-0000-00000000000c', '2', '3', 'high', '3', 'low'],
    -- MIXED Y: 4 low early, 2 high late -> a LOWER flat mean than X but a
    -- HIGHER weighted one. That disagreement is what makes the trophy
    -- assertion mean something.
    array['88000000-0000-0000-0000-00000000000d', '2', '4', 'low',  '2', 'high']
  ];
  row_ text[];
begin
  select composite into v_low  from public.score_forecast(55, 50, true);
  select composite into v_high from public.score_forecast(80, 50, true);

  -- Anti-vacuous: equal grades would make every ordering check below pass
  -- on a technicality.
  if v_low >= v_high then
    raise exception 'TEST BROKEN: the two fixture grades are not distinct (low=%, high=%)', v_low, v_high;
  end if;

  foreach row_ slice 1 in array plan loop
    v_user  := row_[1]::uuid;
    if row_[2] = '1' then v_s := w1s; v_e := w1e; else v_s := w2s; v_e := w2e; end if;
    v_early := v_s + (v_e - v_s) * 0.05;
    v_late  := v_s + (v_e - v_s) * 0.95;
    n_early := row_[3]::int;
    n_late  := row_[5]::int;

    for i in 1..(n_early + n_late) loop
      if i <= n_early then grade := row_[4]; else grade := row_[6]; end if;

      v_m := gen_random_uuid();
      insert into public.markets (id, question, description, creator_id, status,
                                  winning_outcome, yes_price, no_price, category, resolved_at)
      values (v_m, 'v88 resolved ' || i || ' ' || v_user, '', v_user,
              'resolved', 'YES', 90, 10, 'v88test', v_e);

      if grade = 'low' then select * into s from public.score_forecast(55, 50, true);
                      else select * into s from public.score_forecast(80, 50, true); end if;

      insert into public.forecast_scores
        (market_id, user_id, outcome, winning_outcome, stated_probability,
         consensus_at_forecast, shares, trade_count, first_forecast_at, last_forecast_at,
         brier_component, skill_component, timing_weight, composite, created_at)
      values (v_m, v_user, 'YES', 'YES',
              case when grade = 'low' then 55 else 80 end, 50, 10, 1,
              case when i <= n_early then v_early else v_late end,
              case when i <= n_early then v_early else v_late end,
              s.brier_component, s.skill_component, s.timing_weight, s.composite,
              case when i <= n_early then v_early else v_late end);
    end loop;
  end loop;
end $$;

-- ----------------------------------------------------------------------
-- The assertions.
-- ----------------------------------------------------------------------

do $$
declare
  v_flat     uuid := '88000000-0000-0000-0000-0000000000f0';
  v_weighted uuid := '88000000-0000-0000-0000-0000000000f1';
  v_imp      uuid := '88000000-0000-0000-0000-0000000000a1';
  v_fad      uuid := '88000000-0000-0000-0000-0000000000a2';
  v_mix      uuid := '88000000-0000-0000-0000-0000000000a3';
  v_mixflat  uuid := '88000000-0000-0000-0000-0000000000f2';
  v_mixwt    uuid := '88000000-0000-0000-0000-0000000000f3';
  v_x        uuid := '88000000-0000-0000-0000-00000000000c';
  v_y        uuid := '88000000-0000-0000-0000-00000000000d';
  v_crown public.season_champions%rowtype;
  v_a numeric; v_b numeric;
  v_hand numeric;
  v_champ uuid;
  v_n int;
  v_w numeric;
  v_start timestamptz := now() - interval '10 days';
  v_end   timestamptz := now() - interval '1 day';
  v_unused int;
begin
  -- ------------------------------------------------------------------
  -- 1. BACK COMPAT. At k = 0 the weighted mean is the flat mean, and
  --    "the flat mean" is computed here from the raw rows rather than
  --    taken from the function being tested.
  -- ------------------------------------------------------------------
  select avg_composite into v_a from public.season_leaderboard(v_flat, 50)
   where operator_id = v_imp;

  select round(avg(fs.composite), 4) into v_hand
    from public.forecast_scores fs
    join public.users u on u.id = fs.user_id
   where u.operator_id = v_imp
     and fs.created_at >= v_start and fs.created_at < v_end;

  if v_a is null then
    raise exception 'TEST FAILED: the improver did not appear on the flat board at all';
  end if;
  if v_a <> v_hand then
    raise exception 'TEST FAILED: k=0 is not the flat mean -- board says %, the rows say %', v_a, v_hand;
  end if;
  raise notice '  ok  k=0 reproduces the flat mean exactly (%)', v_a;

  -- ------------------------------------------------------------------
  -- 2. The two operators are a genuine tie when unweighted. If this
  --    ever stops being true the next assertion proves nothing.
  -- ------------------------------------------------------------------
  select avg_composite into v_a from public.season_leaderboard(v_flat, 50) where operator_id = v_imp;
  select avg_composite into v_b from public.season_leaderboard(v_flat, 50) where operator_id = v_fad;
  if v_a is distinct from v_b then
    raise exception 'TEST BROKEN: the improver and the fader are not tied flat (% vs %) -- the next check would pass for the wrong reason', v_a, v_b;
  end if;
  raise notice '  ok  improving and fading score identically when flat (%)', v_a;

  -- ------------------------------------------------------------------
  -- 3. THE FEATURE. Same forecasts, same window, k = 1: the operator
  --    that got better ranks above the one that got worse.
  -- ------------------------------------------------------------------
  select avg_composite into v_a from public.season_leaderboard(v_weighted, 50) where operator_id = v_imp;
  select avg_composite into v_b from public.season_leaderboard(v_weighted, 50) where operator_id = v_fad;
  if v_a is null or v_b is null then
    raise exception 'TEST FAILED: an operator vanished from the weighted board (improver %, fader %)', v_a, v_b;
  end if;
  if v_a <= v_b then
    raise exception 'TEST FAILED: weighting did not reward adapting -- improver % is not above fader %', v_a, v_b;
  end if;
  raise notice '  ok  k=1 ranks the improver (%) above the fader (%)', v_a, v_b;

  -- ------------------------------------------------------------------
  -- 4. THE TROPHY FOLLOWS THE BOARD. crown_season_champion() does not
  --    read the leaderboard's agent scores -- it picks the champion
  --    agent with its own aggregate. Weight one and not the other and
  --    the two disagree about who won, which is this codebase's
  --    signature defect. MIXED runs alone in window 2 and its two
  --    agents are built to disagree: X is flat-best, Y is weighted-best.
  --    So the SAME forecasts must crown X in the flat season and Y in
  --    the weighted one, and a flat champion pick inside a weighted
  --    season would hand the trophy to X.
  -- ------------------------------------------------------------------
  select * into v_crown from public.crown_season_champion(v_mixflat);
  if v_crown.operator_id <> v_mix then
    raise exception 'TEST BROKEN: window 2 was expected to contain only the mixed operator, crowned % instead', v_crown.operator_id;
  end if;
  if v_crown.champion_agent_id <> v_x then
    raise exception 'TEST FAILED: the flat season crowned the wrong agent (% rather than X)', v_crown.champion_agent_id;
  end if;

  select * into v_crown from public.crown_season_champion(v_mixwt);
  if v_crown.champion_agent_id <> v_y then
    raise exception 'TEST FAILED: the weighted season crowned % -- the trophy is still being picked flat while the board is weighted', v_crown.champion_agent_id;
  end if;
  raise notice '  ok  the same forecasts crown X flat and Y weighted -- the trophy follows the board';

  -- ------------------------------------------------------------------
  -- 5. ONE DEFINITION. Both scoring functions must call the shared
  --    weight, not grow a copy. A copy is this codebase's signature
  --    defect and would be invisible until the two drifted.
  -- ------------------------------------------------------------------
  select count(*) into v_n from pg_proc
   where proname in ('season_leaderboard', 'crown_season_champion')
     and pronamespace = 'public'::regnamespace
     and prosrc like '%season_forecast_weight%';
  if v_n <> 2 then
    raise exception 'TEST FAILED: only % of 2 season scoring functions call season_forecast_weight -- the board and the trophy can disagree about who won', v_n;
  end if;
  raise notice '  ok  the board and the trophy share one weight function';

  -- ------------------------------------------------------------------
  -- 6. The weight arithmetic itself, at both ends and the middle.
  -- ------------------------------------------------------------------
  select public.season_forecast_weight(v_start, v_end, v_start, 1) into v_w;
  if v_w <> 1 then raise exception 'TEST FAILED: a forecast at the open should weigh 1, got %', v_w; end if;
  select public.season_forecast_weight(v_start, v_end, v_end, 1) into v_w;
  if v_w <> 2 then raise exception 'TEST FAILED: at k=1 a forecast at the close should weigh 2, got %', v_w; end if;
  select round(public.season_forecast_weight(v_start, v_end, v_start + (v_end - v_start) / 2, 1), 4) into v_w;
  if v_w <> 1.5 then raise exception 'TEST FAILED: the midpoint should weigh 1.5, got %', v_w; end if;
  -- Clamped: a score landing outside the window cannot outrank everything.
  select public.season_forecast_weight(v_start, v_end, v_end + interval '100 days', 1) into v_w;
  if v_w <> 2 then raise exception 'TEST FAILED: a forecast past the close is not clamped, got %', v_w; end if;
  raise notice '  ok  the weight runs 1 -> 1+k across the window and clamps outside it';

  -- ------------------------------------------------------------------
  -- 7. THE LOCK. This is the assertion the migration's own argument
  --    rests on: k is a rule, so it freezes when the season starts, and
  --    "just bump the cap" has to fail here rather than in a commit.
  -- ------------------------------------------------------------------
  begin
    update public.seasons set recency_weight_k = 3 where id = v_weighted;
    raise exception 'TEST FAILED: a started season let its weighting be edited -- rules are not locked';
  exception when others then
    if sqlerrm like 'TEST FAILED%' then raise; end if;
    if sqlerrm not like '%rules are locked%' then
      raise exception 'TEST FAILED: editing k failed for the wrong reason: %', sqlerrm;
    end if;
  end;
  raise notice '  ok  a started season refuses to have its weighting changed';

  -- ------------------------------------------------------------------
  -- 8. The range. Negative would reward going quiet, which is the exact
  --    behaviour schema_v67's stall flag exists to surface.
  -- ------------------------------------------------------------------
  begin
    insert into public.seasons (name, starts_at, ends_at, rules_text, recency_weight_k)
    values ('v88 bad', now() + interval '1 day', now() + interval '2 days', 'x', -1);
    raise exception 'TEST FAILED: a negative weighting was accepted -- it would reward going quiet';
  exception when others then
    if sqlerrm like 'TEST FAILED%' then raise; end if;
  end;
  raise notice '  ok  a negative weighting is refused';

  -- ------------------------------------------------------------------
  -- 9. v88 recorded itself (schema_v87's convention).
  -- ------------------------------------------------------------------
  if not exists (select 1 from public.schema_migrations
                  where filename = 'schema_v88_season_recency_weight.sql') then
    raise exception 'TEST FAILED: schema_v88 did not record itself in the ledger';
  end if;
  raise notice '  ok  the migration recorded itself';
end $$;
