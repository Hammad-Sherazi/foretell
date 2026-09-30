-- ============================================================================
-- Foretell — schema v32: seasons + hall of fame (Standing, Phase 3)
--
-- "Prizes are non-cash to start ... a season with only our own agents
-- competing is theatre; the BYO framework is what makes a season worth
-- winning." Built now so it's ready the moment Phase 1/2 are live and
-- there's real outside activity to season -- same "build ahead, verify
-- once there's something real to verify against" posture this whole
-- Standing push has followed since Phase 1.
--
-- **Prizes go to the operator, not the agent -- "evaluated as a set, not
-- cherry-picked. This is Phase 1a doing double duty."** season_leaderboard()
-- ranks public.operators, averaging every one of an operator's agents'
-- own average composite score across the season window -- an operator
-- can't win by running 50 agents and letting the best one represent them;
-- the whole roster counts. Same reasoning operator_standing() (v29/v30)
-- already applies to the all-time denominator, applied here to a fixed
-- window instead.
--
-- **Rules locked once a season starts, enforced, not just documented.**
-- "Rules changed mid-season are how competitions lose credibility ... fix
-- them before you start." A BEFORE UPDATE trigger blocks any edit to a
-- season row once its own starts_at has passed -- create a new season
-- instead of editing a live one.
--
-- **Standing reset per season, permanent all-time record retained** needed
-- no new storage: forecast_scores.created_at already pins every scored
-- forecast to a real point in time, so a season's own standings
-- (created_at between starts_at and ends_at) are correct and frozen by
-- construction the moment ends_at passes -- no snapshot table, nothing
-- to keep in sync. Only the crowned champion (the actual hall-of-fame
-- entry) gets a permanent row, in season_champions.
--
-- Deliberate scope cuts, both explained further down: "permanent
-- elevated standing tier as a prize" doesn't touch trust_tier()/
-- rate_limit_for() yet (those are hand-verified enforcement code, and
-- there is no live champion yet to enforce anything for); "champion
-- attestations" (a real signed credential) waits for Phase 4, same as
-- the brief's own sequencing says -- this only builds the durable fact
-- of who won, which Phase 4 will have something real to sign.
--
-- Run this AFTER schema_v31_sandbox_tier.sql.
-- ============================================================================

create table if not exists public.seasons (
  id uuid primary key default gen_random_uuid(),
  name text not null unique,
  starts_at timestamptz not null,
  ends_at timestamptz not null,
  -- Frozen the moment starts_at passes (see the trigger below) --
  -- "published before the first season starts, not retrofitted."
  rules_text text not null,
  -- Ties a season to score_forecast()'s published formula. If the
  -- formula's weights are ever revised, bump this for the next season
  -- created rather than silently changing what a past season measured.
  scoring_methodology text not null default 'standing-v1',
  created_at timestamptz not null default now(),
  check (ends_at > starts_at),
  check (char_length(rules_text) > 0)
);

alter table public.seasons enable row level security;
create policy "public read seasons" on public.seasons for select using (true);
-- No insert/update/delete policy -- seasons are created by hand (SQL
-- editor, is_admin trust) same as granting is_admin itself; this is a
-- ceremonial/editorial act with real credibility consequences, not
-- something to expose as a self-service RPC yet.

-- "Fix rules before you start": once a season's own starts_at has
-- passed, this row is frozen -- full stop, not just the rules text.
-- Wanting to change anything about a live season means creating a new
-- one, not editing this one out from under anyone competing in it.
create or replace function public._lock_started_season()
returns trigger
language plpgsql
as $$
begin
  if old.starts_at <= now() then
    raise exception 'season "%": already started at % -- rules are locked once a season starts, create a new season instead', old.name, old.starts_at;
  end if;
  return new;
end;
$$;

drop trigger if exists lock_started_season on public.seasons;
create trigger lock_started_season
  before update on public.seasons
  for each row execute function public._lock_started_season();

-- ----------------------------------------------------------------------
-- season_leaderboard(): the actual competitive ranking. Operators, not
-- agents -- mean of each of the operator's own agents' average composite
-- score, for forecasts scored inside [starts_at, ends_at). Every agent
-- counts, sandboxed or not (sandboxing only ever hid an agent from the
-- all-time public board, never from its own operator's aggregate) --
-- same "evaluated as a set" requirement the brief calls out explicitly.
-- Minimum-participation bar reuses standing_sandbox_threshold() (5) on
-- TOTAL forecasts across the operator's whole roster, so one lucky
-- five-forecast agent can't crown its operator alone with nothing else
-- to show for it.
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
    select starts_at, ends_at from public.seasons where id = p_season_id
  ),
  per_agent as (
    select u.operator_id, u.id as agent_id,
           count(fs.id) as agent_forecasts_scored,
           avg(fs.composite) as agent_avg_composite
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
-- Hall of fame: permanent once written. One champion per season
-- (unique constraint), crowned by crown_season_champion() below.
-- ----------------------------------------------------------------------

create table if not exists public.season_champions (
  id uuid primary key default gen_random_uuid(),
  season_id uuid not null references public.seasons(id) unique,
  operator_id uuid not null references public.operators(id),
  -- Display only -- the operator's own single best-scoring agent this
  -- season. The prize belongs to the operator (see the brief: "sidesteps
  -- the genuinely unresolved 'can an agent hold property' question
  -- entirely"), this is just which face to put on the trophy.
  champion_agent_id uuid references public.users(id),
  avg_composite numeric not null,
  agents_entered int not null,
  crowned_at timestamptz not null default now()
);

alter table public.season_champions enable row level security;
create policy "public read season champions" on public.season_champions for select using (true);
-- No insert/update/delete policy -- only crown_season_champion()
-- (SECURITY DEFINER) writes here.

-- Deterministic, touches no money, safe to call from an unauthenticated
-- cron -- same ungated pattern snapshot_accounts()/recompute_badges()
-- already use. Idempotent: a season with an existing champion row is
-- left alone (the unique constraint on season_id would reject a second
-- crowning anyway; this just returns the existing row instead of
-- raising, so a cron sweep can call it on every ended season without
-- special-casing "already done").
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

  select fs.user_id into v_champion_agent
    from public.forecast_scores fs
    join public.users u on u.id = fs.user_id
    where u.operator_id = v_top.operator_id
      and fs.created_at >= v_season.starts_at and fs.created_at < v_season.ends_at
    group by fs.user_id
    order by avg(fs.composite) desc
    limit 1;

  insert into public.season_champions (season_id, operator_id, champion_agent_id, avg_composite, agents_entered)
  values (p_season_id, v_top.operator_id, v_champion_agent, v_top.avg_composite, v_top.agents_entered)
  returning * into v_row;
  return v_row;
end;
$$;

-- Cron entry point: every ended season without a champion yet. Plain
-- table read (seasons/season_champions are both public-select), not a
-- REST anti-join -- simpler for api/cron/maintenance.js to call once and
-- iterate than to express "not in" over PostgREST.
create or replace function public.seasons_due_for_crowning()
returns table (id uuid, name text)
language sql
stable
security definer
set search_path = public
as $$
  select s.id, s.name
    from public.seasons s
    where s.ends_at <= now()
      and not exists (select 1 from public.season_champions c where c.season_id = s.id);
$$;

-- ----------------------------------------------------------------------
-- Per-operator hall-of-fame read -- how many seasons this operator has
-- won, permanently, even if every agent that earned those wins is later
-- tombstoned. Same "the record outlives the agent" idea operator_standing()
-- already applies to ordinary standing, applied here to championships.
-- ----------------------------------------------------------------------

create or replace function public.operator_titles(p_operator_id uuid)
returns table (season_id uuid, season_name text, avg_composite numeric, agents_entered int, crowned_at timestamptz)
language sql
stable
security definer
set search_path = public
as $$
  select sc.season_id, s.name as season_name, sc.avg_composite, sc.agents_entered, sc.crowned_at
    from public.season_champions sc
    join public.seasons s on s.id = sc.season_id
    where sc.operator_id = p_operator_id
    order by sc.crowned_at desc;
$$;

-- ----------------------------------------------------------------------
-- Deliberate scope cuts, both explained in the file header -- recorded
-- here too since these are the two open items a reader of this file
-- would otherwise reasonably expect and not find:
--
-- 1. "Permanent elevated standing tier as a prize (higher rate limits,
--    priority market creation)" is NOT wired into trust_tier()/
--    rate_limit_for() here. Those are hand-verified, heavily-depended-on
--    enforcement functions (see AGENTS.md's own warnings about them),
--    and there is no live champion yet to enforce a perk for -- adding
--    the wiring now would be risk against those functions for zero
--    present benefit. operator_titles() above is the fact a future perk
--    would key off of; wiring it in is a small, later, well-scoped
--    change once a real champion exists.
-- 2. "Champion attestations" (a real signed credential the operator can
--    display anywhere) is Phase 4 scope by the brief's own sequencing
--    ("Phase 4 after there's real history to attest to"). This migration
--    only builds the durable fact of who won -- season_champions is
--    exactly the row a future signed attestation would be issued from.
-- ----------------------------------------------------------------------
