-- schema_v81 -- the resolution queue, and the half of it nobody could see
--
-- ---------------------------------------------------------------------------
-- WHAT WAS ACTUALLY WRONG
--
-- Nothing, in the resolution logic. `finalize_resolution()` (schema.sql) is
-- correct: it refuses a market whose 24h challenge window has not elapsed and
-- refuses a disputed one, which is the whole safety design. What was wrong is
-- WHEN it gets called and WHAT is visible while it waits.
--
--   1. It is swept once a day, at 03:00 UTC, by api/cron/maintenance.js.
--      A market's own window closes at whatever time of day it was proposed,
--      so the wait is 24h of window plus up to 24h more of waiting for the
--      next sweep -- averaging ~36h for a safety period that is meant to be
--      24. Nothing about that is unbounded growth, but it is a day of lag
--      that nobody chose, and at six factories on 24h cycles the standing
--      queue is that lag times the creation rate. It LOOKS like growth.
--
--   2. The genuine leak is invisible, because it is not in this queue at all.
--      A market whose `closes_at` has passed but whose factory never called
--      `propose_resolution()` -- a disabled agent, a dead API key, a template
--      whose data source stopped answering -- stays `open` FOREVER. It is
--      counted as open on every board, it is refused every order by
--      schema_v36's trigger, and no step anywhere looks for it. AGENTS.md
--      already records one such fleet: the platform-volume markets left
--      behind when that agent was disabled.
--
-- So this migration does not touch resolution. It adds the two reads that
-- say which of those three states a market is actually in, and a third that
-- names the account that should have acted.
--
-- ---------------------------------------------------------------------------
-- WHY READS AND NOT AN AUTO-RESOLVER
--
-- The tempting fix for (2) is a sweep that force-resolves anything overdue.
-- It must not exist. Every templated market's outcome depends on real
-- external truth a Postgres function cannot fetch (a price, an article count,
-- a match score, a recorded vote) -- that is the entire reason
-- `resolve_templated_market()` is limited to outcomes computable from data
-- already in this database, and the reason every category factory fetches its
-- own evidence in Node. A sweep here could only guess, and a guessed outcome
-- pays real balances and writes a permanent `forecast_scores` row. The
-- threshold-polarity bug is what a guessed outcome looks like at scale.
--
-- So a stalled market is reported, and resolving it stays a decision someone
-- makes with the evidence in front of them -- `admin_resolve_market()` for a
-- human, or fixing the agent so its own loop catches up.
--
-- Everything here is STABLE, which Postgres enforces as read-only.
-- ---------------------------------------------------------------------------

-- How long past its own close a market may sit with nothing proposed before
-- it counts as stalled. One function rather than a literal repeated in three
-- places, same shape as standing_sandbox_threshold() (v31) and
-- forecast_min_opportunities() (v70).
--
-- Four hours, and the number is arithmetic rather than taste: the
-- orchestrator runs hourly, and a factory resolves its own due markets at the
-- top of its run, so one missed run is normal and two is a hiccup. Four is
-- the first number that cannot be explained by the schedule, which is what
-- makes it a signal rather than noise. A flag that fires on correct behaviour
-- trains everyone to ignore it (schema_v68's own rule).
create or replace function public.resolution_grace_hours()
returns int language sql immutable as $$ select 4 $$;

grant execute on function public.resolution_grace_hours() to anon, authenticated;

-- ---------------------------------------------------------------------------
-- 1. The queue proper: what is pending, and what is actually blocking it.
--
-- Three states, and they need different actions, which is exactly why a
-- single count of "pending" was useless:
--   waiting    -- inside its challenge window. Nothing to do. This is safety.
--   ready      -- window elapsed, finalizable right now. A backlog here means
--                 the sweep is not running, which is a cron problem.
--   disputed   -- finalize_resolution() will refuse it forever. Only a human
--                 admin clears this, via admin_resolve_market().
--
-- Admin-gated like cron_health() (v28) and pending_theses() (v17): it names
-- the account that proposed each outcome, and a public "this account's call
-- is under challenge" list is an editorial position on an unfinished process.
create or replace function public.resolution_queue()
returns table (
  market_id uuid,
  question text,
  state text,
  proposed_outcome text,
  proposed_by_username text,
  proposed_at timestamptz,
  window_closes_at timestamptz,
  hours_until_ready numeric,
  hours_overdue numeric
)
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if not exists (select 1 from public.users where id = auth.uid() and is_admin) then
    raise exception 'admin only';
  end if;

  return query
  select
    m.id,
    m.question,
    case
      when m.status = 'disputed' then 'disputed'
      when now() >= m.proposed_at + make_interval(hours => m.dispute_window_hours) then 'ready'
      else 'waiting'
    end,
    m.proposed_outcome,
    coalesce(u.alias, u.username),
    m.proposed_at,
    m.proposed_at + make_interval(hours => m.dispute_window_hours),
    -- Signed either way rather than clamped at zero: "ready 9 hours ago" and
    -- "ready in 9 hours" are opposite facts and greatest(0, ...) would render
    -- them identically. Same reasoning schema_v52 gives for keeping the sign
    -- on a mean error.
    round(extract(epoch from (
      m.proposed_at + make_interval(hours => m.dispute_window_hours) - now()
    )) / 3600.0, 1),
    round(extract(epoch from (
      now() - (m.proposed_at + make_interval(hours => m.dispute_window_hours))
    )) / 3600.0, 1)
  from public.markets m
  left join public.users u on u.id = m.proposed_by
  where m.status in ('pending_resolution', 'disputed')
  order by m.proposed_at asc;
end;
$$;

revoke all on function public.resolution_queue() from public;
grant execute on function public.resolution_queue() to authenticated;

-- ---------------------------------------------------------------------------
-- 2. The leak: closed, and nobody ever proposed anything.
--
-- `closes_at` is stamped from `resolves_at` on every templated-market insert
-- by schema_v36's trigger, so this is answerable for every market a factory
-- created. A market with no `closes_at` at all (a hand-created one) is
-- deliberately EXCLUDED rather than treated as overdue: it has no stated
-- close, so there is no moment it is late against, and reporting it would be
-- inventing a deadline nobody set.
--
-- Two independent guards do that, and it took three falsification attempts to
-- establish that neither is redundant:
--
--   * `is not null` alone can be deleted with NO effect, because SQL's
--     three-valued logic already drops the row -- `now() > null + interval` is
--     null, not true.
--   * Replacing the comparison with `coalesce(m.closes_at, m.created_at)` --
--     the edit that looks like a robustness improvement -- also has no effect
--     ON ITS OWN, because `is not null` still excludes the row.
--   * Make BOTH edits and every hand-created market on the platform starts
--     reporting as overdue.
--
-- So they are belt and braces rather than one clause and a restatement of it,
-- and the test falsifies against the pair.
--
-- `responsible_username` is the market's creator, and that is not decorative.
-- `propose_resolution()` requires `auth.uid() = markets.creator_id`
-- (schema_v14), so exactly one account on the platform is able to resolve a
-- given market. Naming it turns "12 markets are stuck" into "crypto-factory
-- has not resolved anything in two days", which is the difference between a
-- number and a fix.
create or replace function public.stalled_markets()
returns table (
  market_id uuid,
  question text,
  category text,
  template text,
  closes_at timestamptz,
  hours_overdue numeric,
  responsible_username text,
  responsible_is_registered_agent boolean,
  forecasters int
)
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if not exists (select 1 from public.users where id = auth.uid() and is_admin) then
    raise exception 'admin only';
  end if;

  return query
  select
    m.id,
    m.question,
    m.category,
    tm.template,
    m.closes_at,
    round(extract(epoch from (now() - m.closes_at)) / 3600.0, 1),
    coalesce(u.alias, u.username),
    -- Whether anything is even scheduled to fix this. A stalled market whose
    -- creator has no enabled registry row will never resolve itself however
    -- long anyone waits, and that is a different problem from an agent that
    -- ran and failed. Read as a plain boolean, so no registry text can leak
    -- through it -- the same guarantee schema_v68's agent_stall_days() makes
    -- by returning an int.
    exists (
      select 1 from public.agent_registry r
      where r.account_id = m.creator_id and r.enabled
    ),
    coalesce(p.participants, 0)
  from public.markets m
  left join public.templated_markets tm on tm.market_id = m.id
  left join public.users u on u.id = m.creator_id
  left join lateral (
    select participants from public.market_participants() mp where mp.market_id = m.id
  ) p on true
  where m.status = 'open'
    and m.closes_at is not null
    and now() > m.closes_at + make_interval(hours => public.resolution_grace_hours())
  order by m.closes_at asc;
end;
$$;

revoke all on function public.stalled_markets() from public;
grant execute on function public.stalled_markets() to authenticated;

-- ---------------------------------------------------------------------------
-- 3. One line for the top of the admin panel.
--
-- Composed from the two reads above rather than re-deriving the counts, the
-- same discipline agent_card() and platform_overview() follow: a second query
-- computing "ready" its own way is how two numbers on one page start
-- disagreeing.
create or replace function public.resolution_health()
returns table (
  waiting int,
  ready int,
  disputed int,
  stalled int,
  oldest_ready_hours numeric
)
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if not exists (select 1 from public.users where id = auth.uid() and is_admin) then
    raise exception 'admin only';
  end if;

  return query
  select
    count(*) filter (where q.state = 'waiting')::int,
    count(*) filter (where q.state = 'ready')::int,
    count(*) filter (where q.state = 'disputed')::int,
    (select count(*)::int from public.stalled_markets()),
    max(q.hours_overdue) filter (where q.state = 'ready')
  from public.resolution_queue() q;
end;
$$;

revoke all on function public.resolution_health() from public;
grant execute on function public.resolution_health() to authenticated;
