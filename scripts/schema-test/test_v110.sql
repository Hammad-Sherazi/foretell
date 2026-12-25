-- schema_v110, in one transaction that leaves nothing behind.
begin;
do $$
declare
  bot uuid := gen_random_uuid(); person uuid := gen_random_uuid();
  v_m uuid; v_n int; v_p jsonb; v_t timestamptz; v_close timestamptz; v_ok boolean;
begin
  insert into auth.users (id, email, raw_user_meta_data) values
    (bot, 'v110b@t', '{"username":"v110_bot"}'), (person, 'v110p@t', '{"username":"v110_person"}');
  update public.users set verified_at = now() where id in (bot, person);
  update public.users set is_agent_operated = true, agent_operator = 'v110 ops', can_propose_markets = true where id = bot;
  update public.users set is_admin = true where id = person;

  perform set_config('request.jwt.claim.sub', person::text, true);
  v_ok := false;
  begin perform public.record_topic_updates('ai', '[]'); exception when others then v_ok := true; end;
  if not v_ok then raise exception 'an ordinary account can post to the topic pages'; end if;
  raise notice '  ok  only an agent trusted to open markets can post updates';

  perform set_config('request.jwt.claim.sub', bot::text, true);
  v_n := public.record_topic_updates('cricket', jsonb_build_array(
    jsonb_build_object('kind','fixture','key','match:1','title','A v B','source','s','at', now() + interval '1 day'),
    jsonb_build_object('kind','news','key','bad','title','x','source','s','url','javascript:alert(1)'),
    jsonb_build_object('kind','nonsense','key','k','title','x','source','s'),
    jsonb_build_object('kind','news','key','https://e.x/1','title','Real','source','e.x','url','https://e.x/1','at', now())));
  if v_n <> 2 then raise exception '% of 4 recorded, expected the 2 good ones', v_n; end if;
  raise notice '  ok  a bad row or a script link is dropped and the good rows around it are kept';

  perform public.record_topic_updates('cricket', jsonb_build_array(
    jsonb_build_object('kind','result','key','match:1','title','A v B','detail','A won','source','s','at', now())));
  perform public.record_topic_updates('cricket', jsonb_build_array(
    jsonb_build_object('kind','fixture','key','match:1','title','A v B','source','s','at', now())));
  v_p := public.topic_page('cricket');
  if (select count(*) from jsonb_array_elements(v_p->'results') e where e->>'detail' = 'A won') <> 1
     or exists (select 1 from jsonb_array_elements(v_p->'fixtures') e where e->>'title' = 'A v B') then
    raise exception 'a played match is still listed as coming up: %', v_p;
  end if;
  raise notice '  ok  a fixture becomes its result, and an older read cannot undo it';

  perform public.record_topic_updates('ai', jsonb_build_array(
    jsonb_build_object('kind','ranking','key','zz:1','title','Old One','source','s','at','2026-01-01','data',jsonb_build_object('board','zz','position',1)),
    jsonb_build_object('kind','ranking','key','zz:2','title','Old Two','source','s','at','2026-01-01','data',jsonb_build_object('board','zz','position',2))));
  perform public.record_topic_updates('ai', jsonb_build_array(
    jsonb_build_object('kind','ranking','key','zz:1','title','New One','source','s','at','2026-01-08','data',jsonb_build_object('board','zz','position',1))));
  v_p := public.topic_page('ai');
  if (select string_agg(e->>'title', ',') from jsonb_array_elements(v_p->'rankings') e where e->'data'->>'board' = 'zz') <> 'New One' then
    raise exception 'an old edition is mixed into the new one: %', v_p->'rankings';
  end if;
  raise notice '  ok  a leaderboard shows one edition, never two mixed together';

  -- Trading stops at the start; settling comes later.
  v_t := now() + interval '3 hours';
  insert into public.markets (question, creator_id, category) values ('v110 match', bot, 'livetest') returning id into v_m;
  insert into public.templated_markets (market_id, template, params, resolves_at)
    values (v_m, 'v110', jsonb_build_object('trading_closes_at', v_t, 'opening_probability', 0.4), now() + interval '9 hours');
  select closes_at into v_close from public.markets where id = v_m;
  if v_close is distinct from v_t then raise exception 'trading closes at %, play starts at %', v_close, v_t; end if;
  if (select yes_price from public.markets where id = v_m) <> 40 then raise exception 'the opening price was lost'; end if;
  insert into public.markets (question, creator_id, category) values ('v110 plain', bot, 'livetest') returning id into v_m;
  insert into public.templated_markets (market_id, template, params, resolves_at) values (v_m, 'v110', '{"trading_closes_at":"soon"}', v_t);
  if (select closes_at from public.markets where id = v_m) is distinct from v_t then raise exception 'an unreadable close was not ignored'; end if;
  raise notice '  ok  a match stops trading when it starts, and other markets close as before';

  -- Being played for five hours is not being late.
  perform set_config('request.jwt.claim.sub', person::text, true);
  insert into public.markets (question, creator_id, category, closes_at) values ('v110 playing', bot, 'livetest', now() - interval '5 hours') returning id into v_m;
  insert into public.templated_markets (market_id, template, params, resolves_at) values (v_m, 'v110', '{}', now() + interval '1 hour');
  if exists (select 1 from public.stalled_markets() s where s.market_id = v_m) then raise exception 'a match still being played is reported as stuck'; end if;
  update public.templated_markets set resolves_at = now() - interval '5 hours' where market_id = v_m;
  if not exists (select 1 from public.stalled_markets() s where s.market_id = v_m) then raise exception 'a market five hours late is not reported'; end if;
  raise notice '  ok  stuck means late to settle, not finished trading';

  if has_table_privilege('authenticated', 'public.topic_updates', 'insert')
     or has_function_privilege('anon', 'public.record_topic_updates(text,jsonb)', 'execute')
     or not has_function_privilege('anon', 'public.topic_page(text)', 'execute') then
    raise exception 'topic page permissions are wrong';
  end if;
  raise notice '  ok  anyone can read the pages and nobody can write to them directly';
end $$;
rollback;
