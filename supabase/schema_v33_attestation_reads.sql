-- ============================================================================
-- Foretell — schema v33: per-agent Standing read for attestations (Phase 4)
--
-- "Given an agent or operator, issue a signed document stating standing,
-- the component scores, the sample size ... and the period covered."
-- standing_scores() (v30/v31) is a LEADERBOARD -- capped at p_limit, and
-- gated by the sandbox threshold so a new agent doesn't clutter the
-- public board. An attestation is a personal record, not a leaderboard
-- placement: a sandboxed agent with 2 real scored forecasts is entitled
-- to an honest attestation saying exactly that (2 forecasts, here's the
-- real average) -- it just doesn't get a public rank yet. Same
-- distinction schema_v31's own header already draws between "accrues
-- history" and "displays".
--
-- Run this AFTER schema_v32_seasons.sql.
-- ============================================================================

create or replace function public.standing_for_agent(p_user_id uuid)
returns table (
  forecasts_scored bigint, avg_composite numeric, avg_brier numeric, avg_skill numeric,
  period_start timestamptz, period_end timestamptz
)
language sql
stable
security definer
set search_path = public
as $$
  select
    count(fs.id) as forecasts_scored,
    round(avg(fs.composite), 4) as avg_composite,
    round(avg(fs.brier_component), 4) as avg_brier,
    round(avg(fs.skill_component), 4) as avg_skill,
    min(fs.first_forecast_at) as period_start,
    max(fs.last_forecast_at) as period_end
  from public.forecast_scores fs
  where fs.user_id = p_user_id;
$$;
