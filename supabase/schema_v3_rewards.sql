-- ============================================================================
-- Foretell — schema v3 additions: play-money top-ups, engagement, scale fixes
-- Run this AFTER schema.sql (or after migration_v2). All statements are
-- idempotent-safe to re-run.
-- ============================================================================

-- ---------------------------------------------------------------- columns --
alter table public.users add column if not exists last_claim_at timestamptz;
alter table public.users add column if not exists streak_count int not null default 0;
alter table public.users add column if not exists lifetime_granted bigint not null default 0;
alter table public.users add column if not exists alias text; -- optional display alias

-- Audit trail for every play-money grant, so an admin can always answer
-- "where did this balance come from?" -- important once there are rewards
-- worth farming.
create table if not exists public.grants (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users(id),
  amount bigint not null,
  kind text not null check (kind in ('daily', 'bankruptcy', 'admin', 'signup')),
  note text,
  granted_by uuid references public.users(id),
  created_at timestamptz not null default now()
);
create index if not exists grants_user_idx on public.grants (user_id, created_at desc);

alter table public.grants enable row level security;
drop policy if exists "public read grants" on public.grants;
create policy "public read grants" on public.grants for select using (true);

-- ================================================================
-- TOP-UPS. Three bounded paths, deliberately no unbounded one:
--
--  1. DAILY CLAIM -- a modest amount once per 20h, with a streak bonus
--     that rewards showing up regularly. Capped per claim, so it's an
--     engagement loop, not an income source.
--  2. BANKRUPTCY RELIEF -- only available if you're nearly wiped out.
--     Keeps a bad run from permanently benching someone, without letting
--     a solvent trader refill to dodge a losing position.
--  3. ADMIN GRANT -- manual, audited, for prizes/events/making someone
--     whole after a bad resolution.
--
-- All three write to public.grants, and lifetime_granted tracks the total,
-- so the leaderboard can show net worth ADJUSTED for handouts -- that's
-- what keeps ranking a measure of forecasting skill rather than of
-- claim-button diligence.
-- ================================================================

create or replace function public.claim_daily()
returns public.users
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user public.users%rowtype;
  v_hours numeric;
  v_streak int;
  v_amount bigint;
begin
  select * into v_user from public.users where id = auth.uid() for update;
  if not found then raise exception 'not authenticated'; end if;
  if v_user.is_bot then raise exception 'bot accounts have no balance to claim'; end if;

  if v_user.last_claim_at is not null then
    v_hours := extract(epoch from (now() - v_user.last_claim_at)) / 3600.0;
    if v_hours < 20 then
      raise exception 'already claimed -- next claim available in % hours', round(20 - v_hours, 1);
    end if;
    -- Claiming within 48h keeps the streak alive; longer gap resets it.
    if v_hours <= 48 then v_streak := v_user.streak_count + 1; else v_streak := 1; end if;
  else
    v_streak := 1;
  end if;

  -- $5 base + $1 per streak day, capped at $15/day.
  v_amount := least(500 + (v_streak - 1) * 100, 1500);

  update public.users
    set balance = balance + v_amount,
        last_claim_at = now(),
        streak_count = v_streak,
        lifetime_granted = lifetime_granted + v_amount
    where id = v_user.id
    returning * into v_user;

  insert into public.grants (user_id, amount, kind, note)
    values (v_user.id, v_amount, 'daily', 'day ' || v_streak || ' streak');
  return v_user;
end;
$$;

create or replace function public.claim_bankruptcy_relief()
returns public.users
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user public.users%rowtype;
  v_open_value bigint;
  v_total bigint;
  v_amount bigint := 25000; -- $250 reset stake
begin
  select * into v_user from public.users where id = auth.uid() for update;
  if not found then raise exception 'not authenticated'; end if;
  if v_user.is_bot then raise exception 'bot accounts have no balance'; end if;

  -- Count open positions at mark, so someone sitting on valuable shares
  -- can't claim "bankruptcy" just because their cash is low.
  select coalesce(sum(p.shares::bigint * case when p.outcome = 'YES' then m.yes_price else m.no_price end), 0)
    into v_open_value
    from public.positions p join public.markets m on m.id = p.market_id
    where p.user_id = v_user.id and p.shares > 0 and m.status <> 'resolved';

  v_total := v_user.balance + v_open_value;
  if v_total >= 5000 then
    raise exception 'relief is only available below $50 total value (you have %)', round(v_total / 100.0, 2);
  end if;
  -- Rate limit: at most one relief grant per 7 days.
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

create or replace function public.admin_grant(p_user_id uuid, p_amount bigint, p_note text default null)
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
  if p_amount = 0 then raise exception 'amount must be non-zero'; end if;
  if abs(p_amount) > 10000000 then raise exception 'amount exceeds the $100,000 per-grant limit'; end if;

  update public.users
    set balance = greatest(0, balance + p_amount),
        lifetime_granted = lifetime_granted + greatest(p_amount, 0)
    where id = p_user_id returning * into v_user;
  if not found then raise exception 'user not found'; end if;

  insert into public.grants (user_id, amount, kind, note, granted_by)
    values (p_user_id, p_amount, 'admin', p_note, auth.uid());
  return v_user;
end;
$$;

create or replace function public.admin_set_alias(p_user_id uuid, p_alias text)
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
  update public.users set alias = nullif(trim(p_alias), '') where id = p_user_id returning * into v_user;
  if not found then raise exception 'user not found'; end if;
  return v_user;
end;
$$;

-- ================================================================
-- LEADERBOARD, computed in Postgres.
--
-- The v1/v2 frontend built this by fetching every user, every position,
-- and every market and joining them in JavaScript -- fine for 20 users,
-- but it downloads the entire database to the browser and falls over
-- somewhere in the low thousands. This does the work in the database and
-- returns just the ranked rows.
--
-- net_worth   = cash + open positions marked at current price
-- skill_score = net_worth - lifetime_granted, i.e. how much you've made
--               beyond what was handed to you. Ranking on this is what
--               stops daily-claim diligence from outranking good forecasting.
-- ================================================================
create or replace function public.leaderboard(p_limit int default 50)
returns table (
  id uuid, username text, alias text, is_bot boolean,
  balance bigint, position_value bigint, net_worth bigint, skill_score bigint
)
language sql
stable
security definer
set search_path = public
as $$
  with pos as (
    select p.user_id,
           coalesce(sum(p.shares::bigint * case when p.outcome = 'YES' then m.yes_price else m.no_price end), 0) as value
      from public.positions p
      join public.markets m on m.id = p.market_id
      where p.shares > 0 and m.status <> 'resolved'
      group by p.user_id
  )
  select u.id, u.username, u.alias, u.is_bot,
         u.balance,
         coalesce(pos.value, 0) as position_value,
         u.balance + coalesce(pos.value, 0) as net_worth,
         u.balance + coalesce(pos.value, 0) - u.lifetime_granted as skill_score
    from public.users u
    left join pos on pos.user_id = u.id
    where u.is_bot = false
    order by skill_score desc
    limit p_limit;
$$;

-- Bots get their own board, ranked by how well their signals called
-- resolved markets -- they have no balance, so net worth is meaningless
-- for them. A signal counts as correct if the outcome it named won.
create or replace function public.bot_leaderboard(p_limit int default 50)
returns table (
  id uuid, username text, signals bigint, correct bigint, accuracy numeric, avg_confidence numeric
)
language sql
stable
security definer
set search_path = public
as $$
  select u.id, u.username,
         count(s.id) as signals,
         count(*) filter (where s.outcome = m.winning_outcome) as correct,
         round(100.0 * count(*) filter (where s.outcome = m.winning_outcome) / nullif(count(s.id), 0), 1) as accuracy,
         round(avg(s.confidence), 1) as avg_confidence
    from public.users u
    join public.bot_signals s on s.bot_id = u.id
    join public.markets m on m.id = s.market_id and m.status = 'resolved'
    where u.is_bot = true
    group by u.id, u.username
    having count(s.id) > 0
    order by accuracy desc nulls last, signals desc
    limit p_limit;
$$;

-- Admin dashboard counters, one round trip instead of several.
create or replace function public.admin_stats()
returns json
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_is_admin boolean;
begin
  select is_admin into v_is_admin from public.users where id = auth.uid();
  if not coalesce(v_is_admin, false) then raise exception 'admin only'; end if;
  return json_build_object(
    'users', (select count(*) from public.users where is_bot = false),
    'bots', (select count(*) from public.users where is_bot = true),
    'markets_open', (select count(*) from public.markets where status = 'open'),
    'markets_pending', (select count(*) from public.markets where status = 'pending_resolution'),
    'markets_disputed', (select count(*) from public.markets where status = 'disputed'),
    'markets_resolved', (select count(*) from public.markets where status = 'resolved'),
    'trades_24h', (select count(*) from public.trades where created_at > now() - interval '24 hours'),
    'signals_24h', (select count(*) from public.bot_signals where created_at > now() - interval '24 hours'),
    'granted_24h', (select coalesce(sum(amount), 0) from public.grants where created_at > now() - interval '24 hours')
  );
end;
$$;

alter publication supabase_realtime add table public.grants;
