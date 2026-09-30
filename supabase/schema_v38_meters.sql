-- ============================================================================
-- Foretell — schema v38: meters (Phase 8)
--
-- A meter is a live counter that admits it is a forecast.
--
-- The counters this borrows from -- world population, births today,
-- tonnes of CO2 -- are almost never live measurements. An annual figure
-- from a UN or IEA publication is divided into a per-second rate and
-- animated in the browser. The number has the visual authority of an
-- instrument reading and the epistemic status of an extrapolation, and
-- it never resolves: nobody returns to check whether the counter was
-- right last March.
--
-- Three things are added here, and each is a row in a table rather than
-- a design flourish:
--
--   1. An uncertainty band (baseline_stderr, rate_stderr). A counter
--      quoting world population to the individual person is asserting a
--      precision nobody has. meter_projection() returns a range that
--      widens the further it runs from its baseline.
--   2. Real observations (meter_observations), so the projection can be
--      compared against what actually happened. meter_calibration()
--      is that comparison.
--   3. A rate that is re-fitted from those observations rather than
--      hand-set forever. A fixed editorial rate is a snapshot of what
--      someone believed when they typed it; recalibrate_meter() follows
--      the evidence instead.
--
-- Every meter is also a public.signal_sources row (schema_v34), which is
-- what makes this more than a dashboard: a meter states probabilities on
-- real markets, those markets resolve against real measurements, and the
-- meter earns a Brier score on the identical scoring path as an agent or
-- a de-vigged bookmaker. "UN population projections score 0.08 over 40
-- resolved markets" is a sentence no data site can currently say about
-- itself.
--
-- SEED DATA CONFIDENCE NOTE, in the spirit of agents/lib/moltbook.js's
-- own header: the population figures seeded at the bottom are from
-- general knowledge of UN World Population Prospects, NOT fetched from
-- a live source (no outbound network from the build environment). They
-- are a BOOTSTRAP, deliberately given wide stderrs, and the design
-- assumes they are wrong: the first real observation recorded against
-- each meter re-anchors it, and recalibrate_meter() refits the rate from
-- there. Treat the seeded numbers as provisional until the first live
-- ingestion run.
--
-- Run this AFTER schema_v37_opening_prices.sql.
-- ============================================================================

-- ----------------------------------------------------------------------
-- meters
--
-- rate_per_second rather than an annual figure because that is what a
-- counter ticks on, and converting once at write time beats converting
-- in every reader. agents/lib/meter.js holds the conversion, with the
-- year pinned at 365.25 days.
-- ----------------------------------------------------------------------

create table if not exists public.meters (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique,
  name text not null,
  description text not null default '',
  unit text not null,
  category text,

  -- The last real measurement, and when it was taken.
  baseline_value numeric not null,
  baseline_at timestamptz not null,
  -- How fast it is believed to be moving.
  rate_per_second numeric not null,

  -- The band. Zero is allowed and means "this meter claims no
  -- uncertainty", which should be rare and visible rather than the
  -- silent default it is on every site that does this.
  baseline_stderr numeric not null default 0 check (baseline_stderr >= 0),
  rate_stderr numeric not null default 0 check (rate_stderr >= 0),

  -- Where the baseline came from, in words a reader can check.
  source_name text not null,
  source_url text,
  -- How many digits are worth showing. A population counter animating
  -- its last three digits is theatre; this is where that gets bounded.
  display_precision int not null default 0 check (display_precision between 0 and 6),

  -- The signal_sources row this meter scores through, so a meter's
  -- track record lives on exactly the same axis as an agent's.
  source_id uuid references public.signal_sources(id),

  -- How often a real measurement can actually be obtained, in hours --
  -- and therefore the shortest market this meter can honestly settle.
  --
  -- This is the constraint that stops the whole idea being glib. A
  -- population counter is a wonderful thing to watch and a terrible
  -- thing to trade: UN World Population Prospects publishes ANNUALLY,
  -- so "will population pass 8.25bn by 1 June" has no measurement on 1
  -- June and cannot be settled. Meters whose source is that slow stay
  -- NULL here and generate no markets -- they display, they accrue
  -- calibration when their annual figure lands, and that is all.
  --
  -- A meter earns the right to mint markets by having a source that can
  -- be asked again on demand.
  market_cadence_hours int check (market_cadence_hours is null or market_cadence_hours > 0),

  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists meters_category_idx on public.meters (category);

alter table public.meters enable row level security;
create policy "public read meters" on public.meters for select using (true);
-- No insert/update policy: meters are maintained by the ingestion agent
-- through the SECURITY DEFINER functions below.

-- ----------------------------------------------------------------------
-- meter_observations: the real measurements, when they arrive.
--
-- This table is the difference between a meter and a screensaver. Each
-- row is an actual published figure, and each one can be compared
-- against what the meter was projecting for that moment.
--
-- projected_at_observation is stamped at write time from the meter as it
-- stood BEFORE this observation was folded in -- otherwise recalibration
-- would overwrite the very projection we are trying to grade, and every
-- meter would score perfectly forever.
-- ----------------------------------------------------------------------

create table if not exists public.meter_observations (
  id uuid primary key default gen_random_uuid(),
  meter_id uuid not null references public.meters(id),
  observed_value numeric not null,
  observed_at timestamptz not null,
  -- What the meter said for this moment, frozen before recalibration.
  projected_at_observation numeric,
  projected_sd numeric,
  source_note text,
  evidence jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  unique (meter_id, observed_at)
);
create index if not exists meter_observations_meter_idx on public.meter_observations (meter_id, observed_at desc);

alter table public.meter_observations enable row level security;
create policy "public read meter observations" on public.meter_observations for select using (true);

-- ----------------------------------------------------------------------
-- meter_projection(): the number, and the band around it.
--
-- Mirrors agents/lib/meter.js projectionAt() exactly so a client
-- animating the counter and the database agree. Variance is the baseline
-- error plus the rate error compounded over elapsed time:
--
--   sd(t) = sqrt( baseline_stderr^2 + (rate_stderr * elapsed)^2 )
--
-- Elapsed is squared, so extrapolating backwards is exactly as uncertain
-- as forwards -- which is what makes scoring a past moment meaningful.
-- ----------------------------------------------------------------------

create or replace function public.meter_projection(p_meter_id uuid, p_at timestamptz default now())
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  with m as (select * from public.meters where id = p_meter_id),
  calc as (
    select
      m.*,
      extract(epoch from (p_at - m.baseline_at)) as elapsed,
      m.baseline_value + m.rate_per_second * extract(epoch from (p_at - m.baseline_at)) as value,
      sqrt(
        power(m.baseline_stderr, 2) +
        power(m.rate_stderr * extract(epoch from (p_at - m.baseline_at)), 2)
      ) as sd
    from m
  )
  select jsonb_build_object(
    'meter_id', c.id,
    'slug', c.slug,
    'name', c.name,
    'unit', c.unit,
    'at', p_at,
    'value', round(c.value, 4),
    'sd', round(c.sd, 4),
    'low', round(c.value - 1.96 * c.sd, 4),
    'high', round(c.value + 1.96 * c.sd, 4),
    'elapsed_seconds', round(c.elapsed, 3),
    'rate_per_second', c.rate_per_second,
    'display_precision', c.display_precision,
    'source_name', c.source_name,
    'source_url', c.source_url,
    -- Stated plainly on every read, because the entire point is that
    -- this is not a measurement.
    'is_projection', true,
    'baseline_value', c.baseline_value,
    'baseline_at', c.baseline_at
  )
  from calc c;
$$;

-- ----------------------------------------------------------------------
-- record_meter_observation(): a real figure arrives.
--
-- Freezes what the meter was projecting for that moment BEFORE touching
-- the meter, then re-anchors the baseline to the new measurement. The
-- rate is deliberately NOT refitted here -- that is recalibrate_meter()'s
-- job, and it needs several observations to be worth doing. Re-anchoring
-- on every observation while refitting only occasionally is the right
-- split: the level should track the newest truth immediately, the trend
-- should not lurch on one data point.
-- ----------------------------------------------------------------------

create or replace function public.record_meter_observation(
  p_slug text, p_value numeric, p_observed_at timestamptz default now(),
  p_source_note text default null, p_evidence jsonb default '{}'::jsonb
)
returns public.meter_observations
language plpgsql
security definer
set search_path = public
as $$
declare
  v_meter public.meters%rowtype;
  v_proj jsonb;
  v_obs public.meter_observations%rowtype;
begin
  select * into v_meter from public.meters where slug = p_slug;
  if not found then raise exception 'no meter with slug "%"', p_slug; end if;
  if p_value is null then raise exception 'an observation needs a value'; end if;

  -- Grade first, update second.
  v_proj := public.meter_projection(v_meter.id, p_observed_at);

  insert into public.meter_observations (
    meter_id, observed_value, observed_at,
    projected_at_observation, projected_sd, source_note, evidence
  ) values (
    v_meter.id, p_value, p_observed_at,
    (v_proj->>'value')::numeric, (v_proj->>'sd')::numeric,
    p_source_note, coalesce(p_evidence, '{}'::jsonb)
  )
  on conflict (meter_id, observed_at) do update set
    observed_value = excluded.observed_value,
    source_note = excluded.source_note,
    evidence = excluded.evidence
  returning * into v_obs;

  -- Re-anchor the level, but only ever forwards: an old figure arriving
  -- late is useful history and must not drag the counter backwards.
  if p_observed_at >= v_meter.baseline_at then
    update public.meters
       set baseline_value = p_value,
           baseline_at = p_observed_at,
           updated_at = now()
     where id = v_meter.id;
  end if;

  return v_obs;
end;
$$;

-- ----------------------------------------------------------------------
-- recalibrate_meter(): refit the rate from what actually happened.
--
-- Ordinary least squares on (time, value) over the meter's observations.
-- This is the substantive difference from a hand-set counter: an
-- editorial rate is a snapshot of what someone believed when they typed
-- it and drifts silently out of date, while this converges on whatever
-- the measurements say.
--
-- Needs at least p_min_observations (default 3) spanning real time.
-- Three is the floor because two points fit exactly and leave no
-- residual to estimate the rate's own error from -- and a rate without
-- an error bar cannot honestly widen the band.
-- ----------------------------------------------------------------------

create or replace function public.recalibrate_meter(p_meter_id uuid, p_min_observations int default 3)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_n int;
  v_mean_t numeric; v_mean_v numeric;
  v_sxx numeric; v_sxy numeric;
  v_rate numeric; v_sse numeric; v_rate_stderr numeric;
  v_latest record;
  v_old_rate numeric;
begin
  select count(*) into v_n from public.meter_observations where meter_id = p_meter_id;
  if v_n < p_min_observations then
    return jsonb_build_object('recalibrated', false,
      'reason', format('needs %s observations, has %s', p_min_observations, v_n));
  end if;

  select avg(extract(epoch from observed_at)), avg(observed_value)
    into v_mean_t, v_mean_v
    from public.meter_observations where meter_id = p_meter_id;

  select
    sum(power(extract(epoch from observed_at) - v_mean_t, 2)),
    sum((extract(epoch from observed_at) - v_mean_t) * (observed_value - v_mean_v))
    into v_sxx, v_sxy
    from public.meter_observations where meter_id = p_meter_id;

  if v_sxx is null or v_sxx = 0 then
    return jsonb_build_object('recalibrated', false, 'reason', 'all observations share one instant');
  end if;

  v_rate := v_sxy / v_sxx;

  select sum(power(observed_value - (v_mean_v + v_rate * (extract(epoch from observed_at) - v_mean_t)), 2))
    into v_sse
    from public.meter_observations where meter_id = p_meter_id;

  -- Residual standard error of the slope. With n = 2 this is undefined,
  -- which is why the minimum is 3.
  v_rate_stderr := sqrt(v_sse / greatest(v_n - 2, 1)) / sqrt(v_sxx);

  select observed_value, observed_at into v_latest
    from public.meter_observations
   where meter_id = p_meter_id
   order by observed_at desc limit 1;

  select rate_per_second into v_old_rate from public.meters where id = p_meter_id;

  update public.meters
     set rate_per_second = v_rate,
         rate_stderr = v_rate_stderr,
         baseline_value = v_latest.observed_value,
         baseline_at = v_latest.observed_at,
         updated_at = now()
   where id = p_meter_id;

  return jsonb_build_object(
    'recalibrated', true,
    'observations', v_n,
    'old_rate_per_second', v_old_rate,
    'new_rate_per_second', v_rate,
    'new_rate_per_year', v_rate * 31557600,
    'rate_stderr', v_rate_stderr,
    'anchored_to', v_latest.observed_at
  );
end;
$$;

-- ----------------------------------------------------------------------
-- meter_calibration(): has this meter been any good?
--
-- The question the sites this borrows from have never had to answer.
-- Mean error is signed on purpose: a meter that is consistently high is
-- a different failure from one that is merely noisy, and averaging away
-- the sign hides the first. within_band_rate is the overconfidence
-- check -- a meter whose actuals land inside its own 95% band only half
-- the time is not slightly off, it is claiming a precision it does not
-- have.
-- ----------------------------------------------------------------------

create or replace function public.meter_calibration(p_meter_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  with scored as (
    select
      o.observed_value, o.projected_at_observation as projected, o.projected_sd as sd,
      (o.projected_at_observation - o.observed_value) as error
    from public.meter_observations o
    where o.meter_id = p_meter_id
      and o.projected_at_observation is not null
  )
  select jsonb_build_object(
    'meter_id', p_meter_id,
    'graded_observations', (select count(*) from scored),
    'mean_error', (select round(avg(error), 4) from scored),
    'mean_absolute_error', (select round(avg(abs(error)), 4) from scored),
    'mean_absolute_percent_error', (
      select round(avg(abs(error) / nullif(abs(observed_value), 0)) * 100, 4) from scored
    ),
    'within_band_rate', (
      select round(
        avg(case when sd > 0 and abs(error) <= 1.96 * sd then 1.0 else 0.0 end), 4)
      from scored where sd is not null and sd > 0
    ),
    'note', 'mean_error keeps its sign so systematic bias stays visible; '
         || 'within_band_rate well under 0.95 means the meter is overconfident, not merely inaccurate'
  );
$$;

-- ----------------------------------------------------------------------
-- meters_overview(): everything the board needs in one round trip.
-- ----------------------------------------------------------------------

create or replace function public.meters_overview()
returns table (
  id uuid, slug text, name text, description text, unit text, category text,
  display_precision int, source_name text, source_url text,
  market_cadence_hours int,
  baseline_value numeric, baseline_at timestamptz,
  rate_per_second numeric, baseline_stderr numeric, rate_stderr numeric,
  observations bigint, calibration jsonb
)
language sql
stable
security definer
set search_path = public
as $$
  select
    m.id, m.slug, m.name, m.description, m.unit, m.category,
    m.display_precision, m.source_name, m.source_url,
    m.market_cadence_hours,
    m.baseline_value, m.baseline_at,
    m.rate_per_second, m.baseline_stderr, m.rate_stderr,
    (select count(*) from public.meter_observations o where o.meter_id = m.id),
    public.meter_calibration(m.id)
  from public.meters m
  order by m.category nulls last, m.name;
$$;

-- ----------------------------------------------------------------------
-- Seed: population.
--
-- PROVISIONAL. See the confidence note at the top of this file -- these
-- are from general knowledge of UN World Population Prospects, not a
-- live fetch, and the stderrs are deliberately generous to say so. The
-- first real observation re-anchors each meter; recalibrate_meter()
-- refits the rate once three have accumulated.
--
-- The three are internally consistent on purpose: births minus deaths
-- (4.18 - 1.96 = 2.22/sec) is the net growth rate, so anyone checking
-- the arithmetic finds it holds rather than finding three unrelated
-- numbers that happen to sit on the same page.
-- ----------------------------------------------------------------------

insert into public.meters (
  slug, name, description, unit, category,
  baseline_value, baseline_at, rate_per_second,
  baseline_stderr, rate_stderr, source_name, source_url, display_precision,
  market_cadence_hours
) values
(
  'world-population',
  'World population',
  'Everyone alive. Projected from the last published estimate at the current net growth rate -- '
    || 'births minus deaths. This is an extrapolation, not a headcount: the band below is the honest width of it.',
  'people', 'population',
  8200000000, '2026-01-01T00:00:00Z', 2.2182,
  20000000, 0.19, 'UN World Population Prospects',
  'https://population.un.org/wpp/', 0,
  null   -- annual source: displays and accrues calibration, mints no markets
),
(
  'births-this-year',
  'Births this year',
  'Live births worldwide since 1 January, projected at the current crude birth rate.',
  'births', 'population',
  0, '2026-01-01T00:00:00Z', 4.1829,
  0, 0.32, 'UN World Population Prospects',
  'https://population.un.org/wpp/', 0,
  null
),
(
  'deaths-this-year',
  'Deaths this year',
  'Deaths worldwide since 1 January, projected at the current crude death rate.',
  'deaths', 'population',
  0, '2026-01-01T00:00:00Z', 1.9647,
  0, 0.19, 'UN World Population Prospects',
  'https://population.un.org/wpp/', 0,
  null
),
-- The counterexample, and the one that proves the pipeline: a meter
-- whose source answers on demand.
--
-- Deliberately built on the CoinGecko endpoint this project already
-- calls in production (agents/lib/coingecko.js), rather than a new API
-- guessed at from documentation. Its baseline is nominal and its rate is
-- zero -- a price has no trend worth asserting -- so the band is
-- entirely rate_stderr, which recalibrate_meter() will fit from real
-- observations. Until then the seeded stderr is a placeholder and the
-- first ingestion run replaces it.
(
  'bitcoin-price',
  'Bitcoin price',
  'Spot BTC in USD. Unlike the population meters above, this one can be asked again at any moment -- '
    || 'which is what lets it settle markets rather than only display a number.',
  'USD', 'markets',
  76000, '2026-01-01T00:00:00Z', 0,
  0, 0.03, 'CoinGecko',
  'https://www.coingecko.com/', 2,
  1   -- resolvable on demand; the shortest honest market is an hour
)
on conflict (slug) do nothing;
