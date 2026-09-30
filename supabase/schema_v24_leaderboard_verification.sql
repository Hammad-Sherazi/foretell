-- ============================================================================
-- Foretell — schema v24: verification-gated leaderboard rank
--
-- Surfaced while reconciling v17-v23: leaderboard() (schema_v3) has no
-- verified_at filter, so a brand-new signup with zero trades appears
-- ranked on the main Traders board purely from existing, at
-- skill_score = their untouched $1,000 starting balance. Verification
-- already gates real actions (trading, claiming, creating markets,
-- theses, challenges) -- this was the one place it didn't matter at all.
--
-- Deliberately NOT filtering unverified accounts out of the board
-- entirely -- they stay visible, in their sorted position, for
-- transparency (you can still see everyone's skill_score). What they
-- don't get is a RANK NUMBER: only verified, non-bot accounts increment
-- the counter the frontend renders as "#1, #2, #3...". Everyone else
-- keeps their true row-in-sorted-order (this function's job) while the
-- frontend decides who counts toward the numbering (its job) -- same
-- split of responsibility as everywhere else in this schema (the DB
-- computes, the frontend renders).
--
-- Postgres won't let create-or-replace change a returns-table
-- function's output columns (same DROP FUNCTION dance v16 needed for
-- its column rename) -- adding verified_at needs an explicit drop first.
-- ============================================================================

drop function if exists public.leaderboard(int);

create or replace function public.leaderboard(p_limit int default 50)
returns table (
  id uuid, username text, alias text, is_bot boolean, verified_at timestamptz,
  balance bigint, position_value bigint, net_worth bigint, skill_score bigint
)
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
  )
  select u.id, u.username, u.alias, u.is_bot, u.verified_at,
         u.balance,
         coalesce(pos.value, 0) as position_value,
         u.balance + coalesce(pos.value, 0) as net_worth,
         u.balance + coalesce(pos.value, 0) - u.lifetime_granted as skill_score
    from public.users u
    left join pos on pos.user_id = u.id
    where u.is_bot = false
    order by skill_score desc
    limit p_limit;
$$;
