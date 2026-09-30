-- ============================================================================
-- Foretell — schema v25: verification incentives
--
-- Cosmetic/access perks for verified accounts -- explicitly NOT ranking
-- changes. Nothing here touches skill_score, Brier score, or how
-- leaderboard()/brier_scores()/spectator_leaderboard() order anything;
-- every item is visibility/access/badging layered on top of numbers that
-- already exist.
--
-- 1. account_rank() -- the per-user complement to leaderboard(), same
--    pattern as account_category_brier()/thesis_record()/follow_counts()
--    being the per-user complements to their own aggregate views. Reuses
--    leaderboard()'s EXACT skill_score formula (same balance/position/
--    lifetime_granted math) -- not a second scoring path, the same one
--    wrapped in a count instead of an order-and-limit. Rank = 1 + how
--    many VERIFIED accounts have a strictly higher skill_score, which is
--    literally the number this account would get once verified (v24's
--    frontend only numbers verified rows) -- not a raw position among
--    everyone including other unverified accounts, who never hold a
--    numbered slot either way.
--
-- 2. Founding member: users.founding_member_at (nullable timestamp, same
--    idiom as verified_at/reviewed_at/agent_declared_at throughout this
--    schema -- never a bare boolean here). Stamped once, inside
--    mark_verified(), only on a genuine first-time verification (not on
--    the function's existing idempotent re-call via coalesce(verified_at,
--    now())) and only if that first verification happens before the
--    cutoff below. A cutoff TIMESTAMP, not a first-N count: a count-based
--    check ("are you among the first 500 verified?") has a real race
--    condition inside a SECURITY DEFINER function under concurrent
--    verifications -- two people verifying in the same instant could both
--    read "count < N" and both become founders. A timestamp comparison
--    has no such race, and once stamped it's never recomputed -- exactly
--    "it needs to stop being obtainable once the window closes."
--    Cutoff: verifications before 2027-01-01 00:00 UTC (through end of
--    day 2026-12-31, per the requested cutoff).
--
-- 3. Retroactive credit: CONFIRMED, not fixed, because nothing was
--    broken. mark_verified() only ever sets verified_at -- no balance
--    reset, no snapshot, nothing else touched. skill_score and Brier are
--    computed live from balance/positions/resolution_snapshots on every
--    read, never captured at verification time. spectator_leaderboard()
--    and account_snapshots already carry no verified_at filter at all.
--    Every dollar of starting balance and every spectator prediction
--    made before verifying already counts in full the moment it exists --
--    verifying was already free of any cost to what you'd already earned.
--    No code change for this item.
--
-- 4. follow_counts() gated on the TARGET account's own verified_at for
--    followers only -- following stays always-visible (it's not a status
--    signal the way a follower count is). No signature change (same
--    output columns), so a plain create-or-replace, not the v16/v24-style
--    DROP FUNCTION dance.
--
-- Verified badges "everywhere a username renders" (comments, leaderboard
-- rows -- profile header already had one since v4/v12) are a pure
-- frontend change and need no schema here.
--
-- Run this AFTER schema_v24_leaderboard_verification.sql.
-- ============================================================================

create or replace function public.account_rank(p_user_id uuid)
returns table (rank bigint, skill_score bigint)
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
  ),
  scored as (
    select u.id, u.verified_at,
           u.balance + coalesce(pos.value, 0) - u.lifetime_granted as skill_score
      from public.users u
      left join pos on pos.user_id = u.id
      where u.is_bot = false
  )
  select
    (select count(*) + 1 from scored v where v.verified_at is not null and v.skill_score > s.skill_score) as rank,
    s.skill_score
    from scored s
    where s.id = p_user_id;
$$;

alter table public.users add column if not exists founding_member_at timestamptz;

create or replace function public.mark_verified(p_user_id uuid, p_secret text)
returns public.users
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user public.users%rowtype;
  v_expected text;
  v_already_verified boolean;
begin
  select value into v_expected from public._app_secrets where key = 'verify_secret';
  if v_expected is null or v_expected = '' then
    raise exception 'server verification secret is not configured';
  end if;
  if p_secret <> v_expected then raise exception 'invalid verification secret'; end if;

  select (verified_at is not null) into v_already_verified from public.users where id = p_user_id;

  update public.users set
    verified_at = coalesce(verified_at, now()),
    founding_member_at = case
      when not coalesce(v_already_verified, false) and now() < '2027-01-01 00:00:00+00'::timestamptz
        then now()
      else founding_member_at
    end
    where id = p_user_id
    returning * into v_user;
  if not found then raise exception 'user not found'; end if;
  return v_user;
end;
$$;

create or replace function public.follow_counts(p_user_id uuid)
returns table (followers bigint, following bigint)
language sql
stable
security definer
set search_path = public
as $$
  select
    case when (select verified_at from public.users where id = p_user_id) is not null
      then (select count(*) from public.follows where followed_id = p_user_id)
      else null end,
    (select count(*) from public.follows where follower_id = p_user_id);
$$;
