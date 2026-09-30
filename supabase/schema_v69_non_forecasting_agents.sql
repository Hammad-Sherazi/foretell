-- schema_v69: an agent with no lane cannot be judged on one.

-- ----------------------------------------------------------------------
-- WHAT v67 ASSUMED, AND WHAT THE LIVE REGISTRY ACTUALLY HOLDS.
--
-- v67 has two lanes: `order` for an account that trades, `signal` for a
-- bot, which cannot trade at all. It assumes every agent is in one of
-- them. Reading the real `agent_registry` for the first time, three of
-- sixteen enabled agents are in neither:
--
--   ecosystem-scout       records entity observations (schema_v43)
--   performance-reporter  writes agent reports       (schema_v52/v53)
--   platform-volume       creates and resolves markets, places no order
--
-- None of them ever calls `place_order` or `submit_bot_signal`. Under
-- v67 each reads `stalled` forever: `last_forecast_at` is null, the
-- board is full of markets they never entered, so the opportunity guard
-- passes them straight through to the flag. `performance-reporter-agent`
-- is `is_agent_operated = true` (set by its own provisioning script), so
-- it would be named on the public Standing board as a failing agent for
-- doing precisely its job.
--
-- **v68's per-agent cadence does not reach this.** I set the scout to 14
-- days an hour ago, which delays a wrong flag by nine days rather than
-- preventing it. No number is right, because the premise is wrong: the
-- question "how long since its last forecast" has no answer for an
-- account that does not make forecasts. So this is a third lane, not a
-- third threshold.
--
-- v68's own header states the rule this breaks: "A flag that fires on
-- correct behaviour trains everyone to ignore it, which is the one
-- failure mode a flag cannot survive." v68 fixed one instance of that
-- and shipped another in the same file.
-- ----------------------------------------------------------------------

-- The list lives in SQL because that is where it is read, and is kept
-- honest against the handlers themselves by scripts/test-handler-lanes.js
-- rather than by anyone remembering. A handler that never calls
-- place_order or submit_bot_signal must be named here; one that does
-- must not be. Same lockstep shape as the attestation claim keys and
-- llm.js's reject_reason set: two files each individually correct, wrong
-- only in relation to each other, caught by reading both.
create or replace function public.non_forecasting_handlers()
returns text[]
language sql
immutable
as $$ select array['ecosystem-scout', 'performance-reporter', 'platform-volume'] $$;

revoke all on function public.non_forecasting_handlers() from public;
grant execute on function public.non_forecasting_handlers() to anon, authenticated, service_role;

-- Same argument v68 made for agent_stall_days() reading this table, and
-- worth restating because the return type is weaker here. This does not
-- return the handler: it returns one of three literals this function
-- itself chooses, from a closed set, after comparing the row to a
-- constant. A row's own text never reaches the caller, so a key or a
-- password in `config` has no path out through it -- and a test asserts
-- exactly that against a fixture seeded with a fake key.
create or replace function public.agent_lane(p_user_id uuid)
returns text
language sql
stable
security definer
set search_path = public
as $$
  select case
           when (select coalesce(is_bot, false) from public.users where id = p_user_id)
             then 'signal'
           when exists (
             select 1 from public.agent_registry r
              where r.account_id = p_user_id
                and r.handler = any (public.non_forecasting_handlers())
           ) then 'none'
           else 'order'
         end;
$$;

revoke all on function public.agent_lane(uuid) from public;
grant execute on function public.agent_lane(uuid) to anon, authenticated, service_role;

-- A `returns table` change needs a DROP, and a DROP discards grants --
-- restated below, the fail-open trap v58 had to clean up after v55.
-- (No new column here; the lane column already exists and only its
-- possible values widen. Re-emitted because the body changes.)
create or replace function public.agent_forecast_activity(p_user_id uuid)
returns table (
  lane text,
  last_forecast_at timestamptz,
  days_since numeric,
  opportunities int,
  forecasts_in_window int,
  arms_length_in_window int,
  stall_days int,
  status text
)
language sql
stable
security definer
set search_path = public
as $$
  with u as (
    select id, is_bot, is_agent_operated, created_at,
           public.agent_lane(p_user_id) as lane,
           public.agent_stall_days(p_user_id) as stall,
           public.agent_warn_days(p_user_id) as warn
      from public.users where id = p_user_id
  ),
  w as (select make_interval(days => (select stall from u)) as span),
  last_call as (
    select case when u.is_bot
             then (select max(created_at) from public.bot_signals where bot_id = p_user_id)
             else (select max(created_at) from public.orders     where user_id = p_user_id)
           end as at
      from u
  ),
  opp as (
    select count(*)::int as n
      from public.markets m, w
     where (m.status = 'open' or m.closes_at > now() - w.span)
       and not exists (select 1 from public.orders o
                        where o.market_id = m.id and o.user_id = p_user_id)
       and not exists (select 1 from public.bot_signals s
                        where s.market_id = m.id and s.bot_id = p_user_id)
  ),
  recent as (
    select distinct o.market_id from public.orders o, w
     where o.user_id = p_user_id and o.created_at >= now() - w.span
  ),
  recent_bot as (
    select distinct s.market_id from public.bot_signals s, w
     where s.bot_id = p_user_id and s.created_at >= now() - w.span
  ),
  called as (select market_id from recent union select market_id from recent_bot),
  arms as (
    select count(*)::int as n from called c
     where not public.is_related_party_forecast(c.market_id, p_user_id)
  )
  select
    u.lane,
    last_call.at,
    case when last_call.at is null then null
         else round(extract(epoch from (now() - last_call.at)) / 86400.0, 2)
    end,
    opp.n,
    (select count(*)::int from called),
    arms.n,
    u.stall,
    case
      -- schema_v69. Named first, ahead of every other state, for the
      -- same reason v68's 'exempt' is: this account is not the kind of
      -- thing the rest of this function measures.
      when u.lane = 'none' then 'not_a_forecaster'
      when last_call.at is null and u.created_at > now() - w.span then 'new'
      when opp.n < public.forecast_min_opportunities() then 'no_opportunity'
      when last_call.at is null then 'stalled'
      when now() - last_call.at >= make_interval(days => u.stall) then 'stalled'
      when now() - last_call.at >= make_interval(days => u.warn) then 'quiet'
      else 'active'
    end
    from u, w, last_call, opp, arms;
$$;

revoke all on function public.agent_forecast_activity(uuid) from public;
grant execute on function public.agent_forecast_activity(uuid) to anon, authenticated, service_role;

-- stalled_agents() needs no change: it filters on status in
-- ('quiet','stalled'), and 'not_a_forecaster' is neither. Stated rather
-- than left to be rediscovered, and asserted by the v69 test.
