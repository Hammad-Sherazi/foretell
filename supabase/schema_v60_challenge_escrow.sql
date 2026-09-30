-- schema_v60: a challenge someone has to accept, backed by a stake.
--
-- schema_v20 built challenges as a declarative public record with no
-- accept step, deliberately: nothing was at stake, so consent was not
-- needed. Staking changes that completely. A one-sided staked challenge
-- spends somebody else's reputation without asking, so this adds the
-- accept step v20 was right to leave out.
--
-- THE DESIGN PROBLEM, AND THE DECISION.
--
-- Standing is a COMPUTED SCORE -- avg_composite over forecast_scores,
-- recalculated on every read. There is nothing to escrow. Escrow needs a
-- balance, and this schema has exactly one (play money), which is the
-- thing we are explicitly trying not to lean on.
--
-- So `users.challenge_points` is a new, finite stake currency. Two
-- things it is NOT, both enforced rather than promised:
--
--   * Not a ranking input. It appears in no scoring function --
--     score_forecast, standing_scores, brier_scores, leaderboard and
--     skill_score are untouched and must stay that way. A test scans
--     pg_proc to make sure. The whole discipline of this codebase is one
--     scoring path; this is a budget, the same KIND of object as
--     schema_v59's forecast cap, not a second score.
--   * Not money. It buys nothing, converts to nothing, and settlement of
--     a market still pays exactly $1 a share out of collateral.
--
-- What it does is make challenging finite. Without a pool, challenging
-- is free, and free means challenge everybody -- which is how the
-- mechanic dies in a week.
--
-- Points come from a fixed allocation plus winnings. Deliberately NOT
-- derived from Brier or composite: deriving them would make this a
-- second score wearing a budget's clothes. It does become a real
-- head-to-head record over time -- a good challenger accumulates, a bad
-- one runs out -- and that is intended and honest, as long as it stays
-- out of the forecasting score.
--
-- _settle_market() IS NOT TOUCHED. It already stamps winner_id on every
-- un-stamped challenge when a market resolves. The points move in a
-- BEFORE UPDATE trigger on `challenges` that fires when winner_id goes
-- from null to set -- the same "react to what already landed rather than
-- thread a side-effect through the most sensitive function in the
-- schema" reasoning as schema_v23, v36 and v54. BEFORE rather than AFTER
-- so the row's own status can be set by assigning to NEW, with no
-- self-update recursion.
--
-- winner_id is still stamped on challenges that were never accepted. It
-- simply means "who called the actual outcome", which is true either
-- way. Points move only for an accepted one, and `status` carries that
-- distinction rather than the absence of a winner implying it.

alter table public.users
  add column if not exists challenge_points int not null default 100;

comment on column public.users.challenge_points is
  'Finite stake budget for head-to-head challenges (schema_v60). Never '
  'an input to any score or leaderboard, and not convertible to balance.';

alter table public.challenges
  add column if not exists status text not null default 'proposed',
  add column if not exists stake_points int not null default 0,
  add column if not exists expires_at timestamptz,
  add column if not exists accepted_at timestamptz,
  add column if not exists declined_at timestamptz;

alter table public.challenges drop constraint if exists challenges_status_valid;
alter table public.challenges add constraint challenges_status_valid
  check (status in ('proposed', 'accepted', 'declined', 'expired', 'settled'));

alter table public.challenges drop constraint if exists challenges_stake_non_negative;
alter table public.challenges add constraint challenges_stake_non_negative
  check (stake_points >= 0);

-- Every rows that existed before this migration was a v20 declarative
-- challenge with nothing staked. Calling those 'proposed' would put them
-- in a queue awaiting an answer that nobody was ever asked for, so they
-- are marked 'accepted' at zero stake: a real, mutual, public record,
-- which is exactly what v20 built them to be.
update public.challenges
   set status = 'accepted', accepted_at = coalesce(accepted_at, created_at)
 where status = 'proposed' and stake_points = 0 and created_at < now();

-- ----------------------------------------------------------------------
-- The ledger. Same reasoning as platform_fees (v54): a balance that
-- moves with no record of why is not auditable, and this one is meant to
-- be a public record.
-- ----------------------------------------------------------------------

create table if not exists public.challenge_ledger (
  id uuid primary key default gen_random_uuid(),
  challenge_id uuid not null references public.challenges(id),
  user_id uuid not null references public.users(id),
  delta int not null,
  reason text not null check (reason in ('escrow', 'refund', 'win', 'loss')),
  created_at timestamptz not null default now()
);
create index if not exists challenge_ledger_user_idx on public.challenge_ledger (user_id, created_at desc);
create index if not exists challenge_ledger_challenge_idx on public.challenge_ledger (challenge_id);

alter table public.challenge_ledger enable row level security;
create policy "public read challenge ledger" on public.challenge_ledger for select using (true);
-- No insert policy: the SECURITY DEFINER functions below are the only writers.

-- ----------------------------------------------------------------------

create or replace function public._move_challenge_points(
  p_challenge_id uuid, p_user_id uuid, p_delta int, p_reason text
)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  update public.users
     set challenge_points = challenge_points + p_delta
   where id = p_user_id;
  insert into public.challenge_ledger (challenge_id, user_id, delta, reason)
  values (p_challenge_id, p_user_id, p_delta, p_reason);
end;
$$;

revoke all on function public._move_challenge_points(uuid, uuid, int, text)
  from public, anon, authenticated;

-- ----------------------------------------------------------------------
-- create_challenge(), re-emitted from v20 with the stake added.
--
-- Re-emitted rather than wrapped because the signature gains a
-- parameter. Every v20 check below is byte-for-byte unchanged; the new
-- lines are the stake validation, the escrow, and the status/expiry.
-- The new argument is defaulted, so an existing caller passing five
-- arguments still creates a zero-stake challenge exactly as before.
-- ----------------------------------------------------------------------

create or replace function public.create_challenge(
  p_market_id uuid, p_challenged_id uuid, p_challenged_outcome text,
  p_challenged_thesis_id uuid default null, p_challenger_thesis_id uuid default null,
  p_stake_points int default 0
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
  v_points int;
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

  if p_stake_points < 0 then raise exception 'a stake cannot be negative'; end if;

  -- Escrowed at creation, not at settlement. Otherwise the same points
  -- back fifty simultaneous challenges and only the first one that
  -- settles is actually covered -- the same reasoning that makes a mint
  -- lock $1 of collateral up front rather than promising it later.
  if p_stake_points > 0 then
    select challenge_points into v_points from public.users where id = v_user_id;
    if coalesce(v_points, 0) < p_stake_points then
      raise exception 'not enough challenge points: you have %, this stakes %',
        coalesce(v_points, 0), p_stake_points;
    end if;
  end if;

  insert into public.challenges (
    market_id, challenged_id, challenged_outcome, challenged_thesis_id,
    challenger_id, challenger_outcome, challenger_thesis_id,
    status, stake_points, expires_at
  ) values (
    p_market_id, p_challenged_id, p_challenged_outcome, p_challenged_thesis_id,
    v_user_id, v_challenger_outcome, p_challenger_thesis_id,
    'proposed', p_stake_points,
    least(now() + interval '48 hours', coalesce(v_market.closes_at, now() + interval '48 hours'))
  ) returning * into v_row;

  if p_stake_points > 0 then
    perform public._move_challenge_points(v_row.id, v_user_id, -p_stake_points, 'escrow');
  end if;

  return v_row;
end;
$$;

revoke all on function public.create_challenge(uuid, uuid, text, uuid, uuid, int) from public, anon;
grant execute on function public.create_challenge(uuid, uuid, text, uuid, uuid, int) to authenticated;

-- ----------------------------------------------------------------------
-- Accept / decline. Only the challenged account, and only once.
--
-- Declining is a normal, public outcome rather than a failure. If ducking
-- were invisible the mechanic dies immediately: challenge the weak, and
-- nobody ever answers. challenge_record() below reports the rate.
-- ----------------------------------------------------------------------

create or replace function public.accept_challenge(p_challenge_id uuid)
returns public.challenges
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user_id uuid := auth.uid();
  v_row public.challenges%rowtype;
  v_points int;
  v_market_status text;
begin
  if v_user_id is null then raise exception 'not authenticated'; end if;

  select * into v_row from public.challenges where id = p_challenge_id for update;
  if not found then raise exception 'challenge not found'; end if;
  if v_row.challenged_id <> v_user_id then
    raise exception 'only the account that was challenged can answer this';
  end if;
  if v_row.status <> 'proposed' then
    raise exception 'this challenge was already %', v_row.status;
  end if;
  if v_row.expires_at is not null and now() > v_row.expires_at then
    raise exception 'this challenge expired at %', v_row.expires_at;
  end if;

  select status into v_market_status from public.markets where id = v_row.market_id;
  if v_market_status <> 'open' then
    raise exception 'that market is no longer open -- nothing left to answer';
  end if;

  if v_row.stake_points > 0 then
    select challenge_points into v_points from public.users where id = v_user_id;
    if coalesce(v_points, 0) < v_row.stake_points then
      raise exception 'not enough challenge points to match: you have %, this stakes %',
        coalesce(v_points, 0), v_row.stake_points;
    end if;
    perform public._move_challenge_points(v_row.id, v_user_id, -v_row.stake_points, 'escrow');
  end if;

  update public.challenges
     set status = 'accepted', accepted_at = now()
   where id = p_challenge_id
  returning * into v_row;
  return v_row;
end;
$$;

create or replace function public.decline_challenge(p_challenge_id uuid)
returns public.challenges
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user_id uuid := auth.uid();
  v_row public.challenges%rowtype;
begin
  if v_user_id is null then raise exception 'not authenticated'; end if;

  select * into v_row from public.challenges where id = p_challenge_id for update;
  if not found then raise exception 'challenge not found'; end if;
  if v_row.challenged_id <> v_user_id then
    raise exception 'only the account that was challenged can answer this';
  end if;
  if v_row.status <> 'proposed' then
    raise exception 'this challenge was already %', v_row.status;
  end if;

  if v_row.stake_points > 0 then
    perform public._move_challenge_points(
      v_row.id, v_row.challenger_id, v_row.stake_points, 'refund');
  end if;

  update public.challenges
     set status = 'declined', declined_at = now()
   where id = p_challenge_id
  returning * into v_row;
  return v_row;
end;
$$;

revoke all on function public.accept_challenge(uuid) from public, anon;
revoke all on function public.decline_challenge(uuid) from public, anon;
grant execute on function public.accept_challenge(uuid) to authenticated;
grant execute on function public.decline_challenge(uuid) to authenticated;

-- ----------------------------------------------------------------------
-- Expiry. Ungated and deterministic, same pattern as snapshot_accounts()
-- and recompute_badges() -- safe to call from an unauthenticated cron.
-- Without it an ignored challenge holds the challenger's stake forever.
-- ----------------------------------------------------------------------

create or replace function public.expire_stale_challenges()
returns int
language plpgsql
security definer
set search_path = public
as $$
declare
  r record;
  v_count int := 0;
begin
  for r in
    select * from public.challenges
     where status = 'proposed'
       and expires_at is not null
       and now() > expires_at
  loop
    if r.stake_points > 0 then
      perform public._move_challenge_points(r.id, r.challenger_id, r.stake_points, 'refund');
    end if;
    update public.challenges set status = 'expired' where id = r.id;
    v_count := v_count + 1;
  end loop;
  return v_count;
end;
$$;

revoke all on function public.expire_stale_challenges() from public, anon, authenticated;
grant execute on function public.expire_stale_challenges() to service_role;

-- ----------------------------------------------------------------------
-- Settlement of the pot, reacting to what _settle_market() already wrote.
-- ----------------------------------------------------------------------

create or replace function public.settle_challenge_stake()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_loser uuid;
begin
  -- Only the moment a winner first lands, and only for a duel both
  -- sides agreed to. A 'proposed', 'declined' or 'expired' challenge
  -- still gets winner_id stamped by _settle_market() -- that is just
  -- "who called it right" -- but no points move, because no duel
  -- happened.
  if new.winner_id is null or old.winner_id is not null then
    return new;
  end if;
  if old.status <> 'accepted' or new.stake_points = 0 then
    return new;
  end if;

  v_loser := case when new.winner_id = new.challenger_id
                  then new.challenged_id else new.challenger_id end;

  -- Both sides escrowed stake_points, so the winner takes back its own
  -- plus the loser's: 2x in, 2x out, and the ledger nets to zero across
  -- the pair.
  perform public._move_challenge_points(new.id, new.winner_id, new.stake_points * 2, 'win');
  perform public._move_challenge_points(new.id, v_loser, 0, 'loss');

  new.status := 'settled';
  return new;
end;
$$;

revoke all on function public.settle_challenge_stake() from public, anon, authenticated;

drop trigger if exists challenges_settle_stake on public.challenges;
create trigger challenges_settle_stake
  before update on public.challenges
  for each row execute function public.settle_challenge_stake();

-- ----------------------------------------------------------------------
-- The public record, including the decline rate.
-- ----------------------------------------------------------------------

drop function if exists public.challenge_record(uuid);
create or replace function public.challenge_record(p_user_id uuid)
returns table (
  points int,
  issued int,
  received int,
  accepted int,
  declined int,
  won int,
  lost int,
  decline_rate numeric
)
language sql
stable
security definer
set search_path = public
as $$
  with mine as (
    select * from public.challenges
     where challenger_id = p_user_id or challenged_id = p_user_id
  ),
  faced as (
    select * from mine where challenged_id = p_user_id
                         and status in ('accepted', 'declined', 'settled')
  )
  select
    (select challenge_points from public.users where id = p_user_id),
    (select count(*)::int from mine where challenger_id = p_user_id),
    (select count(*)::int from mine where challenged_id = p_user_id),
    (select count(*)::int from faced where status in ('accepted', 'settled')),
    (select count(*)::int from faced where status = 'declined'),
    (select count(*)::int from mine where status = 'settled' and winner_id = p_user_id),
    (select count(*)::int from mine where status = 'settled'
       and winner_id is not null and winner_id <> p_user_id),
    case when (select count(*) from faced) = 0 then null
         else round((select count(*) from faced where status = 'declined')::numeric
                    / (select count(*) from faced), 4)
    end;
$$;

revoke all on function public.challenge_record(uuid) from public;
grant execute on function public.challenge_record(uuid) to anon, authenticated, service_role;
