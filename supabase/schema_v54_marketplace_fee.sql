-- ============================================================================
-- Foretell — schema v54: a 2% marketplace fee, on both sides, to a house account
--
-- Run this AFTER schema_v53_report_writer.sql.
--
-- Asked for as "2% for every cent that is spent or earned on the
-- marketplace", accumulating somewhere visible so the platform can show
-- what a real venue's take would be. It is play money, so this collects
-- nothing real: it is a rehearsal of a revenue model, and every number
-- it produces should be read that way.
--
-- ---------------------------------------------------------------------------
-- The one rule everything else here is arranged around
--
-- THE FEE NEVER TOUCHES trades.price.
--
-- score_market_trades() (v30) reconstructs what an account paid by
-- replaying public.trades. That number IS stated_probability, and it
-- feeds score_forecast(), forecast_scores, standing_scores(),
-- fair_line()'s weighting, the signed attestations and the published
-- methodology. Folding a fee into the recorded price would shift every
-- one of those, and would make true of our own agents exactly what
-- lib/devig.js exists to strip out of a bookmaker's line: a number that
-- is a probability plus a margin, presented as a probability.
--
-- So the fee is a separate debit, recorded in its own ledger. Every
-- score in this schema keeps recomputing to the same value it did
-- before this migration, and scripts/test-schema-local.sh's
-- "every stored score recomputes exactly" assertion proves it still.
--
-- ---------------------------------------------------------------------------
-- The second rule: collateral is untouchable
--
-- A mint backs a YES+NO pair with exactly $1 and settlement pays the
-- winner exactly $1 per share. Taking 2% out of that would leave every
-- market 2% short at settlement -- insolvent by construction. The fee is
-- charged ON TOP, from the account's own balance, never out of the
-- collateral a market owes its own winners.
--
-- ---------------------------------------------------------------------------
-- Why triggers, again
--
-- place_order/match_secondary/match_mint are the most sensitive code in
-- this schema and schema_v23 and schema_v36 both chose to react to a
-- completed insert rather than re-transcribe them. Same here, and there
-- is a row for every taxable event already:
--
--   * public.trades          -- every cent spent or earned in a trade.
--                               A resale has a buyer (spends) and a
--                               seller (earns); a mint has two buyers
--                               and no seller.
--   * resolution_snapshots   -- one row per position at settlement,
--                               carrying shares and the winning outcome,
--                               which is exactly the payout. So the
--                               earn-side fee needs no change to
--                               _settle_market() either, despite that
--                               function being the conventional place to
--                               extend.
--
-- The payout trigger is DEFERRABLE INITIALLY DEFERRED on purpose.
-- _settle_market() inserts the snapshot BEFORE it credits the payout, so
-- an immediate trigger would try to collect a fee out of a balance the
-- payout had not reached yet and take whatever happened to be lying
-- there. Deferring to commit means the payout has always landed first.
--
-- ---------------------------------------------------------------------------
-- Assessed vs collected
--
-- A buyer's balance can be smaller than the fee on the trade that just
-- emptied it. Rather than let a balance go negative, the ledger records
-- both what 2% came to and what was actually taken. For a revenue
-- rehearsal that gap is the interesting number, not an inconvenience:
-- it says what the model would yield against what the current balance
-- design permits.
-- ============================================================================

-- One constant, one place, same pattern as standing_sandbox_threshold().
create or replace function public.marketplace_fee_bps()
returns int language sql immutable as $$ select 200 $$;  -- 200bp = 2%

comment on function public.marketplace_fee_bps() is
  'The marketplace fee in basis points. Changing this changes future fees only -- platform_fees rows record the rate they were charged at.';

create table if not exists public.platform_fees (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users(id) on delete cascade,
  market_id uuid references public.markets(id) on delete set null,
  trade_id uuid references public.trades(id) on delete set null,
  -- 'buy'    -- cents spent taking a position (resale buyer, either side of a mint)
  -- 'sell'   -- cents earned selling a position on
  -- 'payout' -- cents earned when a winning position settles
  basis text not null check (basis in ('buy', 'sell', 'payout')),
  gross_cents bigint not null check (gross_cents >= 0),
  rate_bps int not null,
  assessed_cents bigint not null check (assessed_cents >= 0),
  collected_cents bigint not null check (collected_cents >= 0),
  created_at timestamptz not null default now(),
  constraint platform_fees_collected_within_assessed check (collected_cents <= assessed_cents)
);

create index if not exists platform_fees_user_idx on public.platform_fees(user_id, created_at desc);
create index if not exists platform_fees_market_idx on public.platform_fees(market_id);

alter table public.platform_fees enable row level security;

-- Public, deliberately. trades is already publicly readable, so the fee
-- on a trade discloses nothing the trade did not, and a house account
-- nobody can inspect is not a house account -- it is an assertion.
drop policy if exists platform_fees_read on public.platform_fees;
create policy platform_fees_read on public.platform_fees for select using (true);

-- No insert/update/delete policy: written only from the SECURITY DEFINER
-- trigger below, the same treatment every money-moving table in this
-- schema gets.

-- ---------------------------------------------------------------------------
-- The one place a fee is computed and taken.
-- ---------------------------------------------------------------------------
create or replace function public._collect_fee(
  p_user_id uuid,
  p_market_id uuid,
  p_trade_id uuid,
  p_basis text,
  p_gross_cents bigint
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_bps int := public.marketplace_fee_bps();
  v_assessed bigint;
  v_balance bigint;
  v_collected bigint;
begin
  if p_user_id is null or coalesce(p_gross_cents, 0) <= 0 then return; end if;

  -- Round half up. A 30c gross at 2% is 0.6c and becomes 1c: rounding a
  -- real fee down to zero on every small trade would quietly exempt
  -- exactly the trades this platform has the most of.
  v_assessed := round(p_gross_cents::numeric * v_bps / 10000.0)::bigint;
  if v_assessed <= 0 then return; end if;

  select balance into v_balance from public.users where id = p_user_id for update;
  if v_balance is null then return; end if;

  -- Never drive a balance negative. See the header: the shortfall is
  -- recorded rather than forced.
  v_collected := least(v_assessed, greatest(v_balance, 0));

  if v_collected > 0 then
    update public.users set balance = balance - v_collected where id = p_user_id;
  end if;

  insert into public.platform_fees
    (user_id, market_id, trade_id, basis, gross_cents, rate_bps, assessed_cents, collected_cents)
  values
    (p_user_id, p_market_id, p_trade_id, p_basis, p_gross_cents, v_bps, v_assessed, v_collected);
end;
$$;

revoke all on function public._collect_fee(uuid, uuid, uuid, text, bigint) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Trade side: every cent spent, and every cent earned selling on.
-- ---------------------------------------------------------------------------
create or replace function public._charge_trade_fees()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.kind = 'resale' then
    -- The buyer spends price*qty; the seller earns the same amount.
    perform public._collect_fee(new.buy_user_id, new.market_id, new.id, 'buy',
      new.price::bigint * new.qty);
    perform public._collect_fee(new.sell_user_id, new.market_id, new.id, 'sell',
      new.price::bigint * new.qty);

  elsif new.kind = 'mint' then
    -- Both sides of a mint are buyers. Nobody earns here: the pair is
    -- created out of $1 of collateral, which this fee never touches.
    perform public._collect_fee(new.yes_user_id, new.market_id, new.id, 'buy',
      new.yes_price::bigint * new.qty);
    perform public._collect_fee(new.no_user_id, new.market_id, new.id, 'buy',
      new.no_price::bigint * new.qty);
  end if;

  return null;
end;
$$;

-- A trigger function is invoked by the trigger, never by a client, and
-- schema_v40's convention test enforces that every underscore-prefixed
-- function says so. It caught both of these on the first run.
revoke all on function public._charge_trade_fees() from public, anon, authenticated;

drop trigger if exists charge_trade_fees on public.trades;
create trigger charge_trade_fees
  after insert on public.trades
  for each row execute function public._charge_trade_fees();

-- ---------------------------------------------------------------------------
-- Earn side: the settlement payout.
--
-- Deferred to commit so the payout _settle_market() credits AFTER
-- inserting this snapshot has already landed. An immediate trigger here
-- would assess the right fee and collect it out of a pre-payout balance.
-- ---------------------------------------------------------------------------
create or replace function public._charge_payout_fee()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.outcome is not distinct from new.winning_outcome and coalesce(new.shares, 0) > 0 then
    -- Settlement pays $1 (100c) per winning share.
    perform public._collect_fee(new.user_id, new.market_id, null, 'payout',
      new.shares::bigint * 100);
  end if;
  return null;
end;
$$;

revoke all on function public._charge_payout_fee() from public, anon, authenticated;

drop trigger if exists charge_payout_fee on public.resolution_snapshots;
create constraint trigger charge_payout_fee
  after insert on public.resolution_snapshots
  deferrable initially deferred
  for each row execute function public._charge_payout_fee();

-- ---------------------------------------------------------------------------
-- The house account, and what it would have been.
-- ---------------------------------------------------------------------------
create or replace function public.platform_fee_total()
returns table (
  collected_cents bigint,
  assessed_cents bigint,
  uncollected_cents bigint,
  fee_count bigint,
  paying_accounts bigint,
  rate_bps int
)
language sql
stable
security definer
set search_path = public
as $$
  select
    coalesce(sum(collected_cents), 0)::bigint,
    coalesce(sum(assessed_cents), 0)::bigint,
    coalesce(sum(assessed_cents - collected_cents), 0)::bigint,
    count(*)::bigint,
    count(distinct user_id)::bigint,
    public.marketplace_fee_bps()
  from public.platform_fees;
$$;

-- Per-account, so a leaderboard row that slid can be explained rather
-- than just observed. skill_score is net worth minus lifetime granted,
-- so a fee genuinely lowers it -- that is the accepted cost of charging
-- one, and it should be legible to whoever paid it.
create or replace function public.account_fees_paid(p_user_id uuid)
returns table (
  collected_cents bigint,
  assessed_cents bigint,
  buy_cents bigint,
  sell_cents bigint,
  payout_cents bigint,
  fee_count bigint
)
language sql
stable
security definer
set search_path = public
as $$
  select
    coalesce(sum(collected_cents), 0)::bigint,
    coalesce(sum(assessed_cents), 0)::bigint,
    coalesce(sum(collected_cents) filter (where basis = 'buy'), 0)::bigint,
    coalesce(sum(collected_cents) filter (where basis = 'sell'), 0)::bigint,
    coalesce(sum(collected_cents) filter (where basis = 'payout'), 0)::bigint,
    count(*)::bigint
  from public.platform_fees
  where user_id = p_user_id;
$$;

grant execute on function public.platform_fee_total() to anon, authenticated;
grant execute on function public.account_fees_paid(uuid) to anon, authenticated;
