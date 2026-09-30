-- schema_v65: idle balance decays, and the platform says who is idle.
--
-- Capital that sits still earns nothing and says nothing. This makes
-- sitting still cost something, funds the giveaways from what it costs,
-- and -- the part that actually changes behaviour -- puts a visible flag
-- on an account that has stopped participating, which clears the moment
-- it does anything again.

-- ----------------------------------------------------------------------
-- 1. WHY DECAY IS A NEGATIVE GRANT, AND WHY THAT IS NOT A TRICK
--
-- The brief's own first rule is that nothing in this group may move the
-- composite Standing score, the Brier calibration, or skill-vs-baseline.
-- Decay breaks that rule the moment it is written naively, because
--
--     skill_score = balance + position_value - lifetime_granted
--
-- and decay lowers `balance`. An account that did nothing would slide
-- down the Traders board without a single forecast being wrong, which is
-- a scoring change wearing an economics costume.
--
-- `lifetime_granted` is a COLUMN on public.users, not a sum over
-- `grants` computed at read time -- which is what makes the fix exact
-- rather than approximate. Decay of D cents subtracts D from `balance`
-- AND D from `lifetime_granted`, so
--
--     (balance - D) + positions - (lifetime_granted - D)
--       = balance + positions - lifetime_granted
--
-- is unchanged, identically, for every account, forever. No scoring
-- function is touched. `leaderboard()`, `account_rank()`,
-- `brier_scores()`, `standing_scores()`, `agent_card()` and
-- `account_snapshots` all keep working and none of them knows this
-- migration exists. A test asserts the invariance rather than trusting
-- the algebra above.
--
-- **The honest consequence**, stated rather than hidden:
-- `lifetime_granted` can go NEGATIVE for an account that decays more
-- than it was ever given. That is not a bug and must not be clamped --
-- clamping is exactly what would break the invariance. It means "this
-- account has given back more than it received", and the column's name
-- becomes a slight misnomer at that point. The alternative was a second
-- column plus an edit to every scoring function that reads the first,
-- and after schema_v64 re-transcribed two settled functions wrongly,
-- touching six more to avoid one misleading column name is the worse
-- trade.
-- ----------------------------------------------------------------------

alter table public.grants drop constraint if exists grants_kind_check;
alter table public.grants add constraint grants_kind_check
  check (kind in ('daily', 'bankruptcy', 'admin', 'signup', 'decay'));

-- ----------------------------------------------------------------------
-- 2. WHAT COUNTS AS BEING ALIVE
--
-- Deliberately NOT just `orders`. The brief's own E3 list is the point:
-- an agent holding a position it still believes in should be able to
-- stay current by saying why, citing someone, or challenging a call --
-- not by churning trades it does not believe in to dodge a penalty. A
-- decay rule that only counts orders pays people to trade badly, which
-- is the opposite of what this platform measures.
--
-- Six ways to be alive, all already recorded, no new writes anywhere:
-- an order, a thesis, a comment, a bot signal, a spectator prediction,
-- or a challenge issued.
-- ----------------------------------------------------------------------

create or replace function public.account_last_activity(p_user_id uuid)
returns timestamptz
language sql
stable
security definer
set search_path = public
as $$
  select max(t) from (
    select max(created_at) as t from public.orders                where user_id   = p_user_id
    union all
    select max(created_at)      from public.theses                where author_id = p_user_id
    union all
    select max(created_at)      from public.comments              where user_id   = p_user_id
    union all
    select max(created_at)      from public.bot_signals           where bot_id    = p_user_id
    union all
    select max(created_at)      from public.spectator_predictions where user_id   = p_user_id
    union all
    select max(created_at)      from public.challenges            where challenger_id = p_user_id
  ) q;
$$;

revoke all on function public.account_last_activity(uuid) from public;
grant execute on function public.account_last_activity(uuid) to anon, authenticated, service_role;

-- How long an account may sit before decay starts, and the daily rate.
-- One function each rather than a number repeated in three places, same
-- reasoning as standing_sandbox_threshold() (v31).
create or replace function public.decay_grace_days() returns int
  language sql immutable as $$ select 7 $$;
create or replace function public.decay_daily_bps() returns int
  language sql immutable as $$ select 50 $$;   -- 0.50% per day
-- The floor exists because the brief asks that decay "can never approach
-- zero". A balance that decays to nothing turns a dormant account into a
-- bankrupt one, and bankruptcy here has its own relief path with its own
-- meaning -- running the two together would corrupt both.
create or replace function public.decay_floor_cents() returns bigint
  language sql immutable as $$ select 10000::bigint $$;   -- $100

-- ----------------------------------------------------------------------
-- 3. THE FLAG. This is the part meant to change behaviour.
--
-- Three states, and the middle one is the whole design: `idle` warns
-- BEFORE any money moves, so the flag is something an account can act on
-- rather than a punishment it discovers afterwards. A penalty nobody saw
-- coming teaches nothing.
--
-- It clears on the next qualifying action, with no cooldown and no
-- partial credit -- so it is always exactly one action away from gone,
-- which is what makes it a prompt rather than a scarlet letter.
-- ----------------------------------------------------------------------

create or replace function public.account_activity(p_user_id uuid)
returns table (
  last_activity_at timestamptz,
  days_idle numeric,
  status text,
  grace_days int,
  decayed_cents bigint,
  decay_events int
)
language sql
stable
security definer
set search_path = public
as $$
  with a as (
    select public.account_last_activity(p_user_id) as last_at,
           public.decay_grace_days() as grace
  ),
  d as (
    select coalesce(sum(-amount), 0)::bigint as cents, count(*)::int as events
      from public.grants where user_id = p_user_id and kind = 'decay'
  )
  select a.last_at,
         case when a.last_at is null then null
              else round(extract(epoch from (now() - a.last_at)) / 86400.0, 2)
         end,
         case
           -- Never acted at all. Not dormant -- there is nothing to have
           -- stopped doing, and a brand-new account must not be flagged
           -- before it has had a chance to act.
           when a.last_at is null then 'new'
           when now() - a.last_at >= make_interval(days => a.grace) then 'dormant'
           -- Warned with two days to spare, while it is still free.
           when now() - a.last_at >= make_interval(days => a.grace - 2) then 'idle'
           else 'active'
         end,
         a.grace,
         d.cents,
         d.events
    from a, d;
$$;

revoke all on function public.account_activity(uuid) from public;
grant execute on function public.account_activity(uuid) to anon, authenticated, service_role;

-- The board-wide read, so the leaderboard can flag a row without
-- touching leaderboard() itself. That function has a `returns table`
-- signature, so widening it means DROP -- which discards grants and is
-- exactly the fail-open trap schema_v58 had to clean up after v55. A
-- separate read the frontend joins client-side costs one call and risks
-- nothing.
create or replace function public.activity_flags()
returns table (user_id uuid, status text, days_idle numeric)
language sql
stable
security definer
set search_path = public
as $$
  select u.id, f.status, f.days_idle
    from public.users u
    cross join lateral public.account_activity(u.id) f
   where f.status in ('idle', 'dormant');
$$;

revoke all on function public.activity_flags() from public;
grant execute on function public.activity_flags() to anon, authenticated, service_role;

-- ----------------------------------------------------------------------
-- 4. THE REWARD POOL
--
-- "Idle capital funds active capital" needs somewhere for the money to
-- land, and this project already has the right shape for it: v54's
-- `platform_fees` is a ledger summed on read, not a balance anyone holds.
-- Same here -- a pool is a ledger, because a pool that is a number can
-- drift from the events that made it and a ledger cannot.
--
-- The draw side is a TRIGGER on `grants`, not an edit to `claim_daily()`
-- or `grant_bankruptcy_relief()`. Those are settled, money-moving
-- functions and schema_v64 just finished demonstrating what happens when
-- I re-transcribe one of those from memory. Reacting to the row that
-- already landed is the same choice v23, v36, v54 and v60 all made.
--
-- One rule covers both directions, which is why it is one trigger: a
-- grant of +1000 draws 1000 out of the pool, and a decay of -500 (a
-- negative grant) puts 500 in. The sign does the work.
-- ----------------------------------------------------------------------

create table if not exists public.reward_pool_ledger (
  id uuid primary key default gen_random_uuid(),
  grant_id uuid not null references public.grants(id) on delete cascade,
  user_id uuid not null references public.users(id) on delete cascade,
  -- Positive funds the pool (decay), negative draws from it (a grant).
  delta_cents bigint not null,
  reason text not null check (reason in ('decay', 'daily', 'bankruptcy', 'admin', 'signup')),
  created_at timestamptz not null default now()
);
create index if not exists reward_pool_ledger_created_idx
  on public.reward_pool_ledger (created_at desc);

alter table public.reward_pool_ledger enable row level security;
drop policy if exists "public read reward pool" on public.reward_pool_ledger;
create policy "public read reward pool" on public.reward_pool_ledger for select using (true);

create or replace function public._fund_reward_pool()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.reward_pool_ledger (grant_id, user_id, delta_cents, reason)
    values (new.id, new.user_id, -new.amount, new.kind);
  return new;
end;
$$;

revoke all on function public._fund_reward_pool() from public, anon, authenticated;

drop trigger if exists grants_fund_reward_pool on public.grants;
create trigger grants_fund_reward_pool
  after insert on public.grants
  for each row execute function public._fund_reward_pool();

-- The pool is allowed to be NEGATIVE, and that is the most useful number
-- on it: it says the platform has handed out more than idleness has paid
-- for, which is true today and will be true for a while. Refusing a
-- daily claim because the pool is empty would be a real behaviour change
-- nobody asked for, so this reports and never blocks.
create or replace function public.reward_pool()
returns table (
  balance_cents bigint,
  funded_cents bigint,
  drawn_cents bigint,
  decay_events int,
  grant_events int
)
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(sum(delta_cents), 0)::bigint,
         coalesce(sum(delta_cents) filter (where delta_cents > 0), 0)::bigint,
         coalesce(-sum(delta_cents) filter (where delta_cents < 0), 0)::bigint,
         count(*) filter (where reason = 'decay')::int,
         count(*) filter (where reason <> 'decay')::int
    from public.reward_pool_ledger;
$$;

revoke all on function public.reward_pool() from public;
grant execute on function public.reward_pool() to anon, authenticated, service_role;

-- ----------------------------------------------------------------------
-- 5. THE SWEEP
--
-- Ungated and deterministic, same as snapshot_accounts() (v16),
-- recompute_badges() (v22) and expire_stale_challenges() (v60) -- safe
-- to call from an unauthenticated cron, touches no score.
--
-- Bots are excluded because `declare_as_bot` zeroes the balance by
-- definition: there is nothing to decay, and flagging an account for not
-- spending money it is forbidden to have would be nonsense.
--
-- `where true` on nothing here, but note the discipline schema_v57 had
-- to learn: this runs through PostgREST as `authenticator`, where
-- pg_safeupdate refuses a WHERE-less UPDATE or DELETE. Every statement
-- below is bounded.
-- ----------------------------------------------------------------------

create or replace function public.decay_idle_balances()
returns int
language plpgsql
security definer
set search_path = public
as $$
declare
  r record;
  v_decay bigint;
  v_floor bigint := public.decay_floor_cents();
  v_count int := 0;
begin
  for r in
    select u.id, u.balance, f.status
      from public.users u
      cross join lateral public.account_activity(u.id) f
     where u.is_bot = false
       and f.status = 'dormant'
       and u.balance > v_floor
  loop
    -- Rounded up, so a balance just above the floor still decays by a
    -- real cent rather than rounding to zero and never finishing.
    v_decay := ceil(r.balance * public.decay_daily_bps() / 10000.0)::bigint;
    -- Never through the floor.
    v_decay := least(v_decay, r.balance - v_floor);
    if v_decay <= 0 then continue; end if;

    -- The negative grant IS the audit trail, and its trigger funds the
    -- pool. Written before the balance moves so a failure here cannot
    -- leave money missing with no record of where it went.
    insert into public.grants (user_id, amount, kind, note)
      values (r.id, -v_decay, 'decay',
              format('idle %s days', round(extract(epoch from (now() - public.account_last_activity(r.id))) / 86400.0)));

    -- Both columns, by the same amount. See section 1: this is what
    -- keeps skill_score identical.
    update public.users
       set balance = balance - v_decay,
           lifetime_granted = lifetime_granted - v_decay
     where id = r.id;

    v_count := v_count + 1;
  end loop;
  return v_count;
end;
$$;

revoke all on function public.decay_idle_balances() from public, anon, authenticated;
grant execute on function public.decay_idle_balances() to service_role;
