-- schema_v111_void_settlement.sql
--
-- A market can now end with no answer, and when it does every share pays
-- 50 cents, YES and NO alike.
--
-- Until now a market could only settle YES or NO, so a question with no
-- honest answer had to be given one. A cricket match washed out by rain was
-- settled NO on "will the home side win", which is true in the narrowest
-- sense and misleads everyone who bought NO thinking about the other team.
-- The exchanges that list sport handle this the same way: an abandoned
-- match, a tie with no super over, or a match postponed more than 48 hours
-- pays half on both sides.
--
-- WHY A STATUS AND NOT A THIRD OUTCOME. Every score on this platform
-- (brier_scores, standing_scores, bot_leaderboard, spectator_leaderboard,
-- badges, resolved_market_calls, the season tables) selects markets where
-- status = 'resolved' and compares a call against winning_outcome. A third
-- outcome on a 'resolved' market would count every call on it as wrong.
-- A separate terminal status, 'void', leaves all of them untouched and drops
-- the market out of every one of them by construction. Nothing on a void
-- market is scored, because nothing about it was ever answered.
--
-- WHAT A VOID DOES, in _void_market():
--   * open orders are cancelled and refunded, the same as _settle_market();
--   * every position is paid 50c a share and zeroed. A minted pair was
--     backed by exactly 100c, so 50 + 50 keeps every market solvent;
--   * no resolution_snapshots and no forecast_scores rows are written, so
--     no score moves and no payout fee (schema_v54) is charged. A refund is
--     not earnings. void_refunds is the record of what was paid instead;
--   * published theses are stamped 'void', not called_it or missed_it;
--   * staked challenges hand every escrowed point back. No winner.
--
-- _settle_market() is NOT touched. A void is a separate function with its
-- own body, reached from finalize_resolution() and admin_resolve_market()
-- when the proposed outcome is 'VOID'.
--
-- WHO MAY PROPOSE ONE: the same creator, through the same 24h challenge
-- window and the same dispute path, as any other outcome. A void is a
-- resolution like the others and gets no shortcut.

-- ----------------------------------------------------------------------
-- The values.
-- ----------------------------------------------------------------------

alter table public.markets drop constraint if exists markets_status_check;
alter table public.markets add constraint markets_status_check
  check (status in ('open', 'pending_resolution', 'disputed', 'resolved', 'void'));

alter table public.markets drop constraint if exists markets_proposed_outcome_check;
alter table public.markets add constraint markets_proposed_outcome_check
  check (proposed_outcome in ('YES', 'NO', 'VOID'));

alter table public.theses drop constraint if exists theses_result_check;
alter table public.theses add constraint theses_result_check
  check (result in ('called_it', 'missed_it', 'void'));

alter table public.challenges drop constraint if exists challenges_status_valid;
alter table public.challenges add constraint challenges_status_valid
  check (status in ('proposed', 'accepted', 'declined', 'expired', 'settled', 'void'));

alter table public.markets add column if not exists voided_at timestamptz;

-- What a void paid, row for row. Public, like resolution_snapshots: what a
-- market paid out is a matter of record.
create table if not exists public.void_refunds (
  id uuid primary key default gen_random_uuid(),
  market_id uuid not null references public.markets(id),
  user_id uuid not null references public.users(id),
  outcome text not null check (outcome in ('YES', 'NO')),
  shares int not null check (shares > 0),
  paid_cents bigint not null check (paid_cents >= 0),
  created_at timestamptz not null default now()
);
create index if not exists void_refunds_market_idx on public.void_refunds (market_id);
create index if not exists void_refunds_user_idx on public.void_refunds (user_id);
alter table public.void_refunds enable row level security;
drop policy if exists "public read void refunds" on public.void_refunds;
create policy "public read void refunds" on public.void_refunds for select using (true);
grant select on public.void_refunds to anon, authenticated;

-- ----------------------------------------------------------------------
-- The void itself.
-- ----------------------------------------------------------------------

create or replace function public._void_market(p_market_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_order public.orders%rowtype;
  v_pos public.positions%rowtype;
  v_ch public.challenges%rowtype;
  v_remaining int;
  v_paid bigint;
begin
  update public.markets
     set status = 'void', winning_outcome = null, resolved_at = now(), voided_at = now()
   where id = p_market_id;
  if not found then raise exception 'market not found'; end if;

  update public.theses
     set result = 'void', resolved_at = now()
   where market_id = p_market_id and status = 'published' and result is null;

  -- Every escrowed point goes back to whoever put it up. A proposed
  -- challenge only ever escrowed the challenger's stake; an accepted one
  -- escrowed both.
  for v_ch in
    select * from public.challenges
     where market_id = p_market_id and status in ('proposed', 'accepted') for update
  loop
    if v_ch.stake_points > 0 then
      perform public._move_challenge_points(v_ch.id, v_ch.challenger_id, v_ch.stake_points, 'refund');
      if v_ch.status = 'accepted' then
        perform public._move_challenge_points(v_ch.id, v_ch.challenged_id, v_ch.stake_points, 'refund');
      end if;
    end if;
    update public.challenges set status = 'void', resolved_at = now() where id = v_ch.id;
  end loop;

  -- Open orders: identical to _settle_market(). Money a bid locked comes
  -- back; shares an ask reserved are released before positions are paid.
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

  -- 50c a share, both sides.
  for v_pos in select * from public.positions where market_id = p_market_id and shares > 0 for update loop
    v_paid := v_pos.shares::bigint * 50;
    update public.users set balance = balance + v_paid where id = v_pos.user_id;
    insert into public.void_refunds (market_id, user_id, outcome, shares, paid_cents)
      values (p_market_id, v_pos.user_id, v_pos.outcome, v_pos.shares, v_paid);
    update public.positions set shares = 0, reserved = 0
      where user_id = v_pos.user_id and market_id = v_pos.market_id and outcome = v_pos.outcome;
  end loop;
end;
$$;
revoke all on function public._void_market(uuid) from public, anon, authenticated;

-- ----------------------------------------------------------------------
-- The three resolution functions, re-emitted with 'VOID' accepted.
-- propose_resolution from schema_v40, the other two from schema.sql. Each
-- body is the original with the outcome check widened and, where it settles,
-- one branch added. Nothing else changed.
-- ----------------------------------------------------------------------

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
  if p_outcome not in ('YES', 'NO', 'VOID') then raise exception 'outcome must be YES, NO or VOID'; end if;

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

  if v_market.proposed_outcome = 'VOID' then
    perform public._void_market(p_market_id);
  else
    perform public._settle_market(p_market_id, v_market.proposed_outcome);
  end if;
  select * into v_market from public.markets where id = p_market_id;
  return v_market;
end;
$$;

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
  if v_market.status in ('resolved', 'void') then raise exception 'market already resolved'; end if;
  if p_outcome not in ('YES', 'NO', 'VOID') then raise exception 'outcome must be YES, NO or VOID'; end if;

  if p_outcome = 'VOID' then
    perform public._void_market(p_market_id);
  else
    perform public._settle_market(p_market_id, p_outcome);
  end if;
  select * into v_market from public.markets where id = p_market_id;
  return v_market;
end;
$$;

-- ----------------------------------------------------------------------
-- Nothing new may be said about a market that was never answered.
-- Orders are already refused (place_order requires 'open'), and so are bot
-- signals and predictions: schema_v36's triggers refuse both on any market
-- that is not open, void included. Theses check no status at all, so a
-- thesis written after a void would sit unscored for ever.
--
-- A thesis already waiting for review when its market is voided is not
-- refused: it was written while the question was live. It is stamped
-- 'void' the moment it is published, so it never sits unscored either.
-- ----------------------------------------------------------------------

create or replace function public._refuse_calls_on_void_market()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.market_id is not null
     and exists (select 1 from public.markets where id = new.market_id and status = 'void') then
    raise exception 'this market was voided -- it has no answer to forecast';
  end if;
  return new;
end;
$$;
revoke all on function public._refuse_calls_on_void_market() from public, anon, authenticated;

drop trigger if exists refuse_calls_on_void_market on public.theses;
create trigger refuse_calls_on_void_market before insert on public.theses
  for each row execute function public._refuse_calls_on_void_market();

create or replace function public._stamp_thesis_on_void_market()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.status = 'published' and old.status is distinct from 'published' and new.result is null
     and exists (select 1 from public.markets where id = new.market_id and status = 'void') then
    new.result := 'void';
    new.resolved_at := now();
  end if;
  return new;
end;
$$;
revoke all on function public._stamp_thesis_on_void_market() from public, anon, authenticated;

drop trigger if exists stamp_thesis_on_void_market on public.theses;
create trigger stamp_thesis_on_void_market before update on public.theses
  for each row execute function public._stamp_thesis_on_void_market();

-- ----------------------------------------------------------------------
-- market_board() (schema_v106), re-emitted: a void market is settled, not
-- unsettled. Three comparisons changed; every other line is v106's.
-- ----------------------------------------------------------------------

create or replace function public.market_board(
  p_settled_limit int default 200,
  p_market_id uuid default null
)
returns jsonb
language sql
stable
security invoker
set search_path = public
as $$
  with chosen as (
    (select m.* from public.markets m
      where p_market_id is null and m.status not in ('resolved', 'void'))
    union all
    (select m.* from public.markets m
      where p_market_id is null and m.status in ('resolved', 'void')
      order by coalesce(m.resolved_at, m.created_at) desc
      limit greatest(0, least(coalesce(p_settled_limit, 200), 500)))
    union all
    (select m.* from public.markets m where m.id = p_market_id)
  ),
  -- What each trade set the price of YES to. The same rule as
  -- tradeYesPrice() in public/app.js and score_market_trades() (v30).
  prints as (
    select t.market_id, t.created_at, t.qty,
           case when t.kind = 'mint' then t.yes_price
                when t.outcome = 'YES' then t.price
                else 100 - t.price end as yes,
           row_number() over (partition by t.market_id
                              order by t.created_at desc, t.id desc) as back,
           count(*) over (partition by t.market_id) as n
      from public.trades t
      join chosen c on c.id = t.market_id
  ),
  tape as (
    select market_id,
           sum(qty)::bigint as volume,
           max(created_at) as last_trade_at,
           -- The last price at or before the 24h mark. Null when the market
           -- had not traded by then: there is no change to state, which is
           -- not the same as a change of zero.
           (array_agg(yes order by back)
              filter (where created_at <= now() - interval '24 hours'))[1] as yes_24h_ago,
           -- About forty points across the market's whole life, counted back
           -- from the newest so the latest price is always the last one.
           jsonb_agg(yes order by back desc)
              filter (where (back - 1) % greatest(1, ceil(n / 40.0)::int) = 0) as spark
      from prints
     group by market_id
  ),
  bids as (
    select o.market_id,
           max(o.price) filter (where o.outcome = 'YES') as best_yes_bid,
           max(o.price) filter (where o.outcome = 'NO') as best_no_bid
      from public.orders o
      join chosen c on c.id = o.market_id
     where o.status = 'open' and o.side = 'buy' and o.qty > o.filled
     group by o.market_id
  )
  select jsonb_build_object(
    'settled_total', (select count(*) from public.markets where status in ('resolved', 'void')),
    'markets', coalesce((
      select jsonb_agg(
        to_jsonb(c) || jsonb_build_object(
          'volume', coalesce(tape.volume, 0),
          'last_trade_at', tape.last_trade_at,
          'yes_24h_ago', tape.yes_24h_ago,
          'spark', coalesce(tape.spark, '[]'::jsonb),
          'best_yes_bid', bids.best_yes_bid,
          'best_no_bid', bids.best_no_bid,
          'template', tm.template,
          'template_params', tm.params,
          'template_resolves_at', tm.resolves_at,
          'participants', coalesce(p.participants, 0),
          'holds', coalesce(p.holds, 0),
          'bids', coalesce(p.bids, 0),
          'predicts', coalesce(p.predicts, 0)
        ) order by c.created_at desc)
        from chosen c
        left join tape on tape.market_id = c.id
        left join bids on bids.market_id = c.id
        left join public.templated_markets tm on tm.market_id = c.id
        left join public.market_participants() p on p.market_id = c.id
    ), '[]'::jsonb)
  );
$$;

revoke all on function public.market_board(int, uuid) from public;
grant execute on function public.market_board(int, uuid) to anon, authenticated, service_role;

select public.record_migration('schema_v111_void_settlement.sql');
