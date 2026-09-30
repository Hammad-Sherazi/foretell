-- ============================================================================
-- Foretell — schema v34: external signals as scored forecasters (Phase 6a)
--
-- The premise: a subreddit's sentiment, a bookmaker's line, and a
-- Foretell agent are all making the same kind of claim -- "this outcome
-- has probability p" -- and until now only the third one was ever
-- graded. This migration makes the other two first-class, scoreable
-- entities, the same promotion public.operators got in schema_v29.
--
-- The single most important line in this file is the call to
-- public.score_forecast() in _settle_market() below. A source is scored
-- by the EXACT function that scores an agent -- not a parallel formula
-- that happens to look similar today and drifts apart in six months.
-- That is what makes "r/CryptoCurrency scores 0.31 Brier, this agent
-- scores 0.14" a real comparison rather than two numbers on different
-- scales printed next to each other. Same discipline as v27's note
-- about reusing account_rank()/thesis_record() instead of re-deriving
-- them: one scoring path, not a second one that can drift.
--
-- Three integrity properties worth stating up front, because they are
-- what stop a source's track record from being decorative:
--
--   1. consensus_at_observation is stamped SERVER-SIDE at write time
--      from the trades timeline (market_price_at() below), never
--      supplied by the caller. score_forecast()'s skill_component is
--      "how much did you beat the consensus by", so a caller who could
--      name its own consensus could manufacture unlimited skill.
--   2. Every source has exactly one owner account, and only that
--      account can record observations for it. A track record written
--      by anyone is a track record worth nothing.
--   3. Observations are immutable once written (no update policy) and
--      timestamped. A source cannot revise what it said after the
--      outcome is known.
--
-- Bookmaker lines MUST be de-vigged before being recorded here -- see
-- lib/devig.js. A raw 1/odds figure carries the bookmaker's margin and
-- sums to >100% across outcomes; scoring that would punish the book for
-- its own overround rather than measuring its forecast. The de-vig
-- method used belongs in the observation's `evidence` blob so the
-- number stays independently recomputable.
--
-- Additive only: no existing table is altered, and _settle_market() is
-- re-emitted byte-for-byte from schema_v30 with one new block appended
-- after the positions loop. Nothing touches place_order/match_secondary/
-- match_mint.
--
-- Run this AFTER schema_v33_attestation_reads.sql.
-- ============================================================================

-- ----------------------------------------------------------------------
-- signal_sources: an external forecaster as a first-class row.
--
-- `kind` is deliberately a small closed set rather than free text --
-- schema_v29 had to retrofit free-text bot_operator/agent_operator
-- declarations into deduped operator rows precisely because they were
-- free text, and there is no reason to repeat that.
--
-- `slug` is the stable external identity ('reddit:CryptoCurrency',
-- 'bookmaker:ladbrokes') -- ingestion code keys off it so a display-name
-- change never forks a source's history into two track records.
-- ----------------------------------------------------------------------

create table if not exists public.signal_sources (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('subreddit', 'bookmaker', 'index', 'external_model')),
  slug text not null unique,
  name text not null,
  homepage text,
  -- The account accountable for this source's observations. Every
  -- observation is written by this account and nobody else (see
  -- record_observation below).
  owner_id uuid not null references public.users(id),
  created_at timestamptz not null default now()
);
create index if not exists signal_sources_owner_idx on public.signal_sources (owner_id);

alter table public.signal_sources enable row level security;
create policy "public read signal sources" on public.signal_sources for select using (true);
-- No insert/update policy: registration goes through
-- register_signal_source() so owner_id can never be spoofed.

-- ----------------------------------------------------------------------
-- source_observations: one timestamped probability claim.
--
-- probability is on the same 0-100 scale as market prices and
-- score_forecast(), so no rescaling happens anywhere between here and
-- scoring -- a units mismatch in a scoring pipeline is the kind of bug
-- that produces plausible-looking wrong numbers for months.
--
-- `evidence` is not decorative. It carries whatever makes this specific
-- number reproducible by someone else: the Reddit thread IDs and the
-- extraction rule, or the raw decimal odds plus which de-vig method was
-- applied. An observation whose evidence blob doesn't let a third party
-- rebuild the number is a number you are asking people to take on
-- trust, which is the thing this whole project is trying not to do.
-- ----------------------------------------------------------------------

create table if not exists public.source_observations (
  id uuid primary key default gen_random_uuid(),
  source_id uuid not null references public.signal_sources(id),
  market_id uuid not null references public.markets(id),
  outcome text not null check (outcome in ('YES', 'NO')),
  probability numeric not null check (probability > 0 and probability < 100),
  observed_at timestamptz not null default now(),
  -- Stamped server-side from the trades timeline. See integrity note 1.
  consensus_at_observation numeric not null check (consensus_at_observation > 0 and consensus_at_observation < 100),
  evidence jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  unique (source_id, market_id, outcome, observed_at)
);
create index if not exists source_observations_market_idx on public.source_observations (market_id);
create index if not exists source_observations_source_idx on public.source_observations (source_id);

alter table public.source_observations enable row level security;
-- Public read is the point: the evidence trail has to be inspectable by
-- anyone who wants to check a published score.
create policy "public read source observations" on public.source_observations for select using (true);
-- No insert/update/delete policy -- record_observation() only.

-- ----------------------------------------------------------------------
-- source_scores: mirrors forecast_scores (v30) column for column, with
-- observation_count where that table has trade_count/shares. Same
-- components, same scale, same orientation -- because they come out of
-- the same function.
-- ----------------------------------------------------------------------

create table if not exists public.source_scores (
  id uuid primary key default gen_random_uuid(),
  source_id uuid not null references public.signal_sources(id),
  market_id uuid not null references public.markets(id),
  outcome text not null check (outcome in ('YES', 'NO')),
  winning_outcome text not null check (winning_outcome in ('YES', 'NO')),
  stated_probability numeric not null check (stated_probability > 0 and stated_probability < 100),
  consensus_at_forecast numeric not null check (consensus_at_forecast > 0 and consensus_at_forecast < 100),
  observation_count int not null check (observation_count > 0),
  first_observed_at timestamptz not null,
  last_observed_at timestamptz not null,
  brier_component numeric not null,
  skill_component numeric not null,
  timing_weight numeric not null,
  composite numeric not null,
  created_at timestamptz not null default now(),
  unique (source_id, market_id, outcome)
);
create index if not exists source_scores_source_idx on public.source_scores (source_id);

alter table public.source_scores enable row level security;
create policy "public read source scores" on public.source_scores for select using (true);
-- No insert policy -- only _settle_market() (SECURITY DEFINER) writes here,
-- same pattern as resolution_snapshots and forecast_scores.

-- ----------------------------------------------------------------------
-- market_price_at(): what was this outcome's price at a given moment.
--
-- Pure read over public.trades, reconstructed the same way
-- score_market_trades() (v30) reconstructs it -- a mint prices both
-- sides directly, a resale prices one side and the other is
-- definitionally 100 minus it. Defaults to 50 before the market's first
-- trade, matching score_market_trades()'s own coalesce.
--
-- Exposed as its own function rather than inlined because it's the
-- anti-gaming primitive behind integrity note 1, and anyone auditing a
-- source's skill_component needs to be able to call it directly and
-- confirm the consensus figure that was stamped.
-- ----------------------------------------------------------------------

create or replace function public.market_price_at(p_market_id uuid, p_outcome text, p_at timestamptz)
returns numeric
language sql
stable
as $$
  select coalesce((
    select case when p_outcome = 'YES'
                then (case when t.kind = 'mint' then t.yes_price
                           when t.outcome = 'YES' then t.price
                           else 100 - t.price end)
                else (case when t.kind = 'mint' then t.no_price
                           when t.outcome = 'NO' then t.price
                           else 100 - t.price end)
           end
      from public.trades t
     where t.market_id = p_market_id and t.created_at <= p_at
     -- id as a tiebreaker: created_at is frozen per-transaction in this
     -- schema (AGENTS.md), so several fills can share a timestamp.
     order by t.created_at desc, t.id desc
     limit 1
  ), 50)::numeric;
$$;

-- ----------------------------------------------------------------------
-- register_signal_source(): claim a source, as the calling account.
--
-- owner_id comes from auth.uid(), never from an argument -- same shape
-- as declare_as_agent_operated() (v12). Re-registering an existing slug
-- is an error rather than a silent takeover: a source's track record is
-- attached to its slug, so letting a second account claim a slug would
-- let it inherit a history it didn't earn.
-- ----------------------------------------------------------------------

create or replace function public.register_signal_source(
  p_kind text, p_slug text, p_name text, p_homepage text default null
)
returns public.signal_sources
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user public.users%rowtype;
  v_source public.signal_sources%rowtype;
begin
  select * into v_user from public.users where id = auth.uid();
  if not found then raise exception 'not authenticated'; end if;

  if p_slug is null or char_length(trim(p_slug)) < 3 then
    raise exception 'a signal source needs a stable slug, e.g. reddit:CryptoCurrency';
  end if;
  if p_name is null or char_length(trim(p_name)) < 2 then
    raise exception 'a signal source needs a display name';
  end if;

  select * into v_source from public.signal_sources where slug = trim(p_slug);
  if found then
    raise exception 'signal source "%" is already registered to another account', trim(p_slug);
  end if;

  insert into public.signal_sources (kind, slug, name, homepage, owner_id)
    values (p_kind, trim(p_slug), trim(p_name), nullif(trim(p_homepage), ''), v_user.id)
    returning * into v_source;
  return v_source;
end;
$$;

-- ----------------------------------------------------------------------
-- record_observation(): the only way an observation gets written.
--
-- Enforces integrity notes 1 and 2: the caller must own the source, and
-- the consensus figure is computed here from the trades timeline rather
-- than accepted from the caller. Refuses to record against an already-
-- resolved market -- a "forecast" made after the outcome is known is
-- not a forecast, and allowing it would let a source farm a perfect
-- Brier score at will.
-- ----------------------------------------------------------------------

create or replace function public.record_observation(
  p_slug text, p_market_id uuid, p_outcome text, p_probability numeric,
  p_evidence jsonb default '{}'::jsonb
)
returns public.source_observations
language plpgsql
security definer
set search_path = public
as $$
declare
  v_source public.signal_sources%rowtype;
  v_market public.markets%rowtype;
  v_obs public.source_observations%rowtype;
  v_now timestamptz := now();
begin
  select * into v_source from public.signal_sources where slug = p_slug;
  if not found then raise exception 'no signal source registered with slug "%"', p_slug; end if;
  if v_source.owner_id <> auth.uid() then
    raise exception 'only the account that registered "%" can record observations for it', p_slug;
  end if;

  select * into v_market from public.markets where id = p_market_id;
  if not found then raise exception 'no such market'; end if;
  if v_market.status <> 'open' then
    raise exception 'market is %, not open -- an observation recorded after resolution is not a forecast', v_market.status;
  end if;

  if p_outcome not in ('YES', 'NO') then raise exception 'outcome must be YES or NO'; end if;
  if p_probability is null or p_probability <= 0 or p_probability >= 100 then
    raise exception 'probability must be strictly between 0 and 100 (got %)', p_probability;
  end if;

  insert into public.source_observations (
    source_id, market_id, outcome, probability, observed_at,
    consensus_at_observation, evidence
  ) values (
    v_source.id, p_market_id, p_outcome, p_probability, v_now,
    public.market_price_at(p_market_id, p_outcome, v_now),
    coalesce(p_evidence, '{}'::jsonb)
  )
  returning * into v_obs;
  return v_obs;
end;
$$;

-- ----------------------------------------------------------------------
-- score_market_observations(): the parallel to score_market_trades().
--
-- A trade carries size, so v30 weights by qty. An observation carries
-- no size -- a subreddit doesn't stake anything -- so this is a plain
-- unweighted mean across every observation the source made on that side
-- of that market: "what did this source say, on average, over the life
-- of the market". consensus_at_forecast is averaged over the SAME rows,
-- so the skill comparison stays like-for-like: a source that only spoke
-- up once is compared against the consensus at that one moment, and a
-- source that tracked the market all week is compared against the
-- consensus across that same week.
-- ----------------------------------------------------------------------

create or replace function public.score_market_observations(
  p_market_id uuid, p_source_id uuid, p_outcome text
)
returns table (
  stated_probability numeric, consensus_at_forecast numeric,
  observation_count int, first_observed_at timestamptz, last_observed_at timestamptz
)
language sql
stable
as $$
  select
    round(avg(o.probability), 4) as stated_probability,
    round(avg(o.consensus_at_observation), 4) as consensus_at_forecast,
    count(*)::int as observation_count,
    min(o.observed_at) as first_observed_at,
    max(o.observed_at) as last_observed_at
  from public.source_observations o
  where o.market_id = p_market_id
    and o.source_id = p_source_id
    and o.outcome = p_outcome;
$$;

-- ----------------------------------------------------------------------
-- _settle_market(), re-emitted from schema_v30 unchanged except for the
-- new source_scores block after the positions loop. Payout amounts and
-- recipients, the theses/challenges stamping, resolution_snapshots and
-- the forecast_scores block are byte-for-byte untouched.
-- ----------------------------------------------------------------------

create or replace function public._settle_market(p_market_id uuid, p_winning_outcome text)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_order public.orders%rowtype;
  v_pos public.positions%rowtype;
  v_remaining int;
  v_payout bigint;
  v_market public.markets%rowtype;
  v_implied_price int;
  v_fc record;
  v_score record;
  v_obs record;
begin
  update public.markets set status = 'resolved', winning_outcome = p_winning_outcome, resolved_at = now()
    where id = p_market_id
    returning * into v_market;

  update public.theses set
    result = case when outcome = p_winning_outcome then 'called_it' else 'missed_it' end,
    resolved_at = now()
    where market_id = p_market_id and status = 'published' and result is null;

  update public.challenges set
    winner_id = case when challenger_outcome = p_winning_outcome then challenger_id else challenged_id end,
    resolved_at = now()
    where market_id = p_market_id and winner_id is null;

  for v_order in select * from public.orders where market_id = p_market_id and status = 'open' for update loop
    v_remaining := v_order.qty - v_order.filled;
    if v_remaining > 0 then
      if v_order.side = 'buy' then
        update public.users set balance = balance + v_order.price::bigint * v_remaining where id = v_order.user_id;
      else
        update public.positions set reserved = greatest(0, reserved - v_remaining)
          where user_id = v_order.user_id and market_id = v_order.market_id and outcome = v_order.outcome;
      end if;
    end if;
    update public.orders set status = 'cancelled' where id = v_order.id;
  end loop;

  for v_pos in select * from public.positions where market_id = p_market_id and shares > 0 for update loop
    v_implied_price := case when v_pos.outcome = 'YES' then v_market.yes_price else v_market.no_price end;
    insert into public.resolution_snapshots (market_id, user_id, outcome, shares, implied_price, winning_outcome)
      values (p_market_id, v_pos.user_id, v_pos.outcome, v_pos.shares, v_implied_price, p_winning_outcome);

    select * into v_fc from public.score_market_trades(p_market_id, v_pos.user_id, v_pos.outcome);
    if v_fc.trade_count is not null and v_fc.trade_count > 0 then
      select * into v_score from public.score_forecast(
        v_fc.stated_probability, v_fc.consensus_at_forecast, v_pos.outcome = p_winning_outcome
      );
      insert into public.forecast_scores (
        market_id, user_id, outcome, winning_outcome,
        stated_probability, consensus_at_forecast, shares, trade_count,
        first_forecast_at, last_forecast_at,
        brier_component, skill_component, timing_weight, composite
      ) values (
        p_market_id, v_pos.user_id, v_pos.outcome, p_winning_outcome,
        v_fc.stated_probability, v_fc.consensus_at_forecast, v_pos.shares, v_fc.trade_count,
        v_fc.first_forecast_at, v_fc.last_forecast_at,
        v_score.brier_component, v_score.skill_component, v_score.timing_weight, v_score.composite
      )
      on conflict (market_id, user_id, outcome) do update set
        winning_outcome = excluded.winning_outcome,
        stated_probability = excluded.stated_probability,
        consensus_at_forecast = excluded.consensus_at_forecast,
        shares = excluded.shares, trade_count = excluded.trade_count,
        first_forecast_at = excluded.first_forecast_at, last_forecast_at = excluded.last_forecast_at,
        brier_component = excluded.brier_component, skill_component = excluded.skill_component,
        timing_weight = excluded.timing_weight, composite = excluded.composite;
    end if;

    if v_pos.outcome = p_winning_outcome then
      v_payout := v_pos.shares::bigint * 100;
      update public.users set balance = balance + v_payout where id = v_pos.user_id;
    end if;
    update public.positions set shares = 0, reserved = 0
      where user_id = v_pos.user_id and market_id = v_pos.market_id and outcome = v_pos.outcome;
  end loop;

  -- NEW in v34: score every external source that made a call on this
  -- market, through the same score_forecast() the positions loop above
  -- just used. Sources hold no positions and receive no payout -- this
  -- loop only writes a track record.
  for v_obs in
    select distinct source_id, outcome from public.source_observations where market_id = p_market_id
  loop
    select * into v_fc from public.score_market_observations(p_market_id, v_obs.source_id, v_obs.outcome);
    if v_fc.observation_count is not null and v_fc.observation_count > 0 then
      select * into v_score from public.score_forecast(
        v_fc.stated_probability, v_fc.consensus_at_forecast, v_obs.outcome = p_winning_outcome
      );
      insert into public.source_scores (
        source_id, market_id, outcome, winning_outcome,
        stated_probability, consensus_at_forecast, observation_count,
        first_observed_at, last_observed_at,
        brier_component, skill_component, timing_weight, composite
      ) values (
        v_obs.source_id, p_market_id, v_obs.outcome, p_winning_outcome,
        v_fc.stated_probability, v_fc.consensus_at_forecast, v_fc.observation_count,
        v_fc.first_observed_at, v_fc.last_observed_at,
        v_score.brier_component, v_score.skill_component, v_score.timing_weight, v_score.composite
      )
      on conflict (source_id, market_id, outcome) do update set
        winning_outcome = excluded.winning_outcome,
        stated_probability = excluded.stated_probability,
        consensus_at_forecast = excluded.consensus_at_forecast,
        observation_count = excluded.observation_count,
        first_observed_at = excluded.first_observed_at, last_observed_at = excluded.last_observed_at,
        brier_component = excluded.brier_component, skill_component = excluded.skill_component,
        timing_weight = excluded.timing_weight, composite = excluded.composite;
    end if;
  end loop;
end;
$$;

-- ----------------------------------------------------------------------
-- source_standing(): one source's aggregate record. Same shape as
-- standing_for_agent() (v33), gated on the same
-- standing_sandbox_threshold() (v31) -- an external source has to clear
-- the same bar as an agent before its number is treated as meaningful.
-- One threshold, not a second one for sources that could drift.
-- ----------------------------------------------------------------------

create or replace function public.source_standing(p_source_id uuid)
returns table (
  markets_scored bigint, avg_composite numeric, avg_brier numeric, avg_skill numeric,
  threshold int, qualifies boolean,
  period_start timestamptz, period_end timestamptz
)
language sql
stable
security definer
set search_path = public
as $$
  select
    count(ss.id) as markets_scored,
    round(avg(ss.composite), 4) as avg_composite,
    round(avg(ss.brier_component), 4) as avg_brier,
    round(avg(ss.skill_component), 4) as avg_skill,
    public.standing_sandbox_threshold() as threshold,
    count(ss.id) >= public.standing_sandbox_threshold() as qualifies,
    min(ss.first_observed_at) as period_start,
    max(ss.last_observed_at) as period_end
  from public.source_scores ss
  where ss.source_id = p_source_id;
$$;

-- ----------------------------------------------------------------------
-- source_leaderboard(): every source ranked, the way standing_scores()
-- ranks agents. Sandboxed sources are included but flagged rather than
-- hidden -- "we are tracking this source and it hasn't earned a number
-- yet" is more honest than an empty row, and it's what makes a new
-- source's history visibly accrue.
-- ----------------------------------------------------------------------

create or replace function public.source_leaderboard(p_limit int default 50)
returns table (
  id uuid, kind text, slug text, name text, homepage text,
  markets_scored bigint, avg_composite numeric, avg_brier numeric, avg_skill numeric,
  sandboxed boolean
)
language sql
stable
security definer
set search_path = public
as $$
  select
    s.id, s.kind, s.slug, s.name, s.homepage,
    count(ss.id) as markets_scored,
    round(avg(ss.composite), 4) as avg_composite,
    round(avg(ss.brier_component), 4) as avg_brier,
    round(avg(ss.skill_component), 4) as avg_skill,
    count(ss.id) < public.standing_sandbox_threshold() as sandboxed
  from public.signal_sources s
  left join public.source_scores ss on ss.source_id = s.id
  group by s.id, s.kind, s.slug, s.name, s.homepage
  order by (count(ss.id) >= public.standing_sandbox_threshold()) desc,
           avg(ss.composite) desc nulls last,
           s.created_at
  limit p_limit;
$$;
