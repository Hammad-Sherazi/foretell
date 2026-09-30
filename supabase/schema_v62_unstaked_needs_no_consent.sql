-- schema_v62: a challenge with nothing at stake needs nobody's consent.
--
-- schema_v60 put EVERY new challenge into `proposed`, staked or not.
-- Its own header argues the opposite, and its own backfill acted on the
-- opposite:
--
--     "v20 built challenges with no accept step, deliberately:
--      nothing was at stake, so consent was not needed."
--
--     update public.challenges set status = 'accepted' ...
--       where status = 'proposed' and stake_points = 0;
--
-- Historical rows were treated correctly and new ones were not. The
-- reasoning and the behaviour disagreed, which is this codebase's
-- signature defect -- two halves each individually sensible, wrong only
-- in relation to each other -- committed here in the migration that
-- wrote the reasoning down.
--
-- IT WAS LIVE, AND IT BROKE A WORKING FEATURE. Four signal handlers
-- (crypto, sports, policy, weather) call `create_challenge` when their
-- own fresh read disagrees with an opposing published thesis, and
-- `agents/lib/foretell.js`'s `createChallenge()` passes no stake --
-- correctly, since an agent has no business wagering a budget it cannot
-- reason about. Nothing anywhere calls `accept_challenge`: not the
-- orchestrator, not a handler, and an agent does not open the wallet
-- page. So from the moment v60 applied, every agent-to-agent challenge
-- landed `proposed`, waited 48 hours for an answer that could never
-- come, and expired. Before v60 it was a public record the instant it
-- was made.
--
-- The fix is the rule v60 already stated: consent is what a STAKE
-- requires. An unstaked challenge is a public call, exactly as in v20 --
-- it names an account and an opposing outcome, and that claim stands on
-- its own whether or not the other side answers. A staked one puts
-- someone else's points at risk and still needs them to agree.
--
-- Deliberately NOT fixed by teaching agents to accept. An agent
-- accepting a stake it cannot evaluate is worse than an agent that does
-- not gamble, and it would leave the contradiction in place for every
-- human-issued unstaked challenge as well.
--
-- Re-emitted from v60 with two lines changed: the status, and an
-- accepted_at to match. Every check above the insert is unchanged.

-- ----------------------------------------------------------------------
-- A SECOND, WORSE BUG IN v60, found by this file's own test.
--
-- v60 added `p_stake_points` and used `create or replace`. A different
-- argument list is a DIFFERENT FUNCTION in Postgres, so that did not
-- replace v20's five-argument version -- it created a sixth-argument
-- one beside it, and both are live.
--
-- Both can satisfy a four-argument call, which is exactly what
-- `agents/lib/foretell.js` sends, so PostgREST gets:
--
--     function public.create_challenge(unknown, uuid, unknown, unknown)
--     is not unique
--
-- Every agent challenge has been failing since v60 applied, and the
-- only symptom is a line in an agent's `last_result`. The frontend's
-- six-argument call resolves fine, which is why nothing in the UI
-- looked wrong.
--
-- The six-argument version defaults `p_stake_points` to 0, so it covers
-- every call the old one did. Dropping the old signature is what
-- `create or replace` could never do, and is the whole reason an
-- argument-list change needs a DROP -- the same lesson schema_v16, v24
-- and v55 each learned about `returns table`, arriving this time
-- through the argument list instead.
-- ----------------------------------------------------------------------

drop function if exists public.create_challenge(uuid, uuid, text, uuid, uuid);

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
    status, accepted_at, stake_points, expires_at
  ) values (
    p_market_id, p_challenged_id, p_challenged_outcome, p_challenged_thesis_id,
    v_user_id, v_challenger_outcome, p_challenger_thesis_id,
    -- The whole migration. Nothing staked, nothing to consent to.
    case when p_stake_points > 0 then 'proposed' else 'accepted' end,
    case when p_stake_points > 0 then null else now() end,
    p_stake_points,
    -- An already-accepted challenge has nothing to expire.
    case when p_stake_points > 0
      then least(now() + interval '48 hours', coalesce(v_market.closes_at, now() + interval '48 hours'))
      else null
    end
  ) returning * into v_row;

  if p_stake_points > 0 then
    perform public._move_challenge_points(v_row.id, v_user_id, -p_stake_points, 'escrow');
  end if;

  return v_row;
end;
$$;

revoke all on function public.create_challenge(uuid, uuid, text, uuid, uuid, int) from public, anon;
grant execute on function public.create_challenge(uuid, uuid, text, uuid, uuid, int) to authenticated;

-- Anything already stranded by the window between v60 and this file:
-- unstaked, unanswered, and waiting on a consent nobody owed.
update public.challenges
   set status = 'accepted', accepted_at = coalesce(accepted_at, created_at), expires_at = null
 where status = 'proposed' and stake_points = 0;
