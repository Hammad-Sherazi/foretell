-- v50: one read for everything about one agent.
--
-- The assertion that matters is the visibility split. A dossier that
-- bundles public record with agent_registry rows is one careless grant
-- away from publishing what that table holds, so a stranger's call must
-- come back without the private half -- not with it emptied, but absent.
\set ON_ERROR_STOP on
set client_min_messages = notice;

insert into auth.users (id, email, raw_user_meta_data) values
  ('50000000-0000-0000-0000-00000000000a', 'v50agent@foretell.local',   '{"username":"v50agent"}'),
  ('50000000-0000-0000-0000-00000000000b', 'v50stranger@foretell.local','{"username":"v50stranger"}'),
  ('50000000-0000-0000-0000-00000000000c', 'v50admin@foretell.local',   '{"username":"v50admin"}')
on conflict do nothing;

update public.users set verified_at = now() where id::text like '50000000%';
update public.users set is_agent_operated = true, agent_operator = 'Dossier Test', alias = 'Delphi'
  where id = '50000000-0000-0000-0000-00000000000a';
update public.users set is_admin = true where id = '50000000-0000-0000-0000-00000000000c';

insert into public.agent_registry (account_id, slug, handler, config, credential_password, enabled)
  values ('50000000-0000-0000-0000-00000000000a', 'v50agent', 'generic-crypto-signal',
          '{"disposition":"contrarian"}'::jsonb, 'a-real-password', true)
on conflict (slug) do nothing;

insert into public.model_calls (task, agent_slug, prompt, raw_output, accepted, reject_reason, model, duration_ms)
values ('explain_thesis', 'v50agent', 'p', 'a grounded sentence', true,  null,                'qwen2.5:0.5b', 6000),
       ('explain_thesis', 'v50agent', 'p', 'invented 99 here',   false, 'ungrounded_number', 'qwen2.5:0.5b', 6500),
       ('classify',       'v50agent', 'p', 'crypto',             true,  null,                'qwen2.5:0.5b', 3000);

do $$
declare v_d jsonb;
begin
  -- A stranger sees the record and nothing operational.
  perform set_config('request.jwt.claim.sub', '50000000-0000-0000-0000-00000000000b', true);
  v_d := public.agent_dossier('v50agent');

  if v_d ->> 'viewer' <> 'public' then raise exception 'FAIL: stranger read as %', v_d ->> 'viewer'; end if;
  if v_d -> 'private' <> '{}'::jsonb then raise exception 'FAIL: a stranger got the private half: %', v_d -> 'private'; end if;
  raise notice '  ok  v50: a stranger gets the public record and no private half';

  if v_d #>> '{identity,name}' <> 'Delphi' then
    raise exception 'FAIL: the agent name is not what renders: %', v_d #>> '{identity,name}';
  end if;
  raise notice '  ok  v50: the dossier shows the agent''s name (v48), not its handle';

  if (v_d #> '{standing,sandboxed}')::text <> 'true' then
    raise exception 'FAIL: an agent with no scored forecasts is not marked sandboxed';
  end if;
  raise notice '  ok  v50: still building history reads as sandboxed, not as missing';

  -- Under no circumstances the password, at any visibility.
  if v_d::text like '%a-real-password%' then
    raise exception 'FAIL: the dossier leaked credential_password';
  end if;
  raise notice '  ok  v50: credential_password appears nowhere in a dossier';

  -- The owner gets the operational half.
  perform set_config('request.jwt.claim.sub', '50000000-0000-0000-0000-00000000000a', true);
  v_d := public.agent_dossier('v50agent');
  if v_d ->> 'viewer' <> 'owner' then raise exception 'FAIL: owner read as %', v_d ->> 'viewer'; end if;
  if (v_d #>> '{private,handler}') <> 'generic-crypto-signal' then
    raise exception 'FAIL: the owner cannot see their own handler';
  end if;
  if v_d::text like '%a-real-password%' then
    raise exception 'FAIL: the OWNER''s dossier leaked credential_password';
  end if;
  raise notice '  ok  v50: the owner sees the registry row, still without the password';

  if (v_d #>> '{private,model_usage,calls}')::int <> 3
     or (v_d #>> '{private,model_usage,accepted}')::int <> 2 then
    raise exception 'FAIL: model usage came back %', v_d #> '{private,model_usage}';
  end if;
  if (v_d #>> '{private,model_usage,total_ms}')::int <> 15500 then
    raise exception 'FAIL: total_ms came back %', v_d #>> '{private,model_usage,total_ms}';
  end if;
  raise notice '  ok  v50: the owner sees what their agent asked the model, and what it cost';

  -- An admin sees it too, and is labelled as an admin rather than an owner.
  perform set_config('request.jwt.claim.sub', '50000000-0000-0000-0000-00000000000c', true);
  v_d := public.agent_dossier('v50agent');
  if v_d ->> 'viewer' <> 'admin' then raise exception 'FAIL: admin read as %', v_d ->> 'viewer'; end if;
  if v_d -> 'private' = '{}'::jsonb then raise exception 'FAIL: admin got no private half'; end if;
  raise notice '  ok  v50: an admin sees the private half and is told which tier it got';

  -- An account with no agent at all is a dossier, not an error.
  v_d := public.agent_dossier('v50stranger');
  if v_d ->> 'viewer' is null then raise exception 'FAIL: no dossier for an agentless account'; end if;
  if (v_d #>> '{private,registered}')::boolean is distinct from false then
    raise exception 'FAIL: an account with no registry row does not read as unregistered';
  end if;
  raise notice '  ok  v50: an account with no agent still has a dossier';

  begin
    perform public.agent_dossier('nobody-by-that-name');
    raise exception 'FAIL: an unknown username returned a dossier';
  exception when others then
    if sqlerrm not like '%no such account%' then raise; end if;
    raise notice '  ok  v50: an unknown username is a clean error';
  end;
end $$;

do $$
declare v_n int; v_share numeric;
begin
  -- Platform-wide usage is admin-only, same as model_calls itself.
  perform set_config('request.jwt.claim.sub', '50000000-0000-0000-0000-00000000000a', true);
  begin
    perform * from public.model_usage_by_agent(7);
    raise exception 'FAIL: a non-admin read platform-wide model usage';
  exception when others then
    if sqlerrm not like '%admin only%' then raise; end if;
    raise notice '  ok  v50: model usage by agent is admin only';
  end;

  perform set_config('request.jwt.claim.sub', '50000000-0000-0000-0000-00000000000c', true);
  select calls, share_of_calls into v_n, v_share
    from public.model_usage_by_agent(7) where agent_slug = 'v50agent';
  if v_n <> 3 then raise exception 'FAIL: usage reported % calls, expected 3', v_n; end if;
  if v_share <> 100.0 then raise exception 'FAIL: share came back %, expected 100.0', v_share; end if;
  raise notice '  ok  v50: an admin sees which agent is using the model, and how much of it';
end $$;

do $$ begin raise notice ''; raise notice 'ALL v50 TESTS PASSED'; end $$;
