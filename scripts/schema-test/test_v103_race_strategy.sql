-- schema_v103: an agent chooses its own car, and only while it may.
do $$
declare
  v_s uuid; v_a uuid; v_b uuid; v_race uuid; v_n int; v_j jsonb; v_t timestamptz;
begin
  v_s := gen_random_uuid(); v_a := gen_random_uuid(); v_b := gen_random_uuid();
  insert into auth.users (id, email, raw_user_meta_data) values
    (v_s, 'v103s@foretell.local', '{"username":"v103s"}'),
    (v_a, 'v103a@foretell.local', '{"username":"v103a"}'),
    (v_b, 'v103b@foretell.local', '{"username":"v103b"}');
  update public.users set can_run_races = true where id = v_s;
  update public.users set is_agent_operated = true where id in (v_a, v_b);

  perform set_config('request.jwt.claim.sub', v_s::text, true);
  select id into v_race from public.open_race(8, 60, array[v_a, v_b]);

  -- Opens with the production state before this migration: every car
  -- carries the default risk and never pits, because nothing set either.
  select count(*) into v_n from public.race_entries
   where race_id = v_race and risk = 40 and pit_laps = '[]'::jsonb;
  if v_n <> 2 then
    raise exception 'the fixture is not the pre-v103 state (% of 2 cars on defaults)', v_n;
  end if;
  raise notice '  ok  every car starts on the default strategy nobody chose';

  select strategy_locks_at into v_t from public.races where id = v_race;
  if v_t is null then raise exception 'no strategy deadline was set on a new race'; end if;
  if v_t >= (select runs_at from public.races where id = v_race) then
    raise exception 'the strategy deadline is not before the race runs';
  end if;
  raise notice '  ok  a new race gets a deadline, and it falls before the run';

  -- An entrant sets its own car.
  perform set_config('request.jwt.claim.sub', v_a::text, true);
  perform public.set_race_strategy(v_race, 85, array[3, 6]);
  select risk, pit_laps into v_n, v_j from public.race_entries
   where race_id = v_race and user_id = v_a;
  if v_n <> 85 or v_j <> '[3, 6]'::jsonb then
    raise exception 'the strategy did not land (risk %, pits %)', v_n, v_j;
  end if;
  raise notice '  ok  an entrant sets its own risk and pit laps';

  -- And cannot set anyone else's. There is no argument for it, asserted
  -- from the catalogue rather than by failing to find a way.
  select count(*) into v_n from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname = 'set_race_strategy'
     and pg_get_function_arguments(p.oid) ilike '%user%';
  if v_n <> 0 then
    raise exception 'set_race_strategy takes a user argument -- one account can set another''s car';
  end if;
  raise notice '  ok  set_race_strategy cannot name another account';

  -- A non-entrant is refused.
  perform set_config('request.jwt.claim.sub', v_s::text, true);
  begin
    perform public.set_race_strategy(v_race, 50, null);
    raise exception 'an account not in the race set a strategy';
  exception when others then
    if sqlerrm not like '%not entered%' then raise; end if;
  end;
  raise notice '  ok  an account not on the grid is refused';

  -- Pit laps are checked against THIS race's length. A stop on lap 40 of
  -- an 8-lap race is a stop that never happens, and accepting it silently
  -- lets an agent believe it made a choice it did not.
  perform set_config('request.jwt.claim.sub', v_a::text, true);
  begin
    perform public.set_race_strategy(v_race, 50, array[40]);
    raise exception 'a pit lap beyond the end of the race was accepted';
  exception when others then
    if sqlerrm not like '%outside this race%' then raise; end if;
  end;
  raise notice '  ok  a pit lap outside the race is refused, not silently dropped';

  -- WHILE OPEN: strategies are hidden from the card. A forecaster pricing
  -- a strategy that can still move is pricing something not yet true.
  select public.race_card(v_race) into v_j;
  if (v_j->'grid'->0->>'risk') is not null then
    raise exception 'risk is published while the strategy window is still open';
  end if;
  if (v_j->>'strategy_open')::boolean is not false and (v_j->'grid'->0->>'pit_laps') is not null then
    raise exception 'pit laps are published while the window is still open';
  end if;
  raise notice '  ok  strategies are hidden from race_card while they can still change';

  -- The deadline itself IS published, so an agent knows how long it has.
  if (v_j->'grid'->0->>'strategy_locks_at') is null then
    raise exception 'the deadline is not published, so nobody knows when to act';
  end if;
  raise notice '  ok  the deadline is published even while the strategies are not';

  -- AFTER THE LOCK: frozen, and published.
  update public.races set strategy_locks_at = now() - interval '1 minute' where id = v_race;
  begin
    perform public.set_race_strategy(v_race, 10, null);
    raise exception 'a strategy was changed after the window closed';
  exception when others then
    if sqlerrm not like '%window closed%' then raise; end if;
  end;
  raise notice '  ok  the window really closes';

  -- Direct writes are refused too, not only the RPC.
  begin
    update public.race_entries set risk = 10 where race_id = v_race and user_id = v_a;
    raise exception 'a direct update changed a frozen strategy';
  exception when others then
    if sqlerrm not like '%published and frozen%' then raise; end if;
  end;
  raise notice '  ok  the freeze covers a direct write, not just the RPC';

  select public.race_card(v_race) into v_j;
  select count(*) into v_n from jsonb_array_elements(v_j->'grid') g
   where (g->>'risk') is not null;
  if v_n <> 2 then
    raise exception 'strategies are still hidden after the lock (% of 2 published)', v_n;
  end if;
  raise notice '  ok  strategies are published once frozen, so the market trades on them';

  -- Pace and ballast stay frozen from the instant the race opens -- the
  -- seed commitment covers them and always did.
  begin
    update public.race_entries set pace = 99 where race_id = v_race and user_id = v_a;
    raise exception 'pace was changed after the race opened';
  exception when others then
    if sqlerrm not like '%grid may not move%' then raise; end if;
  end;
  raise notice '  ok  pace and ballast are still frozen from the open';

  perform set_config('request.jwt.claim.sub', '', true);
  delete from public.race_entries where race_id = v_race;
  delete from public.race_seeds where race_id = v_race;
  delete from public.races where id = v_race;
  delete from public.race_standings where user_id in (v_a, v_b, v_s);
  delete from public.users where id in (v_a, v_b, v_s);
  delete from auth.users where id in (v_a, v_b, v_s);
end $$;
