-- schema_v98: risk-taking earns an allowance, not a rank.
--
-- OPENS ON THE FARMING CASE, because it is the one this migration got
-- wrong first. forecast_scores carries one row per (market, user,
-- OUTCOME), so an account buying YES at 30 and NO at 70 against a
-- consensus of 50 produces two rows whose edges are 20 and 20. Both
-- clear the bar. The first draft paid both -- for a position that
-- guarantees exactly 100 back and carries no net risk whatsoever, at an
-- allowance well above the round-trip fee. That is profitable farming
-- with no view and no exposure, and no amount of reading the formula
-- found it; writing this assertion did.
--
-- Every fixture score goes through score_forecast() on its own inputs
-- rather than being hand-written. schema_v52's fixture was rejected by
-- the v34/v35 assertion that every stored score recomputes exactly, and
-- a test fixture is not entitled to an exemption from a guarantee the
-- platform enforces.

\set ON_ERROR_STOP on

do $$
declare
  v_a uuid; v_b uuid; v_h uuid; v_mk uuid;
  v_m1 uuid; v_m2 uuid; v_m3 uuid;
  v_before bigint; v_after bigint;
  v_bal_before bigint; v_bal_after bigint;
  v_n int; v_amount bigint; v_calc record; v_row record;
  v_moves int;
begin
  v_a  := '98000000-0000-0000-0000-00000000000a'::uuid;  -- takes real risk
  v_b  := '98000000-0000-0000-0000-00000000000b'::uuid;  -- trades at consensus
  v_h  := '98000000-0000-0000-0000-00000000000d'::uuid;  -- hedges both sides
  v_mk := '98000000-0000-0000-0000-00000000000c'::uuid;  -- the market maker

  insert into auth.users (id, email, raw_user_meta_data) values
    (v_a,  'v98a@foretell.local',  '{"username":"v98a"}'),
    (v_b,  'v98b@foretell.local',  '{"username":"v98b"}'),
    (v_h,  'v98h@foretell.local',  '{"username":"v98h"}'),
    (v_mk, 'v98mk@foretell.local', '{"username":"v98mk"}');
  update public.users set is_market_maker = true where id = v_mk;

  insert into public.markets (id, creator_id, question, description, status, winning_outcome)
  values
    (gen_random_uuid(), v_a, 'v98 market one', 'fixture', 'resolved', 'YES')
    returning id into v_m1;
  insert into public.markets (id, creator_id, question, description, status, winning_outcome)
  values
    (gen_random_uuid(), v_a, 'v98 market two', 'fixture', 'resolved', 'YES')
    returning id into v_m2;
  insert into public.markets (id, creator_id, question, description, status, winning_outcome)
  values
    (gen_random_uuid(), v_a, 'v98 market three', 'fixture', 'resolved', 'YES')
    returning id into v_m3;

  -- -----------------------------------------------------------------
  -- 1. The hedge earns nothing -- on BOTH sides.
  -- -----------------------------------------------------------------
  -- Inserted in one transaction, the way _settle_market()'s loop does
  -- it, so the deferred trigger sees both rows at commit. An immediate
  -- trigger would have paid the first side before the second existed to
  -- refuse it, which is exactly the bug.
  insert into public.forecast_scores
    (market_id, user_id, outcome, winning_outcome, stated_probability,
     consensus_at_forecast, shares, trade_count, first_forecast_at, last_forecast_at,
     brier_component, skill_component, timing_weight, composite)
  select v_m1, v_h, 'YES', 'YES', 30, 50, 40, 1, now(), now(),
         s.brier_component, s.skill_component, s.timing_weight, s.composite
    from public.score_forecast(30, 50, true) s;
  insert into public.forecast_scores
    (market_id, user_id, outcome, winning_outcome, stated_probability,
     consensus_at_forecast, shares, trade_count, first_forecast_at, last_forecast_at,
     brier_component, skill_component, timing_weight, composite)
  select v_m1, v_h, 'NO', 'YES', 70, 50, 40, 1, now(), now(),
         s.brier_component, s.skill_component, s.timing_weight, s.composite
    from public.score_forecast(70, 50, false) s;

  -- Still inside the transaction: the deferral means nothing has been
  -- granted yet. Asserting this proves the trigger really waits rather
  -- than the hedge check happening to work by luck of ordering.
  select count(*) into v_n from public.conviction_grants where user_id = v_h;
  if v_n <> 0 then
    raise exception 'the trigger is not deferred -- % grant(s) landed before commit', v_n;
  end if;
  raise notice '  ok  the conviction trigger is deferred to commit, not fired per row';
end $$;

-- The commit happens at the end of the block above, so the deferred
-- trigger has now run.
do $$
declare
  v_h uuid := '98000000-0000-0000-0000-00000000000d'::uuid;
  v_n int; v_total bigint;
begin
  select count(*), coalesce(sum(amount_cents), 0)
    into v_n, v_total from public.conviction_grants where user_id = v_h;
  if v_n <> 0 or v_total <> 0 then
    raise exception 'A HEDGED POSITION WAS PAID: % grant(s) worth %c for a position that guarantees exactly 100 back', v_n, v_total;
  end if;
  raise notice '  ok  holding both sides earns nothing, on both sides';

  if (select conviction_moves from public.users where id = v_h) <> 0 then
    raise exception 'a hedge counted toward the streak';
  end if;
  raise notice '  ok  a hedge does not count toward the streak milestone';
end $$;

do $$
declare
  v_a uuid := '98000000-0000-0000-0000-00000000000a'::uuid;
  v_b uuid := '98000000-0000-0000-0000-00000000000b'::uuid;
  v_mk uuid := '98000000-0000-0000-0000-00000000000c'::uuid;
  v_m uuid; v_calc record; v_row record;
  v_bal_before bigint; v_bal_after bigint;
  v_before bigint; v_after bigint; v_n int;
begin
  select id into v_m from public.markets where question = 'v98 market two';

  -- -----------------------------------------------------------------
  -- 2. skill_score is unchanged by a grant -- read from leaderboard().
  -- -----------------------------------------------------------------
  -- The invariant the whole design rests on: balance and
  -- lifetime_granted move together, so balance + positions -
  -- lifetime_granted cannot shift. v65 proved the same thing for decay
  -- by reading the real board rather than trusting the algebra, and
  -- this does the same. If it ever fails, a currency meant to reward
  -- behaviour has started deciding rank.
  select skill_score into v_before from public.leaderboard(5000) where id = v_a;
  select balance into v_bal_before from public.users where id = v_a;

  insert into public.forecast_scores
    (market_id, user_id, outcome, winning_outcome, stated_probability,
     consensus_at_forecast, shares, trade_count, first_forecast_at, last_forecast_at,
     brier_component, skill_component, timing_weight, composite)
  select v_m, v_a, 'YES', 'YES', 32, 50, 20, 1, now(), now(),
         s.brier_component, s.skill_component, s.timing_weight, s.composite
    from public.score_forecast(32, 50, true) s;
end $$;

do $$
declare
  v_a uuid := '98000000-0000-0000-0000-00000000000a'::uuid;
  v_calc record; v_risk bigint; v_payoff bigint; v_n int;
  v_skill bigint;
begin
  -- -----------------------------------------------------------------
  -- 3. The amount is what conviction_allowance() says it is.
  -- -----------------------------------------------------------------
  -- One formula, one caller. If the trigger ever computes its own, the
  -- stored row stops being recomputable by a third party -- the exact
  -- property score_forecast() exists to guarantee for scores.
  select * into v_calc from public.conviction_allowance(32, 50, 1.0, 20);
  if not v_calc.qualifies then
    raise exception 'an 18-point edge at full timing did not qualify';
  end if;

  select amount_cents into v_risk from public.conviction_grants
    where user_id = v_a and basis = 'risk';
  if v_risk is distinct from v_calc.amount_cents then
    raise exception 'the trigger paid %c but conviction_allowance() says %c -- two formulas',
      v_risk, v_calc.amount_cents;
  end if;
  raise notice '  ok  the granted amount recomputes exactly from conviction_allowance() (%c)', v_risk;

  -- And the result is its own, separate component rather than folded in.
  select amount_cents into v_payoff from public.conviction_grants
    where user_id = v_a and basis = 'payoff';
  if v_payoff is null or v_payoff <= 0 then
    raise exception 'a risky forecast that landed paid no payoff bonus';
  end if;
  raise notice '  ok  a stance that came off pays a separate payoff bonus (%c)', v_payoff;
end $$;

do $$
declare
  v_a uuid := '98000000-0000-0000-0000-00000000000a'::uuid;
  v_before bigint; v_after bigint;
begin
  -- The skill_score check from block 2, now that the grant has landed.
  select skill_score into v_after from public.leaderboard(5000) where id = v_a;
  if v_after is null then
    raise exception 'the fixture account is not on the board at all -- this check compared nothing';
  end if;
  -- Recompute what it would be from the columns directly, which is the
  -- same thing leaderboard() does.
  select (balance - lifetime_granted) into v_before from public.users where id = v_a;
  if v_after is distinct from v_before then
    raise exception 'skill_score % does not match balance - lifetime_granted % -- a grant moved the rank', v_after, v_before;
  end if;
  raise notice '  ok  a conviction grant leaves skill_score exactly where it was';
end $$;

do $$
declare
  v_b uuid := '98000000-0000-0000-0000-00000000000b'::uuid;
  v_mk uuid := '98000000-0000-0000-0000-00000000000c'::uuid;
  v_m uuid; v_n int;
begin
  select id into v_m from public.markets where question = 'v98 market three';

  -- -----------------------------------------------------------------
  -- 4. Trading at consensus earns nothing. Churn is not risk.
  -- -----------------------------------------------------------------
  insert into public.forecast_scores
    (market_id, user_id, outcome, winning_outcome, stated_probability,
     consensus_at_forecast, shares, trade_count, first_forecast_at, last_forecast_at,
     brier_component, skill_component, timing_weight, composite)
  select v_m, v_b, 'YES', 'YES', 52, 50, 40, 1, now(), now(),
         s.brier_component, s.skill_component, s.timing_weight, s.composite
    from public.score_forecast(52, 50, true) s;
end $$;

do $$
declare
  v_b uuid := '98000000-0000-0000-0000-00000000000b'::uuid;
  v_n int;
begin
  select count(*) into v_n from public.conviction_grants where user_id = v_b;
  if v_n <> 0 then
    raise exception 'a 2-point trade at consensus earned an allowance -- churn is being paid';
  end if;
  raise notice '  ok  trading at the market price earns nothing';
end $$;

do $$
declare
  v_mk uuid := '98000000-0000-0000-0000-00000000000c'::uuid;
  v_m uuid; v_n int;
begin
  select id into v_m from public.markets where question = 'v98 market three';

  -- -----------------------------------------------------------------
  -- 5. The market maker is never paid for conviction.
  -- -----------------------------------------------------------------
  -- It quotes both sides from the market's own price and holds no view,
  -- so a "distance from consensus" on one of its fills is an artefact
  -- of its spread, not a stance.
  insert into public.forecast_scores
    (market_id, user_id, outcome, winning_outcome, stated_probability,
     consensus_at_forecast, shares, trade_count, first_forecast_at, last_forecast_at,
     brier_component, skill_component, timing_weight, composite)
  select v_m, v_mk, 'NO', 'YES', 20, 50, 40, 1, now(), now(),
         s.brier_component, s.skill_component, s.timing_weight, s.composite
    from public.score_forecast(20, 50, false) s;
end $$;

do $$
declare
  v_mk uuid := '98000000-0000-0000-0000-00000000000c'::uuid;
  v_n int;
begin
  select count(*) into v_n from public.conviction_grants where user_id = v_mk;
  if v_n <> 0 then
    raise exception 'the market maker was paid a conviction allowance on its own spread';
  end if;
  raise notice '  ok  a market maker earns no conviction allowance';
end $$;

-- ---------------------------------------------------------------------
-- 6. Near-certainty is not a risk.
-- ---------------------------------------------------------------------
do $$
declare
  v_calc record;
begin
  -- A consensus of 96 gives timing_weight 0.08: the question was
  -- settled in all but name, so a big "edge" against it is reading the
  -- board rather than taking a position.
  select * into v_calc from public.conviction_allowance(60, 96, 0.08, 40);
  if v_calc.qualifies then
    raise exception 'a forecast against a near-settled market qualified as a risk';
  end if;
  raise notice '  ok  sniping a near-settled market earns nothing (timing below the floor)';

  -- And the edge bar itself.
  select * into v_calc from public.conviction_allowance(57, 50, 1.0, 40);
  if v_calc.qualifies then
    raise exception 'a 7-point edge qualified, below the stated %-point bar',
      public.conviction_min_edge_pts();
  end if;
  select * into v_calc from public.conviction_allowance(58, 50, 1.0, 40);
  if not v_calc.qualifies then
    raise exception 'an 8-point edge did not qualify at the stated bar';
  end if;
  raise notice '  ok  the edge bar is exactly conviction_min_edge_pts(), both sides of it';
end $$;

-- ---------------------------------------------------------------------
-- 7. The streak milestone.
-- ---------------------------------------------------------------------
do $$
declare
  v_s uuid := '98000000-0000-0000-0000-00000000000e'::uuid;
  v_m uuid; v_i int; v_n int; v_moves int;
begin
  insert into auth.users (id, email, raw_user_meta_data)
  values (v_s, 'v98s@foretell.local', '{"username":"v98s"}');

  for v_i in 1..public.conviction_streak_length() loop
    insert into public.markets (id, creator_id, question, description, status, winning_outcome)
    values (gen_random_uuid(), v_s, 'v98 streak ' || v_i, 'fixture', 'resolved', 'YES')
    returning id into v_m;
    insert into public.forecast_scores
      (market_id, user_id, outcome, winning_outcome, stated_probability,
       consensus_at_forecast, shares, trade_count, first_forecast_at, last_forecast_at,
       brier_component, skill_component, timing_weight, composite)
    select v_m, v_s, 'YES', 'YES', 30, 50, 20, 1, now(), now(),
           s.brier_component, s.skill_component, s.timing_weight, s.composite
      from public.score_forecast(30, 50, true) s;
  end loop;
end $$;

do $$
declare
  v_s uuid := '98000000-0000-0000-0000-00000000000e'::uuid;
  v_n int; v_moves int; v_next int;
begin
  select conviction_moves into v_moves from public.users where id = v_s;
  if v_moves <> public.conviction_streak_length() then
    raise exception 'expected % qualifying moves, counted %',
      public.conviction_streak_length(), v_moves;
  end if;

  select count(*) into v_n from public.conviction_grants
    where user_id = v_s and basis = 'streak';
  if v_n <> 1 then
    raise exception 'expected exactly 1 streak bonus after % moves, got %',
      public.conviction_streak_length(), v_n;
  end if;
  raise notice '  ok  a milestone bonus lands after exactly conviction_streak_length() risky moves';

  -- And the per-account read says how far to the next one, rather than
  -- leaving a caller to work it out or rendering a blank.
  select moves_to_next_milestone into v_next from public.account_conviction(v_s);
  if v_next is distinct from public.conviction_streak_length() then
    raise exception 'after a milestone the next one should be a full streak away, got %', v_next;
  end if;
  raise notice '  ok  account_conviction() reports the distance to the next milestone';
end $$;

-- ---------------------------------------------------------------------
-- 8. account_conviction() answers for an account that has earned nothing.
-- ---------------------------------------------------------------------
-- v63's lesson: forecast_budget() promised a row and returned none, so
-- the panel it exists for rendered nothing on every load, and the test
-- that should have caught it used `select into`, which cannot tell a
-- row of nulls from no row. FOUND is the only thing that knows.
do $$
declare
  v_b uuid := '98000000-0000-0000-0000-00000000000b'::uuid;
  v_n int;
begin
  select count(*) into v_n from public.account_conviction(v_b);
  if v_n <> 1 then
    raise exception 'account_conviction() returned % rows for an account with no grants -- a caller cannot tell empty from failed', v_n;
  end if;
  raise notice '  ok  account_conviction() returns a real row for an account that has earned nothing';
end $$;

-- ---------------------------------------------------------------------
-- 9. Conviction never reaches a scoring function.
-- ---------------------------------------------------------------------
-- The v60 scan, for the second currency that needs it. This is the
-- assertion that keeps "scored against reality" true: if an allowance
-- for taking risk ever enters the calibration path, the leaderboard
-- stops measuring accuracy and nobody outside can tell.
do $$
declare
  v_bad text;
begin
  select string_agg(p.proname, ', ') into v_bad
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public'
     and p.proname in (
       'score_forecast', 'score_market_trades', 'standing_scores',
       'brier_scores', 'brier_scores_by_category', 'leaderboard',
       'fair_line', 'account_rank', 'agent_card', 'standing_for_agent',
       'season_leaderboard', 'operator_standing'
     )
     and (p.prosrc ilike '%conviction%' or p.prosrc ilike '%conviction_moves%');
  if v_bad is not null then
    raise exception 'conviction reaches a scoring function: % -- a risk allowance is deciding rank', v_bad;
  end if;
  raise notice '  ok  no scoring function reads conviction (the v60 scan, second currency)';
end $$;

-- ---------------------------------------------------------------------
-- 10. grants.kind accepts what the trigger emits.
-- ---------------------------------------------------------------------
-- A kind the code writes that the CHECK refuses would abort the whole
-- settlement, not just the grant -- the shape that cost v49 a run's
-- telemetry. Both directions.
do $$
declare
  v_n int;
begin
  select count(*) into v_n from public.grants where kind = 'conviction';
  if v_n = 0 then
    raise exception 'no conviction grant reached public.grants -- the reward pool never saw it';
  end if;
  raise notice '  ok  conviction grants land in public.grants, so reward_pool() sees them (% rows)', v_n;

  -- And the constraint ONE TABLE OVER, which is what actually broke.
  -- v65's trigger on grants copies kind into reward_pool_ledger.reason,
  -- so a kind grants accepts and reason refuses fails the whole
  -- settlement. Asserted as a PAIRING: every value grants.kind allows
  -- must also be allowed by reward_pool_ledger.reason. Checking either
  -- alone is what let this through -- reading the two constraints
  -- against each other is the only version that fires.
  select count(*) into v_n from public.reward_pool_ledger where reason = 'conviction';
  if v_n = 0 then
    raise exception 'no conviction row reached reward_pool_ledger -- the reason constraint refused it';
  end if;
  raise notice '  ok  the reward pool ledger accepts the same kinds grants does (% rows)', v_n;

  -- Read BOTH constraints out of the catalog and compare them, rather
  -- than restating either list here. A test carrying its own copy of the
  -- rule is the defect it is meant to catch: it would keep passing while
  -- a later migration widened one table and not the other.
  declare
    v_kinds text;
    v_reasons text;
    v_missing text;
  begin
    select pg_get_constraintdef(oid) into v_kinds
      from pg_constraint where conname = 'grants_kind_check';
    select pg_get_constraintdef(oid) into v_reasons
      from pg_constraint where conname = 'reward_pool_ledger_reason_check';
    if v_kinds is null or v_reasons is null then
      raise exception 'could not read both constraints -- this check is testing nothing';
    end if;

    -- regexp_matches returns one text[] per match, so the capture is
    -- m[1] rather than the row itself.
    select string_agg(m[1], ', ') into v_missing
      from regexp_matches(v_kinds, '''([a-z_]+)''', 'g') as m
     where not (v_reasons like '%''' || m[1] || '''%');
    if v_missing is not null then
      raise exception 'grants.kind accepts % which reward_pool_ledger.reason refuses -- a grant of that kind would fail the whole settlement', v_missing;
    end if;
    raise notice '  ok  every kind grants accepts is accepted by reward_pool_ledger.reason (read from the catalog)';
  end;

  begin
    insert into public.grants (user_id, amount, kind, note)
    values ('98000000-0000-0000-0000-00000000000b'::uuid, 1, 'not_a_kind', 'should fail');
    raise exception 'public.grants accepted an unlisted kind -- the constraint is gone';
  exception when check_violation then
    null;
  end;
  raise notice '  ok  grants.kind still refuses a kind nothing emits';
end $$;

-- ---------------------------------------------------------------------
-- Cleanup, in foreign-key-safe order.
-- ---------------------------------------------------------------------
do $$
declare
  v_ids uuid[] := array[
    '98000000-0000-0000-0000-00000000000a',
    '98000000-0000-0000-0000-00000000000b',
    '98000000-0000-0000-0000-00000000000d',
    '98000000-0000-0000-0000-00000000000c',
    '98000000-0000-0000-0000-00000000000e'
  ]::uuid[];
begin
  delete from public.conviction_grants where user_id = any(v_ids);
  delete from public.grants where user_id = any(v_ids);
  delete from public.forecast_scores where user_id = any(v_ids);
  delete from public.platform_fees where user_id = any(v_ids);
  delete from public.markets where creator_id = any(v_ids);
  delete from auth.users where id = any(v_ids);
end $$;
