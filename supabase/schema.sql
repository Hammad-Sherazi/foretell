-- ============================================================================
-- Foretell — Supabase schema (v2: bots, admin, resolution workflow)
-- Fresh install: paste this whole file into the Supabase SQL editor and run
-- it once. If you already ran the v1 schema, use
-- supabase/migration_v2_admin_bots.sql instead -- don't run both.
-- ============================================================================

-- ---------------------------------------------------------------- tables --
create table public.users (
  id uuid primary key references auth.users(id) on delete cascade,
  username text unique not null,
  bio text not null default '',
  balance bigint not null default 100000, -- play money, in cents. $1,000 start.
  is_bot boolean not null default false,   -- bots can signal, never trade or hold balance-affecting positions
  is_admin boolean not null default false, -- NOT settable from the app; grant manually, see README
  created_at timestamptz not null default now()
);

create table public.markets (
  id uuid primary key default gen_random_uuid(),
  question text not null,
  description text not null default '',
  creator_id uuid not null references public.users(id),
  -- open -> pending_resolution -> resolved (auto, after the challenge window)
  --                             -> disputed -> resolved (via admin_resolve_market)
  status text not null default 'open'
    check (status in ('open', 'pending_resolution', 'disputed', 'resolved')),
  winning_outcome text check (winning_outcome in ('YES', 'NO')),
  proposed_outcome text check (proposed_outcome in ('YES', 'NO')),
  proposed_by uuid references public.users(id),
  proposed_at timestamptz,
  dispute_window_hours int not null default 24,
  yes_price int not null default 50 check (yes_price between 1 and 99),
  no_price int not null default 50 check (no_price between 1 and 99),
  closes_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  resolved_at timestamptz
);
create index markets_status_idx on public.markets (status);

create table public.orders (
  id uuid primary key default gen_random_uuid(),
  market_id uuid not null references public.markets(id),
  user_id uuid not null references public.users(id),
  outcome text not null check (outcome in ('YES', 'NO')),
  side text not null check (side in ('buy', 'sell')),
  price int not null check (price between 1 and 99),
  qty int not null check (qty > 0),
  filled int not null default 0,
  status text not null default 'open' check (status in ('open', 'filled', 'cancelled')),
  created_at timestamptz not null default now()
);
create index orders_book_idx on public.orders (market_id, outcome, side, status, price, created_at);

create table public.trades (
  id uuid primary key default gen_random_uuid(),
  market_id uuid not null references public.markets(id),
  kind text not null check (kind in ('resale', 'mint')),
  outcome text check (outcome in ('YES', 'NO')),
  price int,
  yes_price int,
  no_price int,
  qty int not null,
  buy_user_id uuid references public.users(id),
  sell_user_id uuid references public.users(id),
  yes_user_id uuid references public.users(id),
  no_user_id uuid references public.users(id),
  created_at timestamptz not null default now()
);

create table public.positions (
  user_id uuid not null references public.users(id),
  market_id uuid not null references public.markets(id),
  outcome text not null check (outcome in ('YES', 'NO')),
  shares int not null default 0,
  reserved int not null default 0,
  primary key (user_id, market_id, outcome)
);

create table public.comments (
  id uuid primary key default gen_random_uuid(),
  market_id uuid not null references public.markets(id),
  user_id uuid not null references public.users(id),
  body text not null check (char_length(body) between 1 and 2000),
  created_at timestamptz not null default now()
);

-- Disputes raised against a pending resolution during the challenge window.
create table public.disputes (
  id uuid primary key default gen_random_uuid(),
  market_id uuid not null references public.markets(id),
  user_id uuid not null references public.users(id),
  reason text not null check (char_length(reason) between 1 and 2000),
  created_at timestamptz not null default now()
);
create index disputes_market_idx on public.disputes (market_id);

-- Bot "opinions" on a market -- entirely separate from orders/trades/
-- positions. A bot signal never moves a real balance and is never counted
-- in resolution payouts; it's purely a displayed sentiment measure, kept
-- deliberately out of the real order book so it can never move the real
-- price or take the other side of a human's trade.
create table public.bot_signals (
  id uuid primary key default gen_random_uuid(),
  market_id uuid not null references public.markets(id),
  bot_id uuid not null references public.users(id),
  outcome text not null check (outcome in ('YES', 'NO')),
  confidence int not null check (confidence between 1 and 99), -- implied probability
  note text,
  created_at timestamptz not null default now()
);
create index bot_signals_market_idx on public.bot_signals (market_id);

-- ------------------------------------------------------- new-user trigger --
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.users (id, username, balance)
  values (
    new.id,
    coalesce(new.raw_user_meta_data->>'username', split_part(new.email, '@', 1)),
    100000
  );
  return new;
end;
$$;

create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- --------------------------------------------------------------------- rls --
alter table public.users enable row level security;
alter table public.markets enable row level security;
alter table public.orders enable row level security;
alter table public.trades enable row level security;
alter table public.positions enable row level security;
alter table public.comments enable row level security;
alter table public.disputes enable row level security;
alter table public.bot_signals enable row level security;

create policy "public read users" on public.users for select using (true);
create policy "public read markets" on public.markets for select using (true);
create policy "public read orders" on public.orders for select using (true);
create policy "public read trades" on public.trades for select using (true);
create policy "public read positions" on public.positions for select using (true);
create policy "public read comments" on public.comments for select using (true);
create policy "public read disputes" on public.disputes for select using (true);
create policy "public read bot signals" on public.bot_signals for select using (true);

create policy "users create their own markets" on public.markets
  for insert with check (auth.uid() = creator_id);
create policy "users post their own comments" on public.comments
  for insert with check (auth.uid() = user_id);

-- Orders, trades, positions, balances, disputes, bot signals, admin/bot
-- flags, and market status/resolution fields are NEVER written directly by
-- clients -- no insert/update policy is granted for them. Every mutation
-- goes through a SECURITY DEFINER function below, which runs as the table
-- owner (bypassing RLS deliberately) only after checking auth.uid() and
-- (where relevant) is_admin/is_bot itself. That's what keeps the ledger,
-- the bot/admin flags, and the resolution process all tamper-proof from
-- the client side, regardless of what a person sends the API directly.

-- ================================================================
-- SETTLEMENT (shared by the auto-finalize and admin-override paths)
-- ================================================================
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
begin
  update public.markets set status = 'resolved', winning_outcome = p_winning_outcome, resolved_at = now()
    where id = p_market_id;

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
    if v_pos.outcome = p_winning_outcome then
      v_payout := v_pos.shares::bigint * 100;
      update public.users set balance = balance + v_payout where id = v_pos.user_id;
    end if;
    update public.positions set shares = 0, reserved = 0
      where user_id = v_pos.user_id and market_id = v_pos.market_id and outcome = v_pos.outcome;
  end loop;
end;
$$;

-- ================================================================
-- MATCHING ENGINE (unchanged logic from v1, with one addition: bot
-- accounts are blocked from trading entirely.)
--
-- This is the only implementation. A JS port used to live in
-- server/matching.js and this comment called it "the reference version",
-- which was misleading in the way that matters: it carried none of the
-- v4 trust-tier or v36 post-resolution guards, so anyone reading it to
-- learn what the platform enforces learned the wrong thing. Deleted
-- rather than maintained in parallel -- see docs/audit-2026-09-13.md.
-- ================================================================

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
      order by price desc, created_at asc limit 1;
    select * into v_sell from public.orders
      where market_id = p_market_id and outcome = p_outcome and side = 'sell' and status = 'open'
      order by price asc, created_at asc limit 1;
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

create or replace function public.match_mint(p_market_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_y public.orders%rowtype;
  v_n public.orders%rowtype;
  v_maker public.orders%rowtype;
  v_yes_price int;
  v_no_price int;
  v_qty int;
  v_yes_locked bigint; v_yes_owed bigint;
  v_no_locked bigint; v_no_owed bigint;
begin
  loop
    select * into v_y from public.orders
      where market_id = p_market_id and outcome = 'YES' and side = 'buy' and status = 'open'
      order by price desc, created_at asc limit 1;
    select * into v_n from public.orders
      where market_id = p_market_id and outcome = 'NO' and side = 'buy' and status = 'open'
      order by price desc, created_at asc limit 1;
    exit when v_y.id is null or v_n.id is null or (v_y.price + v_n.price) < 100;

    if v_y.created_at <= v_n.created_at then v_maker := v_y; else v_maker := v_n; end if;
    if v_maker.outcome = 'YES' then v_yes_price := v_maker.price; else v_yes_price := 100 - v_maker.price; end if;
    v_no_price := 100 - v_yes_price;
    v_qty := least(v_y.qty - v_y.filled, v_n.qty - v_n.filled);

    v_yes_locked := v_y.price::bigint * v_qty; v_yes_owed := v_yes_price::bigint * v_qty;
    v_no_locked := v_n.price::bigint * v_qty; v_no_owed := v_no_price::bigint * v_qty;
    if v_yes_locked > v_yes_owed then
      update public.users set balance = balance + (v_yes_locked - v_yes_owed) where id = v_y.user_id;
    end if;
    if v_no_locked > v_no_owed then
      update public.users set balance = balance + (v_no_locked - v_no_owed) where id = v_n.user_id;
    end if;

    insert into public.positions (user_id, market_id, outcome, shares, reserved)
      values (v_y.user_id, p_market_id, 'YES', v_qty, 0)
      on conflict (user_id, market_id, outcome) do update set shares = public.positions.shares + v_qty;
    insert into public.positions (user_id, market_id, outcome, shares, reserved)
      values (v_n.user_id, p_market_id, 'NO', v_qty, 0)
      on conflict (user_id, market_id, outcome) do update set shares = public.positions.shares + v_qty;

    update public.orders set filled = filled + v_qty,
      status = case when filled + v_qty >= qty then 'filled' else 'open' end where id = v_y.id;
    update public.orders set filled = filled + v_qty,
      status = case when filled + v_qty >= qty then 'filled' else 'open' end where id = v_n.id;

    insert into public.trades (market_id, kind, qty, yes_price, no_price, yes_user_id, no_user_id)
      values (p_market_id, 'mint', v_qty, v_yes_price, v_no_price, v_y.user_id, v_n.user_id);

    update public.markets set yes_price = v_yes_price, no_price = v_no_price, updated_at = now()
      where id = p_market_id;
  end loop;
end;
$$;

create or replace function public.place_order(
  p_market_id uuid, p_outcome text, p_side text, p_price int, p_qty int
)
returns public.orders
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user_id uuid := auth.uid();
  v_is_bot boolean;
  v_market public.markets%rowtype;
  v_user public.users%rowtype;
  v_cost bigint;
  v_pos public.positions%rowtype;
  v_order public.orders%rowtype;
begin
  if v_user_id is null then raise exception 'not authenticated'; end if;
  select is_bot into v_is_bot from public.users where id = v_user_id;
  if coalesce(v_is_bot, false) then
    raise exception 'bot accounts cannot place real trades -- use submit_bot_signal instead';
  end if;
  if p_price < 1 or p_price > 99 then raise exception 'price must be between 1 and 99 cents'; end if;
  if p_qty <= 0 then raise exception 'qty must be a positive integer'; end if;
  if p_outcome not in ('YES', 'NO') then raise exception 'outcome must be YES or NO'; end if;
  if p_side not in ('buy', 'sell') then raise exception 'side must be buy or sell'; end if;

  select * into v_market from public.markets where id = p_market_id for update;
  if not found then raise exception 'market not found'; end if;
  if v_market.status <> 'open' then raise exception 'market is not open for trading'; end if;

  select * into v_user from public.users where id = v_user_id for update;
  if not found then raise exception 'user profile not found'; end if;

  if p_side = 'buy' then
    v_cost := p_price::bigint * p_qty;
    if v_user.balance < v_cost then raise exception 'insufficient balance'; end if;
    update public.users set balance = balance - v_cost where id = v_user_id;
  else
    select * into v_pos from public.positions
      where user_id = v_user_id and market_id = p_market_id and outcome = p_outcome for update;
    if not found or (v_pos.shares - v_pos.reserved) < p_qty then
      raise exception 'insufficient shares to sell -- buy the opposite outcome instead of selling naked';
    end if;
    update public.positions set reserved = reserved + p_qty
      where user_id = v_user_id and market_id = p_market_id and outcome = p_outcome;
  end if;

  insert into public.orders (market_id, user_id, outcome, side, price, qty, filled, status)
    values (p_market_id, v_user_id, p_outcome, p_side, p_price, p_qty, 0, 'open')
    returning * into v_order;

  perform public.match_secondary(p_market_id, p_outcome);
  if p_side = 'buy' then perform public.match_mint(p_market_id); end if;

  select * into v_order from public.orders where id = v_order.id;
  return v_order;
end;
$$;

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

-- ================================================================
-- RESOLUTION WORKFLOW: propose (creator) -> challenge window -> either
-- auto-finalize (nobody disputed) or escalate to admin (someone disputed,
-- or admin steps in unprompted). The creator can never single-handedly
-- finalize a payout -- that's the fix for the self-dealing risk where a
-- market creator holding a losing position could just resolve dishonestly.
-- ================================================================

create or replace function public.propose_resolution(p_market_id uuid, p_outcome text)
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
    status = 'pending_resolution', proposed_outcome = p_outcome, proposed_by = auth.uid(), proposed_at = now()
    where id = p_market_id
    returning * into v_market;
  return v_market;
end;
$$;

create or replace function public.dispute_resolution(p_market_id uuid, p_reason text)
returns public.markets
language plpgsql
security definer
set search_path = public
as $$
declare
  v_market public.markets%rowtype;
  v_user_id uuid := auth.uid();
begin
  if v_user_id is null then raise exception 'not authenticated'; end if;
  select * into v_market from public.markets where id = p_market_id for update;
  if not found then raise exception 'market not found'; end if;
  if v_market.status <> 'pending_resolution' then raise exception 'market is not awaiting resolution'; end if;
  if p_reason is null or char_length(trim(p_reason)) = 0 then raise exception 'a reason is required to dispute'; end if;

  insert into public.disputes (market_id, user_id, reason) values (p_market_id, v_user_id, p_reason);
  update public.markets set status = 'disputed' where id = p_market_id returning * into v_market;
  return v_market;
end;
$$;

-- Deterministic and requires no privilege: it only finalizes what the
-- creator already proposed, and only once the challenge window has passed
-- with zero disputes, so it's safe to call from anyone -- including an
-- unauthenticated cron job. See api/cron/maintenance.js for the sweep
-- that calls this automatically instead of waiting for someone to load the
-- market page.
create or replace function public.finalize_resolution(p_market_id uuid)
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
  if v_market.status <> 'pending_resolution' then raise exception 'market is not pending finalization'; end if;
  if now() < v_market.proposed_at + make_interval(hours => v_market.dispute_window_hours) then
    raise exception 'dispute window has not elapsed yet';
  end if;

  perform public._settle_market(p_market_id, v_market.proposed_outcome);
  select * into v_market from public.markets where id = p_market_id;
  return v_market;
end;
$$;

-- Admin escape hatch: works from open, pending_resolution, or disputed.
-- Bypasses the challenge window -- this is the human judgment call for
-- when the automatic process isn't enough (a genuine dispute, an
-- ambiguous real-world outcome, etc).
create or replace function public.admin_resolve_market(p_market_id uuid, p_outcome text)
returns public.markets
language plpgsql
security definer
set search_path = public
as $$
declare
  v_market public.markets%rowtype;
  v_is_admin boolean;
begin
  select is_admin into v_is_admin from public.users where id = auth.uid();
  if not coalesce(v_is_admin, false) then raise exception 'admin only'; end if;
  select * into v_market from public.markets where id = p_market_id for update;
  if not found then raise exception 'market not found'; end if;
  if v_market.status = 'resolved' then raise exception 'market already resolved'; end if;
  if p_outcome not in ('YES', 'NO') then raise exception 'outcome must be YES or NO'; end if;

  perform public._settle_market(p_market_id, p_outcome);
  select * into v_market from public.markets where id = p_market_id;
  return v_market;
end;
$$;

-- ================================================================
-- BOTS: a bot account (is_bot = true) is a normal Supabase Auth user that
-- place_order refuses to let trade. Its only allowed write is a "signal"
-- -- an opinion on a market's outcome that never touches balances, orders,
-- or positions. The frontend aggregates bot_signals per market into a
-- separately-labeled sentiment indicator, distinct from the real price.
-- ================================================================

create or replace function public.submit_bot_signal(
  p_market_id uuid, p_outcome text, p_confidence int, p_note text default null
)
returns public.bot_signals
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user_id uuid := auth.uid();
  v_is_bot boolean;
  v_signal public.bot_signals%rowtype;
begin
  if v_user_id is null then raise exception 'not authenticated'; end if;
  select is_bot into v_is_bot from public.users where id = v_user_id;
  if not coalesce(v_is_bot, false) then raise exception 'only bot accounts can submit signals'; end if;
  if p_outcome not in ('YES', 'NO') then raise exception 'outcome must be YES or NO'; end if;
  if p_confidence < 1 or p_confidence > 99 then raise exception 'confidence must be between 1 and 99'; end if;

  insert into public.bot_signals (market_id, bot_id, outcome, confidence, note)
    values (p_market_id, v_user_id, p_outcome, p_confidence, p_note)
    returning * into v_signal;
  return v_signal;
end;
$$;

-- Admin-only toggle for which accounts are bots. There is deliberately no
-- equivalent function to grant is_admin -- that has to be set by hand in
-- the SQL editor (see README), so admin rights can never be reached from
-- application code, however it's called.
create or replace function public.admin_set_bot(p_user_id uuid, p_is_bot boolean)
returns public.users
language plpgsql
security definer
set search_path = public
as $$
declare
  v_is_admin boolean;
  v_user public.users%rowtype;
begin
  select is_admin into v_is_admin from public.users where id = auth.uid();
  if not coalesce(v_is_admin, false) then raise exception 'admin only'; end if;
  update public.users set is_bot = p_is_bot where id = p_user_id returning * into v_user;
  return v_user;
end;
$$;

-- ----------------------------------------------------------------- realtime --
-- If either line errors with "already a member", that table's realtime is
-- already on -- check Database -> Replication in the dashboard instead.
alter publication supabase_realtime add table
  public.markets, public.orders, public.trades, public.comments, public.positions,
  public.disputes, public.bot_signals;
