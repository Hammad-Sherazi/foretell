-- ============================================================================
-- Foretell — schema v4: trust tiers, rate limiting, abuse detection
--
-- Design philosophy, borrowed from how the big platforms actually do this:
--
-- The goal is NOT to keep bots out. Automated traffic is a permanent part
-- of the internet, and this platform explicitly wants bot participation.
-- The goal is to make every client *declare what it is*, then give it
-- limits appropriate to that declaration -- and to make undeclared
-- automation strictly worse than declared automation, so honesty is the
-- path of least resistance.
--
-- Three ideas do most of the work:
--
--  1. TIERED IDENTITY. A declared bot gets generous signal limits and a
--     public badge. A human gets money and trading. An *undeclared* bot
--     pretending to be human gets the human's tight limits and none of
--     the bot's throughput -- so lying costs you.
--
--  2. AGE- AND REPUTATION-WEIGHTED LIMITS (Reddit's core mechanic). A
--     one-hour-old account is far more constrained than a one-month-old
--     one with real activity. This is what makes mass account creation
--     unprofitable: 10,000 fresh accounts each earn almost nothing, and
--     aging them all is expensive and slow.
--
--  3. MAKE THE PRIZE WORTHLESS. The real sybil defense here isn't
--     detection, it's economics. Farmed accounts can only claim small
--     daily grants, and skill_score already subtracts grants from
--     leaderboard rank, so a farm of 10,000 accounts produces 10,000
--     accounts ranked at zero. There is nothing at the end of the attack.
--
-- Run this AFTER schema.sql, migration_v2, and schema_v3_rewards.
-- ============================================================================

-- ---------------------------------------------------------------- columns --
alter table public.users add column if not exists verified_at timestamptz;
alter table public.users add column if not exists bot_declared_at timestamptz;
alter table public.users add column if not exists bot_operator text;      -- who runs this bot, shown publicly
alter table public.users add column if not exists bot_homepage text;      -- optional URL, à la Web Bot Auth's Signature-Agent
alter table public.users add column if not exists trust_score int not null default 0;
alter table public.users add column if not exists restricted_until timestamptz;
alter table public.users add column if not exists signup_fingerprint text; -- coarse client hash, NOT a device ID

create index if not exists users_fingerprint_idx on public.users (signup_fingerprint)
  where signup_fingerprint is not null;

-- Token-bucket counters. One row per (user, action, window).
create table if not exists public.rate_events (
  id bigserial primary key,
  user_id uuid references public.users(id),
  action text not null,
  created_at timestamptz not null default now()
);
create index if not exists rate_events_lookup_idx on public.rate_events (user_id, action, created_at desc);

-- Behavioural flags for admin review. Writing a signal never blocks
-- anything by itself -- it's evidence, reviewed by a human, not a verdict.
create table if not exists public.abuse_signals (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references public.users(id),
  kind text not null,
  detail text,
  severity int not null default 1 check (severity between 1 and 5),
  created_at timestamptz not null default now()
);
create index if not exists abuse_signals_user_idx on public.abuse_signals (user_id, created_at desc);

alter table public.rate_events enable row level security;
alter table public.abuse_signals enable row level security;
-- Deliberately NOT publicly readable: showing someone exactly which rule
-- they tripped is a roadmap for evading it. Admin-only, via RPC.

-- ================================================================
-- TRUST TIER
--
--  0  unverified   -- brand new, or failed verification. Read + comment.
--                     Cannot trade, cannot claim, cannot create markets.
--  1  verified     -- passed CAPTCHA/email. Full trading, tight limits.
--  2  established  -- 7+ days old AND has traded. Looser limits.
--  3  trusted      -- 30+ days, real activity. Loosest human limits.
--  9  bot          -- declared bot. No money, no claims, high signal
--                     throughput, public badge.
-- ================================================================
create or replace function public.trust_tier(p_user_id uuid)
returns int
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_user public.users%rowtype;
  v_age_days numeric;
  v_trades bigint;
begin
  select * into v_user from public.users where id = p_user_id;
  if not found then return 0; end if;
  if v_user.is_bot then return 9; end if;
  if v_user.restricted_until is not null and v_user.restricted_until > now() then return 0; end if;
  if v_user.verified_at is null then return 0; end if;

  v_age_days := extract(epoch from (now() - v_user.created_at)) / 86400.0;
  select count(*) into v_trades from public.trades
    where buy_user_id = p_user_id or sell_user_id = p_user_id
       or yes_user_id = p_user_id or no_user_id = p_user_id;

  if v_age_days >= 30 and v_trades >= 10 then return 3; end if;
  if v_age_days >= 7 and v_trades >= 1 then return 2; end if;
  return 1;
end;
$$;

-- ================================================================
-- RATE LIMITING
--
-- Limits scale with tier, so a fresh account and a month-old trader are
-- not treated alike. Declared bots get the highest signal throughput of
-- anyone -- that's the incentive to declare.
-- ================================================================
create or replace function public.rate_limit_for(p_action text, p_tier int)
returns table (max_events int, window_minutes int)
language sql
immutable
as $$
  select t.max_events, t.window_minutes from (values
    -- action,          tier0, tier1, tier2, tier3, bot(9),  window
    ('order',      case p_tier when 0 then 0 when 1 then 30 when 2 then 120 when 3 then 300 else 0 end, 60),
    ('signal',     case p_tier when 9 then 600 else 0 end, 60),
    ('market',     case p_tier when 0 then 0 when 1 then 3 when 2 then 10 when 3 then 25 else 0 end, 1440),
    ('comment',    case p_tier when 0 then 3 when 1 then 20 when 2 then 60 when 3 then 120 else 30 end, 60),
    ('claim',      case p_tier when 0 then 0 else 5 end, 1440),
    ('dispute',    case p_tier when 0 then 0 when 1 then 3 else 10 end, 1440)
  ) as t(action, max_events, window_minutes)
  where t.action = p_action;
$$;

-- Records the event and raises if over limit. Call at the START of any
-- mutating action.
create or replace function public.enforce_rate_limit(p_action text)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user_id uuid := auth.uid();
  v_tier int;
  v_max int;
  v_window int;
  v_count bigint;
begin
  if v_user_id is null then raise exception 'not authenticated'; end if;
  v_tier := public.trust_tier(v_user_id);
  select max_events, window_minutes into v_max, v_window
    from public.rate_limit_for(p_action, v_tier);
  if v_max is null then return; end if; -- unknown action, no limit configured

  if v_max = 0 then
    if v_tier = 0 then
      raise exception 'your account needs to be verified before you can do this';
    else
      raise exception 'this action is not available to your account type';
    end if;
  end if;

  select count(*) into v_count from public.rate_events
    where user_id = v_user_id and action = p_action
      and created_at > now() - make_interval(mins => v_window);

  if v_count >= v_max then
    -- Log it, then fail. Repeated hits are a strong automation signal.
    insert into public.abuse_signals (user_id, kind, detail, severity)
      values (v_user_id, 'rate_limit_hit', p_action || ' limit (' || v_max || '/' || v_window || 'm) at tier ' || v_tier, 2);
    raise exception 'rate limit reached for % -- try again later', p_action;
  end if;

  insert into public.rate_events (user_id, action) values (v_user_id, p_action);
end;
$$;

-- Housekeeping: rate_events grows fast. Call from a cron job daily.
create or replace function public.prune_rate_events()
returns bigint
language plpgsql
security definer
set search_path = public
as $$
declare v_deleted bigint;
begin
  delete from public.rate_events where created_at < now() - interval '3 days';
  get diagnostics v_deleted = row_count;
  return v_deleted;
end;
$$;

-- ================================================================
-- VERIFICATION & BOT DECLARATION
-- ================================================================

-- Called after the client passes a CAPTCHA (Turnstile/hCaptcha). The
-- token is verified server-side in api/verify.js -- this function is
-- called by that endpoint using the service role key, never directly by
-- the browser, which is why it checks a shared secret rather than
-- auth.uid().
create or replace function public.mark_verified(p_user_id uuid, p_secret text)
returns public.users
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user public.users%rowtype;
  v_expected text;
begin
  -- SUPERSEDED by schema_v8_secret_storage.sql, which redefines this
  -- function to read public._app_secrets instead. The ALTER DATABASE
  -- below fails on hosted Supabase ('permission denied to set
  -- parameter') because the postgres role there is not a true
  -- superuser. Left as written so the v8 file's reasoning has
  -- something to point at; do not follow this instruction.
  -- Set this once: alter database postgres set app.verify_secret = '<random>';
  v_expected := current_setting('app.verify_secret', true);
  if v_expected is null or v_expected = '' then
    raise exception 'server verification secret is not configured';
  end if;
  if p_secret <> v_expected then raise exception 'invalid verification secret'; end if;

  update public.users set verified_at = coalesce(verified_at, now())
    where id = p_user_id returning * into v_user;
  if not found then raise exception 'user not found'; end if;
  return v_user;
end;
$$;

-- Self-service bot declaration. Anyone running automation can flip their
-- own account to bot status -- deliberately frictionless, because the
-- whole design depends on declaring being EASIER than hiding. Trades the
-- ability to hold money for high signal throughput and a public badge.
-- One-way by design: you can't farm as a human, then declare, then
-- un-declare to launder a balance.
create or replace function public.declare_as_bot(p_operator text, p_homepage text default null)
returns public.users
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user public.users%rowtype;
  v_open_positions bigint;
begin
  select * into v_user from public.users where id = auth.uid() for update;
  if not found then raise exception 'not authenticated'; end if;
  if v_user.is_bot then raise exception 'this account is already declared as a bot'; end if;
  if p_operator is null or char_length(trim(p_operator)) < 2 then
    raise exception 'please name the operator responsible for this bot';
  end if;

  select count(*) into v_open_positions from public.positions
    where user_id = v_user.id and shares > 0;
  if v_open_positions > 0 then
    raise exception 'close your open positions before declaring as a bot';
  end if;

  -- Balance is surrendered on declaration: bots hold no money at all.
  update public.users set
    is_bot = true, bot_declared_at = now(),
    bot_operator = trim(p_operator), bot_homepage = nullif(trim(p_homepage), ''),
    balance = 0
    where id = v_user.id returning * into v_user;
  return v_user;
end;
$$;

-- ================================================================
-- ABUSE DETECTION (evidence gathering, not automatic punishment)
-- ================================================================

-- Signup-velocity check from the same coarse client fingerprint. This is
-- intentionally a weak signal -- shared NATs, offices, universities and
-- VPNs all legitimately share one -- so it flags for review rather than
-- blocking. Never punish on a fingerprint alone.
create or replace function public.record_signup_fingerprint(p_user_id uuid, p_fingerprint text, p_secret text)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_expected text;
  v_recent bigint;
begin
  v_expected := current_setting('app.verify_secret', true);
  if v_expected is null or p_secret <> v_expected then raise exception 'invalid secret'; end if;

  update public.users set signup_fingerprint = p_fingerprint where id = p_user_id;

  select count(*) into v_recent from public.users
    where signup_fingerprint = p_fingerprint and created_at > now() - interval '24 hours';

  if v_recent >= 5 then
    insert into public.abuse_signals (user_id, kind, detail, severity)
      values (p_user_id, 'signup_velocity', v_recent || ' signups from this client in 24h', least(5, 1 + (v_recent / 5)::int));
  end if;
end;
$$;

-- Flags accounts whose behaviour looks scripted: claims arriving at
-- near-identical times each day, or trading with machine-like regularity.
-- Run nightly from cron. Produces review items, not bans.
create or replace function public.scan_for_automation()
returns int
language plpgsql
security definer
set search_path = public
as $$
declare
  v_flagged int := 0;
  r record;
begin
  -- Humans don't claim at the same second every day; schedulers do.
  for r in
    select g.user_id, stddev(extract(epoch from g.created_at) % 86400) as time_variance, count(*) as claims
      from public.grants g
      join public.users u on u.id = g.user_id
      where g.kind = 'daily' and g.created_at > now() - interval '14 days' and u.is_bot = false
      group by g.user_id
      having count(*) >= 5 and stddev(extract(epoch from g.created_at) % 86400) < 120
  loop
    insert into public.abuse_signals (user_id, kind, detail, severity)
      values (r.user_id, 'scripted_claims',
              r.claims || ' claims with ' || round(r.time_variance) || 's timing variance', 3);
    v_flagged := v_flagged + 1;
  end loop;

  -- Accounts that only ever claim and never trade are farming, not playing.
  for r in
    select u.id as user_id, count(g.id) as claims
      from public.users u
      join public.grants g on g.user_id = u.id and g.kind = 'daily'
      where u.is_bot = false and u.created_at < now() - interval '7 days'
      group by u.id
      having count(g.id) >= 5
         and not exists (
           select 1 from public.trades t
           where t.buy_user_id = u.id or t.sell_user_id = u.id
              or t.yes_user_id = u.id or t.no_user_id = u.id
         )
  loop
    insert into public.abuse_signals (user_id, kind, detail, severity)
      values (r.user_id, 'claim_only', r.claims || ' claims, zero trades', 3);
    v_flagged := v_flagged + 1;
  end loop;

  return v_flagged;
end;
$$;

-- Admin review queue: accounts with recent signals, worst first.
create or replace function public.admin_abuse_queue(p_limit int default 50)
returns table (
  user_id uuid, username text, is_bot boolean, created_at timestamptz,
  total_severity bigint, signal_count bigint, kinds text, restricted_until timestamptz
)
language plpgsql
stable
security definer
set search_path = public
as $$
declare v_is_admin boolean;
begin
  select u.is_admin into v_is_admin from public.users u where u.id = auth.uid();
  if not coalesce(v_is_admin, false) then raise exception 'admin only'; end if;

  return query
    select u.id, u.username, u.is_bot, u.created_at,
           sum(a.severity)::bigint, count(a.id)::bigint,
           string_agg(distinct a.kind, ', '), u.restricted_until
      from public.abuse_signals a
      join public.users u on u.id = a.user_id
      where a.created_at > now() - interval '30 days'
      group by u.id, u.username, u.is_bot, u.created_at, u.restricted_until
      order by sum(a.severity) desc
      limit p_limit;
end;
$$;

-- Restrict (tier 0) or release an account. Reversible on purpose --
-- automated detection produces false positives, and a permanent ban on a
-- weak signal is worse than a temporary restriction on a strong one.
create or replace function public.admin_restrict_user(p_user_id uuid, p_hours int, p_reason text default null)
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

  update public.users
    set restricted_until = case when p_hours <= 0 then null else now() + make_interval(hours => p_hours) end
    where id = p_user_id returning * into v_user;
  if not found then raise exception 'user not found'; end if;

  insert into public.abuse_signals (user_id, kind, detail, severity)
    values (p_user_id, case when p_hours <= 0 then 'admin_released' else 'admin_restricted' end,
            coalesce(p_reason, '') || ' (' || p_hours || 'h)', 1);
  return v_user;
end;
$$;

-- ================================================================
-- WIRE LIMITS INTO THE EXISTING ACTIONS
-- Each of these is the v3 function with an enforce_rate_limit() call
-- added at the top. Everything else is unchanged.
-- ================================================================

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
  perform public.enforce_rate_limit('order');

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
  if not coalesce(v_is_bot, false) then raise exception 'only declared bot accounts can submit signals'; end if;
  perform public.enforce_rate_limit('signal');

  if p_outcome not in ('YES', 'NO') then raise exception 'outcome must be YES or NO'; end if;
  if p_confidence < 1 or p_confidence > 99 then raise exception 'confidence must be between 1 and 99'; end if;

  insert into public.bot_signals (market_id, bot_id, outcome, confidence, note)
    values (p_market_id, v_user_id, p_outcome, p_confidence, p_note)
    returning * into v_signal;
  return v_signal;
end;
$$;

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
  perform public.enforce_rate_limit('claim');
  select * into v_user from public.users where id = auth.uid() for update;
  if not found then raise exception 'not authenticated'; end if;
  if v_user.is_bot then raise exception 'bot accounts have no balance to claim'; end if;
  if v_user.verified_at is null then raise exception 'verify your account before claiming'; end if;

  if v_user.last_claim_at is not null then
    v_hours := extract(epoch from (now() - v_user.last_claim_at)) / 3600.0;
    if v_hours < 20 then
      raise exception 'already claimed -- next claim available in % hours', round(20 - v_hours, 1);
    end if;
    if v_hours <= 48 then v_streak := v_user.streak_count + 1; else v_streak := 1; end if;
  else
    v_streak := 1;
  end if;

  v_amount := least(500 + (v_streak - 1) * 100, 1500);

  update public.users
    set balance = balance + v_amount, last_claim_at = now(),
        streak_count = v_streak, lifetime_granted = lifetime_granted + v_amount
    where id = v_user.id returning * into v_user;
  insert into public.grants (user_id, amount, kind, note)
    values (v_user.id, v_amount, 'daily', 'day ' || v_streak || ' streak');
  return v_user;
end;
$$;

-- Public view of an account's automation status, so anyone can see what
-- they're dealing with. Transparency is the point: declared bots are
-- labelled, not hidden.
create or replace function public.account_badge(p_user_id uuid)
returns json
language sql
stable
security definer
set search_path = public
as $$
  select json_build_object(
    'username', u.username,
    'kind', case when u.is_bot then 'bot' when u.verified_at is not null then 'verified' else 'unverified' end,
    'operator', u.bot_operator,
    'homepage', u.bot_homepage,
    'tier', public.trust_tier(u.id),
    'member_since', u.created_at
  ) from public.users u where u.id = p_user_id;
$$;
