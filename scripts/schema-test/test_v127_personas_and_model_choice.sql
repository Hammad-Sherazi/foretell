-- test_v127_personas_and_model_choice.sql
insert into auth.users (id, email, raw_user_meta_data) values
  ('12700000-0000-0000-0000-00000000000a', 'v127a@foretell.local', '{"username":"v127agent"}'),
  ('12700000-0000-0000-0000-00000000000b', 'v127b@foretell.local', '{"username":"v127maker"}') on conflict do nothing;
insert into public.markets (id, question, creator_id, status, closes_at, yes_price, no_price, winning_outcome) values
  ('12700000-0000-0000-0000-0000000000f1', 'v127 happened', '12700000-0000-0000-0000-00000000000b', 'resolved', now() + interval '1 day', 50, 50, 'YES'),
  ('12700000-0000-0000-0000-0000000000f2', 'v127 open', '12700000-0000-0000-0000-00000000000b', 'open', now() + interval '1 day', 50, 50, null) on conflict do nothing;
insert into public.agent_personas (user_id, kind, role, listens, facts, head, commits, type_name, persona)
values ('12700000-0000-0000-0000-00000000000a', 'model', 'forecaster', 50, 50, 50, 50, 'The Analyst', '{"who":"A test."}');

do $$
declare a uuid := '12700000-0000-0000-0000-00000000000a'; m1 uuid := '12700000-0000-0000-0000-0000000000f1';
        m2 uuid := '12700000-0000-0000-0000-0000000000f2'; r record; j jsonb; who text;
begin
  insert into public.model_calls (task, prompt, model, accepted, reject_reason, cost_usd) values
    ('judge_json', 'p', 'v127/one', true, null, 0.002), ('judge_json', 'p', 'v127/one', false, 'bad_json', 0.004),
    ('judge_json', 'p', 'v127/one', false, 'timed_out', null), ('judge_json', 'p', 'v127/one', false, 'budget_exhausted', null),
    ('explain_thesis', 'p', 'v127/one', true, null, 0);
  -- It said 60 and then 80; the market said 50. Only the last number counts.
  insert into public.forecast_log (user_id, market_id, yes_pct, market_yes_pct, created_at) values
    (a, m1, 60, 40, now() - interval '3 hours'), (a, m1, 80, 50, now() - interval '1 hour'), (a, m2, 80, 50, now() - interval '1 hour');
  insert into public.model_decisions (user_id, market_id, model, yes_pct, side, accepted, created_at) values
    (a, m1, 'v127/one', 60, 'YES', true, now() - interval '3 hours'), (a, m1, 'v127/one', 80, 'YES', true, now() - interval '59 minutes'),
    (a, m2, 'v127/one', 80, 'YES', true, now() - interval '59 minutes');
  select * into r from public.model_track_record() where model = 'v127/one' and task = 'judge_json';
  if (r.asked, r.kept, r.failed) is distinct from (3, 1, 1) then raise exception 'FAIL (v127): counted % % %', r.asked, r.kept, r.failed; end if;
  if r.avg_cost_usd <> 0.003 then raise exception 'FAIL (v127): cost %', r.avg_cost_usd; end if;
  if r.scored <> 1 or r.edge <> 0.21 then raise exception 'FAIL (v127): scored % edge %', r.scored, r.edge; end if;
  select * into r from public.model_track_record() where model = 'v127/one' and task = 'explain_thesis';
  if r.asked <> 1 or r.scored <> 0 then raise exception 'FAIL (v127): a sentence was scored as a forecast'; end if;
  raise notice '  ok  a model is scored on settled questions against the market, once a question';

  insert into public.model_choices (user_id, model, home_model, why, reason, created_at) values
    (a, 'v127/one', 'v127/one', 'kept', 'older', now() - interval '1 day'), (a, 'v127/two', 'v127/one', 'trying', 'newer', now());
  j := public.agent_persona('v127agent');
  if j->'persona'->>'who' <> 'A test.' or j->'model_choice'->>'model' <> 'v127/two' then raise exception 'FAIL (v127): profile reads %', j; end if;
  raise notice '  ok  a profile carries the persona and the newest model choice';

  foreach who in array array['anon', 'authenticated'] loop
    execute format('set local role %I', who);
    if (select count(*) from public.model_choices where user_id = a) <> 2 then raise exception 'FAIL (v127): % cannot read choices', who; end if;
    begin
      insert into public.model_choices (user_id, model, home_model, why, reason) values (a, 'x/y', 'x/y', 'kept', 'mine');
      raise exception 'FAIL (v127): % could write a choice', who;
    exception when insufficient_privilege then null;
    end;
    begin
      perform * from public.model_track_record();
      raise exception 'FAIL (v127): % could read the call log totals', who;
    exception when insufficient_privilege then null;
    end;
  end loop;
  reset role;
  raise notice '  ok  anyone can read a choice and only the runner can make one';
end $$;
delete from public.model_calls where model = 'v127/one';
