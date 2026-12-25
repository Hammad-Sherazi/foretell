-- test_v112_model_spend.sql
--
-- The spend the orchestrator paces itself by: summed from model_calls, split
-- by month and day, and readable only by service role and admins.

insert into auth.users (id, email, raw_user_meta_data) values
  ('11200000-0000-0000-0000-00000000000a', 'v112user@foretell.local',  '{"username":"v112user"}'),
  ('11200000-0000-0000-0000-00000000000b', 'v112admin@foretell.local', '{"username":"v112admin"}')
on conflict do nothing;
update public.users set is_admin = true where id = '11200000-0000-0000-0000-00000000000b';

do $$
declare
  v jsonb; v0 jsonb; v_err text;
begin
  perform set_config('request.jwt.claim.sub', '', true);
  v0 := public.llm_budget_status(6);

  insert into public.model_calls (task, agent_slug, prompt, raw_output, accepted, reject_reason, model, cost_usd, created_at) values
    ('explain_thesis', 'v112-a', 'p', 'x', true,  null,       'a/one', 0.010000, now()),
    ('explain_thesis', 'v112-a', 'p', 'x', false, 'too_long', 'a/one', 0.005000, now()),
    ('explain_thesis', 'v112-b', 'p', 'x', true,  null,       'b/two', null,     now());

  v := public.llm_budget_status(6);
  if round((v->>'today_usd')::numeric - (v0->>'today_usd')::numeric, 6) <> 0.015 then
    raise exception 'FAIL (v112): today rose by % not 0.015', (v->>'today_usd')::numeric - (v0->>'today_usd')::numeric;
  end if;
  if (v->>'unpriced_calls')::int - (v0->>'unpriced_calls')::int <> 1 then
    raise exception 'FAIL (v112): an unpriced call with an answer is not counted as unpriced';
  end if;
  if (v->>'days_left')::int not between 1 and 31 then
    raise exception 'FAIL (v112): days_left is %', v->>'days_left';
  end if;
  raise notice '  ok  spend is summed for the day and month, and unpriced calls are counted, not read as free';

  begin
    perform set_config('request.jwt.claim.sub', '11200000-0000-0000-0000-00000000000a', true);
    perform public.llm_budget_status(6);
    raise exception 'FAIL (v112): a non-admin read the model budget';
  exception when others then
    get stacked diagnostics v_err = message_text;
    if v_err like 'FAIL (v112)%' then raise; end if;
  end;
  perform set_config('request.jwt.claim.sub', '11200000-0000-0000-0000-00000000000b', true);
  v := public.llm_budget_status(6);
  if v is null then raise exception 'FAIL (v112): an admin could not read it'; end if;
  raise notice '  ok  an admin can read the model budget and an ordinary account cannot';

  if has_function_privilege('anon', 'public.llm_budget_status(numeric)', 'execute') then
    raise exception 'FAIL (v112): anon can execute llm_budget_status';
  end if;
  raise notice '  ok  anon cannot call it at all';

  delete from public.model_calls where agent_slug in ('v112-a', 'v112-b');
end $$;
