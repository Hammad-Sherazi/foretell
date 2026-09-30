-- ============================================================================
-- Foretell — schema v15: calibration scoring, Brier score (#3)
--
-- _settle_market() zeroes every position as part of payout -- correct
-- for the ledger, but it means the exact data calibration scoring needs
-- (what did this account hold, at what price, when the market resolved)
-- doesn't survive settlement. This snapshots it right before zeroing,
-- into a new table -- payout amounts/recipients are completely
-- unchanged, only an insert is added ahead of the existing zeroing.
--
-- Implied probability is the MARKET's own price for the held outcome at
-- the moment of resolution (yes_price/no_price), not the account's
-- personal entry price -- simple, needs no new per-trade tracking
-- infrastructure, and is the standard proxy to use when there's no
-- literal elicited forecast on record. Holding both YES and NO in the
-- same market (rare, but possible) produces two snapshot rows whose
-- Brier contributions partially offset -- intuitively fair, since
-- fully hedging is close to a 50/50 forecast either way.
--
-- public.resolution_snapshots is publicly readable, same as trades/
-- positions -- nothing here is the kind of thing rate_events/
-- abuse_signals hide to prevent gaming detection.
--
-- Run this AFTER schema_v14_market_factory.sql.
-- ============================================================================

create table if not exists public.resolution_snapshots (
  id uuid primary key default gen_random_uuid(),
  market_id uuid not null references public.markets(id),
  user_id uuid not null references public.users(id),
  outcome text not null check (outcome in ('YES', 'NO')),
  shares int not null,
  implied_price int not null,
  winning_outcome text not null check (winning_outcome in ('YES', 'NO')),
  created_at timestamptz not null default now()
);
create index if not exists resolution_snapshots_user_idx on public.resolution_snapshots (user_id);

alter table public.resolution_snapshots enable row level security;
create policy "public read resolution snapshots" on public.resolution_snapshots for select using (true);
-- No insert policy -- only _settle_market() (SECURITY DEFINER) writes
-- here. SELECT for anon/authenticated comes from schema_v13's default-
-- privileges rule automatically.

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
begin
  update public.markets set status = 'resolved', winning_outcome = p_winning_outcome, resolved_at = now()
    where id = p_market_id
    returning * into v_market;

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

    if v_pos.outcome = p_winning_outcome then
      v_payout := v_pos.shares::bigint * 100;
      update public.users set balance = balance + v_payout where id = v_pos.user_id;
    end if;
    update public.positions set shares = 0, reserved = 0
      where user_id = v_pos.user_id and market_id = v_pos.market_id and outcome = v_pos.outcome;
  end loop;
end;
$$;

-- Global calibration leaderboard, parallel to leaderboard() -- not a
-- replacement. Lower Brier score is better (0 = perfect, 1 = worst).
-- Excludes bots -- place_order already refuses them, so they can never
-- appear in resolution_snapshots anyway; bot calibration is tracked
-- separately via bot_leaderboard()'s binary accuracy metric, which
-- measures something different (signal correctness, not a probability
-- loss) and isn't affected by any of this.
create or replace function public.brier_scores(p_limit int default 50)
returns table (
  id uuid, username text, alias text,
  markets_scored bigint, brier_score numeric
)
language sql
stable
security definer
set search_path = public
as $$
  select u.id, u.username, u.alias,
         count(rs.id) as markets_scored,
         round(avg(
           power(
             (rs.implied_price::numeric / 100.0) - (case when rs.outcome = rs.winning_outcome then 1.0 else 0.0 end),
             2
           )
         ), 4) as brier_score
    from public.users u
    join public.resolution_snapshots rs on rs.user_id = u.id
    where u.is_bot = false
    group by u.id, u.username, u.alias
    having count(rs.id) > 0
    order by brier_score asc
    limit p_limit;
$$;

-- Same scoring, filtered to one category (or all, segmented, if
-- p_category is null -- still capped at p_limit total rows in that
-- case; call with a specific category for a properly paginated
-- per-category leaderboard).
create or replace function public.brier_scores_by_category(p_category text default null, p_limit int default 50)
returns table (
  id uuid, username text, alias text, category text,
  markets_scored bigint, brier_score numeric
)
language sql
stable
security definer
set search_path = public
as $$
  select u.id, u.username, u.alias, coalesce(m.category, 'uncategorized') as category,
         count(rs.id) as markets_scored,
         round(avg(
           power(
             (rs.implied_price::numeric / 100.0) - (case when rs.outcome = rs.winning_outcome then 1.0 else 0.0 end),
             2
           )
         ), 4) as brier_score
    from public.users u
    join public.resolution_snapshots rs on rs.user_id = u.id
    join public.markets m on m.id = rs.market_id
    where u.is_bot = false
      and (p_category is null or coalesce(m.category, 'uncategorized') = p_category)
    group by u.id, u.username, u.alias, coalesce(m.category, 'uncategorized')
    having count(rs.id) > 0
    order by brier_score asc
    limit p_limit;
$$;
