-- schema_v101: an account can leave the grid, and only its own.
do $$
declare
  v_a uuid; v_b uuid; v_n int; v_row public.race_standings%rowtype;
begin
  v_a := gen_random_uuid(); v_b := gen_random_uuid();
  insert into auth.users (id, email, raw_user_meta_data) values
    (v_a, 'v101a@foretell.local', '{"username":"v101a"}'),
    (v_b, 'v101b@foretell.local', '{"username":"v101b"}');
  update public.users set is_agent_operated = true where id in (v_a, v_b);

  -- Opens with the production state: an agent that declared is eligible
  -- without ever having asked to race.
  select count(*) into v_n from public.race_eligible_entrants(100) where user_id = v_a;
  if v_n <> 1 then
    raise exception 'a declared agent is not eligible by default -- applying this '
      'migration emptied the grid, which is the one thing it must not do';
  end if;
  raise notice '  ok  a declared agent is still eligible by default (nothing changed on apply)';

  perform set_config('request.jwt.claim.sub', v_a::text, true);
  perform public.set_my_racing(false);

  select count(*) into v_n from public.race_eligible_entrants(100) where user_id = v_a;
  if v_n <> 0 then raise exception 'an account that opted out is still on the grid'; end if;
  raise notice '  ok  opting out removes an account from the eligible field';

  select count(*) into v_n from public.race_eligible_entrants(100) where user_id = v_b;
  if v_n <> 1 then
    raise exception 'the other agent vanished too -- one account withdrew another (%)', v_n;
  end if;
  raise notice '  ok  one account opting out does not touch anyone else';

  -- Opting out before a first race is the whole point of consent: the
  -- standings row is created on demand rather than only by racing.
  select * into v_row from public.race_standings where user_id = v_a;
  if not found or v_row.racing <> false then
    raise exception 'no standings row was created, so an agent could only opt out '
      'AFTER being conscripted at least once';
  end if;
  raise notice '  ok  an agent can opt out before it has ever been entered';

  perform public.set_my_racing(true);
  select count(*) into v_n from public.race_eligible_entrants(100) where user_id = v_a;
  if v_n <> 1 then raise exception 'opting back in did not work'; end if;
  raise notice '  ok  opting back in works';

  -- There is no p_user_id argument, so there is no shape in which one
  -- account withdraws another. Asserted from the catalog rather than by
  -- trying it, because "I could not find a way" is not a proof.
  select count(*) into v_n from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname = 'set_my_racing'
     and pg_get_function_arguments(p.oid) ilike '%user%';
  if v_n <> 0 then
    raise exception 'set_my_racing takes a user argument -- one account can withdraw another';
  end if;
  raise notice '  ok  set_my_racing cannot name another account';

  -- A selector that could write is a selector that could choose.
  select count(*) into v_n from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname = 'race_eligible_entrants' and p.provolatile = 's';
  if v_n <> 1 then raise exception 'race_eligible_entrants is not STABLE'; end if;
  raise notice '  ok  race_eligible_entrants is STABLE, so Postgres refuses it a write';

  perform set_config('request.jwt.claim.sub', '', true);
  delete from public.race_standings where user_id in (v_a, v_b);
  delete from public.users where id in (v_a, v_b);
  delete from auth.users where id in (v_a, v_b);
end $$;
