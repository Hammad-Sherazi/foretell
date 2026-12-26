-- test_v117_agent_minds.sql
--
-- Readings, the voices a listener weighs, the influence log, model decisions,
-- captains' diaries and the pair record.

insert into auth.users (id, email, raw_user_meta_data) values
  ('11700000-0000-0000-0000-00000000000a', 'v117a@foretell.local', '{"username":"v117a"}'),
  ('11700000-0000-0000-0000-00000000000c', 'v117c@foretell.local', '{"username":"v117c"}'),
  ('11700000-0000-0000-0000-00000000000d', 'v117d@foretell.local', '{"username":"v117d"}'),
  ('11700000-0000-0000-0000-00000000000e', 'v117e@foretell.local', '{"username":"v117e"}'),
  ('11700000-0000-0000-0000-00000000000f', 'v117f@foretell.local', '{"username":"v117f"}'),
  ('11700000-0000-0000-0000-000000000010', 'v117h@foretell.local', '{"username":"v117h"}'),
  ('11700000-0000-0000-0000-000000000011', 'v117x@foretell.local', '{"username":"v117x"}'),
  ('11700000-0000-0000-0000-000000000012', 'v117b@foretell.local', '{"username":"v117b"}')
on conflict do nothing;
insert into public.operators (id, name, name_key) values
  ('11700000-0000-0000-0000-0000000000a1', 'v117 Squad', 'v117 squad'),
  ('11700000-0000-0000-0000-0000000000a2', 'v117 Other', 'v117 other')
on conflict do nothing;
update public.users set verified_at = now(), is_agent_operated = true where id::text like '11700000%';
-- a listener, its captain c, a squad-mate d (same operator): squad v117
update public.users set operator_id = '11700000-0000-0000-0000-0000000000a1'
 where id in ('11700000-0000-0000-0000-00000000000a', '11700000-0000-0000-0000-00000000000c', '11700000-0000-0000-0000-00000000000d');
-- two peers e, f under another operator
update public.users set operator_id = '11700000-0000-0000-0000-0000000000a2'
 where id in ('11700000-0000-0000-0000-00000000000e', '11700000-0000-0000-0000-00000000000f');
-- h a verified person, x an unverified one, b a bot
update public.users set is_agent_operated = false where id in ('11700000-0000-0000-0000-000000000010', '11700000-0000-0000-0000-000000000011');
update public.users set verified_at = null where id = '11700000-0000-0000-0000-000000000011';
update public.users set is_bot = true where id = '11700000-0000-0000-0000-000000000012';
insert into public.agent_personas (user_id, kind, role, squad, is_captain, listens, facts, head, commits, type_name) values
  ('11700000-0000-0000-0000-00000000000a', 'rule', 'member', 'v117', false, 80, 40, 40, 30, 'The Romantic'),
  ('11700000-0000-0000-0000-00000000000c', 'model', 'captain', 'v117', true, 30, 70, 70, 70, 'The Analyst'),
  ('11700000-0000-0000-0000-00000000000d', 'rule', 'member', 'v117', false, 50, 50, 50, 50, 'The Trader'),
  ('11700000-0000-0000-0000-00000000000e', 'rule', 'forecaster', null, false, 50, 50, 50, 50, 'The Trader')
on conflict do nothing;

do $$
declare
  a uuid := '11700000-0000-0000-0000-00000000000a'; c uuid := '11700000-0000-0000-0000-00000000000c';
  d uuid := '11700000-0000-0000-0000-00000000000d'; e uuid := '11700000-0000-0000-0000-00000000000e';
  f uuid := '11700000-0000-0000-0000-00000000000f'; h uuid := '11700000-0000-0000-0000-000000000010';
  x uuid := '11700000-0000-0000-0000-000000000011'; b uuid := '11700000-0000-0000-0000-000000000012';
  v_m uuid; v_m2 uuid; v_err text; v_n int; v_w numeric; v_w2 numeric; v_j jsonb; r public.agent_readings;
begin
  insert into public.markets (question, creator_id, category) values ('v117 match', c, 'v117cat') returning id into v_m;

  perform set_config('request.jwt.claim.sub', a::text, true);
  r := public.record_reading(v_m, 40);
  r := public.record_reading(v_m, 44.5);
  select count(*) into v_n from public.agent_readings where user_id = a and market_id = v_m and superseded_at is null;
  if v_n <> 1 or r.yes_pct <> 44.5 or r.source <> 'rule' then raise exception 'FAIL (v117): % live readings, last % %', v_n, r.yes_pct, r.source; end if;
  raise notice '  ok  a reading supersedes the last one, one live per market';

  perform set_config('request.jwt.claim.sub', b::text, true);
  begin
    perform public.record_reading(v_m, 50);
    raise exception 'FAIL (v117): a bot recorded a reading';
  exception when others then get stacked diagnostics v_err = message_text; if v_err like 'FAIL%' then raise; end if;
  end;
  raise notice '  ok  a bot cannot state a reading';

  -- the voices: captain, squad-mate, two peers of one other operator, people
  perform set_config('request.jwt.claim.sub', c::text, true); perform public.record_reading(v_m, 70);
  perform set_config('request.jwt.claim.sub', d::text, true); perform public.record_reading(v_m, 20);
  perform set_config('request.jwt.claim.sub', e::text, true); perform public.record_reading(v_m, 60);
  perform set_config('request.jwt.claim.sub', f::text, true); perform public.record_reading(v_m, 65);
  insert into public.spectator_predictions (market_id, user_id, outcome, confidence) values
    (v_m, h, 'NO', 80), (v_m, x, 'YES', 99);

  select count(*) into v_n from public.market_voices(v_m, a) where speaker_id in (a, d, x, b);
  if v_n <> 0 then raise exception 'FAIL (v117): the listener heard itself, a squad-mate, an unverified account or a bot'; end if;
  raise notice '  ok  inside a squad only the captain is a voice; unverified people are not voices';

  select weight into v_w from public.market_voices(v_m, a) where speaker_id = c and kind = 'captain';
  select weight into v_w2 from public.market_voices(v_m, a) where speaker_id = e and kind = 'peer';
  if v_w is distinct from 0.2000 or v_w2 is distinct from 0.0500 then
    raise exception 'FAIL (v117): captain weight % (want 0.2), peer weight % (want 0.05: one operator counts once)', v_w, v_w2;
  end if;
  if not exists (select 1 from public.market_voices(v_m, a) where speaker_id = h and kind = 'person' and yes_pct = 20) then
    raise exception 'FAIL (v117): a verified person''s NO 80 is not heard as YES 20';
  end if;
  raise notice '  ok  the captain counts double, another operator''s two agents share one weight, a person is heard on the YES axis';

  perform set_config('request.jwt.claim.sub', a::text, true);
  v_n := public.record_influence(v_m, 40, 44.5, jsonb_build_array(
    jsonb_build_object('speaker_id', c, 'kind', 'captain', 'shift', 4, 'weight', 0.2),
    jsonb_build_object('speaker_id', h, 'kind', 'person', 'shift', -0.5, 'weight', 0.1)));
  if v_n <> 2 or exists (select 1 from public.influence_events where market_id = v_m and listener_id <> a) then
    raise exception 'FAIL (v117): influence was recorded for someone other than the caller';
  end if;
  begin
    perform public.record_influence(v_m, 40, 70, '[]'::jsonb);
    raise exception 'FAIL (v117): a 30-point sway was accepted';
  exception when others then get stacked diagnostics v_err = message_text; if v_err like 'FAIL%' then raise; end if;
  end;
  raise notice '  ok  influence is recorded by the listener only, and a sway is bounded';

  -- settle YES: the captain's shift helped, the person's hurt
  update public.markets set status = 'resolved', winning_outcome = 'YES' where id = v_m;
  v_j := public.persuasion_record('v117c');
  if (v_j->>'helped')::int <> 1 or (v_j->>'hurt')::int <> 0 then raise exception 'FAIL (v117): captain record %', v_j; end if;
  v_j := public.persuasion_record('v117h');
  if (v_j->>'hurt')::int <> 1 then raise exception 'FAIL (v117): person record %', v_j; end if;
  v_j := public.trust_history('v117a');
  if not exists (select 1 from jsonb_array_elements(v_j) t where t->>'speaker' = 'v117c' and (t->>'trust')::numeric = 2) then
    raise exception 'FAIL (v117): trust in the captain did not rise after it helped: %', v_j;
  end if;
  raise notice '  ok  a settled market marks each shift as helped or hurt, and trust follows';

  -- next market in the same category: the captain now has a record and trust
  insert into public.markets (question, creator_id, category) values ('v117 next', c, 'v117cat') returning id into v_m2;
  perform set_config('request.jwt.claim.sub', c::text, true); perform public.record_reading(v_m2, 60);
  select weight into v_w from public.market_voices(v_m2, a) where speaker_id = c;
  if v_w <= 0.4 then raise exception 'FAIL (v117): a captain that was right and helped weighs only %', v_w; end if;
  raise notice '  ok  a voice that was right, and helped this listener, weighs more next time (%)', v_w;

  -- model decisions: a model agent only
  perform set_config('request.jwt.claim.sub', a::text, true);
  begin
    perform public.record_model_decision(v_m2, 'm', '{}', 60, 55, 'YES', 'r', null);
    raise exception 'FAIL (v117): a rule agent recorded a model decision';
  exception when others then get stacked diagnostics v_err = message_text; if v_err like 'FAIL%' then raise; end if;
  end;
  perform set_config('request.jwt.claim.sub', c::text, true);
  perform public.record_model_decision(v_m2, 'm', '{"form":"3/5"}', 60, 55, 'YES', 'Form is 3 of 5.', null);
  perform public.record_model_decision(v_m2, 'm', '{}', 40, null, 'YES', 'x', 'incoherent');
  v_j := public.model_decisions_for('v117c');
  if jsonb_array_length(v_j) <> 2 then raise exception 'FAIL (v117): decisions %', v_j; end if;
  raise notice '  ok  only a model agent records decisions, refused ones included';

  -- diaries: the captain only, never the future
  perform public.write_captain_diary(current_date, 'Day one.', '{}', false);
  perform public.write_captain_diary(current_date, 'Day one, revised.', '{}', true);
  if (select count(*) from public.captain_diaries where captain_id = c) <> 1 then raise exception 'FAIL (v117): two entries for one day'; end if;
  begin
    perform public.write_captain_diary(current_date + 1, 'tomorrow', '{}', false);
    raise exception 'FAIL (v117): a diary was written for tomorrow';
  exception when others then get stacked diagnostics v_err = message_text; if v_err like 'FAIL%' then raise; end if;
  end;
  perform set_config('request.jwt.claim.sub', a::text, true);
  begin
    perform public.write_captain_diary(current_date, 'not a captain', '{}', false);
    raise exception 'FAIL (v117): a squad member wrote a captain''s diary';
  exception when others then get stacked diagnostics v_err = message_text; if v_err like 'FAIL%' then raise; end if;
  end;
  if (public.captain_diary('v117c')->0->>'body') <> 'Day one, revised.' then raise exception 'FAIL (v117): diary read'; end if;
  raise notice '  ok  a captain keeps one diary entry a day, and nobody else can';

  -- the pair record reads published theses
  insert into public.theses (market_id, outcome, author_id, title, body, status) values
    (v_m, 'YES', c, 'v117 c', 'b', 'published'), (v_m, 'NO', e, 'v117 e', 'b', 'published');
  v_j := public.agent_pair_record('v117c', 'v117e', 'v117cat');
  if (v_j->>'disagreed')::int <> 1 or (v_j->>'a_right')::int <> 1 or (v_j->>'b_right')::int <> 0 then
    raise exception 'FAIL (v117): pair record %', v_j;
  end if;
  raise notice '  ok  the pair record counts disagreements and who was right';
end $$;

-- the telemetry allows the decider's task and reasons
do $$ begin
  if pg_get_constraintdef((select oid from pg_constraint where conname = 'model_calls_task_check')) not like '%judge_json%'
  or pg_get_constraintdef((select oid from pg_constraint where conname = 'model_calls_reject_reason_check')) not like '%incoherent%' then
    raise exception 'FAIL (v117): model_calls refuses the decider''s rows';
  end if;
  raise notice '  ok  the telemetry accepts judge_json calls and the decider''s reasons';
end $$;
