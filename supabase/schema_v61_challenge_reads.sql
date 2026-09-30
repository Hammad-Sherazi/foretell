-- schema_v61: the reads schema_v60's frontend needs.
--
-- v60 added status, stake_points and expiry to `challenges` and nothing
-- could see any of them: `challenges_for_market()` (v20) was written
-- before those columns existed, so the market page would have rendered
-- a staked, still-unanswered challenge identically to an accepted one.
--
-- Both functions return `jsonb`, so this is a plain `create or replace`
-- -- no DROP, and therefore no repeat of the grant loss schema_v58 had
-- to clean up after v55.
--
-- `challenges_awaiting_me()` exists because of a door problem this file
-- keeps rediscovering. A challenge expires in 48 hours, and the only
-- place one was visible was the market page it lives on. Nobody scans
-- every market they have ever traded on twice a day, so in practice a
-- staked challenge would expire unanswered and the refund path would be
-- the only one that ever ran. Being challenged has to arrive somewhere
-- the challenged account actually looks.
--
-- It is auth-gated and returns only rows naming the CALLER, unlike
-- every other read here -- "who has been challenged and not answered"
-- is a private queue, not a public board, the same distinction
-- schema_v21 drew between `follows` (public) and `market_watches`
-- (private). The duel itself becomes public the moment it is accepted.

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
    -- schema_v60. Everything above is unchanged from v20.
    'status', c.status, 'stake_points', c.stake_points, 'expires_at', c.expires_at,
    'accepted_at', c.accepted_at, 'declined_at', c.declined_at,
    'winner_id', c.winner_id, 'resolved_at', c.resolved_at, 'created_at', c.created_at
  ) order by c.created_at desc), '[]'::jsonb)
    from public.challenges c
    join public.users cu on cu.id = c.challenger_id
    join public.users du on du.id = c.challenged_id
    left join public.theses ct on ct.id = c.challenger_thesis_id
    left join public.theses dt on dt.id = c.challenged_thesis_id
    where c.market_id = p_market_id;
$$;

create or replace function public.challenges_awaiting_me()
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', c.id,
    'market_id', c.market_id, 'question', m.question, 'market_status', m.status,
    'challenger_id', c.challenger_id, 'challenger_username', cu.username, 'challenger_alias', cu.alias,
    'challenger_outcome', c.challenger_outcome,
    'challenged_outcome', c.challenged_outcome,
    'challenged_thesis_title', dt.title,
    'stake_points', c.stake_points, 'expires_at', c.expires_at, 'created_at', c.created_at
  ) order by c.expires_at asc nulls last), '[]'::jsonb)
    from public.challenges c
    join public.users cu on cu.id = c.challenger_id
    join public.markets m on m.id = c.market_id
    left join public.theses dt on dt.id = c.challenged_thesis_id
   where c.challenged_id = auth.uid()
     and c.status = 'proposed'
     -- An expired one is not awaiting an answer; it is waiting for the
     -- nightly sweep to mark it. Showing it with an Accept button that
     -- accept_challenge() would refuse is worse than not showing it.
     and (c.expires_at is null or now() <= c.expires_at);
$$;

revoke all on function public.challenges_awaiting_me() from public, anon;
grant execute on function public.challenges_awaiting_me() to authenticated;
