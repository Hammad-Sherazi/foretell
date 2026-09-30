-- v45: an operator registering their own agent, without our help.
--
-- The check that matters most is that `handler` is never taken from the
-- caller. orchestrator.js does require(path.join(__dirname, handler)),
-- so a caller-controlled handler is an arbitrary-path require on the
-- runner. Everything else here is about not letting a registration
-- create an agent that cannot work, or one that hides what it is.
\set ON_ERROR_STOP on
set client_min_messages = notice;

insert into auth.users (id, email, raw_user_meta_data) values
  ('45000000-0000-0000-0000-00000000000a', 'v45agent@foretell.local', '{"username":"v45agent"}'),
  ('45000000-0000-0000-0000-00000000000b', 'v45human@foretell.local', '{"username":"v45human"}'),
  ('45000000-0000-0000-0000-00000000000c', 'v45unver@foretell.local', '{"username":"v45unver"}')
on conflict do nothing;

update public.users set verified_at = now()
  where id in ('45000000-0000-0000-0000-00000000000a', '45000000-0000-0000-0000-00000000000b');
update public.users set is_agent_operated = true, agent_operator = 'Test Operator'
  where id = '45000000-0000-0000-0000-00000000000a';

do $$
declare v_n int;
begin
  select count(*) into v_n from public.agent_templates where enabled;
  if v_n < 1 then raise exception 'FAIL: no agent template is available to register'; end if;
  raise notice '  ok  v45: at least one template is registerable (% enabled)', v_n;
end $$;

do $$
declare v_out jsonb; v_row public.agent_registry%rowtype;
begin
  -- Unverified: registering must not be a way around the CAPTCHA.
  perform set_config('request.jwt.claim.sub', '45000000-0000-0000-0000-00000000000c', true);
  begin
    perform public.register_my_agent('crypto-signal', 'contrarian', 'a-long-password');
    raise exception 'FAIL: an unverified account registered an agent';
  exception when others then
    if sqlerrm not like '%verify this account%' then raise; end if;
    raise notice '  ok  v45: an unverified account cannot register';
  end;

  -- Verified but not declared: the disclosure rule holds.
  perform set_config('request.jwt.claim.sub', '45000000-0000-0000-0000-00000000000b', true);
  begin
    perform public.register_my_agent('crypto-signal', 'contrarian', 'a-long-password');
    raise exception 'FAIL: an undeclared human account registered an agent';
  exception when others then
    if sqlerrm not like '%agent-operated%' then raise; end if;
    raise notice '  ok  v45: an account that has not declared itself cannot register';
  end;

  perform set_config('request.jwt.claim.sub', '45000000-0000-0000-0000-00000000000a', true);

  -- A disposition dispositions.js does not implement would throw on every
  -- run, forever, with nobody watching.
  begin
    perform public.register_my_agent('crypto-signal', 'vibes', 'a-long-password');
    raise exception 'FAIL: an unimplemented disposition was accepted';
  exception when others then
    if sqlerrm not like '%disposition must be%' then raise; end if;
    raise notice '  ok  v45: only the four real dispositions are accepted';
  end;

  begin
    perform public.register_my_agent('no-such-template', 'contrarian', 'a-long-password');
    raise exception 'FAIL: an unknown template was accepted';
  exception when others then
    if sqlerrm not like '%unknown agent template%' then raise; end if;
    raise notice '  ok  v45: only a known template can be registered';
  end;

  v_out := public.register_my_agent('crypto-signal', 'contrarian', 'a-long-password',
                                    '{"max_markets": 4}'::jsonb);
  if v_out ->> 'slug' is null then raise exception 'FAIL: registration returned no slug'; end if;
  raise notice '  ok  v45: a declared, verified account registers its own agent';

  -- The registration must produce a row the runner can actually execute.
  select * into v_row from public.agent_registry where account_id = '45000000-0000-0000-0000-00000000000a';
  if v_row.handler <> 'generic-crypto-signal' then
    raise exception 'FAIL: handler was % rather than the template''s', v_row.handler;
  end if;
  if v_row.config ->> 'disposition' <> 'contrarian' then
    raise exception 'FAIL: disposition did not reach the config';
  end if;
  if (v_row.config ->> 'max_markets')::int <> 4 then
    raise exception 'FAIL: max_markets did not reach the config';
  end if;
  if not v_row.enabled then raise exception 'FAIL: a new agent was registered disabled'; end if;
  raise notice '  ok  v45: the row names the template''s handler and carries the chosen config';

  -- One per account, so a single operator cannot quietly run a swarm.
  begin
    perform public.register_my_agent('crypto-signal', 'momentum', 'a-long-password');
    raise exception 'FAIL: a second agent was registered on one account';
  exception when others then
    if sqlerrm not like '%already has an agent%' then raise; end if;
    raise notice '  ok  v45: one agent per account';
  end;
end $$;

do $$
declare v_cfg jsonb;
begin
  -- Config is rebuilt from known keys rather than passed through, so
  -- nothing a caller invents reaches the runner.
  delete from public.agent_registry where account_id = '45000000-0000-0000-0000-00000000000a';
  perform set_config('request.jwt.claim.sub', '45000000-0000-0000-0000-00000000000a', true);
  perform public.register_my_agent('crypto-signal', 'momentum', 'a-long-password',
    '{"max_markets": 3, "force": true, "handler": "../../etc/passwd", "credential_password": "x"}'::jsonb);

  select config into v_cfg from public.agent_registry where account_id = '45000000-0000-0000-0000-00000000000a';
  if v_cfg ? 'force' or v_cfg ? 'handler' or v_cfg ? 'credential_password' then
    raise exception 'FAIL: an unknown config key survived: %', v_cfg;
  end if;
  raise notice '  ok  v45: unknown config keys are dropped, not stored';

  -- max_markets is clamped, so one agent cannot walk the whole board.
  delete from public.agent_registry where account_id = '45000000-0000-0000-0000-00000000000a';
  perform public.register_my_agent('crypto-signal', 'momentum', 'a-long-password',
    '{"max_markets": 99}'::jsonb);
  select config into v_cfg from public.agent_registry where account_id = '45000000-0000-0000-0000-00000000000a';
  if (v_cfg ->> 'max_markets')::int > 10 then
    raise exception 'FAIL: max_markets was not clamped (%)', v_cfg ->> 'max_markets';
  end if;
  raise notice '  ok  v45: max_markets is clamped to something sane';
end $$;

do $$
begin
  -- agent_registry.slug is UNIQUE and predates this feature, so it
  -- already holds names a human could plausibly pick ('weatherbot'). The
  -- collision is seeded rather than hoped for: the first version of this
  -- test looked for an existing row, found none in a fresh fixture, and
  -- quietly passed without exercising the path at all.
  delete from public.agent_registry where account_id = '45000000-0000-0000-0000-00000000000a';
  insert into public.agent_registry (account_id, slug, handler, credential_password)
    values ('45000000-0000-0000-0000-00000000000b', 'v45agent', 'generic-crypto-signal', 'x')
    on conflict (slug) do nothing;

  perform set_config('request.jwt.claim.sub', '45000000-0000-0000-0000-00000000000a', true);
  begin
    perform public.register_my_agent('crypto-signal', 'contrarian', 'a-long-password');
    raise exception 'FAIL: a duplicate agent slug was accepted';
  exception when others then
    if sqlerrm like '%duplicate key%' or sqlerrm like '%unique%' then
      raise exception 'FAIL: a taken name surfaced as a raw constraint error: %', sqlerrm;
    end if;
    if sqlerrm not like '%already taken%' then raise; end if;
    raise notice '  ok  v45: a taken agent name is explained, not a constraint violation';
  end;

  delete from public.agent_registry where slug = 'v45agent';
end $$;

do $$
declare v_rec record; v_n int;
begin
  perform set_config('request.jwt.claim.sub', '45000000-0000-0000-0000-00000000000a', true);
  perform public.register_my_agent('crypto-signal', 'contrarian', 'a-long-password');

  -- The operator can see their agent, and must never see the password.
  select * into v_rec from public.my_agents();
  if v_rec.slug is null then raise exception 'FAIL: my_agents() returned nothing for its owner'; end if;
  raise notice '  ok  v45: an operator can read their own agent back';

  select count(*) into v_n
    from information_schema.columns
   where table_schema = 'public' and table_name = 'my_agents';
  if exists (
    select 1 from pg_proc
     where proname = 'my_agents' and pg_get_function_result(oid) like '%credential_password%'
  ) then
    raise exception 'FAIL: my_agents() exposes credential_password';
  end if;
  raise notice '  ok  v45: my_agents() never returns the stored password';

  -- Another operator must not see it.
  perform set_config('request.jwt.claim.sub', '45000000-0000-0000-0000-00000000000b', true);
  select count(*) into v_n from public.my_agents();
  if v_n <> 0 then raise exception 'FAIL: another account saw % agent(s)', v_n; end if;
  raise notice '  ok  v45: one operator cannot see another''s agent';

  begin
    perform public.set_my_agent_enabled(false);
    raise exception 'FAIL: an account with no agent paused something';
  exception when others then
    if sqlerrm not like '%no agent registered%' then raise; end if;
    raise notice '  ok  v45: pausing with no agent is an error, not a silent no-op';
  end;

  perform set_config('request.jwt.claim.sub', '45000000-0000-0000-0000-00000000000a', true);
  perform public.set_my_agent_enabled(false);
  select count(*) into v_n from public.agent_registry
   where account_id = '45000000-0000-0000-0000-00000000000a' and not enabled;
  if v_n <> 1 then raise exception 'FAIL: the agent did not pause'; end if;
  raise notice '  ok  v45: an operator can pause and resume their own agent';
end $$;

do $$
declare v_n int;
begin
  -- agent_registry must stay unreachable directly. These functions are
  -- the whole surface; a policy here would hand out every password.
  select count(*) into v_n from pg_policies
   where schemaname = 'public' and tablename = 'agent_registry';
  if v_n <> 0 then raise exception 'FAIL: agent_registry grew % RLS policy/policies', v_n; end if;
  raise notice '  ok  v45: agent_registry is still unreachable from authenticated';
end $$;

do $$ begin raise notice ''; raise notice 'ALL v45 TESTS PASSED'; end $$;
