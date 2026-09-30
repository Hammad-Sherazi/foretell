-- test_v78_model_budget.sql
--
-- Opens on the regression: schema_v55's DROP-and-recreate silently lost
-- `top_reject_reason`, the column schema_v49's own header calls the whole
-- reason reject_reason is a column rather than a boolean.

insert into auth.users (id, email, raw_user_meta_data) values
  ('78000000-0000-0000-0000-00000000000a', 'v78admin@foretell.local', '{"username":"v78admin"}'),
  ('78000000-0000-0000-0000-00000000000b', 'v78plain@foretell.local', '{"username":"v78plain"}')
on conflict do nothing;
update public.users set verified_at = now() where id::text like '78000000%';
update public.users set is_admin = true  where id = '78000000-0000-0000-0000-00000000000a';
update public.users set is_admin = false where id = '78000000-0000-0000-0000-00000000000b';

insert into public.model_calls (task, prompt, raw_output, accepted, reject_reason, model, agent_slug, duration_ms)
values
  ('explain_thesis', 'p', 'ok text',  true,  null,                'qwen2.5:0.5b', 'v78-agent', 4000),
  ('explain_thesis', 'p', 'ok text',  true,  null,                'qwen2.5:0.5b', 'v78-agent', 4200),
  ('explain_thesis', 'p', '76741 no', false, 'ungrounded_number', 'qwen2.5:0.5b', 'v78-agent', 3900),
  -- Three calls the run budget cut off. This is the case the old shape could
  -- not report: correct behaviour, invisible, and the only reject_reason that
  -- means a NUMBER was set too low rather than that the model misbehaved.
  ('explain_thesis', 'p', null,       false, 'budget_exhausted',  'qwen2.5:0.5b', 'v78-starved', 0),
  ('explain_thesis', 'p', null,       false, 'budget_exhausted',  'qwen2.5:0.5b', 'v78-starved', 0),
  ('explain_thesis', 'p', null,       false, 'budget_exhausted',  'qwen2.5:0.5b', 'v78-starved', 0);

do $$
declare
  v_admin uuid := '78000000-0000-0000-0000-00000000000a';
  v_plain uuid := '78000000-0000-0000-0000-00000000000b';
  v_reason text;
  v_skipped bigint;
  v_n int;
begin
  -- ==================================================================
  -- THE RESTORED COLUMN. A pass rate with no reason behind it is a
  -- complaint; with the reason it is an objective.
  -- ==================================================================
  perform set_config('request.jwt.claim.sub', v_admin::text, true);

  select top_reject_reason, budget_skipped into v_reason, v_skipped
    from public.model_call_stats(7) where task = 'explain_thesis';

  if v_reason is distinct from 'ungrounded_number' then
    raise exception 'FAIL (v78): top_reject_reason came back % -- expected ungrounded_number', v_reason;
  end if;
  raise notice '  ok  top_reject_reason is back, and names the quality failure';

  -- ==================================================================
  -- THE BUDGET GETS ITS OWN COLUMN, and must not win the reason race.
  -- Three budget refusals against one ungrounded number: if the budget
  -- were eligible for top_reject_reason it would take it, and the one
  -- reason that is about the MODEL would vanish behind one that is about
  -- our own configuration.
  -- ==================================================================
  if v_skipped <> 3 then
    raise exception 'FAIL (v78): budget_skipped is % -- expected the 3 cut-off calls', v_skipped;
  end if;
  if v_reason = 'budget_exhausted' then
    raise exception 'FAIL (v78): the budget won top_reject_reason and hid the real failure';
  end if;
  raise notice '  ok  budget refusals are counted separately and do not mask a model failure';

  -- ==================================================================
  -- PER AGENT, because "who is losing their prose to the budget" is the
  -- question that names what to fix. Until the reservation in llm.js
  -- landed the answer was "whoever the registry returned last".
  -- ==================================================================
  select budget_skipped into v_skipped
    from public.model_usage_by_agent(7) where agent_slug = 'v78-starved';
  if coalesce(v_skipped, 0) <> 3 then
    raise exception 'FAIL (v78): the starved agent shows % budget refusals, expected 3', v_skipped;
  end if;
  select budget_skipped into v_skipped
    from public.model_usage_by_agent(7) where agent_slug = 'v78-agent';
  if coalesce(v_skipped, 0) <> 0 then
    raise exception 'FAIL (v78): an agent that was never cut off shows % refusals', v_skipped;
  end if;
  raise notice '  ok  the per-agent read names which agent lost prose to the budget';

  -- ==================================================================
  -- STILL ADMIN-ONLY, AND THE GRANT SURVIVED THE DROP. schema_v58's whole
  -- finding: a DROP resets EXECUTE to PUBLIC, and v55's own DROP of this
  -- same function is what let anon call it. Asserted at the point where
  -- the DROP happens rather than trusting a schema-wide sweep.
  -- ==================================================================
  perform set_config('request.jwt.claim.sub', v_plain::text, true);
  begin
    perform * from public.model_call_stats(7);
    raise exception 'FAIL (v78): a non-admin read the model call stats';
  exception when others then
    if sqlerrm like 'FAIL (v78)%' then raise; end if;
    if sqlerrm not like '%admin only%' then raise; end if;
  end;
  raise notice '  ok  both reads are still admin-gated after the DROP';

  perform set_config('request.jwt.claim.sub', '', true);
end $$;

do $$
declare v_n int;
begin
  select count(*) into v_n
    from information_schema.role_routine_grants
   where specific_schema = 'public'
     and routine_name in ('model_call_stats', 'model_usage_by_agent')
     and grantee in ('PUBLIC', 'anon');
  if v_n <> 0 then
    raise exception 'FAIL (v78): the DROP left % PUBLIC/anon execute grant(s) behind', v_n;
  end if;
  raise notice '  ok  neither DROP handed EXECUTE back to PUBLIC';
end $$;

-- The harness shares one database, so the fixture rows would otherwise show
-- up in any later test that counts model calls.
delete from public.model_calls where agent_slug in ('v78-agent', 'v78-starved');
