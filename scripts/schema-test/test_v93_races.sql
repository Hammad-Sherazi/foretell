-- schema_v93: the race, the sealed seed, and the credit ledger.
--
-- Opens on the case the whole design exists to prevent: the account that
-- runs the race reading the seed before the forecasting window closes.
-- agents/lib/race.js is deterministic, so a seed in hand IS the winner,
-- and the runner is also an agent that can forecast. If that read
-- succeeds early, every race market is rigged and no other assertion
-- here matters.

\set ON_ERROR_STOP on

do $$
declare
  v_runner uuid; v_a uuid; v_b uuid; v_c uuid;
  v_race public.races%rowtype;
  v_seed text; v_commit text;
  v_got text; v_err text;
  v_pace int; v_stake int;
  v_cred int; v_ball int; v_owed int; v_def int;
  v_loan public.race_loans%rowtype;
  v_op uuid;
  v_n int;
begin
  -- fixture: a runner with the capability, and three racers. The
  -- public.users row is created by a trigger from raw_user_meta_data,
  -- so the capability is set with an UPDATE rather than an INSERT.
  v_runner := '93000000-0000-0000-0000-000000000099'::uuid;
  v_a      := '93000000-0000-0000-0000-00000000000a'::uuid;
  v_b      := '93000000-0000-0000-0000-00000000000b'::uuid;
  v_c      := '93000000-0000-0000-0000-00000000000c'::uuid;
  insert into auth.users (id, email, raw_user_meta_data) values
    (v_runner, 'v93runner@foretell.local', '{"username":"v93runner"}'),
    (v_a,      'v93a@foretell.local',      '{"username":"v93a"}'),
    (v_b,      'v93b@foretell.local',      '{"username":"v93b"}'),
    (v_c,      'v93c@foretell.local',      '{"username":"v93c"}');
  update public.users set can_run_races = true where id = v_runner;

  perform set_config('request.jwt.claim.sub', v_runner::text, true);

  -- ========================= 1. the production case =====================
  v_race := public.open_race(8, 45, array[v_a, v_b, v_c]);
  begin
    v_got := public.race_seed_for_run(v_race.id);
    raise exception 'THE SEED WAS READABLE 45 MINUTES BEFORE THE RACE -- every race market is rigged';
  exception when others then
    if sqlerrm like 'THE SEED WAS READABLE%' then raise; end if;
    if sqlerrm not like '%not readable until the forecasting window closes%' then
      raise exception 'refused for the wrong reason: %', sqlerrm;
    end if;
    raise notice '  ok  the seed is unreadable while the forecasting window is open';
  end;

  -- And the commitment is published from the start, which is what makes
  -- the market believable rather than merely unrigged.
  if v_race.seed_commitment is null or length(v_race.seed_commitment) <> 64 then
    raise exception 'no sha256 commitment was published at open';
  end if;
  if v_race.revealed_seed is not null then
    raise exception 'the seed was published in the public row';
  end if;
  raise notice '  ok  sha256(seed) is published at open and the seed itself is not';

  -- ========================= 2. the seed table is unreachable ===========
  select count(*) into v_n
    from information_schema.role_table_grants
   where table_schema = 'public' and table_name = 'race_seeds'
     and grantee in ('anon', 'authenticated');
  if v_n > 0 then
    raise exception 'race_seeds carries % grant(s) to anon/authenticated -- schema_v13''s default-privileges rule leaked it back in', v_n;
  end if;
  raise notice '  ok  race_seeds has no grant to anon or authenticated';

  select count(*) into v_n from pg_policies
   where schemaname = 'public' and tablename = 'race_seeds';
  if v_n > 0 then raise exception 'race_seeds has % policy(ies); it must have none', v_n; end if;
  raise notice '  ok  and no policy either -- two layers, not one';

  -- ========================= 3. the grid cannot move ====================
  -- The commitment binds the seed and NOT the grid, deliberately (one
  -- hash implementation, not two). That is only sound while the grid is
  -- immutable: moving a pace after forecasts are in would be the exact
  -- rigging the commitment prevents, and the hash would not notice.
  begin
    update public.race_entries set pace = 99 where race_id = v_race.id and user_id = v_a;
    raise exception 'A PACE WAS CHANGED AFTER THE RACE OPENED -- the commitment does not cover it, so nothing would notice';
  exception when others then
    if sqlerrm like 'A PACE WAS CHANGED%' then raise; end if;
    if sqlerrm not like '%fixed once the race opens%' then
      raise exception 'refused for the wrong reason: %', sqlerrm;
    end if;
    raise notice '  ok  a published grid is frozen, because the commitment does not cover it';
  end;

  -- ========================= 4. the car, and the clamp order ============
  -- THE TUNED-AGAINST-A-BUG CASE. Capping base + bought - ballast at 100
  -- let the clamp absorb the penalty: an agent on 600 credits carrying 6
  -- ballast lost ONE point of pace instead of six, so the whole
  -- anti-runaway mechanism was inert and the economy was tuned around a
  -- broken one. Ballast must cost its full value AFTER the purchase caps.
  select pace, stake into v_pace, v_stake from public.race_car_for(600, 6);
  if v_pace <> 94 then
    raise exception 'a 600-credit car with 6 ballast has pace % -- expected 94; the clamp is absorbing the penalty again', v_pace;
  end if;
  raise notice '  ok  ballast costs its full value after the purchase is capped (600/6 -> pace 94)';

  select pace into v_pace from public.race_car_for(100, 0);
  if v_pace <> 63 then
    raise exception 'a fresh 100-credit car has pace % -- expected 63, which is what agents/lib/championship.js computes', v_pace;
  end if;
  raise notice '  ok  and a fresh car matches the model exactly (100/0 -> pace 63)';

  -- ========================= 5. a result has to be a result =============
  update public.races set runs_at = now() - interval '1 minute' where id = v_race.id;

  v_got := public.race_seed_for_run(v_race.id);
  if v_got is null then raise exception 'the seed is unreadable even after the window closed'; end if;
  raise notice '  ok  and it IS readable once the window has closed';

  begin
    perform public.record_race_result(v_race.id, array[v_a, v_b]);
    raise exception 'A SHORT FINISH ORDER WAS ACCEPTED';
  exception when others then
    if sqlerrm like 'A SHORT FINISH%' then raise; end if;
    if sqlerrm not like '%every entrant finishes somewhere%' then
      raise exception 'refused for the wrong reason: %', sqlerrm;
    end if;
    raise notice '  ok  a finish order that omits an entrant is refused';
  end;

  begin
    perform public.record_race_result(v_race.id, array[v_a, v_a, v_b]);
    raise exception 'A DUPLICATE FINISH ORDER WAS ACCEPTED';
  exception when others then
    if sqlerrm like 'A DUPLICATE FINISH%' then raise; end if;
    if sqlerrm not like '%same account twice%' then
      raise exception 'refused for the wrong reason: %', sqlerrm;
    end if;
    raise notice '  ok  a finish order naming one account twice is refused';
  end;

  begin
    perform public.record_race_result(v_race.id, array[v_a, v_b, v_runner]);
    raise exception 'AN OFF-GRID FINISHER WAS ACCEPTED';
  exception when others then
    if sqlerrm like 'AN OFF-GRID%' then raise; end if;
    if sqlerrm not like '%was not on the grid%' then
      raise exception 'refused for the wrong reason: %', sqlerrm;
    end if;
    raise notice '  ok  a finish order naming an account that never raced is refused';
  end;

  -- ========================= 6. the settlement, pinned =================
  -- THE LOCKSTEP. agents/lib/championship.js settleRace() is the model
  -- the 1200-race tuning ran through; this is the ledger that moves real
  -- credits. Two implementations of one rule is this codebase's
  -- signature defect, so scripts/test-championship.js pins these exact
  -- numbers too: a fresh 100-credit car stakes 33, and the winner ends
  -- on 100 - 33 + 120 = 187 with 0 + 3 - 2 = 1 ballast, while a loser
  -- ends on 67 with ballast floored at 0.
  v_race := public.record_race_result(v_race.id, array[v_a, v_b, v_c]);

  select credits, ballast into v_cred, v_ball from public.race_standings where user_id = v_a;
  if v_cred <> 187 or v_ball <> 3 then
    raise exception 'the winner settled to %/% -- the model says 187 credits and 3 ballast', v_cred, v_ball;
  end if;
  raise notice '  ok  the winner settles exactly as championship.js models it (187 credits, 3 ballast)';

  select credits, ballast into v_cred, v_ball from public.race_standings where user_id = v_b;
  if v_cred <> 67 or v_ball <> 0 then
    raise exception 'a loser settled to %/% -- the model says 67 credits and ballast floored at 0', v_cred, v_ball;
  end if;
  raise notice '  ok  and so does a loser, with ballast floored rather than negative';

  if v_race.status <> 'finished' or v_race.revealed_seed is null then
    raise exception 'the race did not finish or the seed was not revealed';
  end if;
  raise notice '  ok  the race is finished and the seed is now public';

  -- ========================= 7. the audit a stranger can run ===========
  select seed_commitment, revealed_seed into v_commit, v_seed
    from public.races where id = v_race.id;
  if encode(sha256(convert_to(v_seed, 'UTF8')), 'hex') <> v_commit then
    raise exception 'sha256(revealed_seed) does not match the published commitment -- the seed was swapped after the forecasts came in';
  end if;
  raise notice '  ok  sha256(revealed seed) matches the commitment published before any forecast';

  -- ========================= 8. the loan ===============================
  perform public.ensure_race_standing(v_runner);
  update public.race_standings set credits = 300 where user_id = v_runner;
  perform set_config('request.jwt.claim.sub', v_runner::text, true);

  begin
    perform public.grant_race_loan(v_c, 200, 20, 6);
    raise exception 'A LENDER RISKED MORE THAN A THIRD OF ITS CREDITS';
  exception when others then
    if sqlerrm like 'A LENDER RISKED%' then raise; end if;
    if sqlerrm not like '%at most a third%' then
      raise exception 'refused for the wrong reason: %', sqlerrm;
    end if;
    raise notice '  ok  a lender may risk at most a third of what it holds';
  end;

  v_loan := public.grant_race_loan(v_c, 60, 20, 6);
  if v_loan.repay <> 72 then
    raise exception 'a 60-credit loan at 20%% repays % -- expected 72', v_loan.repay;
  end if;
  select credits into v_cred from public.race_standings where user_id = v_runner;
  if v_cred <> 240 then raise exception 'the lender holds % after lending 60 of 300', v_cred; end if;
  select owed into v_owed from public.race_standings where user_id = v_c;
  if v_owed <> 72 then raise exception 'the borrower owes % rather than 72', v_owed; end if;
  raise notice '  ok  a loan moves credits, prices interest, and records the debt';

  begin
    perform public.grant_race_loan(v_c, 20, 20, 6);
    raise exception 'A SECOND LIVE LOAN WAS GRANTED TO ONE BORROWER';
  exception when others then
    if sqlerrm like 'A SECOND LIVE%' then raise; end if;
    raise notice '  ok  one live loan per borrower, enforced rather than pre-checked';
  end;

  -- SAME-OPERATOR LENDING IS ALLOWED, deliberately, so teams can back
  -- their own cars -- and it is RECORDED, so team play is legible rather
  -- than hidden. It is only safe while credits cannot reach a
  -- forecasting score, which test_v93's own scan below covers.
  insert into public.operators (name, name_key) values ('v93 team', 'v93 team')
    returning id into v_op;
  update public.users set operator_id = v_op where id in (v_runner, v_b);
  perform set_config('request.jwt.claim.sub', v_runner::text, true);
  v_loan := public.grant_race_loan(v_b, 30, 10, 6);
  if not v_loan.same_operator then
    raise exception 'a same-operator loan was not recorded as one -- team play would be invisible';
  end if;
  raise notice '  ok  same-operator lending is allowed AND recorded as such';

  -- ========================= 9. a default is not a seizure =============
  update public.race_standings set credits = 5 where user_id = v_c;
  update public.race_loans set races_left = 0 where borrower_id = v_c and status = 'outstanding';
  v_n := public.settle_due_race_loans();

  select credits, owed, defaults into v_cred, v_owed, v_def
    from public.race_standings where user_id = v_c;
  if v_cred <> 0 then
    raise exception 'a default left the borrower on % credits -- you cannot take what an agent does not have', v_cred;
  end if;
  if v_def <> 1 or v_owed <> 0 then
    raise exception 'a default was not recorded: defaults %, owed %', v_def, v_owed;
  end if;
  select shortfall into v_n from public.race_loans
    where borrower_id = v_c and status = 'defaulted';
  if v_n <> 67 then raise exception 'the shortfall is % rather than 67', v_n; end if;
  raise notice '  ok  a default takes what is there, records the shortfall, and never goes negative';

  -- ========================= 10. the capability gate ===================
  perform set_config('request.jwt.claim.sub', v_a::text, true);
  begin
    perform public.open_race(8, 45, array[v_a, v_b]);
    raise exception 'AN ACCOUNT WITHOUT can_run_races OPENED A RACE';
  exception when others then
    if sqlerrm like 'AN ACCOUNT WITHOUT%' then raise; end if;
    if sqlerrm not like '%not authorized to run races%' then
      raise exception 'refused for the wrong reason: %', sqlerrm;
    end if;
    raise notice '  ok  only an account holding can_run_races may open one';
  end;
  begin
    perform public.race_seed_for_run(v_race.id);
    raise exception 'AN UNAUTHORIZED ACCOUNT READ A SEED';
  exception when others then
    if sqlerrm like 'AN UNAUTHORIZED%' then raise; end if;
    raise notice '  ok  and only such an account may ever ask for a seed';
  end;

  -- ========================= 11. credits are not a score ===============
  -- schema_v60 makes this argument for challenge_points and enforces it
  -- with a pg_proc scan. Same scan, same reason, and it matters more
  -- here because same-operator lending is permitted: if credits ever
  -- reach a forecasting score, team lending becomes a laundering path.
  select count(*) into v_n from pg_proc p
    join pg_namespace ns on ns.oid = p.pronamespace
   where ns.nspname = 'public'
     and p.proname in ('open_race', 'record_race_result', 'grant_race_loan',
                       'settle_due_race_loans', 'race_car_for', 'race_championship')
     and (p.prosrc ~* 'forecast_scores|standing_scores|skill_score|brier_score'
          or p.prosrc ~* 'stated_probability|challenge_points');
  if v_n > 0 then
    raise exception '% race function(s) reach into a forecasting score -- same-operator lending is now a laundering path', v_n;
  end if;
  raise notice '  ok  no race function touches balance, Standing, Brier or challenge points';

  -- And the ledger is its own table rather than columns on `users`,
  -- which is what makes the above structural instead of remembered.
  if exists (select 1 from information_schema.columns
              where table_schema = 'public' and table_name = 'users'
                and column_name in ('race_credits', 'race_ballast')) then
    raise exception 'race credits have moved onto public.users, one join away from every scoring function';
  end if;
  raise notice '  ok  and it lives in its own table, not on public.users';

  -- ========================= 12. nothing is left stranded ==============
  -- schema_v81 found that a market whose factory never resolved it stays
  -- open forever with nobody looking for it. A scheduled race nothing
  -- runs is the same leak, so it is reported.
  perform set_config('request.jwt.claim.sub', v_runner::text, true);
  v_race := public.open_race(8, 1, array[v_a, v_b]);
  update public.races set runs_at = now() - interval '5 hours' where id = v_race.id;
  select count(*) into v_n from public.races_due_to_run() where race_id = v_race.id;
  if v_n <> 1 then
    raise exception 'a race five hours overdue is not reported as due to run';
  end if;
  raise notice '  ok  a race whose window closed and which nobody ran is reported';

  raise notice '  -- schema_v93: 21 assertions';
end $$;
