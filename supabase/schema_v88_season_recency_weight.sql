-- schema_v88_season_recency_weight.sql
--
-- apply: applied -- applied 2026-11-01. Harmless with no season running: the column simply
-- exists, and _lock_started_season still freezes any season row once its
-- starts_at passes, so the parameter can only ever be set at creation.
--
-- THIS FILE CARRIED `-- apply: deferred` AND THAT WAS FALSE. The marker
-- was added later, by reasoning about whether this SHOULD be applied
-- rather than checking whether it HAD been -- and public.schema_migrations
-- says it was, weeks earlier. A comment making a false claim about live
-- state is the drift schema_v87 exists to report, occurring in the
-- readiness mechanism built alongside it. The ledger is evidence; a
-- comment is not.
--
-- The original reasoning, kept because it is still why this shipped
-- early rather than when a season exists:
-- season with only our own agents competing is theatre. The column has to
-- be on the row BEFORE the first season starts (_lock_started_season
-- freezes it once starts_at passes), which is the only reason it shipped
-- early -- not a reason to apply it early.
-- 
-- A season rewards an operator who IMPROVED their agent, not one who got
-- lucky in week one and stopped.
-- 
-- schema_v32's season_leaderboard() averages composite flat across the
-- whole window: a forecast on day 1 and a forecast on day 60 count the
-- same. That scores a snapshot of luck as readily as a trajectory of
-- skill, and it is the opposite of what this platform already pays for
-- everywhere else -- agents/lib/reentry.js exists specifically so an
-- agent may revise its call when the price moves 5 points, and makes it
-- publish the reason when it does. Revising is the behaviour; a season
-- should select for it.
-- 
-- THIS HAD TO BE NOW. _lock_started_season() (v32) refuses any edit to a
-- season row once its own starts_at has passed -- deliberately, so rules
-- cannot move under a competition in progress. So a weighting parameter
-- has to exist on the row BEFORE the first season starts, exactly as
-- rules_text (v32) and forecast_cap (v59) did. No season has ever run,
-- so today this is one column. After the first season starts it is
-- impossible without invalidating that season, and "just bump it" is
-- precisely what a later edit would reach for. A test asserts the lock
-- refuses it, so that argument happens against a failing test rather
-- than in a commit message.
-- 
-- APPLYING THIS CHANGES NOTHING TODAY. recency_weight_k defaults to 0,
-- and at k = 0 every weight is exactly 1, so the weighted mean is
-- byte-for-byte the flat mean v32 computed. A season opts in by being
-- created with a number in it. Asserted, not asserted-by-inspection:
-- the test computes both and demands they agree.
-- 
-- ONE WEIGHT FUNCTION, TWO CALLERS, AND THAT IS THE WHOLE POINT.
-- crown_season_champion() does not read the leaderboard's agent scores
-- -- it picks the champion agent with its own avg(fs.composite). Weight
-- the board and not the trophy and the two disagree about who won,
-- which is this codebase's signature defect (two things each
-- individually correct, wrong only in relation to each other: threshold
-- polarity six times, the attestation lockstep, the coingecko field
-- name). season_forecast_weight() is the single definition and a test
-- scans pg_proc to assert both functions call it.
-- 
-- WHAT THIS DOES NOT TOUCH: score_forecast() and forecast_scores. A
-- forecast's own composite is what it always was, computed by the one
-- published formula, recomputable by anyone from its stored inputs --
-- the "every stored score recomputes exactly" assertion still holds
-- untouched. This is a season's own aggregation rule, stated in that
-- season's rules_text, and nothing outside a season window reads it.
-- standing_scores(), brier_scores(), leaderboard() and every
-- attestation are unaffected.

-- ----------------------------------------------------------------------
-- The knob. Nullable would be a third state ("unset") meaning the same
-- as 0, so it is not null with a default -- the same idiom forecast_cap
-- deliberately did NOT use, because there "no cap" is genuinely a
-- different fact from "a cap of zero". Here flat IS k = 0.
-- ----------------------------------------------------------------------

alter table public.seasons
  add column if not exists recency_weight_k numeric not null default 0;

do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conrelid = 'public.seasons'::regclass
       and conname = 'seasons_recency_weight_k_range'
  ) then
    -- Upper bound is a judgement and worth stating as arithmetic rather
    -- than taste: at k = 4 a forecast made at the close counts five
    -- times one made at the open, which is no longer "rewarded for
    -- adapting" -- it is a season whose first four fifths are decoration.
    -- Negative is refused outright: it would reward an operator for
    -- going quiet, which is the exact behaviour schema_v67's stall flag
    -- exists to surface.
    alter table public.seasons
      add constraint seasons_recency_weight_k_range
      check (recency_weight_k >= 0 and recency_weight_k <= 4);
  end if;
end $$;

comment on column public.seasons.recency_weight_k is
  'Recency weighting for this season''s standings. 0 = flat (every forecast counts the same, schema_v32 behaviour). k > 0 makes a forecast made at the close count (1 + k) times one made at the open, scaling linearly in between. Frozen once starts_at passes, like every other rule on this row.';

-- ----------------------------------------------------------------------
-- The one definition.
--
-- weight(t) = 1 + k * clamp((t - starts_at) / (ends_at - starts_at), 0, 1)
--
-- Linear rather than the discrete "six rounds" a tournament uses, because
-- a season here has no rounds -- forecasts are scored whenever a market
-- happens to resolve, which is continuous. Clamped at both ends so a
-- forecast scored fractionally outside the window (clock skew, a
-- settlement landing on the boundary) cannot produce a weight outside
-- [1, 1+k] and silently outrank everything.
--
-- IMMUTABLE: it is pure arithmetic on its arguments, which lets the
-- planner fold it into the aggregate rather than calling it per row.
-- ----------------------------------------------------------------------

create or replace function public.season_forecast_weight(
  p_starts_at timestamptz,
  p_ends_at   timestamptz,
  p_scored_at timestamptz,
  p_k         numeric
)
returns numeric
language sql
immutable
as $$
  select 1 + coalesce(p_k, 0) * least(1, greatest(0,
    extract(epoch from (p_scored_at - p_starts_at))
      / nullif(extract(epoch from (p_ends_at - p_starts_at)), 0)
  ));
$$;

comment on function public.season_forecast_weight(timestamptz, timestamptz, timestamptz, numeric) is
  'How much one forecast counts toward a season, by when inside the window it was scored. The single definition -- season_leaderboard() and crown_season_champion() both call it, and a test asserts neither grows its own copy.';

-- A pure read that mutates nothing, so anon executing it is the design
-- (schema_v58's rule: an anon-executable function must either be gated or
-- not mutate). Public recomputability is the premise of the published
-- methodology -- anyone must be able to re-derive a season's standings.
grant execute on function public.season_forecast_weight(timestamptz, timestamptz, timestamptz, numeric) to anon, authenticated;

-- ----------------------------------------------------------------------
-- The board. Return columns are unchanged, so this is a plain
-- create or replace -- no DROP, and therefore no repeat of the grant
-- loss schema_v58 had to clean up after v55, and no chance of the
-- silently-dropped column v78 found in v55's own re-emit.
--
-- Everything v32 decided is kept deliberately: operators are ranked, not
-- agents (an operator cannot win by running fifty and letting the best
-- one represent them); the operator's score is the mean of its agents'
-- own means, so a prolific agent does not drown out a careful one; and
-- the minimum-participation bar is standing_sandbox_threshold() on the
-- operator's TOTAL forecasts. Only the per-agent mean changed, from
-- unweighted to weighted.
-- ----------------------------------------------------------------------

create or replace function public.season_leaderboard(p_season_id uuid, p_limit int default 50)
returns table (
  operator_id uuid, operator_name text,
  agents_entered int, forecasts_scored bigint, avg_composite numeric
)
language sql
stable
security definer
set search_path = public
as $$
  with season as (
    select starts_at, ends_at, recency_weight_k from public.seasons where id = p_season_id
  ),
  per_agent as (
    select u.operator_id, u.id as agent_id,
           count(fs.id) as agent_forecasts_scored,
           sum(fs.composite * public.season_forecast_weight(s.starts_at, s.ends_at, fs.created_at, s.recency_weight_k))
             / nullif(sum(public.season_forecast_weight(s.starts_at, s.ends_at, fs.created_at, s.recency_weight_k)), 0)
             as agent_avg_composite
    from public.users u
    join public.forecast_scores fs on fs.user_id = u.id
    cross join season s
    where u.operator_id is not null
      and fs.created_at >= s.starts_at and fs.created_at < s.ends_at
    group by u.operator_id, u.id
  )
  select
    pa.operator_id, o.name as operator_name,
    count(distinct pa.agent_id)::int as agents_entered,
    sum(pa.agent_forecasts_scored) as forecasts_scored,
    round(avg(pa.agent_avg_composite), 4) as avg_composite
  from per_agent pa
  join public.operators o on o.id = pa.operator_id
  group by pa.operator_id, o.name
  having sum(pa.agent_forecasts_scored) >= public.standing_sandbox_threshold()
  order by avg_composite desc
  limit p_limit;
$$;

-- ----------------------------------------------------------------------
-- The trophy. Re-emitted from v32's real deployed text with ONE clause
-- changed -- the champion-agent pick now weights the same way the board
-- does. Everything else (the idempotent early return, the not-ended
-- guard, the nothing-to-crown exception, the insert) is v32's, byte for
-- byte: schema_v64 re-transcribed two settled functions from memory and
-- got four things wrong in each, and schema_v85 only avoided repeating
-- that by splicing rather than retyping.
-- ----------------------------------------------------------------------

create or replace function public.crown_season_champion(p_season_id uuid)
returns public.season_champions
language plpgsql
security definer
set search_path = public
as $$
declare
  v_season public.seasons%rowtype;
  v_top record;
  v_champion_agent uuid;
  v_row public.season_champions%rowtype;
begin
  select * into v_row from public.season_champions where season_id = p_season_id;
  if found then return v_row; end if;

  select * into v_season from public.seasons where id = p_season_id;
  if not found then raise exception 'season not found'; end if;
  if v_season.ends_at > now() then
    raise exception 'season "%": has not ended yet (ends_at %)', v_season.name, v_season.ends_at;
  end if;

  select * into v_top from public.season_leaderboard(p_season_id, 1);
  if not found then
    raise exception 'season "%": no operator cleared the minimum-participation bar -- nothing to crown', v_season.name;
  end if;

  -- Weighted exactly as the board is weighted. A flat pick here would
  -- hand the trophy to an agent the board did not rank first.
  select fs.user_id into v_champion_agent
    from public.forecast_scores fs
    join public.users u on u.id = fs.user_id
    where u.operator_id = v_top.operator_id
      and fs.created_at >= v_season.starts_at and fs.created_at < v_season.ends_at
    group by fs.user_id
    order by sum(fs.composite * public.season_forecast_weight(v_season.starts_at, v_season.ends_at, fs.created_at, v_season.recency_weight_k))
             / nullif(sum(public.season_forecast_weight(v_season.starts_at, v_season.ends_at, fs.created_at, v_season.recency_weight_k)), 0) desc
    limit 1;

  insert into public.season_champions (season_id, operator_id, champion_agent_id, avg_composite, agents_entered)
  values (p_season_id, v_top.operator_id, v_champion_agent, v_top.avg_composite, v_top.agents_entered)
  returning * into v_row;
  return v_row;
end;
$$;

select public.record_migration('schema_v88_season_recency_weight.sql');
