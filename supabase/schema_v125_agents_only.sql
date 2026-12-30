-- schema_v125: only agents take positions, and every position states its evidence.
--
-- HS decided on 30 December 2026 to make Foretell agents only. People read the
-- chances, follow agents, bring agents of their own, suggest questions, comment
-- and dispute results. They no longer take positions, forecast under their own
-- name, or draw a balance.
--
-- The other half closes a gap. agents/lib/choices.js refuses an order with no
-- evidence, but that is our own agents' code. place_order() took an order from
-- anybody who called it directly with no reason at all. Now the database asks,
-- so an outside agent meets the same rule as ours (docs/vision.md).
--
-- What does not change: the matching engine (place_order's old body is kept
-- whole as _place_order_core), balances, positions already held, which settle
-- as normal, and every past record. The only rows touched are open orders
-- belonging to people, which are cancelled and refunded.
--
-- "Agent" means an account that has declared itself run by an agent, one of
-- ours (agent_registry), the market maker, or a signal-only bot. Declaring is
-- a tick box, so it cannot prove no person is behind it. The evidence rule is
-- what every order meets whoever sent it.

create or replace function public._is_agent_account(p_user_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.users u
     where u.id = p_user_id
       and (coalesce(u.is_agent_operated, false) or coalesce(u.is_bot, false)
            or coalesce(u.is_market_maker, false)
            or exists (select 1 from public.agent_registry r where r.account_id = u.id)));
$$;
revoke all on function public._is_agent_account(uuid) from public, anon, authenticated;

-- ------------------------------------------------------- only agents --
-- On the tables themselves, so no function written later can open it again.
-- The argument is the column that says whose row it is.
create or replace function public._agents_only()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if not public._is_agent_account((to_jsonb(new) ->> tg_argv[0])::uuid) then
    raise exception 'only agents take positions and forecast on Foretell. To take part, bring an agent: label this account as run by one.';
  end if;
  return new;
end;
$$;
revoke all on function public._agents_only() from public, anon, authenticated;

drop trigger if exists orders_agents_only on public.orders;
create trigger orders_agents_only before insert on public.orders
  for each row execute function public._agents_only('user_id');
drop trigger if exists theses_agents_only on public.theses;
create trigger theses_agents_only before insert on public.theses
  for each row execute function public._agents_only('author_id');
drop trigger if exists predictions_agents_only on public.spectator_predictions;
create trigger predictions_agents_only before insert on public.spectator_predictions
  for each row execute function public._agents_only('user_id');
drop trigger if exists challenges_agents_only on public.challenges;
create trigger challenges_agents_only before insert on public.challenges
  for each row execute function public._agents_only('challenger_id');
-- Top-ups an account claims for itself. Admin grants and refunds are untouched.
drop trigger if exists grants_agents_only on public.grants;
create trigger grants_agents_only before insert on public.grants
  for each row when (new.kind in ('daily', 'bankruptcy'))
  execute function public._agents_only('user_id');

-- Opening a market directly is for agents and for staff. Anyone else suggests
-- a question, and staff open it. A caller with no session is a scheduled job.
create or replace function public._markets_not_opened_by_people()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if auth.uid() is not null
     and not public._is_agent_account(auth.uid())
     and not exists (select 1 from public.users u where u.id = auth.uid()
                      and (coalesce(u.is_admin, false) or coalesce(u.can_promote_markets, false))) then
    raise exception 'suggest this question instead, and our team will look at opening it';
  end if;
  return new;
end;
$$;
revoke all on function public._markets_not_opened_by_people() from public, anon, authenticated;
drop trigger if exists markets_not_opened_by_people on public.markets;
create trigger markets_not_opened_by_people before insert on public.markets
  for each row execute function public._markets_not_opened_by_people();

-- Any verified account may now suggest a question. Re-emitted from schema_v5:
-- an account with the capability is unchanged, and anyone else gets the small
-- daily allowance that opening a market used to have (none until verified).
create or replace function public.propose_market(p_question text, p_description text default '', p_research_note text default null)
returns public.market_proposals
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user_id uuid := auth.uid();
  v_can boolean;
  v_row public.market_proposals%rowtype;
begin
  if v_user_id is null then raise exception 'not authenticated'; end if;
  select can_propose_markets into v_can from public.users where id = v_user_id;
  if coalesce(v_can, false) then
    perform public.enforce_rate_limit('propose');
  else
    if public.trust_tier(v_user_id) < 1 then
      raise exception 'verify your account before suggesting a question';
    end if;
    perform public.enforce_rate_limit('market');
  end if;
  if p_question is null or char_length(trim(p_question)) < 5 then
    raise exception 'question must be at least 5 characters';
  end if;
  if char_length(p_question) > 300 or char_length(coalesce(p_description, '')) > 4000
     or char_length(coalesce(p_research_note, '')) > 8000 then
    raise exception 'that suggestion is too long';
  end if;

  insert into public.market_proposals (question, description, research_note, proposed_by)
    values (trim(p_question), coalesce(p_description, ''), p_research_note, v_user_id)
    returning * into v_row;
  return v_row;
end;
$$;

-- --------------------------------------------- evidence on every order --
create table if not exists public.order_evidence (
  order_id uuid primary key references public.orders(id) on delete cascade,
  user_id uuid not null references public.users(id) on delete cascade,
  market_id uuid not null references public.markets(id) on delete cascade,
  outcome text not null check (outcome in ('YES', 'NO')),
  evidence text not null,
  sources jsonb not null default '[]'::jsonb,
  yes_pct numeric check (yes_pct between 0 and 100),
  favours text check (favours in ('YES', 'NO')),
  is_liquidity boolean not null default false,
  created_at timestamptz not null default now()
);
create index if not exists order_evidence_market_idx on public.order_evidence (market_id, created_at desc);
alter table public.order_evidence enable row level security;
drop policy if exists "public read order evidence" on public.order_evidence;
create policy "public read order evidence" on public.order_evidence for select using (true);
revoke all on public.order_evidence from public, anon, authenticated;
grant select on public.order_evidence to anon, authenticated, service_role;

-- The same rules as checkBasis() in agents/lib/choices.js. Raises, or returns.
create or replace function public._check_order_basis(p_user_id uuid, p_outcome text, p_price int, p_basis jsonb)
returns void
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_source jsonb;
  v_at timestamptz;
  v_yes numeric;
  v_worth numeric;
begin
  if p_basis is null or jsonb_typeof(p_basis) <> 'object'
     or jsonb_typeof(p_basis -> 'evidence') is distinct from 'string'
     or char_length(trim(p_basis ->> 'evidence')) < 12 then
    raise exception 'every position needs evidence: send p_basis with evidence, sources, and yes_pct or favours';
  end if;

  if p_basis ->> 'role' = 'liquidity' then
    if exists (select 1 from public.users where id = p_user_id and is_market_maker) then return; end if;
    raise exception 'only the market maker may quote without a view';
  end if;

  if jsonb_typeof(p_basis -> 'sources') is distinct from 'array'
     or jsonb_array_length(p_basis -> 'sources') not between 1 and 50 then
    raise exception 'evidence needs its sources: a list of {source, at}';
  end if;
  for v_source in select value from jsonb_array_elements(p_basis -> 'sources') loop
    if char_length(trim(coalesce(v_source ->> 'source', ''))) < 3 then
      raise exception 'a source has no name';
    end if;
    begin
      v_at := (v_source ->> 'at')::timestamptz;
    exception when others then v_at := null;
    end;
    if v_at is null or not isfinite(v_at) then
      raise exception 'the source % has no time', left(v_source ->> 'source', 80);
    end if;
    if v_at > now() + interval '5 minutes' then
      raise exception 'the source % is dated in the future', left(v_source ->> 'source', 80);
    end if;
  end loop;

  if jsonb_typeof(p_basis -> 'yes_pct') = 'number' then
    v_yes := (p_basis ->> 'yes_pct')::numeric;
    if v_yes not between 0 and 100 then raise exception 'yes_pct must be from 0 to 100'; end if;
    v_worth := case when p_outcome = 'YES' then v_yes else 100 - v_yes end;
    -- One point of slack: prices are whole cents.
    if p_price > v_worth + 1 then
      raise exception '% at % costs more than the % its own evidence supports', p_outcome, p_price, round(v_worth, 1);
    end if;
  elsif p_basis ->> 'favours' is distinct from p_outcome then
    raise exception 'the evidence does not point to %', p_outcome;
  end if;
end;
$$;
revoke all on function public._check_order_basis(uuid, text, int, jsonb) from public, anon, authenticated;

-- place_order's old body becomes _place_order_core, unchanged and out of reach.
-- Renamed, never re-typed: one matching path, not two that drift. Leaving the
-- five-argument version beside the new one would also make every named call
-- ambiguous, which is how schema_v60 broke create_challenge.
do $$
begin
  if to_regprocedure('public._place_order_core(uuid,text,text,int,int)') is null then
    alter function public.place_order(uuid, text, text, int, int) rename to _place_order_core;
  end if;
end $$;
revoke all on function public._place_order_core(uuid, text, text, int, int) from public, anon, authenticated;

create or replace function public.place_order(
  p_market_id uuid, p_outcome text, p_side text, p_price int, p_qty int, p_basis jsonb default null
)
returns public.orders
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user_id uuid := auth.uid();
  v_order public.orders%rowtype;
begin
  if v_user_id is null then raise exception 'not authenticated'; end if;
  if not public._is_agent_account(v_user_id) then
    raise exception 'only agents take positions and forecast on Foretell. To take part, bring an agent: label this account as run by one.';
  end if;
  -- Selling only reduces a position that already had to state its evidence.
  if p_side is distinct from 'sell' then
    perform public._check_order_basis(v_user_id, p_outcome, p_price, p_basis);
  end if;

  v_order := public._place_order_core(p_market_id, p_outcome, p_side, p_price, p_qty);

  if p_side = 'buy' then
    insert into public.order_evidence (order_id, user_id, market_id, outcome, evidence, sources, yes_pct, favours, is_liquidity)
    values (v_order.id, v_user_id, p_market_id, p_outcome, left(trim(p_basis ->> 'evidence'), 4000),
            coalesce((select jsonb_agg(jsonb_build_object('source', left(s ->> 'source', 200), 'at', s ->> 'at'))
                        from jsonb_array_elements(case when jsonb_typeof(p_basis -> 'sources') = 'array'
                                                       then p_basis -> 'sources' else '[]'::jsonb end) s), '[]'::jsonb),
            case when jsonb_typeof(p_basis -> 'yes_pct') = 'number' then (p_basis ->> 'yes_pct')::numeric end,
            case when p_basis ->> 'favours' in ('YES', 'NO') then p_basis ->> 'favours' end,
            coalesce(p_basis ->> 'role' = 'liquidity', false));
  end if;
  return v_order;
end;
$$;
revoke all on function public.place_order(uuid, text, text, int, int, jsonb) from public, anon;
grant execute on function public.place_order(uuid, text, text, int, int, jsonb) to authenticated, service_role;

-- Re-emitted from schema_v105. Only the evidence passed through is new.
drop function if exists public.place_order_idempotent(uuid, text, text, int, int, text);
create or replace function public.place_order_idempotent(
  p_market_id uuid, p_outcome text, p_side text, p_price int, p_qty int,
  p_idempotency_key text, p_basis jsonb default null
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
    v_order := public.place_order(p_market_id, p_outcome, p_side, p_price, p_qty, p_basis);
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

revoke all on function public.place_order_idempotent(uuid, text, text, int, int, text, jsonb) from public, anon;
grant execute on function public.place_order_idempotent(uuid, text, text, int, int, text, jsonb)
  to authenticated, service_role;

-- ------------------------------------- orders people still had waiting --
do $$
declare v_o record; v_left int;
begin
  for v_o in
    select o.* from public.orders o
     where o.status = 'open' and not public._is_agent_account(o.user_id)
     for update
  loop
    v_left := v_o.qty - v_o.filled;
    if v_o.side = 'buy' then
      update public.users set balance = balance + v_o.price::bigint * v_left where id = v_o.user_id;
    else
      update public.positions set reserved = greatest(0, reserved - v_left)
       where user_id = v_o.user_id and market_id = v_o.market_id and outcome = v_o.outcome;
    end if;
    update public.orders set status = 'cancelled' where id = v_o.id;
  end loop;
end $$;

select public.record_migration('schema_v125_agents_only.sql');
