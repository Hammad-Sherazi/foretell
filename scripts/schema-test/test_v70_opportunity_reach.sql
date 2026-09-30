-- test_v70_opportunity_reach.sql
--
-- Opens with the production case: policy-signal-agent, which had entered
-- every open policy market and was skipping each one on reentry.js's 8pt
-- bar, read `quiet` because ~10 markets in other categories counted as
-- chances it passed on.

insert into auth.users (id, email, raw_user_meta_data) values
  ('70000000-0000-0000-0000-00000000000a', 'v70policy@foretell.local',  '{"username":"v70policy"}'),
  ('70000000-0000-0000-0000-00000000000b', 'v70factory@foretell.local', '{"username":"v70factory"}'),
  ('70000000-0000-0000-0000-00000000000c', 'v70bridge@foretell.local',  '{"username":"v70bridge"}'),
  ('70000000-0000-0000-0000-00000000000d', 'v70maker@foretell.local',   '{"username":"v70maker"}'),
  ('70000000-0000-0000-0000-00000000000e', 'v70outside@foretell.local', '{"username":"v70outside"}')
on conflict do nothing;

update public.users
   set verified_at = now(), balance = 1000000, is_agent_operated = true,
       created_at = now() - interval '90 days'
 where id::text like '70000000%';

insert into public.agent_registry (account_id, slug, handler, config, credential_password, enabled)
values ('70000000-0000-0000-0000-00000000000a', 'v70policy', 'policy-signal',
        '{"congress_api_key":"V70-NOT-A-REAL-KEY-8K3P"}'::jsonb, 'v70-not-real', true),
       ('70000000-0000-0000-0000-00000000000b', 'v70factory', 'crypto-factory',
        '{"max_open": 2}'::jsonb, 'v70-not-real', true),
       ('70000000-0000-0000-0000-00000000000c', 'v70bridge', 'moltbook-bridge',
        '{"moltbook_api_key":"V70-ALSO-NOT-REAL"}'::jsonb, 'v70-not-real', true)
on conflict do nothing;

-- One open policy market, and eight in categories the policy agent can
-- never touch. Under v69 those eight were its "untaken chances".
insert into public.markets (id, question, creator_id, status, category, closes_at) values
  ('70000000-0000-0000-0000-000000000101', 'v70 policy market',
   '70000000-0000-0000-0000-00000000000d', 'open', 'policy', now() + interval '30 days');
insert into public.markets (id, question, creator_id, status, category, closes_at)
select ('70000000-0000-0000-0000-0000000002' || lpad(i::text, 2, '0'))::uuid,
       'v70 elsewhere ' || i, '70000000-0000-0000-0000-00000000000d', 'open',
       (array['crypto','news','sports','finance'])[1 + (i % 4)], now() + interval '30 days'
  from generate_series(1, 8) i;

-- The policy agent entered its one market, eight days ago, and has been
-- gated on the 8pt bar ever since. Exactly the live shape.
insert into public.orders (user_id, market_id, outcome, side, price, qty, status, created_at)
values ('70000000-0000-0000-0000-00000000000a', '70000000-0000-0000-0000-000000000101',
        'YES', 'buy', 40, 1, 'open', now() - interval '8 days');

do $$
declare
  v_policy  uuid := '70000000-0000-0000-0000-00000000000a';
  v_factory uuid := '70000000-0000-0000-0000-00000000000b';
  v_bridge  uuid := '70000000-0000-0000-0000-00000000000c';
  v_outside uuid := '70000000-0000-0000-0000-00000000000e';
  r record;
  v_txt text;
begin
  -- ------------------------------------------------------------------
  -- THE PRODUCTION CASE.
  -- ------------------------------------------------------------------
  select * into r from public.agent_forecast_activity(v_policy);
  if r.reach <> 'category' then
    raise exception 'FAIL (v70): a category signal agent is measured over "%"', r.reach;
  end if;
  if r.opportunities <> 0 then
    raise exception 'FAIL (v70): % chances counted for an agent that entered every market in its category',
      r.opportunities;
  end if;
  if r.status <> 'no_opportunity' then
    raise exception 'FAIL (v70): it reads "%" -- flagged for obeying the re-entry gate', r.status;
  end if;
  raise notice '  ok  markets in other categories are not chances this agent passed on';

  -- The control: give it a SECOND policy market it has not entered, and
  -- the flag must come back. Without this the fix could simply have
  -- disabled the flag and passed.
  insert into public.markets (id, question, creator_id, status, category, closes_at)
  select ('70000000-0000-0000-0000-0000000003' || lpad(i::text, 2, '0'))::uuid,
         'v70 fresh policy ' || i, '70000000-0000-0000-0000-00000000000d', 'open', 'policy',
         now() + interval '30 days'
    from generate_series(1, 3) i;

  select * into r from public.agent_forecast_activity(v_policy);
  if r.opportunities <> 3 then
    raise exception 'FAIL (v70): 3 untaken policy markets counted as %', r.opportunities;
  end if;
  if r.status <> 'stalled' then
    raise exception 'FAIL (v70): real untaken chances in its own category read "%"', r.status;
  end if;
  raise notice '  ok  untaken chances IN its own category still flag it, so the guard is not just off';

  -- ------------------------------------------------------------------
  -- A factory is measured by its own cap, not by the board.
  -- ------------------------------------------------------------------
  select * into r from public.agent_forecast_activity(v_factory);
  if r.reach <> 'cap' then
    raise exception 'FAIL (v70): a factory is measured over "%"', r.reach;
  end if;
  if r.opportunities <> 2 then
    raise exception 'FAIL (v70): a factory with max_open 2 and no markets has % of room', r.opportunities;
  end if;
  raise notice '  ok  a factory under its cap has real room, and is measured by it';

  -- At cap, doing nothing is correct and must not be a fault.
  insert into public.markets (id, question, creator_id, status, category, closes_at)
  select ('70000000-0000-0000-0000-0000000004' || lpad(i::text, 2, '0'))::uuid,
         'v70 own market ' || i, v_factory, 'open', 'crypto', now() + interval '30 days'
    from generate_series(1, 2) i;

  select * into r from public.agent_forecast_activity(v_factory);
  if r.opportunities <> 0 then
    raise exception 'FAIL (v70): a factory at its cap still shows % of room', r.opportunities;
  end if;
  if r.status <> 'no_opportunity' then
    raise exception 'FAIL (v70): a factory at its own cap reads "%"', r.status;
  end if;
  raise notice '  ok  a factory at its cap is not blamed for creating nothing';

  -- ------------------------------------------------------------------
  -- What cannot be seen is said, not guessed. moltbook-bridge scouts an
  -- external feed and has no cap at all.
  -- ------------------------------------------------------------------
  select * into r from public.agent_forecast_activity(v_bridge);
  if r.reach <> 'external' then
    raise exception 'FAIL (v70): the bridge is measured over "%"', r.reach;
  end if;
  if r.opportunities is not null then
    raise exception 'FAIL (v70): an unmeasurable opportunity came back as %', r.opportunities;
  end if;
  if r.status <> 'opportunity_not_visible' then
    raise exception 'FAIL (v70): it reads "%" rather than saying it cannot be measured', r.status;
  end if;
  raise notice '  ok  an agent whose chances live off-platform says so, and is never stalled';

  -- ------------------------------------------------------------------
  -- THE ONE THE FIXTURES CAUGHT. An account with no registry row is an
  -- outside agent running its own script against the public RPC
  -- surface. Nothing we wrote scopes it to a category, so the
  -- platform-wide count v67 used is the RIGHT measure -- the one case
  -- where the old behaviour was already correct.
  --
  -- The first draft defaulted it to 'external', which would have
  -- switched the flag off for every third-party agent on the platform,
  -- the exact opposite of what it is for. test_v67 and test_v68 failed
  -- and that is how it was found, not by reading.
  -- ------------------------------------------------------------------
  select * into r from public.agent_forecast_activity(v_outside);
  if r.reach <> 'platform' then
    raise exception 'FAIL (v70): an unregistered outside agent is measured over "%"', r.reach;
  end if;
  if coalesce(r.opportunities, 0) < 10 then
    raise exception 'FAIL (v70): an outside agent sees only % of the open board', r.opportunities;
  end if;
  if r.status <> 'stalled' then
    raise exception 'FAIL (v70): an outside agent that never traded reads "%"', r.status;
  end if;
  raise notice '  ok  an outside agent with no registry row is still measured against the whole board';

  -- ------------------------------------------------------------------
  -- The board. Neither new status may reach it -- the claim v70 makes
  -- for not re-emitting stalled_agents().
  -- ------------------------------------------------------------------
  if exists (select 1 from public.stalled_agents() where user_id = v_bridge) then
    raise exception 'FAIL (v70): opportunity_not_visible leaked onto the stalled board';
  end if;
  if exists (select 1 from public.stalled_agents() where user_id = v_factory) then
    raise exception 'FAIL (v70): a factory at its cap is on the stalled board';
  end if;
  if not exists (select 1 from public.stalled_agents() where user_id = v_policy) then
    raise exception 'FAIL (v70): a genuinely stalled agent left the board';
  end if;
  raise notice '  ok  the board carries the genuinely stalled agent and nobody else';

  -- ------------------------------------------------------------------
  -- WHAT CAN LEAVE agent_registry THROUGH THIS. Weaker than v68's int,
  -- so asserted: the values come from closed sets this function chooses.
  -- ------------------------------------------------------------------
  if not exists (select 1 from public.agent_registry
                  where slug = 'v70policy' and config::text like '%V70-NOT-A-REAL-KEY%') then
    raise exception 'FAIL (v70): the fixture has no secret in it, so this proves nothing';
  end if;
  select kind || '/' || coalesce(category, '-') into v_txt from public.agent_reach(v_policy);
  if v_txt <> 'category/policy' then
    raise exception 'FAIL (v70): agent_reach returned "%"', v_txt;
  end if;
  if v_txt like '%KEY%' or v_txt like '%policy-signal%' then
    raise exception 'FAIL (v70): registry row content came back through agent_reach';
  end if;
  raise notice '  ok  only closed-set literals and an int leave agent_registry this way';

  -- Constants, not per-agent settings: an operator who could set their
  -- own reach could switch the flag off for themselves.
  if (select provolatile from pg_proc where proname = 'signal_handler_categories') <> 'i' then
    raise exception 'FAIL (v70): signal_handler_categories is not IMMUTABLE';
  end if;
  if (select provolatile from pg_proc where proname = 'agent_reach') <> 's' then
    raise exception 'FAIL (v70): agent_reach is not STABLE, so it could write';
  end if;
  if not has_function_privilege('anon', 'public.agent_forecast_activity(uuid)', 'execute') then
    raise exception 'FAIL (v70): the DROP lost agent_forecast_activity''s grant';
  end if;
  raise notice '  ok  the maps are constants, the lookup is read-only, the grant survived the DROP';

  raise notice 'ALL v70 TESTS PASSED';
end $$;
