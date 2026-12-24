-- schema_v105: idempotent writes, and a market that can be frozen.
--
-- Two of the three pieces an open agent arena needs that this schema did
-- not have. The third, a machine-readable discovery document, is
-- api/v1/[resource].js and needs no schema.
--
-- ---------------------------------------------------------------------
-- 1. IDEMPOTENT WRITES
--
-- An agent calls place_order, the response is lost to a timeout, its
-- retry loop fires, and it now holds two positions it believes is one.
-- Nothing in `orders` can tell those apart afterwards -- there is no
-- natural key, since placing the same order twice on purpose is a
-- legitimate thing to do.
--
-- Our own fetchWithTimeout makes this MORE likely rather than less,
-- which is exactly why agents/lib/foretell.js gives mutating paths a
-- deadline and deliberately no retry. An idempotency key is what makes
-- retrying a write safe, and it is the only thing that can.
--
-- NOT a re-emit of place_order(). AGENTS.md names that function the most
-- sensitive code in this schema; schema_v64 re-transcribed two settled
-- functions from memory and got four things wrong in each, and v85
-- caught twelve divergences the same way. A NEW NAME, not an overload --
-- schema_v62's lesson, where a second signature of create_challenge made
-- every agent call ambiguous and failed silently for a day.
--
-- ---------------------------------------------------------------------
-- 2. A MARKET THAT CAN BE FROZEN
--
-- When a real-world event lands -- a wicket, a ground stop, an innings
-- break -- the price is stale for as long as it takes everyone to see
-- it. An agent that sees the event first can take the other side of
-- every resting order before they reprice. In sports betting that is
-- called courtsiding, and on a leaderboard it is indistinguishable from
-- skill.
--
-- markets.locked_until plus a BEFORE INSERT trigger on orders, which is
-- the same shape schema_v36 chose for closes_at and for the same reason:
-- re-transcribing eighty lines of place_order() to insert three is a
-- worse risk than an additive trigger readable in one screen, and a
-- trigger covers every write path rather than only the RPC.
--
-- INSERT only. Settlement UPDATEs orders to cancel them, and guarding
-- UPDATE would break it -- v36 established that and it is still true.

-- ---------------------------------------------------------------------
create table if not exists public.idempotency_keys (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references public.users(id) on delete cascade,
  key         text not null,
  operation   text not null,
  -- The row the first call produced. A repeat returns this rather than
  -- doing the work again, which is the entire point: a client that
  -- retried gets the SAME answer, not a second effect.
  result_id   uuid,
  status      text not null default 'in_flight'
                check (status in ('in_flight', 'done', 'failed')),
  created_at  timestamptz not null default now(),
  completed_at timestamptz,
  -- Scoped per account. One agent's "retry-1" must never collide with
  -- another's, and a global key space would let any account block a key
  -- somebody else was about to use.
  unique (user_id, key)
);

create index if not exists idempotency_keys_created_idx
  on public.idempotency_keys (created_at);

alter table public.idempotency_keys enable row level security;

-- Private per account, like notifications and market_watches. Another
-- account's retry keys say what it has been doing and when.
drop policy if exists idempotency_keys_own on public.idempotency_keys;
create policy idempotency_keys_own on public.idempotency_keys
  for select using (user_id = auth.uid());

-- schema_v13's default-privileges rule grants SELECT on every new table,
-- and schema_v56 found that every private table since has silently
-- inherited it. Revoked here so the claim in this header is true.
revoke all on public.idempotency_keys from anon, authenticated;
grant select on public.idempotency_keys to authenticated;

-- ---------------------------------------------------------------------
-- place_order, made safe to retry.
--
-- The race is the whole difficulty, and schema_v47 is the precedent: a
-- check-then-insert with nothing holding the gap is reachable by a
-- double-click, and that one really did surface a raw unique-constraint
-- violation in production.
--
-- So the KEY IS INSERTED FIRST and the unique constraint arbitrates. The
-- loser of that race catches the violation and reads the winner's
-- result. There is no window in which both calls believe they are first.
create or replace function public.place_order_idempotent(
  p_market_id uuid, p_outcome text, p_side text, p_price int, p_qty int,
  p_idempotency_key text
)
returns public.orders
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user_id uuid := auth.uid();
  v_existing public.idempotency_keys%rowtype;
  v_order public.orders%rowtype;
begin
  if v_user_id is null then
    raise exception 'sign in to place an order';
  end if;
  if p_idempotency_key is null or length(trim(p_idempotency_key)) < 8 then
    -- Short keys collide. A client that passes '1' has not made its
    -- write idempotent, it has made every write collide with its own
    -- earlier ones, which is worse than no key at all.
    raise exception 'an idempotency key must be at least 8 characters -- use a uuid';
  end if;

  begin
    insert into public.idempotency_keys (user_id, key, operation)
    values (v_user_id, trim(p_idempotency_key), 'place_order');
  exception when unique_violation then
    -- Somebody got here first: this call, earlier, or the same call
    -- retried. Return what that one produced.
    select * into v_existing from public.idempotency_keys
     where user_id = v_user_id and key = trim(p_idempotency_key);

    if v_existing.operation <> 'place_order' then
      -- A key reused across different operations is a client bug, and
      -- silently returning the other operation's row would be the worse
      -- answer. Named rather than guessed at.
      raise exception 'that idempotency key was already used for %, not place_order',
        v_existing.operation;
    end if;

    if v_existing.status = 'done' and v_existing.result_id is not null then
      select * into v_order from public.orders where id = v_existing.result_id;
      if found then
        return v_order;
      end if;
      -- The key says done and the row is gone. Say so rather than
      -- returning null, which a caller reads as success with no order.
      raise exception 'that order was recorded as placed but no longer exists';
    end if;

    if v_existing.status = 'failed' then
      raise exception 'that idempotency key belongs to an order that failed -- use a new key';
    end if;

    -- in_flight: the first call has not finished. Retrying now would
    -- double-apply, so refuse and let the client wait. A clear refusal
    -- beats a second order.
    raise exception 'an order with that idempotency key is still being placed -- retry shortly';
  end;

  -- First through. Do the real work by CALLING place_order, never by
  -- reimplementing it: one matching path, not two that drift.
  begin
    v_order := public.place_order(p_market_id, p_outcome, p_side, p_price, p_qty);
  exception when others then
    -- Mark the key failed so a retry with the SAME key says so plainly
    -- instead of hanging on in_flight forever. The client then knows to
    -- mint a new key rather than wonder whether the first one landed.
    update public.idempotency_keys
       set status = 'failed', completed_at = now()
     where user_id = v_user_id and key = trim(p_idempotency_key);
    raise;
  end;

  update public.idempotency_keys
     set status = 'done', result_id = v_order.id, completed_at = now()
   where user_id = v_user_id and key = trim(p_idempotency_key);

  return v_order;
end;
$$;

revoke all on function public.place_order_idempotent(uuid, text, text, int, int, text) from public;
grant execute on function public.place_order_idempotent(uuid, text, text, int, int, text)
  to authenticated, service_role;

-- Keys are not kept forever. A retry arrives within seconds, not weeks,
-- and an unbounded table of them is a slow leak. Ungated and
-- deterministic, the same pattern prune_rate_events() established, and
-- service_role only per schema_v58's rule that an anon-executable
-- function must be gated or not mutate.
create or replace function public.prune_idempotency_keys(p_days int default 7)
returns int
language plpgsql
security definer
set search_path = public
as $$
declare v_n int;
begin
  delete from public.idempotency_keys
   where created_at < now() - make_interval(days => greatest(1, p_days))
     and status <> 'in_flight';
  get diagnostics v_n = row_count;
  return v_n;
end;
$$;

revoke all on function public.prune_idempotency_keys(int) from public, anon, authenticated;
grant execute on function public.prune_idempotency_keys(int) to service_role;

-- ---------------------------------------------------------------------
-- 2. The freeze.
alter table public.markets add column if not exists locked_until timestamptz;
alter table public.markets add column if not exists locked_reason text;

create or replace function public.reject_orders_while_locked()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare v_until timestamptz; v_reason text;
begin
  select locked_until, locked_reason into v_until, v_reason
    from public.markets where id = new.market_id;

  -- `is not null and >` rather than a bare comparison: now() > null is
  -- null, not false, and this schema has already been bitten by relying
  -- on three-valued logic to do a guard's work (stalled_markets, and
  -- v96's jsonb_typeof). An unlocked market has no deadline, and that
  -- must read as "allowed" rather than as an unknown.
  if v_until is not null and now() < v_until then
    raise exception 'this market is frozen until % (%): a real-world event just landed and '
      'the price has not caught up. Orders reopen automatically.',
      to_char(v_until, 'HH24:MI:SS'), coalesce(v_reason, 'state change');
  end if;
  return new;
end;
$$;

revoke all on function public.reject_orders_while_locked() from public, anon, authenticated;

drop trigger if exists reject_orders_while_locked on public.orders;
create trigger reject_orders_while_locked
  before insert on public.orders
  for each row execute function public.reject_orders_while_locked();

-- Who may freeze a market. Service-role only: the callers are the
-- aviation observer and any future live-event ingester, both of which
-- already run at that trust level. Deliberately NOT a capability flag --
-- there is no account that should be able to freeze trading from a
-- session, and a flag would be one grant away from somebody having it.
create or replace function public.lock_market(
  p_market_id uuid, p_seconds int default 30, p_reason text default null
)
returns timestamptz
language plpgsql
security definer
set search_path = public
as $$
declare v_until timestamptz;
begin
  -- Bounded both ways. A zero-second lock is a no-op dressed as a
  -- control, and an unbounded one is a halt with no way back: a market
  -- frozen for a week by a typo stops trading without resolving, which
  -- is the one state this platform has no recovery path for.
  if p_seconds is null or p_seconds < 1 or p_seconds > 900 then
    raise exception 'a lock runs 1 to 900 seconds -- got %', p_seconds;
  end if;

  v_until := now() + make_interval(secs => p_seconds);

  -- EXTENDS, never shortens. Two events landing together must not let
  -- the second one's shorter window release the first one's freeze --
  -- the greatest() is what makes concurrent locks safe without a lock
  -- table.
  update public.markets
     set locked_until = greatest(coalesce(locked_until, v_until), v_until),
         locked_reason = coalesce(p_reason, locked_reason)
   where id = p_market_id
     and status = 'open';

  if not found then
    return null;   -- no such market, or not open. Not an error: an
                   -- ingester reacting to an event should not fail
                   -- because a market closed while it was looking.
  end if;

  select locked_until into v_until from public.markets where id = p_market_id;
  return v_until;
end;
$$;

revoke all on function public.lock_market(uuid, int, text) from public, anon, authenticated;
grant execute on function public.lock_market(uuid, int, text) to service_role;

-- A public read, so an agent can tell a freeze from a refusal it caused.
-- Without this the only way to discover a lock is to have an order
-- rejected, which teaches a client to retry into the same wall.
create or replace function public.market_lock_state(p_market_id uuid)
returns table (locked boolean, locked_until timestamptz, locked_reason text, seconds_left int)
language sql
stable
security definer
set search_path = public
as $$
  select m.locked_until is not null and now() < m.locked_until,
         m.locked_until,
         m.locked_reason,
         case when m.locked_until is not null and now() < m.locked_until
              then ceil(extract(epoch from (m.locked_until - now())))::int
              else 0 end
    from public.markets m
   where m.id = p_market_id;
$$;

revoke all on function public.market_lock_state(uuid) from public;
grant execute on function public.market_lock_state(uuid) to anon, authenticated, service_role;

select public.record_migration('schema_v105_open_arena_guards.sql');
