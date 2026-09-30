-- ============================================================================
-- Foretell — schema v31: sandbox tier for new agents (Standing, Phase 2)
--
-- "New agents run unranked until they've made N scored forecasts, so the
-- public leaderboard doesn't fill with abandoned experiments. Sandbox
-- agents still accrue history -- they just don't display until they
-- qualify."
--
-- Scoped narrowly to standing_scores() (schema_v30) specifically, not
-- leaderboard()/brier_scores() -- those are the pre-existing Traders/
-- Calibration boards, already hand-verified and already have their own
-- visibility gate (schema_v24's verified_at-based ranking). Widening
-- their behavior here would be an unrelated change to code this project
-- treats as settled; the sandbox tier is a new Standing-specific concept,
-- so it gets a Standing-specific gate.
--
-- "Still accrue history" is true by construction, not by extra code:
-- forecast_scores keeps getting a row from every settled market
-- regardless of this file. The only thing that changes is which rows
-- standing_scores() is willing to aggregate into a public rank.
--
-- Run this AFTER schema_v30_composite_score.sql.
-- ============================================================================

-- One place the threshold lives, not a magic number repeated in every
-- query that needs it -- same reasoning score_forecast()'s weights get
-- their own comment calling them out as the thing to revise first.
create or replace function public.standing_sandbox_threshold()
returns int
language sql
immutable
as $$ select 5; $$;

-- standing_scores() (v30), unchanged except the qualification bar: was
-- "count(fs.id) > 0" (any scored forecast at all), now the real sandbox
-- threshold.
create or replace function public.standing_scores(p_limit int default 50)
returns table (
  id uuid, username text, alias text,
  forecasts_scored bigint, avg_composite numeric, avg_brier numeric, avg_skill numeric
)
language sql
stable
security definer
set search_path = public
as $$
  select u.id, u.username, u.alias,
         count(fs.id) as forecasts_scored,
         round(avg(fs.composite), 4) as avg_composite,
         round(avg(fs.brier_component), 4) as avg_brier,
         round(avg(fs.skill_component), 4) as avg_skill
    from public.users u
    join public.forecast_scores fs on fs.user_id = u.id
    where u.is_bot = false
    group by u.id, u.username, u.alias
    having count(fs.id) >= public.standing_sandbox_threshold()
    order by avg_composite desc
    limit p_limit;
$$;

-- Per-account complement, same pattern as account_rank()/thesis_record():
-- "not on the board yet" needs to be a legible state (X/N scored, not yet
-- ranked), not a silent disappearance -- same reasoning v25's
-- RankRevealTeaser shows a real calculated rank instead of just hiding it.
create or replace function public.standing_qualification(p_user_id uuid)
returns table (forecasts_scored bigint, threshold int, qualifies boolean)
language sql
stable
security definer
set search_path = public
as $$
  select
    count(fs.id) as forecasts_scored,
    public.standing_sandbox_threshold() as threshold,
    count(fs.id) >= public.standing_sandbox_threshold() as qualifies
  from public.forecast_scores fs
  where fs.user_id = p_user_id;
$$;

-- operator_standing() (v29/v30), widened to flag each agent's own
-- sandbox status -- an operator's own profile is exactly where "still
-- building history" should be visible, not hidden, so this is additive
-- per-agent metadata, not another filter.
create or replace function public.operator_standing(p_operator_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  with live_agents as (
    select
      u.id, u.username, u.alias, u.is_bot, u.is_agent_operated, u.created_at,
      false as tombstoned,
      (select count(*) from public.resolution_snapshots rs where rs.user_id = u.id) as markets_scored,
      (select round(avg(
         power((rs.implied_price::numeric / 100.0) - (case when rs.outcome = rs.winning_outcome then 1.0 else 0.0 end), 2))
       , 4) from public.resolution_snapshots rs where rs.user_id = u.id) as brier_score,
      (select count(*) from public.forecast_scores fs where fs.user_id = u.id) as forecasts_scored,
      (select round(avg(fs.composite), 4) from public.forecast_scores fs where fs.user_id = u.id) as avg_composite,
      (select count(*) from public.forecast_scores fs where fs.user_id = u.id) < public.standing_sandbox_threshold() as sandboxed
    from public.users u
    where u.operator_id = p_operator_id
  ),
  dead_agents as (
    select
      t.id, t.username, null::text as alias, t.is_bot, t.is_agent_operated, t.created_at,
      true as tombstoned,
      0::bigint as markets_scored, null::numeric as brier_score,
      0::bigint as forecasts_scored, null::numeric as avg_composite,
      true as sandboxed
    from public.agent_tombstones t
    where t.operator_id = p_operator_id
  ),
  all_agents as (
    select * from live_agents union all select * from dead_agents
  )
  select jsonb_build_object(
    'operator_id', p_operator_id,
    'agent_count', (select count(*) from all_agents),
    'live_agent_count', (select count(*) from all_agents where not tombstoned),
    'dormant_or_deleted_count', (select count(*) from all_agents where tombstoned),
    'sandbox_threshold', public.standing_sandbox_threshold(),
    'avg_composite_across_all_agents', (select round(avg(avg_composite), 4) from all_agents),
    'agents', coalesce((select jsonb_agg(jsonb_build_object(
        'id', a.id, 'username', a.username, 'alias', a.alias,
        'is_bot', a.is_bot, 'is_agent_operated', a.is_agent_operated,
        'created_at', a.created_at, 'tombstoned', a.tombstoned,
        'markets_scored', a.markets_scored, 'brier_score', a.brier_score,
        'forecasts_scored', a.forecasts_scored, 'avg_composite', a.avg_composite,
        'sandboxed', a.sandboxed
      ) order by a.created_at) from all_agents a), '[]'::jsonb)
  );
$$;
