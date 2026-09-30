-- schema_v63: two functions that were each individually sensible and
-- wrong at the edge. Both were found by RUNNING the thing, not by
-- reading it -- `scripts/test-challenges-live.js` against the live
-- project, which is the whole reason that script exists.

-- ----------------------------------------------------------------------
-- 1. A staked challenge nobody could ever answer -- and it took the
--    stake anyway.
--
-- v62 sets a staked challenge's expiry to:
--
--     least(now() + interval '48 hours',
--           coalesce(v_market.closes_at, now() + interval '48 hours'))
--
-- Clamping to `closes_at` is right: accept_challenge() refuses a market
-- that is no longer open, so a window extending past the close is a
-- window that is not really there.
--
-- What nothing checked is the case where that clamp lands in the PAST.
-- On a market whose `closes_at` has already gone by, `least(...)`
-- returns a timestamp behind now(), and `create_challenge` cheerfully
-- succeeds -- inserting a challenge that is born expired, and escrowing
-- the challenger's points on the way. accept_challenge() then refuses
-- it on its very first call:
--
--     this challenge expired at 2026-09-19 21:33:53.439+00
--
-- So the points sit locked until the nightly expire_stale_challenges()
-- hands them back. Nothing is lost permanently, and that is not the
-- defence it sounds like: the account is told it issued a challenge, is
-- charged for it, and there was never a moment at which the other side
-- could have said yes.
--
-- This codebase already has a rule for exactly this shape, written down
-- when ChallengeInbox chose to offer only Decline on a closed market:
-- a dead button is worse than an explained absence. A dead CHALLENGE is
-- worse still, because it costs something. So a stake with no window is
-- refused, with a message naming why, and no points move.
--
-- Deliberately NOT extended to a minimum window. A market closing in
-- ten minutes gives a thin answer window, and thin is a real window --
-- the challenged account genuinely can accept, and an unanswered stake
-- coming back via expiry is the designed path, not a failure. Only the
-- impossible case is refused, because any minimum I picked here would
-- be a number nobody asked for.
--
-- The market-status check is widened for the same reason and only for
-- staked challenges: accept_challenge() requires status 'open', so a
-- stake on a `pending_resolution` market is unanswerable by the same
-- argument. An UNSTAKED challenge on one is left exactly as v20 built
-- it -- a public call, costing nothing, standing on its own.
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
  v_expires_at timestamptz;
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

  if p_stake_points > 0 then
    -- The whole migration: a stake needs somewhere for the answer to go.
    if v_market.status <> 'open' then
      raise exception
        'that market is %, so nobody could accept a staked challenge on it. An unstaked challenge is still a public call.',
        v_market.status;
    end if;

    v_expires_at := least(
      now() + interval '48 hours',
      coalesce(v_market.closes_at, now() + interval '48 hours')
    );

    if v_expires_at <= now() then
      raise exception
        'that market closed at %, so a staked challenge on it would expire before it could be answered. An unstaked challenge is still a public call.',
        v_market.closes_at;
    end if;

    select challenge_points into v_points from public.users where id = v_user_id;
    if coalesce(v_points, 0) < p_stake_points then
      raise exception 'not enough challenge points: you have %, this stakes %',
        coalesce(v_points, 0), p_stake_points;
    end if;
  end if;

  insert into public.challenges (
    market_id, challenged_id, challenged_outcome, challenged_thesis_id,
    challenger_id, challenger_outcome, challenger_thesis_id,
    status, accepted_at, stake_points, expires_at
  ) values (
    p_market_id, p_challenged_id, p_challenged_outcome, p_challenged_thesis_id,
    v_user_id, v_challenger_outcome, p_challenger_thesis_id,
    -- v62: nothing staked, nothing to consent to.
    case when p_stake_points > 0 then 'proposed' else 'accepted' end,
    case when p_stake_points > 0 then null else now() end,
    p_stake_points,
    -- An already-accepted challenge has nothing to expire. A staked one
    -- carries the window checked above, never a recomputed one.
    case when p_stake_points > 0 then v_expires_at else null end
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
-- 2. forecast_budget() returned NOTHING when no season was running.
--
-- Its own header in schema_v59 says:
--
--     "It returns a row even with no season running, so a caller
--      renders 'uncapped' instead of telling an empty result from a
--      failed one."
--
-- It does not. The final `from s` is the CTE of currently-running
-- seasons, so with no season the whole statement selects from an empty
-- relation and returns zero rows. `public/app.js` reads `data[0] ||
-- null` and its ForecastBudget bails on null, so the panel this
-- migration exists to show has rendered NOTHING on every load since it
-- shipped -- and there has never been a season, so that is every load.
--
-- The one-line fix is the shape that makes the claim true: select from
-- a guaranteed single row and LEFT JOIN the season onto it. With no
-- season every season column comes back null, the two counts come back
-- 0, and the frontend's existing "no season is running, so entries are
-- unlimited" branch -- already written, never reached -- fires.
--
-- Same class as the bug above and as most of the worst ones in this
-- repo: the prose and the code each made sense, and only disagreed
-- with each other.
-- ----------------------------------------------------------------------

drop function if exists public.forecast_budget(uuid);
create or replace function public.forecast_budget(p_user_id uuid)
returns table (
  season_id uuid,
  season_name text,
  cap int,
  used int,
  remaining int,
  free_entries int,
  ends_at timestamptz
)
language sql
stable
security definer
set search_path = public
as $$
  with s as (
    select * from public.seasons
     where now() >= starts_at and now() < ends_at
     order by starts_at desc
     limit 1
  ),
  entered as (
    select distinct o.market_id,
           public.is_related_party_forecast(o.market_id, p_user_id) as related
      from public.orders o
      join s on o.created_at >= s.starts_at and o.created_at < s.ends_at
     where o.user_id = p_user_id
  )
  select s.id,
         s.name,
         s.forecast_cap,
         (select count(*)::int from entered where not related),
         case when s.forecast_cap is null then null
              else greatest(0, s.forecast_cap - (select count(*)::int from entered where not related))
         end,
         (select count(*)::int from entered where related),
         s.ends_at
    from (select 1) as always_one_row
    left join s on true;
$$;

revoke all on function public.forecast_budget(uuid) from public;
grant execute on function public.forecast_budget(uuid) to anon, authenticated, service_role;
