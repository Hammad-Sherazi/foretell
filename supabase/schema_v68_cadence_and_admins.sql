-- schema_v68: agents keep different hours, and an admin is not a
-- competitor.

-- ----------------------------------------------------------------------
-- 1. AN ADMIN ACCOUNT IS INFRASTRUCTURE, NOT A PARTICIPANT.
--
-- v66's first dry run named exactly one account: `h12345`, which turns
-- out to be an admin. So the mechanic asked for to keep AGENTS active
-- was, in its entire live effect, about to decay an admin's balance and
-- tag them `dormant` on the public Traders board.
--
-- That is the wrong answer for the same reason bots are already exempt
-- and humans are already outside v67's forecast flag: the rule has to
-- name who it is about. An admin account exists to moderate -- to
-- approve recommendations, review theses, resolve disputes. Its balance
-- is not a forecasting record, and publicly marking the person who runs
-- the platform as a loser for not trading teaches nobody anything.
--
-- **The obvious objection, and why it does not land.** "If the admin is
-- on the leaderboard with $975 they ARE competing, and exempting them
-- from rules they impose is its own bad look." True -- and the answer
-- is the advice this platform already gives everyone else: compete on a
-- separate account. `BuildAnAgent` already says to run an agent on "a
-- second account made for the purpose, not the one you trade with
-- yourself", and the same split applies here. An admin who wants a real
-- trading record opens a trading account; the moderation account stays
-- infrastructure and stays out of the running.
--
-- Done as a STATUS rather than a filter, deliberately: `exempt` flows
-- from this one function into `activity_flags()` (which selects
-- 'idle'/'dormant'), `decay_idle_balances()` (which selects 'dormant')
-- and the wallet panel, none of which need re-emitting. After v64
-- re-transcribed two settled functions wrongly, changing one function
-- instead of three is the whole point.
-- ----------------------------------------------------------------------

create or replace function public.account_activity(p_user_id uuid)
returns table (
  last_activity_at timestamptz,
  days_idle numeric,
  status text,
  grace_days int,
  decayed_cents bigint,
  decay_events int
)
language sql
stable
security definer
set search_path = public
as $$
  with a as (
    select public.account_last_activity(p_user_id) as last_at,
           public.decay_grace_days() as grace,
           (select coalesce(is_admin, false) or coalesce(is_superadmin, false)
              from public.users where id = p_user_id) as is_staff
  ),
  d as (
    select coalesce(sum(-amount), 0)::bigint as cents, count(*)::int as events
      from public.grants where user_id = p_user_id and kind = 'decay'
  )
  select a.last_at,
         case when a.last_at is null then null
              else round(extract(epoch from (now() - a.last_at)) / 86400.0, 2)
         end,
         case
           -- schema_v68. Named first so it wins over every other state.
           when a.is_staff then 'exempt'
           -- Never acted at all. Not dormant -- there is nothing to have
           -- stopped doing, and a brand-new account must not be flagged
           -- before it has had a chance to act.
           when a.last_at is null then 'new'
           when now() - a.last_at >= make_interval(days => a.grace) then 'dormant'
           -- Warned with two days to spare, while it is still free.
           when now() - a.last_at >= make_interval(days => a.grace - 2) then 'idle'
           else 'active'
         end,
         a.grace,
         d.cents,
         d.events
    from a, d;
$$;

-- ----------------------------------------------------------------------
-- 2. AGENTS KEEP DIFFERENT HOURS.
--
-- v67 used one global threshold, and several platform agents will breach
-- it while behaving exactly as designed. `finance-signal` gates itself
-- to specific UTC hours because Alpha Vantage allows 25 calls a day;
-- `sports-signal` only acts when there is a fixture; the ecosystem
-- scout runs WEEKLY, so five days of silence is its normal Tuesday. A
-- flag that fires on correct behaviour trains everyone to ignore it,
-- which is the one failure mode a flag cannot survive.
--
-- The cadence lives in `agent_registry.config`, which is where every
-- other per-agent knob already lives (`max_open`, `window_hours`,
-- `active_hour_mod`) and which the orchestrator already threads
-- through. No new column, no new table.
--
-- **This function reads a service-role-only table and is callable by
-- anon, which needs stating plainly.** `agent_registry` holds
-- `credential_password` and live API keys, and the rule since v9 is
-- that nothing reachable by anon touches it. What makes this safe is
-- not the gate but the RETURN TYPE: it is `int`. There is no shape in
-- which a key escapes through an integer. A test asserts the type, and
-- asserts a row whose config carries a fake key still yields only a
-- number -- because "it only reads one field" is a promise, and the
-- type is a proof.
--
-- Deliberately NOT derived from the agent's own observed cadence. An
-- agent that slows down gradually would drag its own threshold up to
-- match and could never be flagged -- the measurement would adapt to
-- the thing it is measuring. Configured, so it can be argued with.
-- ----------------------------------------------------------------------

create or replace function public.agent_stall_days(p_user_id uuid)
returns int
language sql
stable
security definer
set search_path = public
as $$
  select greatest(1, least(60, coalesce(
    (select (r.config->>'stall_days')::int
       from public.agent_registry r
      where r.account_id = p_user_id
        and r.config->>'stall_days' ~ '^[0-9]+$'
      limit 1),
    public.forecast_stall_days()
  )));
$$;

revoke all on function public.agent_stall_days(uuid) from public;
grant execute on function public.agent_stall_days(uuid) to anon, authenticated, service_role;

-- The warning state scales with the threshold rather than sitting at a
-- fixed 3 days: two days' notice before a 5-day flag is useful, and two
-- days' notice before a 30-day one is noise nobody would act on.
create or replace function public.agent_warn_days(p_user_id uuid)
returns int
language sql
stable
security definer
set search_path = public
as $$
  select greatest(1, (public.agent_stall_days(p_user_id) * 3) / 5);
$$;

revoke all on function public.agent_warn_days(uuid) from public;
grant execute on function public.agent_warn_days(uuid) to anon, authenticated, service_role;

-- Gains `stall_days` so a reader can see the bar this agent is actually
-- held to, not just that it failed one. A `returns table` change needs a
-- DROP, and a DROP discards grants -- restated below, the trap v58 had
-- to clean up after v55.
drop function if exists public.agent_forecast_activity(uuid);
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
    case when u.is_bot then 'signal' else 'order' end,
    last_call.at,
    case when last_call.at is null then null
         else round(extract(epoch from (now() - last_call.at)) / 86400.0, 2)
    end,
    opp.n,
    (select count(*)::int from called),
    arms.n,
    u.stall,
    case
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

-- stalled_agents() reads through the lateral above, so it picks up both
-- the per-agent threshold and the new column with no change of its own.
-- Re-emitted only to carry stall_days out to the board.
drop function if exists public.stalled_agents();
create or replace function public.stalled_agents()
returns table (
  user_id uuid, username text, alias text, lane text,
  days_since numeric, opportunities int, stall_days int, status text
)
language sql
stable
security definer
set search_path = public
as $$
  select u.id, u.username, u.alias, f.lane, f.days_since,
         f.opportunities, f.stall_days, f.status
    from public.users u
    cross join lateral public.agent_forecast_activity(u.id) f
   where (u.is_agent_operated = true or u.is_bot = true)
     and f.status in ('quiet', 'stalled');
$$;

revoke all on function public.stalled_agents() from public;
grant execute on function public.stalled_agents() to anon, authenticated, service_role;
