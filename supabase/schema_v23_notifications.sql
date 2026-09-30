-- ============================================================================
-- Foretell — schema v23: notifications (#12)
--
-- "Only for high-signal events -- specifically a followed account taking
-- a position against current consensus. Not for every signal/thesis;
-- that trains people to ignore the channel."
--
-- One event type only, on purpose: kind = 'contrarian_trade', fired when
-- a followed account buys into the minority-priced side of a market
-- (<=35 cents -- the same "against the crowd" threshold schema_v22's
-- contrarian badge uses on theses, applied here to real trades instead).
-- Detected via an AFTER INSERT trigger on trades, NOT by touching
-- place_order/match_mint/match_secondary themselves -- those are the
-- most sensitive, hand-verified code in this whole schema (see AGENTS.md
-- "the matching engine is the core design decision"), and a
-- notification side-effect has no business being threaded through
-- money-moving code when it can just as correctly react to what
-- already landed in trades. Same trigger-on-insert pattern
-- schema_v6 already established for comment rate-limiting
-- (_enforce_rate_limit_trigger) -- react to a completed insert, don't
-- modify the function that performed it.
--
-- Deliberately theses/signals are NOT notification triggers -- the
-- brief is explicit that "every signal/thesis" would be noise, not
-- signal. Badges (v22) already surface contrarian theses on a profile,
-- which is the right cadence for that; notifications are for something
-- that just happened, worth an interruption.
--
-- Run this AFTER schema_v22_badges.sql.
-- ============================================================================

create table if not exists public.notifications (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users(id),   -- recipient: a follower of actor_id
  kind text not null check (kind in ('contrarian_trade')),
  actor_id uuid not null references public.users(id),  -- the followed account who did the thing
  market_id uuid references public.markets(id),
  detail jsonb not null default '{}',
  read_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists notifications_user_idx on public.notifications (user_id, created_at desc);

alter table public.notifications enable row level security;
create policy "own notifications" on public.notifications for select using (user_id = auth.uid());
-- No insert/update policy -- the trigger below (SECURITY DEFINER) is the
-- only inserter; mark_notification_read()/mark_all_notifications_read()
-- (also SECURITY DEFINER) are the only updaters.

create or replace function public._notify_contrarian_trade()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if NEW.kind = 'resale' then
    if NEW.price is not null and NEW.price <= 35 and NEW.buy_user_id is not null then
      insert into public.notifications (user_id, kind, actor_id, market_id, detail)
        select f.follower_id, 'contrarian_trade', NEW.buy_user_id, NEW.market_id,
               jsonb_build_object('outcome', NEW.outcome, 'price', NEW.price, 'qty', NEW.qty)
          from public.follows f where f.followed_id = NEW.buy_user_id;
    end if;
  elsif NEW.kind = 'mint' then
    -- Both sides of a mint are buys -- whichever priced <=35 is the
    -- contrarian one; a longshot-vs-longshot mint (rare, both <=35) can
    -- notify both sides' followers independently, correctly.
    if NEW.yes_price is not null and NEW.yes_price <= 35 and NEW.yes_user_id is not null then
      insert into public.notifications (user_id, kind, actor_id, market_id, detail)
        select f.follower_id, 'contrarian_trade', NEW.yes_user_id, NEW.market_id,
               jsonb_build_object('outcome', 'YES', 'price', NEW.yes_price, 'qty', NEW.qty)
          from public.follows f where f.followed_id = NEW.yes_user_id;
    end if;
    if NEW.no_price is not null and NEW.no_price <= 35 and NEW.no_user_id is not null then
      insert into public.notifications (user_id, kind, actor_id, market_id, detail)
        select f.follower_id, 'contrarian_trade', NEW.no_user_id, NEW.market_id,
               jsonb_build_object('outcome', 'NO', 'price', NEW.no_price, 'qty', NEW.qty)
          from public.follows f where f.followed_id = NEW.no_user_id;
    end if;
  end if;
  return NEW;
end;
$$;

drop trigger if exists trades_notify_contrarian on public.trades;
create trigger trades_notify_contrarian
  after insert on public.trades
  for each row execute function public._notify_contrarian_trade();

create or replace function public.unread_notification_count()
returns bigint
language sql
stable
security definer
set search_path = public
as $$
  select count(*) from public.notifications where user_id = auth.uid() and read_at is null;
$$;

create or replace function public.mark_notification_read(p_id uuid)
returns public.notifications
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.notifications%rowtype;
begin
  if auth.uid() is null then raise exception 'not authenticated'; end if;
  update public.notifications set read_at = now()
    where id = p_id and user_id = auth.uid() and read_at is null
    returning * into v_row;
  if not found then raise exception 'notification not found'; end if;
  return v_row;
end;
$$;

create or replace function public.mark_all_notifications_read()
returns int
language plpgsql
security definer
set search_path = public
as $$
declare
  v_count int;
begin
  if auth.uid() is null then raise exception 'not authenticated'; end if;
  update public.notifications set read_at = now() where user_id = auth.uid() and read_at is null;
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

-- Realtime -- the notification bell subscribes to this, filtered to the
-- viewer's own rows client-side via the RLS-scoped query itself. If this
-- errors with "already a member", it's already on; check
-- Database -> Replication.
alter publication supabase_realtime add table public.notifications;
