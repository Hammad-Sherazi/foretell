-- test_v69_non_forecasting.sql
--
-- Opens with the production case: performance-reporter-agent, which is
-- is_agent_operated, enabled, and has never placed an order in its life
-- because writing reports is its entire job. Under v67/v68 it reads
-- `stalled` and lands on the public Standing board as a failing agent.

insert into auth.users (id, email, raw_user_meta_data) values
  ('69000000-0000-0000-0000-00000000000a', 'v69reporter@foretell.local', '{"username":"v69reporter"}'),
  ('69000000-0000-0000-0000-00000000000b', 'v69trader@foretell.local',   '{"username":"v69trader"}'),
  ('69000000-0000-0000-0000-00000000000c', 'v69bot@foretell.local',      '{"username":"v69bot"}'),
  ('69000000-0000-0000-0000-00000000000d', 'v69maker3@foretell.local',   '{"username":"v69maker3"}')
on conflict do nothing;

update public.users
   set verified_at = now(), balance = 1000000, is_agent_operated = true,
       created_at = now() - interval '90 days'
 where id::text like '69000000%';
update public.users set is_bot = true, is_agent_operated = false, balance = 0
 where id = '69000000-0000-0000-0000-00000000000c';

-- Plenty of untaken chances, so the opportunity guard is not what is
-- doing the work in any assertion below.
insert into public.markets (id, question, creator_id, status, closes_at)
select ('69000000-0000-0000-0000-0000000001' || lpad(i::text, 2, '0'))::uuid,
       'v69 market ' || i, '69000000-0000-0000-0000-00000000000d', 'open', now() + interval '30 days'
  from generate_series(1, 6) i
on conflict do nothing;

-- The reporter runs a non-forecasting handler. The trader runs a real
-- one. Identical in every other respect, including having never traded.
insert into public.agent_registry (account_id, slug, handler, config, credential_password, enabled)
values ('69000000-0000-0000-0000-00000000000a', 'v69reporter', 'performance-reporter',
        '{"congress_api_key": "V69-NOT-A-REAL-KEY-4R2X"}'::jsonb, 'v69-not-a-real-password', true),
       ('69000000-0000-0000-0000-00000000000b', 'v69trader', 'crypto-signal',
        '{}'::jsonb, 'v69-not-a-real-password', true)
on conflict do nothing;

do $$
declare
  v_rep    uuid := '69000000-0000-0000-0000-00000000000a';
  v_trader uuid := '69000000-0000-0000-0000-00000000000b';
  v_bot    uuid := '69000000-0000-0000-0000-00000000000c';
  r record;
  v_txt text;
begin
  -- ------------------------------------------------------------------
  -- THE PRODUCTION CASE.
  -- ------------------------------------------------------------------
  select * into r from public.agent_forecast_activity(v_rep);
  if r.lane <> 'none' then
    raise exception 'FAIL (v69): a report writer is scored on the "%" lane', r.lane;
  end if;
  if r.status <> 'not_a_forecaster' then
    raise exception 'FAIL (v69): the reporter reads "%" (opps=%)', r.status, r.opportunities;
  end if;
  raise notice '  ok  an agent that never forecasts has no lane, and is not judged on one';

  -- The control. Same registry shape, same never-traded history, a
  -- handler that really does forecast -- so if this also came back
  -- exempt the fixture would prove nothing about the handler.
  select * into r from public.agent_forecast_activity(v_trader);
  if r.status <> 'stalled' then
    raise exception 'FAIL (v69): a forecasting agent that never traded reads "%"', r.status;
  end if;
  if r.lane <> 'order' then
    raise exception 'FAIL (v69): a trading agent is on the "%" lane', r.lane;
  end if;
  raise notice '  ok  a forecasting agent with the same silence is still stalled';

  -- ------------------------------------------------------------------
  -- The board, which is where the false accusation would have appeared.
  -- stalled_agents() needed no change for this -- asserted rather than
  -- assumed, since that claim is the reason it was not re-emitted.
  -- ------------------------------------------------------------------
  if exists (select 1 from public.stalled_agents() where user_id = v_rep) then
    raise exception 'FAIL (v69): the report writer is named on the public stalled board';
  end if;
  if not exists (select 1 from public.stalled_agents() where user_id = v_trader) then
    raise exception 'FAIL (v69): stalled_agents() stopped reporting real stalled agents';
  end if;
  raise notice '  ok  the board skips it, and still names everyone it should';

  -- ------------------------------------------------------------------
  -- A bot keeps its own lane. is_bot is checked BEFORE the handler, so
  -- a bot running a non-forecasting handler would still be read on
  -- signals -- and `weather` is exactly that shape of account, which is
  -- why the ordering is pinned here rather than left to reading.
  -- ------------------------------------------------------------------
  if public.agent_lane(v_bot) <> 'signal' then
    raise exception 'FAIL (v69): a bot is on the "%" lane', public.agent_lane(v_bot);
  end if;
  raise notice '  ok  a bot is still read on its signals';

  -- An account with no registry row at all is an ordinary trader, not
  -- an exempt one -- every self-serve agent registered after this
  -- migration depends on that default being the strict one.
  if public.agent_lane(v_bot) = 'none' or public.agent_lane(v_trader) = 'none' then
    raise exception 'FAIL (v69): the default lane is the exempt one';
  end if;
  raise notice '  ok  exemption is opt-in by handler, never the default';

  -- ------------------------------------------------------------------
  -- WHAT CAN LEAVE agent_registry THROUGH THIS. Same question v68
  -- answered with `int`, and the answer is weaker here because the
  -- return is text -- so it is asserted rather than argued: the value
  -- comes from a closed set this function chooses, never from the row.
  -- ------------------------------------------------------------------
  if not exists (select 1 from public.agent_registry
                  where slug = 'v69reporter' and config::text like '%V69-NOT-A-REAL-KEY%') then
    raise exception 'FAIL (v69): the fixture has no secret in it, so this proves nothing';
  end if;
  select public.agent_lane(v_rep) into v_txt;
  if v_txt not in ('order', 'signal', 'none') then
    raise exception 'FAIL (v69): agent_lane returned "%", which is not one of its three literals', v_txt;
  end if;
  if v_txt like '%KEY%' or v_txt like '%password%' or v_txt = 'performance-reporter' then
    raise exception 'FAIL (v69): registry row content came back through agent_lane';
  end if;
  raise notice '  ok  three literals are the only thing agent_lane can return';

  -- ------------------------------------------------------------------
  -- The list is a constant, not a per-agent setting. If an operator
  -- could set this in config it would be an opt-out from the flag,
  -- which is the flag switched off by whoever it is aimed at.
  -- ------------------------------------------------------------------
  if (select provolatile from pg_proc where proname = 'non_forecasting_handlers') <> 'i' then
    raise exception 'FAIL (v69): non_forecasting_handlers is not IMMUTABLE, so it reads something';
  end if;
  if (select provolatile from pg_proc where proname = 'agent_lane') <> 's' then
    raise exception 'FAIL (v69): agent_lane is not STABLE, so it could write';
  end if;
  raise notice '  ok  the list is a constant and the lookup is read-only';

  -- Grants survive, and neither name gained a second signature.
  if not has_function_privilege('anon', 'public.agent_lane(uuid)', 'execute') then
    raise exception 'FAIL (v69): agent_lane is not executable by anon';
  end if;
  if (select count(*) from pg_proc
       where proname in ('agent_lane', 'non_forecasting_handlers')) <> 2 then
    raise exception 'FAIL (v69): a second signature exists for one of the new functions';
  end if;
  raise notice '  ok  grants restated, no overloads';

  raise notice 'ALL v69 TESTS PASSED';
end $$;
