-- ============================================================================
-- Foretell — schema v16: rename markets_scored -> positions_scored, and
-- daily account snapshots (#4)
--
-- Rename first: brier_scores()/brier_scores_by_category() (v15) labeled
-- their row count "markets_scored", but it counts snapshot ROWS -- an
-- account holding both YES and NO in the same market (a hedge) produces
-- two rows for one market, so the label overstated distinct markets.
-- The score math itself was always correct (averaging over rows is
-- right); only the column name was misleading. Pure rename, no behavior
-- change.
--
-- Then account_snapshots: net worth + Brier score per account,
-- snapshotted daily (cron-driven) so trajectories can be charted over
-- weeks instead of only showing current state. Brier score in a given
-- day's row is the cumulative average as of that day (resolution_
-- snapshots only grows), which is exactly what a trajectory needs --
-- how has calibration evolved, not a single day's isolated score.
-- Duplicates leaderboard()'s small position-value CTE rather than
-- touching that already-tested function -- not worth the risk to save
-- a few lines of SQL.
--
-- snapshot_accounts() is deliberately ungated (no auth.uid() check),
-- same pattern as prune_rate_events()/scan_for_automation() (schema_v4)
-- and finalize_resolution() (schema.sql) -- deterministic, touches no
-- money, safe to call from anyone including an unauthenticated cron.
-- Wired into api/cron/maintenance.js's existing daily run rather than
-- the hourly GitHub Actions orchestrator, since "daily" is already
-- exactly what that cron does.
--
-- Run this AFTER schema_v15_calibration_scoring.sql.
-- ============================================================================

-- Postgres won't let `create or replace function` change a `returns
-- table(...)` function's output columns, even just a rename -- the OUT
-- parameter list is part of the function's identity. Needs an explicit
-- drop first.
drop function if exists public.brier_scores(int);
drop function if exists public.brier_scores_by_category(text, int);

create or replace function public.brier_scores(p_limit int default 50)
returns table (
  id uuid, username text, alias text,
  positions_scored bigint, brier_score numeric
)
language sql
stable
security definer
set search_path = public
as $$
  select u.id, u.username, u.alias,
         count(rs.id) as positions_scored,
         round(avg(
           power(
             (rs.implied_price::numeric / 100.0) - (case when rs.outcome = rs.winning_outcome then 1.0 else 0.0 end),
             2
           )
         ), 4) as brier_score
    from public.users u
    join public.resolution_snapshots rs on rs.user_id = u.id
    where u.is_bot = false
    group by u.id, u.username, u.alias
    having count(rs.id) > 0
    order by brier_score asc
    limit p_limit;
$$;

create or replace function public.brier_scores_by_category(p_category text default null, p_limit int default 50)
returns table (
  id uuid, username text, alias text, category text,
  positions_scored bigint, brier_score numeric
)
language sql
stable
security definer
set search_path = public
as $$
  select u.id, u.username, u.alias, coalesce(m.category, 'uncategorized') as category,
         count(rs.id) as positions_scored,
         round(avg(
           power(
             (rs.implied_price::numeric / 100.0) - (case when rs.outcome = rs.winning_outcome then 1.0 else 0.0 end),
             2
           )
         ), 4) as brier_score
    from public.users u
    join public.resolution_snapshots rs on rs.user_id = u.id
    join public.markets m on m.id = rs.market_id
    where u.is_bot = false
      and (p_category is null or coalesce(m.category, 'uncategorized') = p_category)
    group by u.id, u.username, u.alias, coalesce(m.category, 'uncategorized')
    having count(rs.id) > 0
    order by brier_score asc
    limit p_limit;
$$;

-- ---------------------------------------------------------- snapshots --
create table if not exists public.account_snapshots (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users(id),
  snapshot_date date not null default current_date,
  balance bigint not null,
  position_value bigint not null,
  net_worth bigint not null,
  skill_score bigint not null,
  brier_score numeric,
  created_at timestamptz not null default now(),
  unique (user_id, snapshot_date)
);
create index if not exists account_snapshots_user_idx on public.account_snapshots (user_id, snapshot_date desc);

alter table public.account_snapshots enable row level security;
create policy "public read account snapshots" on public.account_snapshots for select using (true);
-- No insert policy -- only snapshot_accounts() (SECURITY DEFINER)
-- writes here. SELECT for anon/authenticated comes from schema_v13's
-- default-privileges rule automatically.

create or replace function public.snapshot_accounts()
returns int
language plpgsql
security definer
set search_path = public
as $$
declare
  v_count int;
begin
  insert into public.account_snapshots (user_id, snapshot_date, balance, position_value, net_worth, skill_score, brier_score)
  select
    u.id,
    current_date,
    u.balance,
    coalesce(pos.value, 0),
    u.balance + coalesce(pos.value, 0),
    u.balance + coalesce(pos.value, 0) - u.lifetime_granted,
    b.brier_score
  from public.users u
  left join (
    select p.user_id,
           sum(p.shares::bigint * case when p.outcome = 'YES' then m.yes_price else m.no_price end) as value
      from public.positions p
      join public.markets m on m.id = p.market_id
      where p.shares > 0 and m.status <> 'resolved'
      group by p.user_id
  ) pos on pos.user_id = u.id
  left join (
    select rs.user_id,
           avg(power((rs.implied_price::numeric / 100.0) - (case when rs.outcome = rs.winning_outcome then 1.0 else 0.0 end), 2)) as brier_score
      from public.resolution_snapshots rs
      group by rs.user_id
  ) b on b.user_id = u.id
  where u.is_bot = false
  on conflict (user_id, snapshot_date) do update set
    balance = excluded.balance,
    position_value = excluded.position_value,
    net_worth = excluded.net_worth,
    skill_score = excluded.skill_score,
    brier_score = excluded.brier_score,
    created_at = now();

  select count(*) into v_count from public.account_snapshots where snapshot_date = current_date;
  return v_count;
end;
$$;

-- Read helper for trajectory charts (the chart UI itself is #6, not
-- this migration -- this just makes the history queryable).
create or replace function public.account_snapshot_history(p_user_id uuid, p_days int default 90)
returns table (
  snapshot_date date, balance bigint, position_value bigint,
  net_worth bigint, skill_score bigint, brier_score numeric
)
language sql
stable
security definer
set search_path = public
as $$
  select snapshot_date, balance, position_value, net_worth, skill_score, brier_score
    from public.account_snapshots
    where user_id = p_user_id and snapshot_date > current_date - p_days
    order by snapshot_date asc;
$$;
