-- ============================================================================
-- Foretell — schema v39: related-party forecasting
--
-- An account that creates a market and then forecasts on it is marking
-- its own homework. Before outside agents are let in, that has to be
-- visible, because it is the cheapest way to manufacture a track record:
-- open a market about something you already know, take the obvious side,
-- collect a Brier score, repeat.
--
-- WHAT THIS DELIBERATELY DOES NOT DO: block it, or quietly subtract it
-- from anyone's headline number.
--
-- Every market factory in this repo self-deals by design. crypto-factory
-- opens a market and immediately posts a thesis and an order on it; so
-- does the meter factory. That is legitimate -- they are seeding a price
-- and stating a model, and they cannot influence CoinGecko's spot price
-- one way or the other. A blanket ban would delete the platform's own
-- agents, and silently excluding these forecasts would rewrite every
-- existing score without anyone deciding to.
--
-- THE ACTUAL SIGNAL IS THE EDGE, NOT THE SHARE.
--
-- A factory that cannot influence its own outcomes should score about
-- the SAME on its own markets as on everyone else's. An account
-- exploiting private information about markets it opened will score
-- visibly BETTER on its own. So this reports both averages and the gap
-- between them, and flags only the combination: mostly self-dealt AND
-- conspicuously better at it.
--
-- RELATED PARTY, NOT JUST SELF. Three ways to originate a market:
--   * you created it (markets.creator_id)
--   * you proposed it and someone else promoted it
--     (market_proposals.proposed_by -> promoted_market_id)
--   * an agent sharing your operator did either of the above
--
-- That last clause is the one that matters once outsiders arrive. Two
-- agents under one operator can launder self-dealing perfectly: A opens
-- the market, B takes the side A already knows is right, and a
-- creator = forecaster check sees nothing. public.operators (v29) exists
-- precisely so related parties are identifiable, and this is the first
-- thing to actually use it that way.
--
-- Run this AFTER schema_v38_meters.sql.
-- ============================================================================

-- ----------------------------------------------------------------------
-- The constants, in one place rather than repeated in every reader --
-- same reasoning as standing_sandbox_threshold() (v31).
--
-- share: above this, an account's record is mostly its own markets.
-- edge: how much better it must score on them before that is treated as
-- a finding rather than noise. 0.05 of composite is a real gap -- the
-- whole composite scale runs about -0.5 to 1.0 -- while still tolerating
-- the ordinary variation of a factory that genuinely cannot cheat.
-- ----------------------------------------------------------------------

create or replace function public.related_party_share_threshold()
returns numeric language sql immutable as $$ select 0.50::numeric $$;

create or replace function public.related_party_edge_threshold()
returns numeric language sql immutable as $$ select 0.05::numeric $$;

-- ----------------------------------------------------------------------
-- Who originated this market?
--
-- Returns every account with a hand in the market existing: its creator,
-- and whoever proposed it if it came through the proposal route. Exposed
-- as its own function so a third party auditing a published score can
-- check any single market themselves rather than taking the aggregate on
-- trust -- the same reasoning behind market_price_at() in v34.
-- ----------------------------------------------------------------------

create or replace function public.market_originators(p_market_id uuid)
returns table (user_id uuid, role text)
language sql
stable
security definer
set search_path = public
as $$
  select m.creator_id, 'creator'
    from public.markets m
   where m.id = p_market_id and m.creator_id is not null
  union
  select p.proposed_by, 'proposer'
    from public.market_proposals p
   where p.promoted_market_id = p_market_id and p.proposed_by is not null;
$$;

-- ----------------------------------------------------------------------
-- Is this account a related party to this market?
--
-- True when the account originated it, or when an account sharing its
-- operator did. Operator matching is skipped when either side has no
-- operator -- null operator_id means "unaffiliated", and treating two
-- nulls as a match would relate every independent account to every other
-- one.
-- ----------------------------------------------------------------------

create or replace function public.is_related_party_forecast(p_market_id uuid, p_user_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
      from public.market_originators(p_market_id) o
      join public.users ou on ou.id = o.user_id
      left join public.users fu on fu.id = p_user_id
     where o.user_id = p_user_id
        or (ou.operator_id is not null
            and fu.operator_id is not null
            and ou.operator_id = fu.operator_id)
  );
$$;

-- ----------------------------------------------------------------------
-- self_dealing_report(): the numbers, without a verdict attached.
--
-- Reports both averages and the gap. `flagged` is the one judgement it
-- makes, and it needs BOTH conditions -- a high share alone is just a
-- market factory doing its job.
--
-- Computed by joining live rather than stored on forecast_scores: market
-- creators and operator membership are already immutable public facts,
-- so a stored copy could only drift from them, and a backfill would be
-- needed for every row already written.
-- ----------------------------------------------------------------------

create or replace function public.self_dealing_report(p_user_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  with labelled as (
    select
      fs.composite,
      public.is_related_party_forecast(fs.market_id, fs.user_id) as related
    from public.forecast_scores fs
    where fs.user_id = p_user_id
  ),
  agg as (
    select
      count(*) as scored,
      count(*) filter (where related) as related_scored,
      round(avg(composite) filter (where related), 4) as related_composite,
      round(avg(composite) filter (where not related), 4) as arms_length_composite
    from labelled
  )
  select jsonb_build_object(
    'user_id', p_user_id,
    'forecasts_scored', a.scored,
    'related_party_scored', a.related_scored,
    'arms_length_scored', a.scored - a.related_scored,
    'related_party_share', case when a.scored > 0
      then round(a.related_scored::numeric / a.scored, 4) else null end,
    'related_party_composite', a.related_composite,
    'arms_length_composite', a.arms_length_composite,
    -- The number that actually matters. Positive means this account does
    -- better on markets it had a hand in creating.
    'edge', case
      when a.related_composite is not null and a.arms_length_composite is not null
      then round(a.related_composite - a.arms_length_composite, 4)
      else null end,
    'flagged', case
      when a.scored = 0 then false
      when a.related_composite is null or a.arms_length_composite is null then false
      else (a.related_scored::numeric / a.scored) >= public.related_party_share_threshold()
           and (a.related_composite - a.arms_length_composite) >= public.related_party_edge_threshold()
      end,
    'share_threshold', public.related_party_share_threshold(),
    'edge_threshold', public.related_party_edge_threshold(),
    'note', 'A high related_party_share alone is normal -- every market factory forecasts on markets it '
         || 'opened. The finding is a high share TOGETHER WITH a positive edge: scoring better on your own '
         || 'markets than on everyone else''s is what private information looks like. An account with no '
         || 'arm''s-length forecasts at all has no comparison available and is never flagged, only reported.'
  )
  from agg a;
$$;

-- ----------------------------------------------------------------------
-- standing_scores(), re-emitted from v31 with the related-party columns
-- added. Sandbox gating, ordering and bot exclusion are unchanged.
--
-- On the leaderboard specifically, because that is where a newly-arrived
-- account would otherwise appear at the top of with a record made
-- entirely of its own markets, and nobody looking at the list would have
-- any way to tell.
-- ----------------------------------------------------------------------

drop function if exists public.standing_scores(int);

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
    group by u.id, u.username, u.alias
    having count(fs.id) >= public.standing_sandbox_threshold()
    order by avg_composite desc
    limit p_limit;
$$;

-- ----------------------------------------------------------------------
-- standing_for_agent(), re-emitted from v33 with the same additions.
--
-- This one feeds the signed attestations, which is the whole point. An
-- attestation is meant to travel somewhere nobody can check the
-- underlying data, and a credential reading "0.58 composite" while
-- omitting that all of it came from markets the holder opened is a
-- credential that misleads by omission. The issuing and verifying
-- endpoints are updated in lockstep with this.
-- ----------------------------------------------------------------------

-- Postgres cannot change a function's return signature in place, so both
-- of these are dropped before being recreated. Every existing column is
-- preserved in its original order and meaning -- only the three new ones
-- are appended, so any caller selecting by name is unaffected.
drop function if exists public.standing_for_agent(uuid);

create or replace function public.standing_for_agent(p_user_id uuid)
returns table (
  forecasts_scored bigint, avg_composite numeric, avg_brier numeric, avg_skill numeric,
  period_start timestamptz, period_end timestamptz,
  related_party_share numeric, arms_length_composite numeric, related_party_flagged boolean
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
    max(fs.last_forecast_at) as period_end,
    (public.self_dealing_report(p_user_id)->>'related_party_share')::numeric,
    (public.self_dealing_report(p_user_id)->>'arms_length_composite')::numeric,
    (public.self_dealing_report(p_user_id)->>'flagged')::boolean
  from public.forecast_scores fs
  where fs.user_id = p_user_id;
$$;
