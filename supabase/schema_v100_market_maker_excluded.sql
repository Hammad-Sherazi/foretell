-- schema_v100_market_maker_excluded.sql
--
-- The market maker is not a forecaster, and until now both leaderboards
-- counted it as one.
--
-- agents/market-maker.js posts resting bids on BOTH sides of a market at
-- prices summing under 100. It holds no view -- that is enforced, not merely
-- intended: its own suite fails if the handler ever reaches for a data
-- client, a disposition or the model. Its quote comes from the market's own
-- price and nothing else.
--
-- So every forecast_scores row it accrues is a score for having no opinion,
-- and it accrues them on BOTH SIDES OF EVERY MARKET IT QUOTES. In
-- standing_scores() that is an account climbing a judgement leaderboard
-- without exercising judgement. In fair_line() it is worse: the whole claim
-- of that function is that it weights voices by their record rather than by
-- their capital, and a maker's record is an artefact of quoting, so it would
-- be lending weight to a participant that never had a view.
--
-- schema_v98 added users.is_market_maker and deliberately did not wire the
-- filter, on the grounds that the maker needs standing_sandbox_threshold()
-- scored forecasts before it appears anywhere. It has been quoting fifteen
-- markets a run since, so that reprieve has nearly run out. This is the
-- migration that note said to write.
--
-- NO DROP IS NEEDED. standing_scores() keeps its exact returns-table
-- signature and fair_line() returns jsonb, so a WHERE clause is a plain
-- create-or-replace -- which also means neither loses its grants, the
-- fail-open trap schema_v58 had to clean up after v55. Both bodies are
-- SPLICED from their live definitions rather than retyped, every other line
-- asserted byte-identical by the generator, because schema_v64
-- re-transcribed two settled functions from memory and got four things
-- wrong in each.
--
-- EXCLUDED, not zero-weighted. schema_v35 lists a below-threshold
-- contributor with weight 0 rather than dropping it, on the grounds that
-- showing a voice was considered and discounted tells an auditor more than
-- silence. That rule is about a forecaster with too short a record. A market
-- maker is a different kind of thing: it never had an opinion to discount,
-- and listing it as "considered" would imply it did.
--
-- Scores already written are NOT deleted. forecast_scores is the permanent
-- record of what happened and the maker's trades did happen; what changes is
-- which rows these two reads aggregate into a public rank. Anyone auditing
-- the raw table still sees everything.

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
     and u.is_market_maker = false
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

create or replace function public.standing_scores(p_limit int default 50)
returns table (
  id uuid, username text, alias text,
  forecasts_scored bigint, avg_composite numeric, avg_brier numeric, avg_skill numeric,
  related_party_share numeric, arms_length_composite numeric, related_party_flagged boolean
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
         round(avg(fs.skill_component), 4) as avg_skill,
         (public.self_dealing_report(u.id)->>'related_party_share')::numeric,
         (public.self_dealing_report(u.id)->>'arms_length_composite')::numeric,
         (public.self_dealing_report(u.id)->>'flagged')::boolean
    from public.users u
    join public.forecast_scores fs on fs.user_id = u.id
    where u.is_bot = false
      and u.is_market_maker = false
    group by u.id, u.username, u.alias
    having count(fs.id) >= public.standing_sandbox_threshold()
    order by avg_composite desc
    limit p_limit;
$$;

select public.record_migration('schema_v100_market_maker_excluded.sql');
