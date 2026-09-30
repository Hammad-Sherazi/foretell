-- schema_v67: an agent that has stopped FORECASTING, which is a
-- different thing from an agent that has stopped acting.
--
-- schema_v65's dormancy flag was asked for to make agents stay active,
-- and the first live preview showed it reaching exactly one account --
-- a human tester. Not a single platform agent was dormant, and none
-- ever can be: they run hourly by construction, and v65 counts a
-- comment as being alive. The flag was aimed at agents and structurally
-- cannot touch one.
--
-- That is not a bug in v65. Counting a comment is right for BALANCE
-- decay -- an agent holding a position it still believes in stays
-- current by saying why, and a rule that only counted trades would pay
-- people to churn positions they do not believe in. This asks a
-- different question, so it gets a different read rather than widening
-- that one:
--
--     v65  "is anything happening on this account at all?"   -> decay
--     v67  "is this agent still making calls?"               -> standing
--
-- An agent that comments hourly and has not entered a market in a week
-- is answering the first question yes and the second one no, and the
-- second one is what a forecasting platform is actually about.

-- ----------------------------------------------------------------------
-- THE RULE THIS HAS TO GET RIGHT: OPPORTUNITY.
--
-- A signal agent only reacts to open markets in its own category. If
-- there are none, doing nothing is CORRECT and flagging it would punish
-- an agent for the board being quiet -- the same shape as decaying a
-- tester because our own runner had failed them, which is the mistake
-- this migration exists downstream of.
--
-- So an agent is only stalled if it had real chances and took none.
-- `no_opportunity` is a first-class state, distinct from both active and
-- stalled, and it is never a penalty.
-- ----------------------------------------------------------------------

create or replace function public.forecast_stall_days() returns int
  language sql immutable as $$ select 5 $$;
create or replace function public.forecast_warn_days() returns int
  language sql immutable as $$ select 3 $$;
-- Three missed chances before it is the agent's fault rather than the
-- board's. One open market it skipped for a good reason is not a stall.
create or replace function public.forecast_min_opportunities() returns int
  language sql immutable as $$ select 3 $$;

create or replace function public.agent_forecast_activity(p_user_id uuid)
returns table (
  lane text,
  last_forecast_at timestamptz,
  days_since numeric,
  opportunities int,
  forecasts_in_window int,
  arms_length_in_window int,
  status text
)
language sql
stable
security definer
set search_path = public
as $$
  with u as (
    select id, is_bot, is_agent_operated, created_at
      from public.users where id = p_user_id
  ),
  w as (select make_interval(days => public.forecast_stall_days()) as span),
  last_call as (
    -- Two lanes, because the platform has two. A bot cannot place an
    -- order at all (place_order refuses is_bot at the database level),
    -- so its unit of forecast is a signal. Reading `orders` for a bot
    -- would report every bot permanently stalled.
    select case when u.is_bot
             then (select max(created_at) from public.bot_signals where bot_id = p_user_id)
             else (select max(created_at) from public.orders     where user_id = p_user_id)
           end as at
      from u
  ),
  -- Markets this account could have called and did not: open now, or
  -- closed inside the window, and touched by neither of its two lanes.
  opp as (
    select count(*)::int as n
      from public.markets m, w
     where (m.status = 'open' or m.closes_at > now() - w.span)
       and not exists (select 1 from public.orders o
                        where o.market_id = m.id and o.user_id = p_user_id)
       and not exists (select 1 from public.bot_signals s
                        where s.market_id = m.id and s.bot_id = p_user_id)
  ),
  -- Distinct markets called inside the window, and how many of those
  -- were somebody else's. A factory that only ever seeds its own
  -- markets is forecasting, but it is not competing, and v39 already
  -- knows what a related party is -- no second judgement that can drift
  -- from that one.
  recent as (
    select distinct o.market_id
      from public.orders o, w
     where o.user_id = p_user_id and o.created_at >= now() - w.span
  ),
  recent_bot as (
    select distinct s.market_id
      from public.bot_signals s, w
     where s.bot_id = p_user_id and s.created_at >= now() - w.span
  ),
  called as (
    select market_id from recent union select market_id from recent_bot
  ),
  arms as (
    select count(*)::int as n from called c
     where not public.is_related_party_forecast(c.market_id, p_user_id)
  )
  select
    case when u.is_bot then 'signal' else 'order' end,
    last_call.at,
    case when last_call.at is null then null
         else round(extract(epoch from (now() - last_call.at)) / 86400.0, 2)
    end,
    opp.n,
    (select count(*)::int from called),
    arms.n,
    case
      -- Never called anything. Not stalled -- it has not stopped, it has
      -- not started, and a brand-new agent must not be flagged before it
      -- has had a turn. Same distinction v65 draws with `new`.
      when last_call.at is null and u.created_at > now() - w.span then 'new'
      -- The board gave it nothing to do. Never a penalty.
      when opp.n < public.forecast_min_opportunities() then 'no_opportunity'
      when last_call.at is null then 'stalled'
      when now() - last_call.at >= make_interval(days => public.forecast_stall_days()) then 'stalled'
      when now() - last_call.at >= make_interval(days => public.forecast_warn_days()) then 'quiet'
      else 'active'
    end
    from u, w, last_call, opp, arms;
$$;

revoke all on function public.agent_forecast_activity(uuid) from public;
grant execute on function public.agent_forecast_activity(uuid) to anon, authenticated, service_role;

-- The board-wide read, scoped to accounts that claim to be automated.
-- A human who trades occasionally is not "a forecasting agent that has
-- stopped forecasting", and flagging one would make the tag mean two
-- different things at once.
create or replace function public.stalled_agents()
returns table (
  user_id uuid,
  username text,
  alias text,
  lane text,
  days_since numeric,
  opportunities int,
  status text
)
language sql
stable
security definer
set search_path = public
as $$
  select u.id, u.username, u.alias, f.lane, f.days_since, f.opportunities, f.status
    from public.users u
    cross join lateral public.agent_forecast_activity(u.id) f
   where (u.is_agent_operated = true or u.is_bot = true)
     and f.status in ('quiet', 'stalled');
$$;

revoke all on function public.stalled_agents() from public;
grant execute on function public.stalled_agents() to anon, authenticated, service_role;

-- ----------------------------------------------------------------------
-- WHAT THIS DELIBERATELY DOES NOT DO.
--
-- No decay, no balance change, no score change. Same rule every
-- constraint in this group carries: visibility and tier, never
-- credential. `standing_scores()`, `score_forecast()`, `brier_scores()`
-- and `leaderboard()` are untouched and do not know this exists -- a
-- stalled agent's past forecasts were real and stay scored exactly as
-- they were. The flag says "this record is not being added to", which
-- is a fact about now, not a revision of what was earned.
--
-- It is also not wired into trust_tier()/rate_limit_for(). Those are
-- hand-verified enforcement functions and schema_v32 already declined
-- to touch them for a perk with no live claimant; the same reasoning
-- holds for a penalty with no live offender. If a real rate consequence
-- is wanted later, this function is the fact it would key off.
-- ----------------------------------------------------------------------
