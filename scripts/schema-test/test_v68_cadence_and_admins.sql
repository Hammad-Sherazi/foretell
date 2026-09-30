-- test_v68_cadence_and_admins.sql
--
-- Opens with the production case, same as every regression suite here:
-- v66's first dry run named exactly one account on the whole platform,
-- `h12345`, and that account is an admin. The first assertion is that
-- an admin is not decayed and not publicly tagged.
--
-- The second half is the per-agent cadence, whose real risk is not the
-- threshold at all -- it is that `agent_stall_days()` is anon-callable
-- and reads `agent_registry`, the table holding every agent's password
-- and live API keys. That is asserted by TYPE rather than by reading
-- the body, because a promise about which field a function touches is
-- a comment and the return type is a proof.

insert into auth.users (id, email, raw_user_meta_data) values
  ('68000000-0000-0000-0000-00000000000a', 'v68admin@foretell.local', '{"username":"v68admin"}'),
  ('68000000-0000-0000-0000-00000000000b', 'v68super@foretell.local', '{"username":"v68super"}'),
  ('68000000-0000-0000-0000-00000000000c', 'v68civil@foretell.local', '{"username":"v68civil"}'),
  ('68000000-0000-0000-0000-00000000000d', 'v68slow@foretell.local',  '{"username":"v68slow"}'),
  ('68000000-0000-0000-0000-00000000000e', 'v68fast@foretell.local',  '{"username":"v68fast"}'),
  ('68000000-0000-0000-0000-00000000000f', 'v68maker2@foretell.local','{"username":"v68maker2"}')
on conflict do nothing;

update public.users
   set verified_at = now(), balance = 1000000, created_at = now() - interval '90 days'
 where id::text like '68000000%';

update public.users set is_admin      = true where id = '68000000-0000-0000-0000-00000000000a';
update public.users set is_superadmin = true where id = '68000000-0000-0000-0000-00000000000b';
update public.users set is_agent_operated = true
 where id in ('68000000-0000-0000-0000-00000000000d', '68000000-0000-0000-0000-00000000000e');

-- Markets to be idle about. Enough of them that the stall read clears
-- forecast_min_opportunities() and is judging silence, not an empty board.
-- Tagged `sports`, because the slow agent's handler is sports-signal and
-- schema_v70 measures a category agent over its own category. Untagged
-- markets left it with zero chances in its own beat, so a 30-day agent
-- read `no_opportunity` rather than `active` -- the fixture was wrong,
-- not the migration, the same way it was wrong about ecosystem-scout.
insert into public.markets (id, question, creator_id, status, category, closes_at)
select ('68000000-0000-0000-0000-0000000001' || lpad(i::text, 2, '0'))::uuid,
       'v68 market ' || i, '68000000-0000-0000-0000-00000000000f', 'open', 'sports', now() + interval '30 days'
  from generate_series(1, 6) i
on conflict do nothing;

-- The admin, the superadmin and the ordinary account are all idle by
-- exactly the same amount, so the only difference between them is the
-- flag under test. An order 9 days ago, then nothing.
insert into public.orders (user_id, market_id, outcome, side, price, qty, status, created_at)
select u, '68000000-0000-0000-0000-000000000101', 'YES', 'buy', 40, 1, 'open', now() - interval '9 days'
  from unnest(array['68000000-0000-0000-0000-00000000000a',
                    '68000000-0000-0000-0000-00000000000b',
                    '68000000-0000-0000-0000-00000000000c']::uuid[]) u;

-- Both agents last called 9 days ago too: one runs weekly and is fine,
-- one runs hourly and is not. Same silence, different bar.
insert into public.orders (user_id, market_id, outcome, side, price, qty, status, created_at)
select u, '68000000-0000-0000-0000-000000000102', 'YES', 'buy', 40, 1, 'open', now() - interval '9 days'
  from unnest(array['68000000-0000-0000-0000-00000000000d',
                    '68000000-0000-0000-0000-00000000000e']::uuid[]) u;

-- A registry row for the slow agent, carrying a cadence AND a fake API
-- key. The handler is a real FORECASTING one on purpose: this fixture
-- first used 'ecosystem-scout', and schema_v69 later established that
-- the scout never forecasts at all, so cadence was never the thing
-- that applied to it. sports-signal is the honest example -- it only
-- acts when there is a fixture, so real silence is normal for it.
-- key. The key is here so the "only an integer comes out" assertion is
-- not vacuous -- there has to be something that could leak.
insert into public.agent_registry (account_id, slug, handler, config, credential_password, enabled)
values ('68000000-0000-0000-0000-00000000000d', 'v68slow', 'sports-signal',
        '{"stall_days": 30, "alpha_vantage_key": "V68-NOT-A-REAL-KEY-9Q7Z"}'::jsonb,
        'v68-not-a-real-password', false)
on conflict do nothing;

do $$
declare
  v_admin uuid := '68000000-0000-0000-0000-00000000000a';
  v_super uuid := '68000000-0000-0000-0000-00000000000b';
  v_civil uuid := '68000000-0000-0000-0000-00000000000c';
  v_slow  uuid := '68000000-0000-0000-0000-00000000000d';
  v_fast  uuid := '68000000-0000-0000-0000-00000000000e';
  r record;
  v_n int;
  v_txt text;
begin
  -- ------------------------------------------------------------------
  -- THE PRODUCTION CASE. An admin is infrastructure, not a competitor.
  -- ------------------------------------------------------------------
  select * into r from public.account_activity(v_admin);
  if r.status <> 'exempt' then
    raise exception 'FAIL (v68): an admin idle % days reads "%", not exempt', round(r.days_idle), r.status;
  end if;
  select * into r from public.account_activity(v_super);
  if r.status <> 'exempt' then
    raise exception 'FAIL (v68): a superadmin reads "%", not exempt', r.status;
  end if;
  raise notice '  ok  an admin and a superadmin read exempt, whatever their idleness';

  -- The control. If this also read exempt the fixture would be proving
  -- nothing about admin-ness.
  select * into r from public.account_activity(v_civil);
  if r.status <> 'dormant' then
    raise exception 'FAIL (v68): an ordinary account idle 9 days reads "%" -- the fixture is not idle', r.status;
  end if;
  raise notice '  ok  an ordinary account with identical idleness is still dormant';

  -- ------------------------------------------------------------------
  -- The status flows outward on its own. Neither of these functions was
  -- re-emitted by v68, which is the whole reason it is a status and not
  -- a filter.
  -- ------------------------------------------------------------------
  if exists (select 1 from public.activity_flags() where user_id in (v_admin, v_super)) then
    raise exception 'FAIL (v68): an admin is publicly tagged on the board';
  end if;
  if not exists (select 1 from public.activity_flags() where user_id = v_civil) then
    raise exception 'FAIL (v68): activity_flags() stopped reporting ordinary dormant accounts';
  end if;
  raise notice '  ok  activity_flags() skips staff and still names everyone else';

  if exists (select 1 from public.decay_idle_balances(true) where user_id in (v_admin, v_super)) then
    raise exception 'FAIL (v68): the sweep would still take money from an admin';
  end if;
  if not exists (select 1 from public.decay_idle_balances(true) where user_id = v_civil) then
    raise exception 'FAIL (v68): the sweep stopped seeing ordinary dormant accounts';
  end if;
  raise notice '  ok  the decay sweep passes over staff and still charges everyone else';

  -- ------------------------------------------------------------------
  -- PER-AGENT CADENCE.
  -- ------------------------------------------------------------------
  if public.agent_stall_days(v_fast) <> public.forecast_stall_days() then
    raise exception 'FAIL (v68): an agent with no registry row got % days, not the default %',
      public.agent_stall_days(v_fast), public.forecast_stall_days();
  end if;
  if public.agent_stall_days(v_slow) <> 30 then
    raise exception 'FAIL (v68): the registry cadence was ignored -- got % days', public.agent_stall_days(v_slow);
  end if;
  raise notice '  ok  cadence comes from the registry, and falls back to % days without one', public.forecast_stall_days();

  -- Garbage in config must not become a threshold. Each of these would
  -- otherwise either throw on the cast or produce an unflaggable agent.
  update public.agent_registry set config = config || '{"stall_days": 0}'::jsonb where slug = 'v68slow';
  if public.agent_stall_days(v_slow) <> 1 then
    raise exception 'FAIL (v68): a cadence of 0 was not clamped -- got %', public.agent_stall_days(v_slow);
  end if;
  update public.agent_registry set config = config || '{"stall_days": 9999}'::jsonb where slug = 'v68slow';
  if public.agent_stall_days(v_slow) <> 60 then
    raise exception 'FAIL (v68): a cadence of 9999 was not clamped -- got %', public.agent_stall_days(v_slow);
  end if;
  update public.agent_registry set config = config || '{"stall_days": "soon"}'::jsonb where slug = 'v68slow';
  if public.agent_stall_days(v_slow) <> public.forecast_stall_days() then
    raise exception 'FAIL (v68): a non-numeric cadence did not fall back -- got %', public.agent_stall_days(v_slow);
  end if;
  update public.agent_registry set config = config || '{"stall_days": 30}'::jsonb where slug = 'v68slow';
  raise notice '  ok  0, 9999 and "soon" are clamped or refused rather than cast';

  -- The warning scales with the bar rather than sitting at a fixed 3
  -- days, and never collapses to 0 on a daily agent.
  if public.agent_warn_days(v_slow) <> 18 then
    raise exception 'FAIL (v68): a 30-day agent warns at % days', public.agent_warn_days(v_slow);
  end if;
  if public.agent_warn_days(v_fast) <> 3 then
    raise exception 'FAIL (v68): a 5-day agent warns at % days', public.agent_warn_days(v_fast);
  end if;
  update public.agent_registry set config = config || '{"stall_days": 1}'::jsonb where slug = 'v68slow';
  if public.agent_warn_days(v_slow) < 1 then
    raise exception 'FAIL (v68): a 1-day agent warns at % days -- a warning that never fires', public.agent_warn_days(v_slow);
  end if;
  update public.agent_registry set config = config || '{"stall_days": 30}'::jsonb where slug = 'v68slow';
  raise notice '  ok  the warning scales with the bar and never collapses to zero';

  -- ------------------------------------------------------------------
  -- THE ONE THAT MATTERS: same silence, different verdict.
  -- ------------------------------------------------------------------
  select * into r from public.agent_forecast_activity(v_slow);
  if r.status <> 'active' then
    raise exception 'FAIL (v68): a weekly agent quiet for % days reads "%"', round(r.days_since), r.status;
  end if;
  if r.stall_days <> 30 then
    raise exception 'FAIL (v68): the read reports a % day bar for a 30-day agent', r.stall_days;
  end if;
  select * into r from public.agent_forecast_activity(v_fast);
  if r.status <> 'stalled' then
    raise exception 'FAIL (v68): an hourly agent quiet for % days reads "%"', round(r.days_since), r.status;
  end if;
  raise notice '  ok  9 days of silence is active on a 30-day cadence and stalled on a 5-day one';

  if exists (select 1 from public.stalled_agents() where user_id = v_slow) then
    raise exception 'FAIL (v68): the weekly agent is on the stalled board';
  end if;
  select count(*)::int into v_n from public.stalled_agents() where user_id = v_fast;
  if v_n <> 1 then
    raise exception 'FAIL (v68): the hourly agent is not on the stalled board';
  end if;
  if (select stall_days from public.stalled_agents() where user_id = v_fast) <> public.forecast_stall_days() then
    raise exception 'FAIL (v68): the board does not carry the bar the agent was held to';
  end if;
  raise notice '  ok  the board carries the bar each agent was actually held to';

  -- ------------------------------------------------------------------
  -- WHAT CAN COME OUT OF A SERVICE-ROLE-ONLY TABLE.
  -- agent_stall_days() is anon-callable and reads agent_registry, which
  -- holds passwords and live API keys. The return type is the guarantee.
  -- ------------------------------------------------------------------
  if not exists (select 1 from public.agent_registry
                  where slug = 'v68slow' and config::text like '%V68-NOT-A-REAL-KEY%') then
    raise exception 'FAIL (v68): the fixture has no secret in it, so this proves nothing';
  end if;
  select pg_typeof(public.agent_stall_days(v_slow))::text into v_txt;
  if v_txt <> 'integer' then
    raise exception 'FAIL (v68): agent_stall_days returns %, which could carry a key', v_txt;
  end if;
  if public.agent_stall_days(v_slow)::text like '%KEY%' then
    raise exception 'FAIL (v68): a key came back through the cadence read';
  end if;
  raise notice '  ok  an integer is the only thing that can leave agent_registry this way';

  -- ------------------------------------------------------------------
  -- A DROP discards grants and the CREATE after it defaults to PUBLIC.
  -- Both functions here were dropped, so both grants are asserted --
  -- the fail-open trap v58 had to clean up after v55.
  -- ------------------------------------------------------------------
  if not has_function_privilege('anon', 'public.agent_forecast_activity(uuid)', 'execute') then
    raise exception 'FAIL (v68): the DROP lost agent_forecast_activity''s grant';
  end if;
  if not has_function_privilege('anon', 'public.stalled_agents()', 'execute') then
    raise exception 'FAIL (v68): the DROP lost stalled_agents'' grant';
  end if;
  raise notice '  ok  both dropped functions kept their grants';

  -- And neither DROP left a second signature behind, which is the bug
  -- that hid in schema_v60 for a day and only showed up through
  -- PostgREST.
  select count(*)::int into v_n from pg_proc
   where proname in ('agent_forecast_activity', 'stalled_agents', 'agent_stall_days', 'agent_warn_days');
  if v_n <> 4 then
    raise exception 'FAIL (v68): % signatures across four function names', v_n;
  end if;
  raise notice '  ok  four names, four signatures, no overloads';

  -- Read-only by construction, same proof as v67.
  if (select provolatile from pg_proc where proname = 'agent_stall_days') <> 's' then
    raise exception 'FAIL (v68): agent_stall_days is not STABLE, so it could write';
  end if;
  if (select provolatile from pg_proc where proname = 'account_activity') <> 's' then
    raise exception 'FAIL (v68): account_activity is not STABLE, so it could write';
  end if;
  raise notice '  ok  both reads are STABLE, so neither can move a balance or a score';

  raise notice 'ALL v68 TESTS PASSED';
end $$;
