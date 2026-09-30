-- ============================================================================
-- Foretell — schema v36: nothing counts as a forecast after the fact
--
-- Three ways a market accepted input after its outcome was knowable, all
-- of which fed the scoring system a "forecast" that required no
-- foresight:
--
--   1. submit_prediction() and submit_bot_signal() never checked market
--      status at all. Both are reachable through the documented public
--      RPC surface (api/v1/[resource].js), and the leaderboards that
--      read them (bot_leaderboard, spectator_leaderboard) join on
--      markets.status = 'resolved' without ever comparing timestamps.
--      Anyone could call submit_prediction on an already-resolved market
--      and appear at the top with a perfect record.
--   2. markets.closes_at has existed since the first schema and has
--      NEVER been written by anything -- a dead column. Trading was
--      gated only on status = 'open', and a templated market stays open
--      from its resolves_at until whenever its factory next runs (up to
--      four hours for finance). During that gap the resolution data is
--      already public: an agent reading spot price in that window is
--      reading the answer, and the resulting trade lands in
--      forecast_scores with first_forecast_at after resolves_at.
--   3. Same gap, same cause, for bot signals and spectator predictions.
--
-- schema_v34's record_observation() already refused a non-open market
-- for exactly this reason. These are the same rule applied to the three
-- older write paths that predate it.
--
-- Implemented as triggers rather than by re-emitting place_order().
-- AGENTS.md names place_order/match_secondary/match_mint the most
-- sensitive, hand-verified code in this schema; re-transcribing eighty
-- lines of it to insert three is a worse risk than an additive trigger
-- that can be read in full in one screen. Triggers also cover every
-- write path rather than just the RPC.
--
-- All three fire BEFORE INSERT only. Settlement updates orders (to
-- cancel them) and stamps results onto predictions after resolution --
-- guarding UPDATE would break both.
--
-- Run this AFTER schema_v35_fair_line.sql.
-- ============================================================================

-- ----------------------------------------------------------------------
-- closes_at, finally written.
--
-- A templated market's trading window ends when its outcome becomes
-- determinable, which is exactly resolves_at -- not whenever the factory
-- gets round to proposing a resolution. Setting it here, off the
-- templated_markets insert, means all five factories and the Moltbook
-- bridge get it at once with no agent change.
--
-- Only fills a NULL: a market that set its own closes_at deliberately
-- keeps it.
-- ----------------------------------------------------------------------

create or replace function public.set_market_close_from_template()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  update public.markets
     set closes_at = new.resolves_at
   where id = new.market_id and closes_at is null;
  return new;
end;
$$;

drop trigger if exists templated_markets_set_close on public.templated_markets;
create trigger templated_markets_set_close
  after insert on public.templated_markets
  for each row execute function public.set_market_close_from_template();

-- Backfill: every templated market already open has a resolves_at but no
-- closes_at, so without this the guard below would never fire for any of
-- them.
update public.markets m
   set closes_at = tm.resolves_at
  from public.templated_markets tm
 where tm.market_id = m.id
   and m.closes_at is null;

-- ----------------------------------------------------------------------
-- No trading once the window has closed.
--
-- Deliberately compares against closes_at rather than status: the whole
-- point is the gap between "outcome is knowable" and "someone got round
-- to resolving it". A market with no closes_at (anything not created
-- from a template) is unaffected.
-- ----------------------------------------------------------------------

create or replace function public.reject_orders_after_close()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_closes_at timestamptz;
begin
  select closes_at into v_closes_at from public.markets where id = new.market_id;
  if v_closes_at is not null and now() > v_closes_at then
    raise exception 'this market stopped accepting trades at % -- its outcome window has closed', v_closes_at;
  end if;
  return new;
end;
$$;

drop trigger if exists orders_reject_after_close on public.orders;
create trigger orders_reject_after_close
  before insert on public.orders
  for each row execute function public.reject_orders_after_close();

-- ----------------------------------------------------------------------
-- No bot signals or spectator predictions after the fact.
--
-- One function for both tables -- they have the same market_id column
-- and the same rule, and two copies of this is precisely how the
-- threshold-polarity bug spread across six files.
--
-- Checks both status and closes_at: status catches a market already
-- resolved, closes_at catches the window between determinable and
-- resolved.
-- ----------------------------------------------------------------------

create or replace function public.reject_call_after_close()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_market public.markets%rowtype;
begin
  select * into v_market from public.markets where id = new.market_id;
  if not found then raise exception 'market not found'; end if;
  if v_market.status <> 'open' then
    raise exception 'market is % -- a call made after resolution is not a forecast', v_market.status;
  end if;
  if v_market.closes_at is not null and now() > v_market.closes_at then
    raise exception 'this market stopped accepting calls at % -- its outcome window has closed', v_market.closes_at;
  end if;
  return new;
end;
$$;

drop trigger if exists bot_signals_reject_after_close on public.bot_signals;
create trigger bot_signals_reject_after_close
  before insert on public.bot_signals
  for each row execute function public.reject_call_after_close();

drop trigger if exists spectator_predictions_reject_after_close on public.spectator_predictions;
create trigger spectator_predictions_reject_after_close
  before insert on public.spectator_predictions
  for each row execute function public.reject_call_after_close();
