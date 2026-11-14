-- schema_v96: the stored replay of a finished race.
--
-- Opens on the case that cannot be caught any other way: a replay whose
-- roster is not this race's grid. Nothing about it would error -- the
-- frames are well-formed numbers and the page would animate them
-- confidently -- so the result and the animation of the result would
-- disagree, with no symptom anywhere. Everything else about a replay is
-- checkable by a stranger, because the seed is published and
-- agents/lib/race.js is deterministic; this one is not, so it is the one
-- shape rule enforced in SQL.

\set ON_ERROR_STOP on

do $$
declare
  v_runner uuid; v_a uuid; v_b uuid; v_c uuid; v_stranger uuid;
  v_race public.races%rowtype;
  v_replay jsonb;
  v_got jsonb;
  v_n int;
  v_sig text;
begin
  v_runner   := '96000000-0000-0000-0000-000000000099'::uuid;
  v_a        := '96000000-0000-0000-0000-00000000000a'::uuid;
  v_b        := '96000000-0000-0000-0000-00000000000b'::uuid;
  v_c        := '96000000-0000-0000-0000-00000000000c'::uuid;
  v_stranger := '96000000-0000-0000-0000-00000000000d'::uuid;
  insert into auth.users (id, email, raw_user_meta_data) values
    (v_runner,   'v96runner@foretell.local',   '{"username":"v96runner"}'),
    (v_a,        'v96a@foretell.local',        '{"username":"v96a"}'),
    (v_b,        'v96b@foretell.local',        '{"username":"v96b"}'),
    (v_c,        'v96c@foretell.local',        '{"username":"v96c"}'),
    (v_stranger, 'v96stranger@foretell.local', '{"username":"v96stranger"}');
  update public.users set can_run_races = true where id = v_runner;

  perform set_config('request.jwt.claim.sub', v_runner::text, true);

  -- ===================== 0. the signature really changed ==============
  -- Resolved from pg_proc rather than hardcoded: test_v85 hardcoded a
  -- signature and failed with "function does not exist" the moment v86
  -- dropped it, which turns the check that catches a lost revoke into a
  -- hard error that masks it.
  select oidvectortypes(p.proargtypes) into v_sig
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname = 'record_race_result';
  if v_sig <> 'uuid, uuid[], jsonb' then
    raise exception 'record_race_result takes (%) -- expected uuid, uuid[], jsonb', v_sig;
  end if;
  raise notice '  ok  record_race_result now takes a replay, and only one signature exists';

  select count(*) into v_n
    from information_schema.role_routine_grants g
    join pg_proc p on p.proname = g.routine_name
   where g.routine_schema = 'public' and g.routine_name = 'record_race_result'
     and g.grantee = 'authenticated';
  if v_n = 0 then
    raise exception 'the DROP lost record_race_result''s grant to authenticated -- schema_v58''s trap';
  end if;
  raise notice '  ok  and the grant was restated after the DROP, not left to PUBLIC';

  -- ===================== 1. the production case =======================
  v_race := public.open_race(8, 45, array[v_a, v_b, v_c]);
  update public.races set runs_at = now() - interval '1 minute' where id = v_race.id;

  -- A roster naming an account that never raced here.
  v_replay := jsonb_build_object(
    'order',  jsonb_build_array(v_a::text, v_b::text, v_stranger::text),
    'frames', jsonb_build_array(jsonb_build_array(1, 2, 3)),
    'events', '[]'::jsonb, 'laps', 8);
  begin
    perform public.record_race_result(v_race.id, array[v_a, v_b, v_c], v_replay);
    raise exception 'A REPLAY OF A DIFFERENT RACE WAS ACCEPTED -- the animation would contradict the result';
  exception when others then
    if sqlerrm like 'A REPLAY OF A DIFFERENT%' then raise; end if;
    if sqlerrm not like '%not this race''s grid%' then
      raise exception 'refused for the wrong reason: %', sqlerrm;
    end if;
    raise notice '  ok  a replay whose roster is not this race''s grid is refused';
  end;

  -- The same shape, one car short: a count check, not just membership.
  v_replay := jsonb_build_object(
    'order',  jsonb_build_array(v_a::text, v_b::text),
    'frames', jsonb_build_array(jsonb_build_array(1, 2)),
    'events', '[]'::jsonb, 'laps', 8);
  begin
    perform public.record_race_result(v_race.id, array[v_a, v_b, v_c], v_replay);
    raise exception 'A SHORT ROSTER WAS ACCEPTED';
  exception when others then
    if sqlerrm like 'A SHORT ROSTER%' then raise; end if;
    if sqlerrm not like '%not this race''s grid%' then
      raise exception 'refused for the wrong reason: %', sqlerrm;
    end if;
    raise notice '  ok  and a roster of the right accounts but the wrong size is refused too';
  end;

  begin
    perform public.record_race_result(v_race.id, array[v_a, v_b, v_c],
      '{"frames": []}'::jsonb);
    raise exception 'A REPLAY WITH NO ROSTER WAS ACCEPTED';
  exception when others then
    if sqlerrm like 'A REPLAY WITH NO ROSTER%' then raise; end if;
    if sqlerrm not like '%needs an order array and a frames array%' then
      raise exception 'refused for the wrong reason: %', sqlerrm;
    end if;
    raise notice '  ok  a replay missing its order or frames array is refused';
  end;

  -- ===================== 2. the real thing lands ======================
  v_replay := jsonb_build_object(
    'order',  jsonb_build_array(v_a::text, v_b::text, v_c::text),
    'frames', jsonb_build_array(
                jsonb_build_array(0, 0, 0),
                jsonb_build_array(1200, 1100, 900),
                jsonb_build_array(2500, 2300, 1800)),
    'events', jsonb_build_array(jsonb_build_object('tick', 1, 'id', v_b::text, 'kind', 'spin', 'lap', 1)),
    'laps', 8);
  v_race := public.record_race_result(v_race.id, array[v_a, v_b, v_c], v_replay);

  select replay into v_got from public.races where id = v_race.id;
  if v_got is null then raise exception 'the replay was not stored'; end if;
  if jsonb_array_length(v_got -> 'frames') <> 3 then
    raise exception 'the replay stored % frame(s) rather than 3', jsonb_array_length(v_got -> 'frames');
  end if;
  if (v_got -> 'events' -> 0 ->> 'kind') <> 'spin' then
    raise exception 'the replay lost its events';
  end if;
  raise notice '  ok  a real replay is stored whole, frames and events together';

  -- Everything schema_v93 settled must still settle. BELT AND BRACES,
  -- and worth saying so rather than claiming it is the guard: test_v93
  -- pins the same 187/3 and runs against the DEPLOYED function rather
  -- than against v93's own text, so it already covers every later
  -- re-emit -- and it runs first, so a broken splice aborts the harness
  -- there, before this line is reached. Verified by breaking the prize
  -- in v96's spliced body: test_v93 reported "the winner settled to
  -- 167/3" and this assertion never ran. That is exactly why re-emitting
  -- through a splice is safe here at all, and it is kept so the intent
  -- is stated where the splice happens.
  select credits into v_n from public.race_standings where user_id = v_a;
  if v_n <> 187 then
    raise exception 'the winner settled to % -- v93 pins 100 - 33 + 120 = 187, so the splice broke the settlement', v_n;
  end if;
  raise notice '  ok  and the settlement is untouched: the winner is still on 187';

  if v_race.revealed_seed is null then
    raise exception 'the seed was not revealed';
  end if;
  raise notice '  ok  the seed is still revealed, so the replay stays checkable by anyone';

  -- ===================== 3. a race may finish without one =============
  -- Back-compat is not a nicety here: every race finished before this
  -- migration has no replay, and a NOT NULL would have made those rows
  -- unsettleable retroactively.
  v_race := public.open_race(8, 45, array[v_a, v_b]);
  update public.races set runs_at = now() - interval '1 minute' where id = v_race.id;
  v_race := public.record_race_result(v_race.id, array[v_a, v_b]);
  if v_race.status <> 'finished' then
    raise exception 'a race could not finish without a replay';
  end if;
  select replay into v_got from public.races where id = v_race.id;
  if v_got is not null then raise exception 'a replay appeared from nowhere'; end if;
  raise notice '  ok  a race still finishes with no replay at all, and stores none';

  raise notice '  -- schema_v96: 8 assertions';
end $$;
