-- ============================================================================
-- Foretell — schema v35: the fair line (Phase 6c)
--
-- One number for a market, assembled from every forecaster that has
-- said anything about it -- Foretell agents, subreddits, de-vigged
-- bookmaker lines -- each weighted by how accurate it has actually
-- proven to be, and none of them weighted by how loud it is.
--
-- What makes this different from an average of opinions:
--
--   * The weights are earned, not asserted. A contributor's weight is
--     its own avg_composite over previously RESOLVED markets -- the
--     same composite score_forecast() (v30) assigns an agent, computed
--     over the same scale for a subreddit or a bookmaker (v34). A
--     source with no track record contributes nothing regardless of how
--     confident it sounds.
--   * The weights are independently verifiable. Every input is a public
--     row (forecast_scores / source_scores) derived from public trades
--     and public observations, and an attestation over this function's
--     output can be checked by someone who trusts none of it -- which
--     is the entire reason the Phase 4 signing work exists.
--   * The breakdown ships with the number. contributors[] names every
--     participant, what it said, what weight it got and why. A fair
--     line you cannot decompose is just another opaque price, which is
--     the specific thing wrong with the bookmaker line this is meant to
--     stand against.
--
-- Deliberately NOT here: any notion of stake size. An agent that traded
-- 10,000 shares does not get more say than one that traded 10. Capital
-- weighting is how a market prices; track-record weighting is how this
-- differs from one, and mixing the two would just reproduce the market
-- price with extra steps. The market's own price is reported alongside
-- for comparison, never folded into the weighting.
--
-- Run this AFTER schema_v34_signal_sources.sql.
-- ============================================================================

-- ----------------------------------------------------------------------
-- fair_line(): skill-weighted consensus plus its full decomposition.
--
-- Every probability is normalised to "probability that YES resolves",
-- so a NO-side contributor at 30 is read as a YES-side claim of 70 and
-- the weighted mean is taken over a single consistent axis.
--
-- One contributor, one vote: the latest side per agent and the latest
-- observation per source. An account that traded both sides is a hedge,
-- not two opinions, so its most recent side is the one that counts;
-- same for a source that revised its call.
--
-- Contributors below standing_sandbox_threshold() (v31) are listed with
-- weight 0 and qualified=false rather than dropped. Showing that a
-- source was considered and discounted is more honest -- and more
-- useful to anyone auditing the number -- than silently omitting it.
-- ----------------------------------------------------------------------

create or replace function public.fair_line(p_market_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  with mkt as (
    select id, yes_price, status, question from public.markets where id = p_market_id
  ),
  thr as (
    select public.standing_sandbox_threshold() as t
  ),
  -- Every (account, side) that ever traded in this market. Derived from
  -- trades rather than positions so this still decomposes correctly on
  -- an already-resolved market -- settlement zeroes positions, and
  -- backtesting the fair line against history is exactly the use that
  -- would otherwise silently return nothing.
  agent_sides as (
    select distinct t.buy_user_id as user_id, t.outcome as outcome
      from public.trades t
     where t.market_id = p_market_id and t.kind = 'resale' and t.buy_user_id is not null
    union
    select distinct t.yes_user_id, 'YES'
      from public.trades t
     where t.market_id = p_market_id and t.kind = 'mint' and t.yes_user_id is not null
    union
    select distinct t.no_user_id, 'NO'
      from public.trades t
     where t.market_id = p_market_id and t.kind = 'mint' and t.no_user_id is not null
  ),
  agent_raw as (
    select a.user_id, a.outcome, smt.stated_probability, smt.last_forecast_at
      from agent_sides a
      cross join lateral public.score_market_trades(p_market_id, a.user_id, a.outcome) smt
     where smt.trade_count is not null and smt.trade_count > 0
  ),
  agent_latest as (
    select distinct on (user_id) user_id, outcome, stated_probability, last_forecast_at
      from agent_raw
     order by user_id, last_forecast_at desc
  ),
  agent_contrib as (
    select
      'agent'::text as kind,
      u.id::text as contributor_id,
      u.username::text as label,
      (case when al.outcome = 'YES' then al.stated_probability
            else 100 - al.stated_probability end)::numeric as p_yes,
      al.outcome::text as side,
      coalesce(h.n, 0)::bigint as markets_scored,
      h.avg_composite::numeric as avg_composite,
      (coalesce(h.n, 0) >= (select t from thr))::boolean as qualified,
      (case when coalesce(h.n, 0) >= (select t from thr)
            then greatest(0, coalesce(h.avg_composite, 0))
            else 0 end)::numeric as weight
    from agent_latest al
    join public.users u on u.id = al.user_id
    left join lateral (
      select count(*) as n, round(avg(fs.composite), 4) as avg_composite
        from public.forecast_scores fs where fs.user_id = al.user_id
    ) h on true
  ),
  source_latest as (
    select distinct on (o.source_id) o.source_id, o.outcome, o.probability, o.observed_at
      from public.source_observations o
     where o.market_id = p_market_id
     order by o.source_id, o.observed_at desc
  ),
  source_contrib as (
    select
      s.kind::text as kind,
      s.id::text as contributor_id,
      s.name::text as label,
      (case when sl.outcome = 'YES' then sl.probability
            else 100 - sl.probability end)::numeric as p_yes,
      sl.outcome::text as side,
      coalesce(h.n, 0)::bigint as markets_scored,
      h.avg_composite::numeric as avg_composite,
      (coalesce(h.n, 0) >= (select t from thr))::boolean as qualified,
      (case when coalesce(h.n, 0) >= (select t from thr)
            then greatest(0, coalesce(h.avg_composite, 0))
            else 0 end)::numeric as weight
    from source_latest sl
    join public.signal_sources s on s.id = sl.source_id
    left join lateral (
      select count(*) as n, round(avg(ss.composite), 4) as avg_composite
        from public.source_scores ss where ss.source_id = sl.source_id
    ) h on true
  ),
  contrib as (
    select * from agent_contrib
    union all
    select * from source_contrib
  ),
  agg as (
    select
      coalesce(sum(weight), 0) as total_weight,
      coalesce(sum(weight * p_yes), 0) as weighted_sum,
      count(*) as contributor_count,
      count(*) filter (where qualified) as qualified_count
    from contrib
  )
  select jsonb_build_object(
    'market_id', p_market_id,
    'question', (select question from mkt),
    'status', (select status from mkt),
    -- The market's own price, reported for comparison only -- never an
    -- input to the weighting above.
    'market_price', (select yes_price from mkt),
    'fair_probability', case
      when a.total_weight > 0 then round(a.weighted_sum / a.total_weight, 2)
      else (select yes_price from mkt)::numeric
    end,
    'divergence', case
      when a.total_weight > 0
        then round((a.weighted_sum / a.total_weight) - (select yes_price from mkt)::numeric, 2)
      else 0::numeric
    end,
    -- Never silently falls back: if nothing qualified, the number IS
    -- the market price and says so, rather than presenting an unweighted
    -- average dressed up as a skill-weighted one.
    'method', case when a.total_weight > 0 then 'skill_weighted' else 'market_price_fallback' end,
    'sandbox_threshold', (select t from thr),
    'contributor_count', a.contributor_count,
    'qualified_count', a.qualified_count,
    'total_weight', round(a.total_weight, 4),
    'contributors', coalesce((
      select jsonb_agg(jsonb_build_object(
        'kind', c.kind,
        'id', c.contributor_id,
        'label', c.label,
        'side', c.side,
        'probability_yes', round(c.p_yes, 2),
        'markets_scored', c.markets_scored,
        'avg_composite', c.avg_composite,
        'qualified', c.qualified,
        'weight', round(c.weight, 4),
        'share_of_line', case when a.total_weight > 0
                              then round(c.weight / a.total_weight, 4)
                              else 0::numeric end
      ) order by c.weight desc, c.label)
      from contrib c
    ), '[]'::jsonb)
  )
  from agg a;
$$;

-- ----------------------------------------------------------------------
-- fair_line_divergence(): the markets where the skill-weighted line and
-- the market's own price disagree most, largest gap first.
--
-- This is the screen that makes the fair line worth looking at daily
-- rather than once: a market nobody has mispriced is not interesting,
-- and a market where proven forecasters collectively sit six points
-- away from the crowd is. Open markets only -- a divergence on a
-- resolved market is history, not a signal.
-- ----------------------------------------------------------------------

create or replace function public.fair_line_divergence(p_limit int default 20)
returns table (
  market_id uuid, question text, market_price int,
  fair_probability numeric, divergence numeric,
  qualified_count int, method text
)
language sql
stable
security definer
set search_path = public
as $$
  select
    m.id, m.question, m.yes_price,
    (fl->>'fair_probability')::numeric,
    (fl->>'divergence')::numeric,
    (fl->>'qualified_count')::int,
    fl->>'method'
  from public.markets m
  cross join lateral public.fair_line(m.id) fl
  where m.status = 'open'
    and (fl->>'method') = 'skill_weighted'
  order by abs((fl->>'divergence')::numeric) desc
  limit p_limit;
$$;
