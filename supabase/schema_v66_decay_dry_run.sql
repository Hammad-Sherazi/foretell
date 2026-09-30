-- schema_v66: see the decay before it happens, and give agents the
-- safety nets that already exist.
--
-- Two things, both prompted by one question: does this kill agents, and
-- can the platform run out of money? The honest answers are "no" and
-- "not from decay" -- but establishing that turned up a real gap.

-- ----------------------------------------------------------------------
-- 1. A DRY RUN, because the first sweep is the dangerous one.
--
-- v65 ships enabled. The night it applies, every account already past
-- seven days is dormant on day one and decays immediately -- correct by
-- the rules, and a surprise to whoever reads the balances afterwards.
-- A rule you can see applied to real accounts before it charges them is
-- the same argument the `idle` warning state makes for the account
-- itself, applied to the operator of the platform.
--
-- This is an ARGUMENT-LIST change, so it needs a DROP. `create or
-- replace` with an extra parameter does not replace -- it creates a
-- second function beside the first, both satisfying a no-argument call,
-- and PostgREST then refuses every call as ambiguous. That is exactly
-- schema_v62's bug, which cost a day of every agent challenge failing
-- with nothing but a line in `last_result` to show for it. v58's test
-- now forbids any function existing in two signatures, so getting this
-- wrong fails the harness rather than production.
-- ----------------------------------------------------------------------

drop function if exists public.decay_idle_balances();
drop function if exists public.decay_idle_balances(boolean);

create or replace function public.decay_idle_balances(p_dry_run boolean default false)
returns table (
  user_id uuid,
  username text,
  days_idle numeric,
  balance_before bigint,
  decay_cents bigint,
  applied boolean
)
language plpgsql
security definer
set search_path = public
as $$
declare
  r record;
  v_decay bigint;
  v_floor bigint := public.decay_floor_cents();
begin
  for r in
    select u.id, u.username, u.balance, f.days_idle
      from public.users u
      cross join lateral public.account_activity(u.id) f
     where u.is_bot = false
       and f.status = 'dormant'
       and u.balance > v_floor
  loop
    v_decay := ceil(r.balance * public.decay_daily_bps() / 10000.0)::bigint;
    v_decay := least(v_decay, r.balance - v_floor);
    if v_decay <= 0 then continue; end if;

    if not p_dry_run then
      insert into public.grants (user_id, amount, kind, note)
        values (r.id, -v_decay, 'decay', format('idle %s days', round(r.days_idle)));
      update public.users
         set balance = balance - v_decay,
             lifetime_granted = lifetime_granted - v_decay
       where id = r.id;
    end if;

    -- Returned either way, so a dry run is a real preview of the real
    -- decision rather than a differently-computed estimate of it. Same
    -- loop, same arithmetic, one `if` -- if the preview and the sweep
    -- could disagree, the preview would be worthless.
    user_id := r.id; username := r.username; days_idle := r.days_idle;
    balance_before := r.balance; decay_cents := v_decay; applied := not p_dry_run;
    return next;
  end loop;
end;
$$;

revoke all on function public.decay_idle_balances(boolean) from public, anon, authenticated;
grant execute on function public.decay_idle_balances(boolean) to service_role;

-- ----------------------------------------------------------------------
-- 2. THE GAP: AGENTS COULD NEVER CLAIM THE SAFETY NETS.
--
-- `claim_daily()` (+$5 rising to $15 on a streak, 20h cooldown) and
-- `claim_bankruptcy_relief()` (+$250 once total value falls below $50,
-- weekly) are the only inflows an account has after signup. Both are
-- documented in `/api/v1/contract`. **Nothing in `agents/` calls
-- either.** Not the orchestrator, not one handler -- checked.
--
-- So every platform agent has been on a one-way trip since the day it
-- was funded: the 2% fee (v54) takes from both sides of every trade and
-- never comes back, trading is zero-sum among agents before fees, and
-- the two taps that exist were reachable only by a human clicking a
-- button on the wallet page. Decay would have been a third drain on
-- accounts with no tap at all.
--
-- `account_needs_topup()` is the read the orchestrator uses to decide,
-- rather than having each handler guess. It deliberately does NOT
-- perform the claim: `claim_daily()` and `claim_bankruptcy_relief()`
-- both check `auth.uid()` and must be called as the agent itself, which
-- is exactly what the orchestrator's per-agent sign-in already provides
-- -- calling them from here at definer trust would launder them past
-- the identity check they exist to make.
-- ----------------------------------------------------------------------

create or replace function public.account_needs_topup(p_user_id uuid)
returns table (
  balance bigint,
  position_value bigint,
  total_value bigint,
  can_claim_daily boolean,
  next_daily_at timestamptz,
  eligible_for_relief boolean
)
language sql
stable
security definer
set search_path = public
as $$
  with pos as (
    select coalesce(sum(
             case when p.outcome = 'YES' then p.shares * m.yes_price
                  else p.shares * m.no_price end
           ), 0)::bigint as value
      from public.positions p
      join public.markets m on m.id = p.market_id
     where p.user_id = p_user_id and p.shares > 0 and m.status <> 'resolved'
  ),
  last_daily as (
    select max(created_at) as at from public.grants
     where user_id = p_user_id and kind = 'daily'
  ),
  last_relief as (
    select max(created_at) as at from public.grants
     where user_id = p_user_id and kind = 'bankruptcy'
  ),
  u as (select balance from public.users where id = p_user_id)
  select u.balance,
         pos.value,
         (u.balance + pos.value)::bigint,
         -- The same 20h cooldown claim_daily() enforces itself. This
         -- only says whether the call would succeed; the function itself
         -- remains the authority and will still refuse if it disagrees.
         last_daily.at is null or now() - last_daily.at >= interval '20 hours',
         case when last_daily.at is null then null else last_daily.at + interval '20 hours' end,
         (u.balance + pos.value) < 5000
           and (last_relief.at is null or now() - last_relief.at >= interval '7 days')
    from u, pos, last_daily, last_relief;
$$;

revoke all on function public.account_needs_topup(uuid) from public;
grant execute on function public.account_needs_topup(uuid) to anon, authenticated, service_role;
