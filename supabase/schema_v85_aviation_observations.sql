-- Foretell -- schema v85: aviation observations, and why absence is not evidence
--
-- ---------------------------------------------------------------------------
-- WHY THIS CATEGORY NEEDS A TABLE WHEN NO OTHER ONE DID
--
-- nasstatus.faa.gov reports CURRENT STATE and keeps no history. A ground
-- stop that ran 14:10-15:40 is simply absent from the feed at 15:41.
--
-- Every other category settles by re-asking its source about the past:
-- crypto re-reads spot, weather re-reads the observed daily maximum,
-- policy re-reads a bill's action history, sports re-reads a result. This
-- one cannot. So settlement has to read OUR OWN records, which is the same
-- reasoning resolution_snapshots (v15) was built on -- positions do not
-- survive settlement, so the snapshot IS the record -- and the same as
-- meter_observations (v38) freezing a projection before re-anchoring.
--
-- It also makes aviation the FIRST category since trade_volume (v14) whose
-- outcome is computable purely in SQL, precisely because we store the
-- evidence ourselves. Every other factory has to fetch real external truth
-- in Node and call propose_resolution() directly.
--
-- ---------------------------------------------------------------------------
-- THE ALL-CLEAR ROW IS THE VALUABLE ONE
--
-- The feed returns only airports that currently have something. Recording
-- only those would make absence unreadable: no row for EWR would mean both
-- "no ground stop at EWR" and "we were not looking at EWR", and nothing
-- downstream could tell which.
--
-- So the observer writes a row for every WATCHED airport on every run,
-- including the quiet ones, and `ground_stop = false` is a positive
-- statement that we looked and saw nothing.
--
-- ---------------------------------------------------------------------------
-- COVERAGE, WHICH IS THE RULE THAT MAKES THIS SAFE
--
-- If the observer missed six hours and a ground stop happened inside that
-- gap, then "no observation in this window recorded a ground stop" is NOT
-- the same fact as "there was no ground stop". Resolving NO on a gap is
-- the threshold-polarity class of defect: a silently wrong outcome that
-- pays real balances and writes a permanent forecast_scores row.
--
-- So aviation_window_coverage() is a first-class read, and the resolver
-- REFUSES rather than resolving NO when coverage is thin -- exactly as
-- observedMaxTemp() returns null and leaves a weather market open rather
-- than settling on a guess.
--
-- ONE definition of coverage, used by both the resolver and the base rate,
-- rather than two that can drift apart.
--
-- ---------------------------------------------------------------------------
-- AN OPENING PRICE FROM MEASURED HISTORY, NOT FROM AN ASSUMPTION
--
-- schema_v37 requires every factory to open a market at a real
-- probability. Crypto gets one from a log-normal with an assumed zero
-- drift; weather from the spread between forecast models. Aviation can do
-- something neither of those can: count how often this actually happened.
--
-- aviation_base_rate() is the fraction of W-hour windows in the lookback
-- that contained a ground stop -- an empirical frequency with no
-- independence assumption (ground stops are strongly autocorrelated, so
-- 1-(1-p)^W would badly overstate them), computed only over windows we
-- genuinely covered, so a rate is never biased by our own outages.
--
-- With too little covered history it reports zero windows evaluated and
-- the caller must refuse to create a market. That is schema_v38's rule
-- again: a meter claiming zero uncertainty refuses to price a market
-- rather than inventing odds.
--
-- ---------------------------------------------------------------------------
-- observed_at IS SERVER-SIDE, NEVER AN ARGUMENT
--
-- schema_v34's integrity property, in a new place. There,
-- consensus_at_observation is stamped from the trades timeline because a
-- caller who could name its own consensus could manufacture unlimited
-- skill. Here, a caller who could name its own observation time could
-- backdate a row to make a market resolve its way. So the observer says
-- WHAT it saw and the database says WHEN.
--
-- ---------------------------------------------------------------------------
-- VISIBILITY
--
-- Public read. This schema publishes anything that explains WHY a market
-- resolved the way it did (templated_markets.params, resolution_snapshots,
-- fair_line()'s contributor breakdown) and keeps operational telemetry
-- private (cron_runs, model_calls). This is the evidence an aviation
-- market settles against, so it has to be inspectable -- and unlike
-- grocery prices there is no licensing question: the FAA feed is a US
-- Government work in the public domain (17 U.S.C. 105).
--
-- Writes only through the SECURITY DEFINER function below, gated on a new
-- can_observe_aviation capability -- which admin_set_capability() learns
-- about IN THIS MIGRATION. schema_v43 added a capability column with no
-- way for an admin to set it, so it got flipped by hand in the SQL editor;
-- v53 had to come back and fix that. Adding the column together with its
-- governance is the whole lesson.
-- ---------------------------------------------------------------------------

-- ---------------------------------------------------------------------------
-- TWO FUNCTIONS ARE RE-EMITTED HERE, AND NEITHER WAS RETYPED
--
-- resolve_templated_market() needs one new branch and admin_set_capability()
-- needs one new elsif, so both have to be replaced whole. I wrote both out
-- by hand first and then diffed them against the real deployed text, which
-- is schema_v64's lesson and it caught twelve divergences:
--
--   admin_set_capability -- the real signature takes a 4th p_label argument
--   and RETURNS public.users, not void; every branch also sets
--   `agent_label = coalesce(p_label, agent_label)` and feeds
--   `returning * into v_user` for a 'no such user' guard; and the column
--   is can_watch_ecosystem, not watch_ecosystem. That last one applies
--   perfectly cleanly -- a plpgsql body is not validated until it runs --
--   and would have failed the first time an admin touched it, which is
--   exactly how schema_v57's badge bug survived for months.
--
--   resolve_templated_market -- returns public.markets, not text; the
--   trade_volume param is 'trade_threshold' not 'threshold'; its default
--   is 3 not 1; the window runs from the MARKET's created_at, exclusive of
--   resolves_at, not inclusive. Three of those would have silently changed
--   how every existing platform-volume market resolves.
--
-- So the bodies below are the real v14 and v76 text with the new branch
-- SPLICED IN programmatically -- every pre-existing line byte-for-byte
-- identical, insertions only. Don't retype a settled function; derive it.
-- ---------------------------------------------------------------------------

-- 1. The capability -------------------------------------------------------

alter table public.users
  add column if not exists can_observe_aviation boolean not null default false;

-- 2. The observations -----------------------------------------------------

create table if not exists public.aviation_observations (
  id              uuid primary key default gen_random_uuid(),
  airport         text not null check (char_length(airport) between 3 and 4),
  observed_at     timestamptz not null default now(),

  -- The five TMI (traffic management initiative) kinds. These are the
  -- feed's own key names, which is the one thing about its shape that is
  -- certain rather than inferred.
  ground_stop     boolean not null default false,
  ground_delay    boolean not null default false,
  arrival_delay   boolean not null default false,
  departure_delay boolean not null default false,
  deicing         boolean not null default false,

  -- Null, never 0, when nothing tradeable stated a delay. An airport with
  -- a ground stop and no stated minutes is a real state and is not the
  -- same fact as an airport running on time -- the Number(null) === 0 trap
  -- that persona.js and reentry.js each hit once.
  worst_delay_minutes numeric,

  program_count   int not null default 0,
  -- Kept apart from everything above on purpose. The capture that proved
  -- the parser found four events and ALL FOUR were standing administrative
  -- NOTAMs: LAX and SAN carrying an 8,782-hour general-aviation
  -- restriction, SNA's nightly noise curfew, Aspen's overnight limit. A
  -- market settled on "is there a notice" would resolve YES every day at
  -- SNA. Notices are recorded and are never tradeable.
  notice_count    int not null default 0,

  events          jsonb not null default '[]'::jsonb,
  created_at      timestamptz not null default now(),

  -- One observation per airport per instant. Makes a re-run of the same
  -- minute idempotent instead of double-counting coverage.
  unique (airport, observed_at)
);

create index if not exists aviation_observations_airport_time_idx
  on public.aviation_observations (airport, observed_at desc);

alter table public.aviation_observations enable row level security;

drop policy if exists aviation_observations_public_read on public.aviation_observations;
create policy aviation_observations_public_read
  on public.aviation_observations for select using (true);

-- No insert/update/delete policy, deliberately. The writer below is
-- SECURITY DEFINER and runs as owner, so it bypasses RLS regardless --
-- same treatment templated_markets got in v14.

-- 3. The writer -----------------------------------------------------------

create or replace function public.record_aviation_observation(
  p_airport           text,
  p_ground_stop       boolean default false,
  p_ground_delay      boolean default false,
  p_arrival_delay     boolean default false,
  p_departure_delay   boolean default false,
  p_deicing           boolean default false,
  p_worst_delay_minutes numeric default null,
  p_program_count     int default 0,
  p_notice_count      int default 0,
  p_events            jsonb default '[]'::jsonb
) returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_may boolean;
  v_airport text := upper(trim(coalesce(p_airport, '')));
  v_id uuid;
begin
  if v_uid is null then raise exception 'not authenticated'; end if;

  select can_observe_aviation into v_may from public.users where id = v_uid;
  if not coalesce(v_may, false) then
    raise exception 'this account is not authorized to record aviation observations';
  end if;

  if char_length(v_airport) not between 3 and 4 then
    raise exception 'airport must be a 3- or 4-letter code (got %)', p_airport;
  end if;

  -- observed_at is now(), never an argument. See the header.
  insert into public.aviation_observations (
    airport, observed_at,
    ground_stop, ground_delay, arrival_delay, departure_delay, deicing,
    worst_delay_minutes, program_count, notice_count, events
  ) values (
    v_airport, now(),
    coalesce(p_ground_stop, false), coalesce(p_ground_delay, false),
    coalesce(p_arrival_delay, false), coalesce(p_departure_delay, false),
    coalesce(p_deicing, false),
    p_worst_delay_minutes, coalesce(p_program_count, 0), coalesce(p_notice_count, 0),
    coalesce(p_events, '[]'::jsonb)
  )
  on conflict (airport, observed_at) do nothing
  returning id into v_id;

  return v_id;
end;
$$;

-- 4. Coverage -- ONE definition, used by everything below -----------------

-- The largest hole in a window, counting the edges: a window observed only
-- in its middle hour is not covered, so the gap from the window's start to
-- the first observation and from the last to the end both count.
create or replace function public.aviation_window_coverage(
  p_airport text,
  p_from    timestamptz,
  p_to      timestamptz,
  p_max_gap_minutes int default 150
) returns table (
  observations      int,
  max_gap_minutes   numeric,
  covered           boolean
)
language sql
stable
set search_path = public
as $$
  with obs as (
    select observed_at
      from public.aviation_observations
     where airport = upper(trim(coalesce(p_airport, '')))
       and observed_at >= p_from
       and observed_at <= p_to
     order by observed_at
  ),
  -- Interior gaps, plus both edges. lag() over the first row is null, so
  -- coalesce it to the window start; the trailing edge is a separate row.
  gaps as (
    select extract(epoch from (observed_at - coalesce(lag(observed_at) over (order by observed_at), p_from))) / 60.0 as g
      from obs
    union all
    select extract(epoch from (p_to - coalesce((select max(observed_at) from obs), p_from))) / 60.0
  )
  select
    (select count(*) from obs)::int,
    coalesce(max(g), extract(epoch from (p_to - p_from)) / 60.0)::numeric,
    -- `observations > 0` is load-bearing and was missing in the first
    -- draft. With zero observations the only gap computed is the whole
    -- window, so ANY window shorter than p_max_gap_minutes read as
    -- covered -- a 2-hour window nobody had ever looked at came back
    -- covered, and the ground-stop read then answered `false` for it.
    -- The exact failure this migration exists to prevent, inverted by
    -- the tolerance being larger than the window.
    --
    -- Found by reading a number rather than the code: the base rate
    -- reported "0.0090 over 335 windows" for an airport with SEVEN
    -- observations, and seven observations cannot cover 335 windows.
    -- Same way the threshold-polarity bug surfaced from 74 markets and
    -- 2 trades.
    (select count(*) from obs) > 0
      and coalesce(max(g), extract(epoch from (p_to - p_from)) / 60.0) <= p_max_gap_minutes
  from gaps;
$$;

-- Did any covered observation in the window record a ground stop? Returns
-- null when the window is not covered -- "we do not know" is a third
-- answer and must not collapse into false.
create or replace function public.aviation_ground_stop_in_window(
  p_airport text,
  p_from    timestamptz,
  p_to      timestamptz,
  p_max_gap_minutes int default 150
) returns boolean
language plpgsql
stable
set search_path = public
as $$
declare
  v_cov record;
  v_hit boolean;
begin
  select * into v_cov
    from public.aviation_window_coverage(p_airport, p_from, p_to, p_max_gap_minutes);

  if not v_cov.covered then
    return null;
  end if;

  select exists (
    select 1 from public.aviation_observations
     where airport = upper(trim(coalesce(p_airport, '')))
       and observed_at >= p_from and observed_at <= p_to
       and ground_stop
  ) into v_hit;

  return v_hit;
end;
$$;

-- 5. The empirical prior --------------------------------------------------

create or replace function public.aviation_base_rate(
  p_airport      text,
  p_window_hours numeric default 6,
  p_lookback_days int default 14,
  p_max_gap_minutes int default 150
) returns table (
  windows_evaluated int,
  windows_with_ground_stop int,
  rate numeric,
  observations int
)
language sql
stable
set search_path = public
as $$
  with bounds as (
    select now() - (p_lookback_days || ' days')::interval as lo,
           now() as hi,
           (p_window_hours || ' hours')::interval as w
  ),
  -- Stepped hourly rather than sliding continuously: one existence check
  -- per hour of lookback, which for 14 days is 336 per airport.
  starts as (
    select generate_series(b.lo, b.hi - b.w, interval '1 hour') as s, b.w
      from bounds b
  ),
  evaluated as (
    select st.s,
           public.aviation_ground_stop_in_window(
             p_airport, st.s, st.s + st.w, p_max_gap_minutes) as hit
      from starts st
  )
  select
    count(*) filter (where hit is not null)::int,
    count(*) filter (where hit)::int,
    case when count(*) filter (where hit is not null) = 0 then null
         else round(
           count(*) filter (where hit)::numeric
           / count(*) filter (where hit is not null), 4)
    end,
    (select count(*)::int from public.aviation_observations ao, bounds b
      where ao.airport = upper(trim(coalesce(p_airport, '')))
        and ao.observed_at >= b.lo)
  from evaluated;
$$;

-- 6. The resolver branch --------------------------------------------------
--
-- Re-emitted from v14 with ONE new elsif appended. Every prior line is
-- unchanged: the creator check, the window check, the status check and the
-- trade_volume branch are byte-for-byte what v14 shipped.

create or replace function public.resolve_templated_market(p_market_id uuid)
returns public.markets
language plpgsql
security definer
set search_path = public
as $$
declare
  v_tmpl public.templated_markets%rowtype;
  v_market public.markets%rowtype;
  v_outcome text;
  v_trade_count bigint;
  v_threshold int;
  v_hit boolean;
begin
  select * into v_tmpl from public.templated_markets where market_id = p_market_id;
  if not found then raise exception 'not a templated market'; end if;
  if now() < v_tmpl.resolves_at then raise exception 'resolution window has not elapsed yet'; end if;

  select * into v_market from public.markets where id = p_market_id;
  if not found then raise exception 'market not found'; end if;
  if v_market.status <> 'open' then raise exception 'market is not open (already proposed or resolved)'; end if;
  if v_market.creator_id <> auth.uid() then
    raise exception 'only the market creator can resolve its own templated market';
  end if;

  if v_tmpl.template = 'trade_volume' then
    -- Platform-wide trade count in the window, not just this market's
    -- own trades -- counting only this market's own trades would let
    -- anyone cheaply manufacture the YES outcome via self-mint.
    v_threshold := coalesce((v_tmpl.params->>'trade_threshold')::int, 3);
    select count(*) into v_trade_count from public.trades
      where created_at >= v_market.created_at and created_at < v_tmpl.resolves_at;
    v_outcome := case when v_trade_count >= v_threshold then 'YES' else 'NO' end;

  elsif v_tmpl.template = 'aviation_ground_stop' then
    -- Reads OUR OWN observations, because the FAA feed reports current
    -- state and cannot be asked about the past. The window is the
    -- market's own, stored in params at creation.
    v_hit := public.aviation_ground_stop_in_window(
      v_tmpl.params->>'airport',
      coalesce((v_tmpl.params->>'window_from')::timestamptz, v_market.created_at),
      v_tmpl.resolves_at,
      coalesce((v_tmpl.params->>'max_gap_minutes')::int, 150));

    -- The rule this whole migration exists for. A gap in our own
    -- observing is not evidence that nothing happened, so refuse rather
    -- than resolve NO -- and leave the market open for a human. Same
    -- discipline as observedMaxTemp() returning null instead of guessing.
    if v_hit is null then
      raise exception 'aviation observations do not cover this market''s window -- refusing to resolve on absence of evidence';
    end if;

    v_outcome := case when v_hit then 'YES' else 'NO' end;
  else
    raise exception 'unknown template: %', v_tmpl.template;
  end if;

  return public.propose_resolution(p_market_id, v_outcome);
end;
$$;

-- 7. Governance -----------------------------------------------------------
--
-- admin_set_capability() learns the new flag here rather than in a later
-- migration. v43 shipped a capability with no door and it was flipped by
-- hand in the SQL editor until v53 came back for it.

create or replace function public.admin_set_capability(
  p_user_id uuid,
  p_capability text,
  p_value boolean,
  p_label text default null
)
returns public.users
language plpgsql
security definer
set search_path = public
as $$
declare
  v_is_admin boolean;
  v_user public.users%rowtype;
begin
  select is_admin into v_is_admin from public.users where id = auth.uid();
  if not coalesce(v_is_admin, false) then raise exception 'admin only'; end if;

  if p_capability = 'propose_markets' then
    update public.users set can_propose_markets = p_value, agent_label = coalesce(p_label, agent_label) where id = p_user_id returning * into v_user;
  elsif p_capability = 'promote_markets' then
    update public.users set can_promote_markets = p_value, agent_label = coalesce(p_label, agent_label) where id = p_user_id returning * into v_user;
  elsif p_capability = 'watch_ecosystem' then
    update public.users set can_watch_ecosystem = p_value, agent_label = coalesce(p_label, agent_label) where id = p_user_id returning * into v_user;
  elsif p_capability = 'recommend_roadmap' then
    update public.users set can_recommend_roadmap = p_value, agent_label = coalesce(p_label, agent_label) where id = p_user_id returning * into v_user;
  elsif p_capability = 'write_reports' then
    update public.users set can_write_reports = p_value, agent_label = coalesce(p_label, agent_label) where id = p_user_id returning * into v_user;
  elsif p_capability = 'assist_admin' then
    update public.users set can_assist_admin = p_value, agent_label = coalesce(p_label, agent_label) where id = p_user_id returning * into v_user;
  elsif p_capability = 'plan' then
    update public.users set can_plan = p_value, agent_label = coalesce(p_label, agent_label) where id = p_user_id returning * into v_user;
  elsif p_capability = 'observe_aviation' then
    update public.users set can_observe_aviation = p_value, agent_label = coalesce(p_label, agent_label) where id = p_user_id returning * into v_user;
  else
    raise exception 'unknown capability: %', p_capability;
  end if;

  if not found then raise exception 'no such user'; end if;
  return v_user;
end;
$$;

-- 8. Grants ---------------------------------------------------------------
--
-- schema_v58's rule: a function anon can execute must either be gated or
-- not mutate. record_aviation_observation() mutates, so anon loses it --
-- its own auth.uid() check would refuse anyway, and the grant is the
-- second layer. The three reads are STABLE and stay public, because
-- recomputability is the premise of the published methodology.

revoke all on function public.record_aviation_observation(
  text, boolean, boolean, boolean, boolean, boolean, numeric, int, int, jsonb)
  from public, anon;
grant execute on function public.record_aviation_observation(
  text, boolean, boolean, boolean, boolean, boolean, numeric, int, int, jsonb)
  to authenticated;

grant execute on function public.aviation_window_coverage(text, timestamptz, timestamptz, int)
  to anon, authenticated;
grant execute on function public.aviation_ground_stop_in_window(text, timestamptz, timestamptz, int)
  to anon, authenticated;
grant execute on function public.aviation_base_rate(text, numeric, int, int)
  to anon, authenticated;

-- 9. The observer is not a forecaster ------------------------------------
--
-- agents/aviation-observer.js records what the airspace feed said and
-- places no orders and submits no signals, like ecosystem-scout and
-- performance-reporter. Without this, schema_v67's stall flag judges it
-- on a lane it is not in and reports it permanently stalled -- which v69
-- exists to prevent, and which scripts/test-handler-lanes.js enforces in
-- both directions by scanning agents/*.js against this list.
--
-- Derived from v76's text, one entry appended.

create or replace function public.non_forecasting_handlers()
returns text[]
language sql
immutable
as $$ select array[
  'ecosystem-scout', 'performance-reporter', 'platform-volume', 'arena-digest', 'planner', 'aviation-observer'
] $$;
