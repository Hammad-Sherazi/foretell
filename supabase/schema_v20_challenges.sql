-- ============================================================================
-- Foretell — schema v20: head-to-head challenges (#9)
--
-- "One account explicitly challenges another's stated position on a
-- specific market -- a linked pair of positions/theses, spectatable,
-- resolves with the market, shareable as one artifact showing both calls
-- and who was right."
--
-- public.challenges links two stances on the same market: the challenged
-- account's stated outcome (optionally anchored to one of their own
-- published theses) and the challenger's opposing outcome (optionally
-- anchored to one of THEIR published theses). challenger_outcome must be
-- the opposite of challenged_outcome -- a "challenge" that agrees with
-- the target isn't one. No accept/decline step: like a thesis rebutting
-- another, this is a declarative public record, not a wager -- no money
-- moves, consistent with everything else in the social layer.
--
-- Publicly readable (select true) by design -- "spectatable, shareable"
-- is the entire point, same as templated_markets/resolution_snapshots
-- before it.
--
-- Resolution-linked winner stamping extends _settle_market() (v15/v17,
-- already extended twice) again: right after a market flips to resolved,
-- every un-stamped challenge on it gets winner_id set to whichever side
-- called the actual outcome -- exactly one side does, since the two
-- outcomes are enforced opposite.
--
-- Run this AFTER schema_v19_spectator_predictions.sql.
-- ============================================================================

create table if not exists public.challenges (
  id uuid primary key default gen_random_uuid(),
  market_id uuid not null references public.markets(id),
  challenged_id uuid not null references public.users(id),
  challenged_outcome text not null check (challenged_outcome in ('YES', 'NO')),
  challenged_thesis_id uuid references public.theses(id),
  challenger_id uuid not null references public.users(id),
  challenger_outcome text not null check (challenger_outcome in ('YES', 'NO')),
  challenger_thesis_id uuid references public.theses(id),
  winner_id uuid references public.users(id),
  resolved_at timestamptz,
  created_at timestamptz not null default now(),
  check (challenger_id <> challenged_id),
  check (challenger_outcome <> challenged_outcome)
);
create index if not exists challenges_market_idx on public.challenges (market_id, created_at desc);
create index if not exists challenges_challenger_idx on public.challenges (challenger_id);
create index if not exists challenges_challenged_idx on public.challenges (challenged_id);

alter table public.challenges enable row level security;
create policy "public read challenges" on public.challenges for select using (true);
-- No insert policy -- create_challenge() (SECURITY DEFINER) is the only
-- writer; _settle_market() is the only updater.

-- Add 'challenge' to the rate limit table -- requires at least tier 1
-- (verified), same reasoning as 'dispute': it names another specific
-- account publicly, so an unverified tier 0 account doesn't get one for
-- free the way 'comment'/'prediction' do.
create or replace function public.rate_limit_for(p_action text, p_tier int)
returns table (max_events int, window_minutes int)
language sql
immutable
as $$
  select t.max_events, t.window_minutes from (values
    ('order',      case p_tier when 0 then 0 when 1 then 30 when 2 then 120 when 3 then 300 else 0 end, 60),
    ('signal',     case p_tier when 9 then 600 else 0 end, 60),
    ('market',     case p_tier when 0 then 0 when 1 then 3 when 2 then 10 when 3 then 25 else 0 end, 1440),
    ('propose',    150, 1440), -- capability-gated in propose_market itself; this just caps volume
    ('comment',    case p_tier when 0 then 3 when 1 then 20 when 2 then 60 when 3 then 120 else 30 end, 60),
    ('claim',      case p_tier when 0 then 0 else 5 end, 1440),
    ('dispute',    case p_tier when 0 then 0 when 1 then 3 else 10 end, 1440),
    ('thesis',     case p_tier when 0 then 0 when 1 then 5 when 2 then 15 when 3 then 30 else 0 end, 1440),
    ('prediction', case p_tier when 0 then 10 when 1 then 30 when 2 then 90 when 3 then 180 else 0 end, 60),
    ('challenge',  case p_tier when 0 then 0 when 1 then 5 when 2 then 15 when 3 then 30 else 0 end, 1440)
  ) as t(action, max_events, window_minutes)
  where t.action = p_action;
$$;

create or replace function public.create_challenge(
  p_market_id uuid, p_challenged_id uuid, p_challenged_outcome text,
  p_challenged_thesis_id uuid default null, p_challenger_thesis_id uuid default null
)
returns public.challenges
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user_id uuid := auth.uid();
  v_market public.markets%rowtype;
  v_challenger_outcome text;
  v_row public.challenges%rowtype;
begin
  if v_user_id is null then raise exception 'not authenticated'; end if;
  if v_user_id = p_challenged_id then raise exception 'cannot challenge yourself'; end if;
  perform public.enforce_rate_limit('challenge');

  if p_challenged_outcome not in ('YES', 'NO') then raise exception 'outcome must be YES or NO'; end if;
  v_challenger_outcome := case when p_challenged_outcome = 'YES' then 'NO' else 'YES' end;

  select * into v_market from public.markets where id = p_market_id;
  if not found then raise exception 'market not found'; end if;
  if v_market.status = 'resolved' then raise exception 'market already resolved -- nothing left to challenge'; end if;

  if p_challenged_thesis_id is not null and not exists (
    select 1 from public.theses
      where id = p_challenged_thesis_id and author_id = p_challenged_id
        and market_id = p_market_id and status = 'published' and outcome = p_challenged_outcome
  ) then
    raise exception 'challenged thesis not found, not published, or does not match';
  end if;

  if p_challenger_thesis_id is not null and not exists (
    select 1 from public.theses
      where id = p_challenger_thesis_id and author_id = v_user_id
        and market_id = p_market_id and status = 'published' and outcome = v_challenger_outcome
  ) then
    raise exception 'your linked thesis was not found, not published, or does not match';
  end if;

  insert into public.challenges (
    market_id, challenged_id, challenged_outcome, challenged_thesis_id,
    challenger_id, challenger_outcome, challenger_thesis_id
  ) values (
    p_market_id, p_challenged_id, p_challenged_outcome, p_challenged_thesis_id,
    v_user_id, v_challenger_outcome, p_challenger_thesis_id
  ) returning * into v_row;
  return v_row;
end;
$$;

-- _settle_market(), unchanged from v17 except for the new block stamping
-- challenges.winner_id right after the market row flips to resolved.
-- Payout amounts/recipients, the resolution_snapshots insert, and the
-- theses auto-stamp are untouched.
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

  update public.theses set
    result = case when outcome = p_winning_outcome then 'called_it' else 'missed_it' end,
    resolved_at = now()
    where market_id = p_market_id and status = 'published' and result is null;

  update public.challenges set
    winner_id = case when challenger_outcome = p_winning_outcome then challenger_id else challenged_id end,
    resolved_at = now()
    where market_id = p_market_id and winner_id is null;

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

-- Read helper: one round trip per market, both calls plus linked thesis
-- titles and usernames -- avoids N+1-fetching users/theses per challenge.
create or replace function public.challenges_for_market(p_market_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', c.id,
    'challenger_id', c.challenger_id, 'challenger_username', cu.username, 'challenger_alias', cu.alias,
    'challenger_outcome', c.challenger_outcome, 'challenger_thesis_id', c.challenger_thesis_id,
    'challenger_thesis_title', ct.title,
    'challenged_id', c.challenged_id, 'challenged_username', du.username, 'challenged_alias', du.alias,
    'challenged_outcome', c.challenged_outcome, 'challenged_thesis_id', c.challenged_thesis_id,
    'challenged_thesis_title', dt.title,
    'winner_id', c.winner_id, 'resolved_at', c.resolved_at, 'created_at', c.created_at
  ) order by c.created_at desc), '[]'::jsonb)
    from public.challenges c
    join public.users cu on cu.id = c.challenger_id
    join public.users du on du.id = c.challenged_id
    left join public.theses ct on ct.id = c.challenger_thesis_id
    left join public.theses dt on dt.id = c.challenged_thesis_id
    where c.market_id = p_market_id;
$$;

-- Realtime -- ChallengeSection subscribes to this. If this errors with
-- "already a member", it's already on; check Database -> Replication.
alter publication supabase_realtime add table public.challenges;
