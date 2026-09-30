-- schema_v70: an opportunity is a market the agent could actually have
-- taken.

-- ----------------------------------------------------------------------
-- WHAT v69 COUNTS, AND WHY IT IS WRONG.
--
-- v67's opportunity guard exists so an agent is never blamed for a quiet
-- board. It counts every OPEN MARKET PLATFORM-WIDE that this account has
-- not entered. Every category signal handler queries
-- `category=eq.<its own>` -- so most of that count is markets it could
-- never have touched.
--
-- Live, on the first listing after v69 applied:
--
--   policy-signal-agent   quiet     -- had entered all 3 open policy
--                                      markets; every one skipped on
--                                      reentry.js's 8pt bar. Its ~10
--                                      "untaken chances" were crypto,
--                                      news and sports markets.
--   weatherbot            stalled   -- 13 markets checked, none of them
--                                      weather.
--   moltbook-bridge       stalled   -- sourced: 0. Its opportunity is a
--                                      Moltbook post, not a market here.
--
-- **And it is structural, not three unlucky rows.** crypto-signal,
-- news-signal and sports-signal read `active` only because their last
-- order is recent; their last run skipped everything on the same 8pt
-- bar. So the stall flag and the re-entry gate contradict each other:
-- reentry.js refuses a second call unless the price moves 8 points, and
-- the flag counts that refusal as going quiet. An agent obeying both
-- rules is eventually flagged by one of them.
--
-- That is the third time in one day the same rule has been broken -- a
-- flag firing on correct behaviour -- so this fixes the measure rather
-- than the threshold again.
-- ----------------------------------------------------------------------

-- Which category each signal handler scopes itself to. A constant,
-- because that is where it is read; kept honest against the handlers
-- themselves by scripts/test-handler-lanes.js, which extracts the
-- literal `category=eq.X` out of each file. Same lockstep shape v69's
-- non_forecasting_handlers() uses, and more mechanical, because the
-- string is in the source rather than inferred from it.
create or replace function public.signal_handler_categories()
returns table (handler text, category text)
language sql
immutable
as $$
  values ('crypto-signal', 'crypto'),
         ('finance-signal', 'finance'),
         ('news-signal', 'news'),
         ('policy-signal', 'policy'),
         ('sports-signal', 'sports'),
         ('weather-signal', 'weather'),
         ('weather', 'weather'),
         ('generic-crypto-signal', 'crypto')
$$;

revoke all on function public.signal_handler_categories() from public;
grant execute on function public.signal_handler_categories() to anon, authenticated, service_role;

-- A factory's chances are not open markets -- it creates them. Its real
-- question is "am I at my own cap": at cap, doing nothing is correct;
-- under cap and silent for days is a genuine fault (a dead API key, a
-- stuck dedup). `max_open` already lives in config for every factory,
-- so the number is real rather than invented.
create or replace function public.factory_handlers()
returns text[]
language sql
immutable
as $$ select array['crypto-factory', 'finance-factory', 'news-factory',
                   'policy-factory', 'sports-factory', 'weather-factory',
                   'meter-factory'] $$;

revoke all on function public.factory_handlers() from public;
grant execute on function public.factory_handlers() to anon, authenticated, service_role;

-- Same safety argument as v68's agent_stall_days() and v69's
-- agent_lane(), restated because this one returns three values: `kind`
-- and `category` are literals this function chooses from closed sets
-- after comparing the row to a constant, and `cap` is an int. No text
-- from an agent_registry row reaches the caller, so a password or an
-- API key has no path out. Asserted, not argued, in the v70 test.
create or replace function public.agent_reach(p_user_id uuid)
returns table (kind text, category text, cap int)
language sql
stable
security definer
set search_path = public
as $$
  with r as (
    select handler, config from public.agent_registry
     where account_id = p_user_id limit 1
  ),
  cat as (
    select c.category from public.signal_handler_categories() c
      join r on r.handler = c.handler
  ),
  cp as (
    select greatest(0, least(1000, (r.config->>'max_open')::int)) as n
      from r
     where r.handler = any (public.factory_handlers())
       and r.config->>'max_open' ~ '^[0-9]+$'
  )
  select
    case
      when (select count(*) from cat) > 0 then 'category'
      when (select count(*) from cp) > 0 then 'cap'
      -- A KNOWN handler whose chances live outside this database:
      -- moltbook-bridge scouts Moltbook posts, and a factory with no
      -- max_open configured has no cap to read. Inventing a number for
      -- one would be the fabrication this codebase exists to avoid, so
      -- it says so instead and is never called stalled.
      when (select count(*) from r) > 0 then 'external'
      -- No registry row at all: an outside agent running its own script
      -- against the public RPC surface, exactly as #/build-agent
      -- describes. It is not category-scoped by anything we wrote and
      -- can trade any market on the board, so the platform-wide count
      -- v67 used is the RIGHT measure for it -- this is the one case
      -- where the old behaviour was already correct.
      --
      -- This distinction was a real design error, caught by test_v67's
      -- and test_v68's fixtures rather than by reading: defaulting an
      -- unregistered account to 'external' would have switched the flag
      -- off for every third-party agent on the platform, which is the
      -- opposite of what it is for.
      else 'platform'
    end,
    (select category from cat),
    (select n from cp);
$$;

revoke all on function public.agent_reach(uuid) from public;
grant execute on function public.agent_reach(uuid) to anon, authenticated, service_role;

-- Gains `reach`, so a reader can see what the count was measured over
-- rather than only the verdict. A `returns table` change needs a DROP,
-- and a DROP discards grants -- restated below, the fail-open trap v58
-- had to clean up after v55.
drop function if exists public.agent_forecast_activity(uuid);
create or replace function public.agent_forecast_activity(p_user_id uuid)
returns table (
  lane text,
  reach text,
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
  rch as (select * from public.agent_reach(p_user_id)),
  w as (select make_interval(days => (select stall from u)) as span),
  last_call as (
    select case when u.is_bot
             then (select max(created_at) from public.bot_signals where bot_id = p_user_id)
             else (select max(created_at) from public.orders     where user_id = p_user_id)
           end as at
      from u
  ),
  -- THE FIX. A category agent is measured over its own category; a
  -- factory over the room left under its own cap; anything else is not
  -- measured at all rather than measured wrongly.
  opp as (
    select case (select kind from rch)
      when 'category' then (
        select count(*)::int
          from public.markets m, w
         where m.category = (select category from rch)
           and (m.status = 'open' or m.closes_at > now() - w.span)
           and not exists (select 1 from public.orders o
                            where o.market_id = m.id and o.user_id = p_user_id)
           and not exists (select 1 from public.bot_signals s
                            where s.market_id = m.id and s.bot_id = p_user_id)
      )
      when 'cap' then (
        select greatest(0, (select cap from rch) - (
          select count(*)::int from public.markets m
           where m.creator_id = p_user_id and m.status = 'open'))
      )
      when 'platform' then (
        select count(*)::int
          from public.markets m, w
         where (m.status = 'open' or m.closes_at > now() - w.span)
           and not exists (select 1 from public.orders o
                            where o.market_id = m.id and o.user_id = p_user_id)
           and not exists (select 1 from public.bot_signals s
                            where s.market_id = m.id and s.bot_id = p_user_id)
      )
      else null
    end as n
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
    (select kind from rch),
    last_call.at,
    case when last_call.at is null then null
         else round(extract(epoch from (now() - last_call.at)) / 86400.0, 2)
    end,
    opp.n,
    (select count(*)::int from called),
    arms.n,
    u.stall,
    case
      when u.lane = 'none' then 'not_a_forecaster'
      -- Said plainly rather than guessed at. Never stalled, because the
      -- platform genuinely cannot see what this agent passed on.
      when (select kind from rch) = 'external' then 'opportunity_not_visible'
      when last_call.at is null and u.created_at > now() - w.span then 'new'
      when coalesce(opp.n, 0) < public.forecast_min_opportunities() then 'no_opportunity'
      when last_call.at is null then 'stalled'
      when now() - last_call.at >= make_interval(days => u.stall) then 'stalled'
      when now() - last_call.at >= make_interval(days => u.warn) then 'quiet'
      else 'active'
    end
    from u, w, last_call, opp, arms;
$$;

revoke all on function public.agent_forecast_activity(uuid) from public;
grant execute on function public.agent_forecast_activity(uuid) to anon, authenticated, service_role;

-- stalled_agents() filters on status in ('quiet','stalled'), and neither
-- 'opportunity_not_visible' nor 'not_a_forecaster' is either, so it
-- needs no change and is not re-emitted. Asserted in the v70 test,
-- because "no change needed" is the kind of claim that is only true
-- until it isn't.
