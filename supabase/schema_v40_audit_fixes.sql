-- ============================================================================
-- Foretell — schema v40: the 13 September audit fixes
--
-- Closes F1-F6 and F9 from docs/audit-2026-09-13.md. Two of them are
-- critical and both were confirmed by execution, not by reading.
--
-- Run this AFTER schema_v39_self_dealing.sql.
-- ============================================================================


-- ---------------------------------------------------------------- F1 ------
-- Anyone could resolve any market to any outcome and collect the payout.
--
-- _settle_market is SECURITY DEFINER, lives in the public schema, and has
-- no auth check of any kind -- no auth.uid(), no is_admin, not even a
-- precondition that the market is still open. PostgREST exposes every
-- public function as an RPC, and Postgres grants EXECUTE to PUBLIC by
-- default unless something revokes it. Nothing in the preceding 39
-- migrations contains the word "revoke".
--
-- Confirmed: a non-admin holding NO shares called it and was credited
-- 1,000 cents while every other holder was zeroed.
--
-- The fix is a grant change rather than an added guard, because these
-- functions are genuinely internal: their legitimate callers are other
-- SECURITY DEFINER functions, which run as the owner and are therefore
-- unaffected by revoking from everyone else.

-- Driven off the catalog rather than written out by hand: several of
-- these are overloaded or have default arguments, so spelling the
-- signatures by hand gets one wrong and the migration fails halfway
-- through (it did, on finalize_resolution). This also catches any future
-- overload of the same name.
do $$
declare
  r record;
  -- Internal: the only legitimate callers are other SECURITY DEFINER
  -- functions, which run as owner and are unaffected by this.
  internal text[] := array['_settle_market','match_secondary','match_mint','recalibrate_meter'];
  -- Cron: called by api/cron/maintenance.js with the service role key.
  cron text[] := array['finalize_resolution','scan_for_automation','prune_rate_events',
                       'snapshot_accounts','recompute_badges','crown_season_champion',
                       'seasons_due_for_crowning'];
begin
  for r in
    select p.oid::regprocedure as sig, p.proname
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public' and p.proname = any(internal || cron)
  loop
    -- PUBLIC is the implicit default grant; anon/authenticated are
    -- granted explicitly by Supabase's own setup, so both must go.
    execute format('revoke all on function %s from public, anon, authenticated', r.sig);
    if r.proname = any(cron) then
      execute format('grant execute on function %s to service_role', r.sig);
    end if;
  end loop;
end $$;

-- CORRECTION, added after this migration had already been applied.
--
-- This line was committed with a claim that it stops a future migration
-- reintroducing the problem above, by suppressing the EXECUTE-to-PUBLIC
-- that Postgres gives every new function. IT DOES NOT.
--
-- Verified twice on a clean cluster: after running it, pg_default_acl is
-- EMPTY, and a function created immediately afterwards is still
-- executable by anon. Postgres's built-in grant of EXECUTE to PUBLIC is
-- not an ACL entry, so revoking a *default privilege* has nothing to
-- subtract from. The statement parses, succeeds, and registers nothing.
--
-- Kept rather than deleted: it is a harmless no-op that has already run
-- against production, and removing it would make a fresh replay differ
-- from what actually happened. The real guard is in
-- scripts/schema-test/test_v40_audit_fixes.sql, which now asserts that no
-- underscore-prefixed function is client-executable -- a test that runs,
-- rather than a statement that merely looked like it did something.
alter default privileges in schema public revoke execute on functions from public;


-- ---------------------------------------------------------------- F2 ------
-- cancel_order raced the matcher and created money and shares.
--
-- place_order serialises on the market row (`select ... from markets
-- where id = ... for update`). cancel_order locked only the ORDER row, so
-- the two could interleave: the matcher read the resting order without a
-- lock, blocked on the position row cancel_order held, then resumed and
-- updated the order with no `status = 'open'` predicate -- overwriting the
-- cancellation and filling an order that no longer existed.
--
-- Confirmed in both directions. Sell side: the seller ended at
-- shares = 0, reserved = -10, was paid for the fill, and could then sell
-- ten more shares it did not own because (0 - (-10)) >= 10. Buy side: the
-- buyer got both the cancellation refund and the shares. Three balances
-- ended 500 cents lighter than they started with surplus shares
-- outstanding.
--
-- The fix is one line of lock ordering: take the market lock FIRST, the
-- same lock and the same order place_order and _settle_market already
-- take, so the two can no longer interleave. Acquiring market-then-order
-- everywhere also means there is no lock-ordering cycle to deadlock on.

create or replace function public.cancel_order(p_order_id uuid)
returns public.orders
language plpgsql
security definer
set search_path = public
as $$
declare
  v_order public.orders%rowtype;
  v_remaining int;
begin
  -- Market first. This is the whole fix: it serialises this function
  -- against place_order, which holds the same lock for the duration of
  -- its matching loop.
  perform 1 from public.markets
    where id = (select market_id from public.orders where id = p_order_id)
    for update;

  select * into v_order from public.orders where id = p_order_id for update;
  if not found then raise exception 'order not found'; end if;
  if v_order.user_id <> auth.uid() then raise exception 'not your order'; end if;
  if v_order.status <> 'open' then raise exception 'order is not open'; end if;

  v_remaining := v_order.qty - v_order.filled;
  if v_remaining > 0 then
    if v_order.side = 'buy' then
      update public.users set balance = balance + v_order.price::bigint * v_remaining where id = v_order.user_id;
    else
      update public.positions set reserved = greatest(0, reserved - v_remaining)
        where user_id = v_order.user_id and market_id = v_order.market_id and outcome = v_order.outcome;
    end if;
  end if;

  update public.orders set status = 'cancelled' where id = p_order_id returning * into v_order;
  return v_order;
end;
$$;

-- Belt and braces on the matcher: lock the resting orders as they are
-- read. With the market lock above this is already unreachable, but a
-- future caller that forgets the market lock would otherwise silently
-- reintroduce the same bug. Locking the row makes the status we read
-- authoritative for the rest of the loop body, so the work below it can
-- never apply to an order somebody else just cancelled.
create or replace function public.match_secondary(p_market_id uuid, p_outcome text)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_buy public.orders%rowtype;
  v_sell public.orders%rowtype;
  v_maker public.orders%rowtype;
  v_price int;
  v_qty int;
  v_buyer_locked bigint;
  v_buyer_owes bigint;
begin
  loop
    select * into v_buy from public.orders
      where market_id = p_market_id and outcome = p_outcome and side = 'buy' and status = 'open'
      order by price desc, created_at asc limit 1
      for update;
    select * into v_sell from public.orders
      where market_id = p_market_id and outcome = p_outcome and side = 'sell' and status = 'open'
      order by price asc, created_at asc limit 1
      for update;
    exit when v_buy.id is null or v_sell.id is null or v_buy.price < v_sell.price;

    if v_buy.created_at <= v_sell.created_at then v_maker := v_buy; else v_maker := v_sell; end if;
    v_price := v_maker.price;
    v_qty := least(v_buy.qty - v_buy.filled, v_sell.qty - v_sell.filled);

    v_buyer_locked := v_buy.price::bigint * v_qty;
    v_buyer_owes := v_price::bigint * v_qty;
    if v_buyer_locked > v_buyer_owes then
      update public.users set balance = balance + (v_buyer_locked - v_buyer_owes) where id = v_buy.user_id;
    end if;
    update public.users set balance = balance + v_buyer_owes where id = v_sell.user_id;

    insert into public.positions (user_id, market_id, outcome, shares, reserved)
      values (v_buy.user_id, p_market_id, p_outcome, v_qty, 0)
      on conflict (user_id, market_id, outcome) do update set shares = public.positions.shares + v_qty;

    update public.positions set shares = shares - v_qty, reserved = reserved - v_qty
      where user_id = v_sell.user_id and market_id = p_market_id and outcome = p_outcome;

    update public.orders set filled = filled + v_qty,
      status = case when filled + v_qty >= qty then 'filled' else 'open' end
      where id = v_buy.id;
    update public.orders set filled = filled + v_qty,
      status = case when filled + v_qty >= qty then 'filled' else 'open' end
      where id = v_sell.id;

    insert into public.trades (market_id, kind, outcome, price, qty, buy_user_id, sell_user_id)
      values (p_market_id, 'resale', p_outcome, v_price, v_qty, v_buy.user_id, v_sell.user_id);

    update public.markets set
      yes_price = case when p_outcome = 'YES' then v_price else 100 - v_price end,
      no_price = case when p_outcome = 'NO' then v_price else 100 - v_price end,
      updated_at = now()
      where id = p_market_id;
  end loop;
end;
$$;



-- ---------------------------------------------------------------- F3 ------
-- A self-mint put one account top of the Standing board for free.
--
-- Both legs of a mint are buys, so buying YES at 99 and NO at 1 on the
-- same market costs 100 cents, pays back 100 cents, and produces TWO
-- forecast_scores rows for one account -- one "correct" call at 99 and one
-- "correct" fade at 1. Repeat five times and you qualify.
--
-- Confirmed: balance unchanged at 97,800; qualification went 1|5|f to
-- 7|5|t; first on standing_scores; self_dealing_report said flagged:
-- false, because v39 asks who CREATED the market, not who was on the
-- other side of the trade.
--
-- A trade with the same account on both sides carries no information
-- about the world, so it should not be scored at all.

create or replace function public.score_market_trades(p_market_id uuid, p_user_id uuid, p_outcome text)
returns table (
  stated_probability numeric, consensus_at_forecast numeric,
  trade_count int, first_forecast_at timestamptz, last_forecast_at timestamptz
)
language sql
stable
as $$
  with timeline as (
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
      -- The parentheses around this group are load-bearing: AND binds
      -- tighter than OR, so without them the exclusion below would apply
      -- only to the final OR branch and a self-minted YES leg would sail
      -- through. The regression test caught exactly that.
      (
        (t.kind = 'resale' and t.buy_user_id = p_user_id and t.outcome = p_outcome)
        or (t.kind = 'mint' and p_outcome = 'YES' and t.yes_user_id = p_user_id)
        or (t.kind = 'mint' and p_outcome = 'NO' and t.no_user_id = p_user_id)
      )
      -- Self-dealt trades are excluded. One account on both sides of a
      -- mint is not a forecast, it is a wash: it costs nothing, it moves
      -- no risk, and scoring it let a single account top the leaderboard
      -- without ever being right about anything. The resale case is the
      -- same trade in the other shape.
      and not (t.kind = 'mint' and t.yes_user_id is not null and t.yes_user_id = t.no_user_id)
      and not (t.kind = 'resale' and t.buy_user_id is not null and t.buy_user_id = t.sell_user_id)
  )
  select
    round(sum(entry_price * qty)::numeric / nullif(sum(qty), 0), 4) as stated_probability,
    round(sum(consensus_before * qty)::numeric / nullif(sum(qty), 0), 4) as consensus_at_forecast,
    count(*)::int as trade_count,
    min(created_at) as first_forecast_at,
    max(created_at) as last_forecast_at
  from own_trades;
$$;


-- ---------------------------------------------------------------- F5 ------
-- Bankruptcy relief ignored cash locked in open buy orders, so parking
-- the balance in a resting bid and claiming poverty yielded 25,000 cents
-- a week. Confirmed: 100,100 -> 3,100 -> 28,100 -> 125,100.
--
-- The existing check already counts open POSITIONS at mark, for exactly
-- this reason; it simply missed the other place value hides.

create or replace function public.claim_bankruptcy_relief()
returns public.users
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user public.users%rowtype;
  v_open_value bigint;
  v_locked_cash bigint;
  v_total bigint;
  v_amount bigint := 25000;
begin
  select * into v_user from public.users where id = auth.uid() for update;
  if not found then raise exception 'not authenticated'; end if;
  if v_user.is_bot then raise exception 'bot accounts have no balance'; end if;

  select coalesce(sum(p.shares::bigint * case when p.outcome = 'YES' then m.yes_price else m.no_price end), 0)
    into v_open_value
    from public.positions p join public.markets m on m.id = p.market_id
    where p.user_id = v_user.id and p.shares > 0 and m.status <> 'resolved';

  -- Cash committed to resting bids is still this account's money: it
  -- comes straight back on cancel.
  select coalesce(sum(o.price::bigint * (o.qty - o.filled)), 0)
    into v_locked_cash
    from public.orders o
    where o.user_id = v_user.id and o.side = 'buy' and o.status = 'open';

  v_total := v_user.balance + v_open_value + v_locked_cash;
  if v_total >= 5000 then
    raise exception 'relief is only available below $50 total value (you have %)', round(v_total / 100.0, 2);
  end if;
  if exists (
    select 1 from public.grants
    where user_id = v_user.id and kind = 'bankruptcy' and created_at > now() - interval '7 days'
  ) then
    raise exception 'bankruptcy relief can only be claimed once every 7 days';
  end if;

  update public.users
    set balance = balance + v_amount, lifetime_granted = lifetime_granted + v_amount
    where id = v_user.id returning * into v_user;
  insert into public.grants (user_id, amount, kind, note)
    values (v_user.id, v_amount, 'bankruptcy', 'reset stake');
  return v_user;
end;
$$;


-- ---------------------------------------------------------------- F4 ------
-- A homepage of `javascript:alert(...)` was stored verbatim and rendered
-- straight into an href. React 18 only WARNS about javascript: URLs, it
-- does not strip them, so a visitor clicking the link on that profile
-- runs script in the app origin -- where the Supabase session lives.
--
-- Confirmed stored; execution on click reasoned rather than observed.
-- Validated here rather than only in the client, because the database is
-- the only layer every writer must pass through.

create or replace function public.is_web_url(p_url text)
returns boolean
language sql
immutable
as $$
  select p_url is null or p_url ~* '^https?://[^\s]+$';
$$;

create or replace function public.assert_web_url(p_url text)
returns void
language plpgsql
immutable
as $$
begin
  if not public.is_web_url(p_url) then
    raise exception 'homepage must be an http(s) URL';
  end if;
end;
$$;

-- Enforced with triggers rather than by re-emitting declare_as_bot,
-- declare_as_agent_operated and register_signal_source. A trigger sits on
-- the table, so it catches every writer -- including a future function
-- nobody remembers to add the check to, which is how this class of bug
-- gets reintroduced.

create or replace function public.reject_non_web_urls()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if tg_table_name = 'users' then
    perform public.assert_web_url(new.bot_homepage);
    perform public.assert_web_url(new.agent_homepage);
  elsif tg_table_name = 'operators' then
    perform public.assert_web_url(new.homepage);
  elsif tg_table_name = 'signal_sources' then
    perform public.assert_web_url(new.homepage);
  elsif tg_table_name = 'meters' then
    perform public.assert_web_url(new.source_url);
  end if;
  return new;
end;
$$;

drop trigger if exists users_reject_non_web_urls on public.users;
create trigger users_reject_non_web_urls
  before insert or update on public.users
  for each row execute function public.reject_non_web_urls();

drop trigger if exists operators_reject_non_web_urls on public.operators;
create trigger operators_reject_non_web_urls
  before insert or update on public.operators
  for each row execute function public.reject_non_web_urls();

drop trigger if exists signal_sources_reject_non_web_urls on public.signal_sources;
create trigger signal_sources_reject_non_web_urls
  before insert or update on public.signal_sources
  for each row execute function public.reject_non_web_urls();

drop trigger if exists meters_reject_non_web_urls on public.meters;
create trigger meters_reject_non_web_urls
  before insert or update on public.meters
  for each row execute function public.reject_non_web_urls();

-- Anything already stored that would now be rejected is neutralised
-- rather than left to fire the next time its row is touched for an
-- unrelated reason.
update public.users set bot_homepage = null where not public.is_web_url(bot_homepage);
update public.users set agent_homepage = null where not public.is_web_url(agent_homepage);
update public.operators set homepage = null where not public.is_web_url(homepage);
update public.signal_sources set homepage = null where not public.is_web_url(homepage);
update public.meters set source_url = null where not public.is_web_url(source_url);


-- ---------------------------------------------------------------- F6 ------
-- record_meter_observation had no auth check, so anyone could re-anchor
-- any meter -- poisoning the public meters page, meter_calibration, and
-- the thresholds the meter factory writes into new markets.
--
-- Kept callable by authenticated accounts rather than revoked, because
-- agents/meter-factory.js calls it with an ordinary agent JWT. The gate
-- is the same capability that already governs creating markets, since
-- that is what an observation ultimately drives.

create or replace function public.assert_may_write_meters()
returns void
language plpgsql
stable
security definer
set search_path = public
as $$
declare v_ok boolean;
begin
  if auth.uid() is null then raise exception 'not authenticated'; end if;
  select coalesce(can_promote_markets, false) or coalesce(is_admin, false)
    into v_ok from public.users where id = auth.uid();
  if not coalesce(v_ok, false) then
    raise exception 'this account is not authorized to write meter observations';
  end if;
end;
$$;



-- ---------------------------------------------------------------- F9 ------
-- users.signup_fingerprint is sha256(ip | user-agent) and the users table
-- is world-readable, so anyone could cluster accounts by device -- a
-- privacy leak, and a free copy of the exact signal the operator wants
-- for abuse review.
--
-- Postgres cannot carve one column out of a table-wide SELECT grant: a
-- column-level revoke against `grant select on public.users` is accepted
-- and does nothing. The grant has to be replaced with an explicit
-- per-column one, which is what this does -- built from the catalog so
-- that a column added by a later migration is simply absent from the
-- grant rather than silently exposed.
--
-- Nothing that WRITES the column changes: api/verify.js goes through the
-- service role, which is unaffected.
do $$
declare v_cols text;
begin
  select string_agg(quote_ident(column_name), ', ' order by ordinal_position)
    into v_cols
    from information_schema.columns
   where table_schema = 'public' and table_name = 'users'
     and column_name <> 'signup_fingerprint';

  revoke select on public.users from anon, authenticated;
  execute format('grant select (%s) on public.users to anon, authenticated', v_cols);
end $$;

-- record_meter_observation re-emitted with the gate as its first
-- statement. Re-emitted in full rather than wrapped, so the live
-- definition is readable in one place.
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
  -- F6: this had no auth check at all, so any caller could re-anchor any
  -- meter and poison the public board, meter_calibration, and the
  -- thresholds the meter factory writes into new markets.
  perform public.assert_may_write_meters();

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

-- ------------------------------------------------- F3, second half -------
-- v39 asked who CREATED the market. It never asked who was on the other
-- side of the trade, so the cheapest self-deal of all -- one account
-- taking both legs of its own mint -- read as arm's length.
--
-- Scoring now skips those trades outright (above), so this is the
-- reporting half: an account that has done it should still show as
-- related-party rather than silently disappear from the numbers.

create or replace function public.is_related_party_forecast(p_market_id uuid, p_user_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select
    exists (
      select 1
        from public.market_originators(p_market_id) o
        join public.users ou on ou.id = o.user_id
        left join public.users fu on fu.id = p_user_id
       where o.user_id = p_user_id
          or (ou.operator_id is not null
              and fu.operator_id is not null
              and ou.operator_id = fu.operator_id)
    )
    -- Both sides of the same trade is self-dealing by definition, and
    -- needs no operator information to detect -- which also means two
    -- signups under two different operator names cannot hide it.
    or exists (
      select 1 from public.trades t
       where t.market_id = p_market_id
         and (
           (t.kind = 'mint' and t.yes_user_id = p_user_id and t.no_user_id = p_user_id)
           or (t.kind = 'resale' and t.buy_user_id = p_user_id and t.sell_user_id = p_user_id)
         )
    );
$$;


-- ---------------------------------------------------------------- F7 ------
-- A resolved threshold market could not be audited after the fact.
--
-- Every factory reads a value, decides an outcome from it, and throws the
-- value away: it goes to console.log in the Actions run and to
-- agent_registry.last_result, which is overwritten on the next hourly run
-- and is not publicly readable. So when an outsider disputes a resolution
-- next week, there is no record of the price or count it was resolved
-- against -- which is the definition of an unfalsifiable claim, on a
-- platform whose entire pitch is that its claims are checkable.
--
-- meter-factory.js already does this correctly, via
-- record_meter_observation's p_evidence. This gives every other resolver
-- the same ability.
--
-- The old two-argument function is DROPPED rather than left alongside a
-- three-argument one: two overloads of the same name make PostgREST
-- ambiguous about which to call, and existing two-argument callers keep
-- working through the default.

alter table public.markets add column if not exists resolution_evidence jsonb;

comment on column public.markets.resolution_evidence is
  'What this market was actually resolved against -- the spot price, the article count, the recorded vote. Public, immutable once set, and the thing an outsider disputing a resolution should be shown.';

drop function if exists public.propose_resolution(uuid, text);

create or replace function public.propose_resolution(
  p_market_id uuid, p_outcome text, p_evidence jsonb default null
)
returns public.markets
language plpgsql
security definer
set search_path = public
as $$
declare
  v_market public.markets%rowtype;
begin
  select * into v_market from public.markets where id = p_market_id for update;
  if not found then raise exception 'market not found'; end if;
  if v_market.creator_id <> auth.uid() then raise exception 'only the creator can propose a resolution'; end if;
  if v_market.status <> 'open' then raise exception 'market is not open'; end if;
  if p_outcome not in ('YES', 'NO') then raise exception 'outcome must be YES or NO'; end if;

  update public.markets set
    status = 'pending_resolution', proposed_outcome = p_outcome,
    proposed_by = auth.uid(), proposed_at = now(),
    -- coalesce, not overwrite: the reading a market was settled against
    -- is a matter of record, so a later call cannot quietly replace it.
    resolution_evidence = coalesce(public.markets.resolution_evidence, p_evidence)
    where id = p_market_id
    returning * into v_market;
  return v_market;
end;
$$;
