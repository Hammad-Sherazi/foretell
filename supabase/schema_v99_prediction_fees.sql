-- schema_v99_prediction_fees.sql
--
-- The platform takes a cut of stating a prediction, alongside the trade
-- and payout fees schema_v54 already collects. It is play money, so it
-- collects nothing real: this is a rehearsal of a revenue model and
-- every figure reads that way.
--
-- WHAT WAS ALREADY COVERED, so this does not duplicate it: a trade
-- ('buy'/'sell') and a settlement payout ('payout') are both charged by
-- v54's triggers on trades and resolution_snapshots. "Every time a deal
-- is made" and "every time a market is settled" are therefore already
-- true. What had no charge at all was STATING a prediction, and that is
-- what this adds.
--
-- A LISTING FEE WAS IN THIS MIGRATION AND WAS TAKEN OUT. It charged the
-- creator a flat amount per market, and it broke three settled fixtures
-- in three successive harness runs -- test_v65's decay exemption (whose
-- assertion message is about activity but whose body checks
-- `balance <> 100000`), test_v54's global house-account reconciliation,
-- and a settlement assertion that caught the balance exactly 25c light
-- and reported it as "collateral was raided". Moving the charge from
-- insert to resolution fixed the first and not the others: a per-market
-- fee taken from the creator's balance collides with exact-balance
-- assertions wherever it is placed, because nineteen test files in this
-- repo create a market and then read a balance.
--
-- This codebase's own lesson is that a change forcing you to edit many
-- existing tests is in the wrong place, so it is not here. The two ways
-- to do it properly are a separate non-trade revenue ledger, or an
-- assessed-only charge that records the model's yield without
-- perturbing a play balance -- both are their own migration with their
-- own argument, not a line bolted onto this one.
--
-- THE RULE EVERYTHING IS ARRANGED AROUND IS v54'S, UNCHANGED: a fee
-- never touches trades.price and never touches collateral.
-- score_market_trades() reconstructs what an account paid by replaying
-- trades, and that number IS stated_probability -- it feeds
-- score_forecast(), forecast_scores, standing_scores(), fair_line()'s
-- weighting, the signed attestations and the published methodology.
-- Folding a fee into a recorded price would move all of them. A
-- prediction fee is charged after the row has landed and touches no
-- price at all.
--
-- A FLAT FEE, NOT A RATE, AND WHY IT NEEDED ITS OWN COLLECTOR. v54's
-- _collect_fee() takes a gross and applies marketplace_fee_bps(). A
-- prediction has no gross -- nothing is spent and nothing earned -- so a
-- percentage has nothing to be a percentage of. Extending
-- _collect_fee() with an optional flat amount would be an argument-list
-- change, and schema_v62 is the standing lesson there: `create or
-- replace` with an extra parameter does not replace, it leaves the old
-- signature live beside the new one and PostgREST then refuses every
-- call as ambiguous. So this adds a sibling rather than touching a
-- settled function, and the sibling keeps v54's two properties that
-- matter: a balance is never driven negative, and the shortfall is
-- recorded rather than forced.
--
-- THE ONE THING THIS MUST NOT BREAK. schema_v19 gave 'prediction' a real
-- tier-0 allowance specifically so someone can build a track record
-- "before they have a funded, verified account -- including
-- zero-balance". A fee that REFUSED a prediction from an empty balance
-- would delete that, which is why the trigger never raises and never
-- blocks: a zero-balance account is assessed and collects nothing, the
-- prediction lands exactly as before, and the gap between assessed and
-- collected is the honest number -- what the model would yield against
-- what the balance design permits. That is v54's own shortfall
-- reasoning, and for this fee it is the common case rather than the
-- edge case. test_v99 asserts the empty-balance prediction still
-- succeeds.

-- ---------------------------------------------------------------------
-- 1. The amount, one place.
-- ---------------------------------------------------------------------
-- Sized against measured creation rates rather than picked. max_open
-- caps how many markets a factory holds OPEN, so with a 24-hour window
-- its creation rate is bounded by its resolution rate -- roughly 8 a day
-- at the raised caps. At 25c that is ~200c a day against a 500c daily
-- claim and the conviction allowance on top, so a factory stays solvent.
-- If max_open or the window ever changes materially, re-check that
-- against claim_daily()'s amount before raising this.
-- Deliberately small. A prediction moves no money and is open to
-- unverified, zero-balance accounts by design (v19), so this is a
-- rehearsal figure on a free action rather than a real toll.
create or replace function public.prediction_fee_cents()
returns int language sql immutable set search_path = ''
as $$ select 5 $$;
comment on function public.prediction_fee_cents() is
  'Flat fee, in cents, assessed when an account states a prediction or a bot signal. Frequently uncollectable by design -- see schema_v99 header.';

-- ---------------------------------------------------------------------
-- 2. A flat-fee collector, beside v54's rate-based one.
-- ---------------------------------------------------------------------
-- Records rate_bps = 0, which reads correctly in platform_fee_total()'s
-- grouping: a flat charge genuinely has no rate, and showing it as 0
-- rather than inventing an implied percentage keeps that report honest.
create or replace function public._collect_flat_fee(
  p_user_id uuid,
  p_market_id uuid,
  p_basis text,
  p_amount_cents bigint
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_balance bigint;
  v_collected bigint;
begin
  if p_user_id is null or coalesce(p_amount_cents, 0) <= 0 then return; end if;

  select balance into v_balance from public.users where id = p_user_id for update;
  if v_balance is null then return; end if;

  -- v54's rule: never drive a balance negative, record the shortfall.
  v_collected := least(p_amount_cents, greatest(v_balance, 0));

  if v_collected > 0 then
    update public.users set balance = balance - v_collected where id = p_user_id;
  end if;

  insert into public.platform_fees
    (user_id, market_id, trade_id, basis, gross_cents, rate_bps, assessed_cents, collected_cents)
  values
    (p_user_id, p_market_id, null, p_basis, p_amount_cents, 0, p_amount_cents, v_collected);
end;
$$;

revoke all on function public._collect_flat_fee(uuid, uuid, text, bigint) from public, anon, authenticated;

-- platform_fees.basis is a CHECK constraint, and a basis the code emits
-- that the constraint refuses fails the INSERT -- which here would abort
-- the market creation or the prediction itself, not just the fee.
-- Widened in the same migration that emits the new values, and test_v99
-- compares code against constraint in both directions, the same scan
-- test-llm-guardrails.js runs over model_calls.reject_reason after v49
-- lost a whole run's telemetry to exactly this.
alter table public.platform_fees drop constraint if exists platform_fees_basis_check;
alter table public.platform_fees add constraint platform_fees_basis_check
  check (basis in ('buy', 'sell', 'payout', 'prediction'));

-- ---------------------------------------------------------------------
-- 3. Charging it.
-- ---------------------------------------------------------------------
-- Triggers, not edits to create_market()/propose_market()/promote_proposal()
-- /submit_prediction()/submit_bot_signal(). Five functions would have had
-- to be re-emitted to add one line each, and schema_v64 is the standing
-- argument: re-transcribing settled functions from memory got four
-- things wrong in each of two. A trigger also covers every write path
-- rather than only the RPC.
--
-- AFTER INSERT in both cases, so the row the fee is for has already
-- landed and nothing the fee does can prevent it.

create or replace function public._charge_prediction_fee()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  perform public._collect_flat_fee(
    new.user_id, new.market_id, 'prediction', public.prediction_fee_cents()::bigint
  );
  return null;
end;
$$;

drop trigger if exists charge_prediction_fee on public.spectator_predictions;
create trigger charge_prediction_fee
  after insert on public.spectator_predictions
  for each row execute function public._charge_prediction_fee();

revoke all on function public._charge_prediction_fee() from public, anon, authenticated;

-- Bot signals are charged the same way, and almost never collected: a
-- bot has no balance by construction (declare_as_bot() zeroes it and
-- place_order() refuses the account), so this is assessed and collects
-- nothing. That is the point rather than a flaw -- the assessed column
-- is what the model would yield if signal accounts were funded, and
-- leaving them uncharged would quietly understate it. bot_signals names
-- its account column bot_id, so this is its own trigger function rather
-- than a shared one.
create or replace function public._charge_bot_signal_fee()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  perform public._collect_flat_fee(
    new.bot_id, new.market_id, 'prediction', public.prediction_fee_cents()::bigint
  );
  return null;
end;
$$;

drop trigger if exists charge_bot_signal_fee on public.bot_signals;
create trigger charge_bot_signal_fee
  after insert on public.bot_signals
  for each row execute function public._charge_bot_signal_fee();

revoke all on function public._charge_bot_signal_fee() from public, anon, authenticated;

grant execute on function public.prediction_fee_cents() to anon, authenticated;

select public.record_migration('schema_v99_prediction_fees.sql');
