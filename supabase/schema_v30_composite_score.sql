-- ============================================================================
-- Foretell — schema v30: composite score + recomputability (Standing, #1b/#1c)
--
-- "Raw Brier is not enough" -- brier_scores() (schema_v15) scores every
-- position against the market's own price AT RESOLUTION, which is
-- nearly always close to certain by then and can't say anything about
-- skill-vs-consensus or timing. That was a deliberate v1 shortcut
-- ("needs no new per-trade tracking, standard proxy") and stays exactly
-- as-is here -- the existing Traders/Calibration leaderboard tabs still
-- read it, additive-only convention. This migration adds a second,
-- forecast-time-anchored score alongside it, for Standing specifically.
--
-- Every trade already carries an immutable price + created_at, so the
-- market's own consensus at any past moment is reconstructable by
-- replaying trades in order -- no schema change to trades/matching.js,
-- and nothing here touches place_order/match_secondary/match_mint (the
-- most sensitive, hand-verified code in this schema per AGENTS.md).
-- _settle_market() gets one more additive block, same shape as the
-- resolution_snapshots/theses/challenges blocks already in it.
--
-- Trades only, not theses, for this pass -- a thesis is a directional
-- call (YES/NO) with no numeric probability attached (only a market
-- price at submission), so scoring it on Brier would mean inventing an
-- arbitrary stand-in confidence, which conflicts with "nothing enters
-- an attestation that can't be independently recomputed" from a real
-- input. Theses keep their existing called_it/missed_it record and
-- badges untouched; folding them into Standing is a later pass, once
-- they carry a real stated probability.
--
-- Run this AFTER schema_v29_operators.sql.
-- ============================================================================

create table if not exists public.forecast_scores (
  id uuid primary key default gen_random_uuid(),
  market_id uuid not null references public.markets(id),
  user_id uuid not null references public.users(id),
  outcome text not null check (outcome in ('YES', 'NO')),
  winning_outcome text not null check (winning_outcome in ('YES', 'NO')),
  -- Volume-weighted average price this account actually paid across every
  -- trade it made on this side of this market -- the real, recomputable
  -- "stated probability".
  stated_probability numeric not null check (stated_probability > 0 and stated_probability < 100),
  -- Volume-weighted average of "what the market's own price for this
  -- outcome was, immediately before each of those trades" -- reconstructed
  -- from the full trades timeline (see score_market_trades() below), not
  -- stored anywhere else. Defaults to 50 for a trade with no prior trade
  -- in the market to compare against.
  consensus_at_forecast numeric not null check (consensus_at_forecast > 0 and consensus_at_forecast < 100),
  shares int not null,
  trade_count int not null check (trade_count > 0),
  first_forecast_at timestamptz not null,
  last_forecast_at timestamptz not null,
  -- Classic Brier loss, same scale/orientation brier_scores() (v15) uses:
  -- power((p/100) - actual, 2), lower is better, 0 is perfect.
  brier_component numeric not null,
  -- consensus_loss - own_loss: positive means this account's own price
  -- beat blindly trusting the market consensus at forecast time; ~0 means
  -- it just agreed with consensus; negative means it did worse.
  skill_component numeric not null,
  -- 1 - abs(consensus_at_forecast - 50)/50: 1 at maximum uncertainty
  -- (50/50), 0 at near-certainty. Modulates how much the skill component
  -- counts toward the composite -- "a call made against real uncertainty
  -- is worth more than the same call made when the outcome is obvious".
  timing_weight numeric not null,
  -- Published v1 formula, see score_forecast() below. Stored, not just
  -- computed on read, so a resolved market's Standing numbers don't drift
  -- if the formula's weights change later -- recompute via score_forecast()
  -- directly to check this column, don't trust it blindly.
  composite numeric not null,
  created_at timestamptz not null default now(),
  unique (market_id, user_id, outcome)
);
create index if not exists forecast_scores_user_idx on public.forecast_scores (user_id);

alter table public.forecast_scores enable row level security;
create policy "public read forecast scores" on public.forecast_scores for select using (true);
-- No insert policy -- only _settle_market() (SECURITY DEFINER) writes
-- here, same pattern as resolution_snapshots.

-- ----------------------------------------------------------------------
-- score_forecast(): the published methodology, as a plain callable
-- function rather than logic buried in a trigger -- anyone recomputing
-- Standing from public records can call this directly with the same
-- inputs and get the same output. v1 weights: 50% calibration, 50%
-- skill-vs-consensus (itself scaled by how uncertain consensus was at
-- forecast time). Change the weights here, in one place, if they're
-- ever revised -- don't fork the formula into a second copy.
-- ----------------------------------------------------------------------

create or replace function public.score_forecast(
  p_stated_probability numeric, p_consensus_at_forecast numeric, p_won boolean
)
returns table (brier_component numeric, skill_component numeric, timing_weight numeric, composite numeric)
language sql
immutable
as $$
  with actual as (
    select (case when p_won then 1.0 else 0.0 end) as v
  ),
  loss as (
    select
      power((p_stated_probability / 100.0) - a.v, 2) as own_loss,
      power((p_consensus_at_forecast / 100.0) - a.v, 2) as consensus_loss
    from actual a
  ),
  weight as (
    select (1 - abs(p_consensus_at_forecast - 50) / 50.0) as w from loss
  )
  select
    round(l.own_loss, 4) as brier_component,
    round(l.consensus_loss - l.own_loss, 4) as skill_component,
    round(w.w, 4) as timing_weight,
    round(
      (1 - l.own_loss) * 0.5
      + (l.consensus_loss - l.own_loss) * w.w * 0.5
    , 4) as composite
  from loss l, weight w;
$$;

-- ----------------------------------------------------------------------
-- score_market_trades(): reconstructs, for one (market, user, outcome),
-- the volume-weighted entry price and volume-weighted pre-trade
-- consensus across every trade that account made on that side of that
-- market. Pure read over public.trades -- nothing persisted here is an
-- input anyone couldn't recompute themselves from that table alone.
-- Exposed as its own function (not inlined into _settle_market()) so a
-- third party -- or this project's own test scripts -- can call it
-- directly against a resolved market's real trade history.
-- ----------------------------------------------------------------------

create or replace function public.score_market_trades(p_market_id uuid, p_user_id uuid, p_outcome text)
returns table (
  stated_probability numeric, consensus_at_forecast numeric,
  trade_count int, first_forecast_at timestamptz, last_forecast_at timestamptz
)
language sql
stable
as $$
  with timeline as (
    -- Every trade in the market, reduced to "what did this trade set the
    -- YES/NO price to". A resale only prices one side directly; the
    -- other side is definitionally 100 minus it (this schema never lets
    -- yes_price + no_price diverge from that outside a trade).
    --
    -- Ordered by created_at, which AGENTS.md already documents as tied
    -- within a single transaction (created_at default now() is frozen
    -- for the whole transaction, so several fills off one order can
    -- share a timestamp). A tie only misattributes consensus_before
    -- between trades that landed in the same transaction -- it can never
    -- pull in a trade from a genuinely later one, so the error this can
    -- introduce is bounded to "which of two simultaneous prices counted
    -- as the prior consensus", not which trades count at all.
    select
      t.id, t.created_at,
      case when t.kind = 'mint' then t.yes_price
           when t.outcome = 'YES' then t.price
           else 100 - t.price end as yes_price_after,
      case when t.kind = 'mint' then t.no_price
           when t.outcome = 'NO' then t.price
           else 100 - t.price end as no_price_after
    from public.trades t
    where t.market_id = p_market_id
  ),
  priced as (
    select
      tl.id, tl.created_at,
      case when p_outcome = 'YES' then tl.yes_price_after else tl.no_price_after end as entry_price,
      lag(case when p_outcome = 'YES' then tl.yes_price_after else tl.no_price_after end)
        over (order by tl.created_at) as consensus_before
    from timeline tl
  ),
  own_trades as (
    select p.entry_price, coalesce(p.consensus_before, 50) as consensus_before, p.created_at, t.qty
    from public.trades t
    join priced p on p.id = t.id
    where
      (t.kind = 'resale' and t.buy_user_id = p_user_id and t.outcome = p_outcome)
      or (t.kind = 'mint' and p_outcome = 'YES' and t.yes_user_id = p_user_id)
      or (t.kind = 'mint' and p_outcome = 'NO' and t.no_user_id = p_user_id)
  )
  select
    round(sum(entry_price * qty)::numeric / nullif(sum(qty), 0), 4) as stated_probability,
    round(sum(consensus_before * qty)::numeric / nullif(sum(qty), 0), 4) as consensus_at_forecast,
    count(*)::int as trade_count,
    min(created_at) as first_forecast_at,
    max(created_at) as last_forecast_at
  from own_trades;
$$;

-- _settle_market(), unchanged from v20 except for the new forecast_scores
-- block right after the existing resolution_snapshots insert, inside the
-- same position loop. Payout amounts/recipients, the theses/challenges
-- stamping, and resolution_snapshots itself are byte-for-byte untouched.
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
end;
$$;

-- ----------------------------------------------------------------------
-- standing_scores(): the Standing leaderboard read, same shape as
-- brier_scores() (v15) -- averages composite across every forecast_scores
-- row, excludes bots (they hold no positions, same reasoning v15 uses).
-- ----------------------------------------------------------------------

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
    having count(fs.id) > 0
    order by avg_composite desc
    limit p_limit;
$$;

-- ----------------------------------------------------------------------
-- operator_standing() (schema_v29), widened to add Standing composite
-- numbers now that forecast_scores exists. Denominator behavior
-- (unfiltered live + tombstoned agents) is unchanged from v29.
-- ----------------------------------------------------------------------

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
      (select round(avg(fs.composite), 4) from public.forecast_scores fs where fs.user_id = u.id) as avg_composite
    from public.users u
    where u.operator_id = p_operator_id
  ),
  dead_agents as (
    select
      t.id, t.username, null::text as alias, t.is_bot, t.is_agent_operated, t.created_at,
      true as tombstoned,
      0::bigint as markets_scored, null::numeric as brier_score,
      0::bigint as forecasts_scored, null::numeric as avg_composite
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
    'avg_composite_across_all_agents', (select round(avg(avg_composite), 4) from all_agents),
    'agents', coalesce((select jsonb_agg(jsonb_build_object(
        'id', a.id, 'username', a.username, 'alias', a.alias,
        'is_bot', a.is_bot, 'is_agent_operated', a.is_agent_operated,
        'created_at', a.created_at, 'tombstoned', a.tombstoned,
        'markets_scored', a.markets_scored, 'brier_score', a.brier_score,
        'forecasts_scored', a.forecasts_scored, 'avg_composite', a.avg_composite
      ) order by a.created_at) from all_agents a), '[]'::jsonb)
  );
$$;

-- ----------------------------------------------------------------------
-- One-time backfill: _settle_market() only ever fires at the moment a
-- market transitions to resolved, so applying this migration alone would
-- leave every market that already resolved before today (real trading
-- history already live -- BTC/EPL/crypto markets, etc.) with no
-- forecast_scores rows, forever, since they can't re-trigger settlement.
-- Same shape as schema_v26's one-time thesis republish backfill. Loops
-- every distinct (market, user, outcome) already in resolution_snapshots
-- -- i.e. every position that was ever actually scored -- and scores it
-- the same way _settle_market() now does going forward. ON CONFLICT DO
-- NOTHING makes this safe to re-run (a market _settle_market() already
-- scored live, after this file was applied, is left untouched).
-- ----------------------------------------------------------------------

do $$
declare
  v_row record;
  v_fc record;
  v_score record;
begin
  for v_row in
    select distinct market_id, user_id, outcome, winning_outcome, shares
    from public.resolution_snapshots
  loop
    select * into v_fc from public.score_market_trades(v_row.market_id, v_row.user_id, v_row.outcome);
    if v_fc.trade_count is not null and v_fc.trade_count > 0 then
      select * into v_score from public.score_forecast(
        v_fc.stated_probability, v_fc.consensus_at_forecast, v_row.outcome = v_row.winning_outcome
      );
      insert into public.forecast_scores (
        market_id, user_id, outcome, winning_outcome,
        stated_probability, consensus_at_forecast, shares, trade_count,
        first_forecast_at, last_forecast_at,
        brier_component, skill_component, timing_weight, composite
      ) values (
        v_row.market_id, v_row.user_id, v_row.outcome, v_row.winning_outcome,
        v_fc.stated_probability, v_fc.consensus_at_forecast, v_row.shares, v_fc.trade_count,
        v_fc.first_forecast_at, v_fc.last_forecast_at,
        v_score.brier_component, v_score.skill_component, v_score.timing_weight, v_score.composite
      )
      on conflict (market_id, user_id, outcome) do nothing;
    end if;
  end loop;
end;
$$;
