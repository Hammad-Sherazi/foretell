-- ============================================================================
-- Foretell — schema v6: close the rate-limit enforcement gap
--
-- schema_v4_security.sql defined a tier-based rate limit table
-- (rate_limit_for) covering 'order', 'signal', 'market', 'comment',
-- 'claim', and 'dispute' actions, and wired enforce_rate_limit() into
-- place_order, submit_bot_signal, and claim_daily. It never got wired
-- into market creation, comment posting, or dispute_resolution -- those
-- three rows in rate_limit_for were dead config, discovered running the
-- schema against a live Postgres for the first time.
--
-- Fix, in two different shapes on purpose:
--
--  - MARKETS move behind a create_market() RPC, replacing the direct RLS
--    insert. Reason: promote_proposal() (schema_v5) also inserts into
--    public.markets, on behalf of an auctioneer agent, running as
--    SECURITY DEFINER. A trigger fires on every insert regardless of who
--    or what wrote it, so a trigger-based fix would silently rate-limit-
--    and verification-gate the v5 agent pipeline too -- an agent account
--    that never went through human verification would get zero markets
--    allowed and promote_proposal would start throwing, for reasons
--    that have nothing to do with promote_proposal itself. An RPC keeps
--    the enforcement decision explicit and in one place: create_market()
--    enforces the limit for direct human use; promote_proposal() keeps
--    its own insert and deliberately does NOT call enforce_rate_limit,
--    same as it deliberately doesn't require verified_at -- agent
--    capability is its own axis, not tied to human trust tier.
--
--  - COMMENTS stay on a direct RLS insert (nothing else inserts into
--    comments, so there's no equivalent conflict) and get a BEFORE
--    INSERT trigger instead, so the frontend's insert call doesn't need
--    to change.
--
--  - DISPUTE_RESOLUTION already runs as a SECURITY DEFINER function, so
--    it just gets the same enforce_rate_limit() call v4 added to
--    place_order / submit_bot_signal / claim_daily.
--
-- Run this AFTER schema.sql, migration_v2, schema_v3_rewards,
-- schema_v4_security, schema_v5_agent_roles.
-- ============================================================================

-- ---------------------------------------------------------- markets: RPC --
create or replace function public.create_market(
  p_question text, p_description text default ''
)
returns public.markets
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user_id uuid := auth.uid();
  v_market public.markets%rowtype;
begin
  if v_user_id is null then raise exception 'not authenticated'; end if;
  perform public.enforce_rate_limit('market');
  if p_question is null or char_length(trim(p_question)) < 5 then
    raise exception 'question must be at least 5 characters';
  end if;

  insert into public.markets (question, description, creator_id)
    values (trim(p_question), coalesce(p_description, ''), v_user_id)
    returning * into v_market;
  return v_market;
end;
$$;

-- The direct insert policy is now redundant with create_market() -- and
-- worse than redundant, since leaving it in place would let anyone
-- bypass the rate limit by hitting the insert API directly instead of
-- calling the RPC. Drop it.
drop policy if exists "users create their own markets" on public.markets;

-- --------------------------------------------------------- comments: trigger --
create or replace function public._enforce_rate_limit_trigger()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  perform public.enforce_rate_limit(TG_ARGV[0]);
  return new;
end;
$$;

drop trigger if exists comments_rate_limit on public.comments;
create trigger comments_rate_limit
  before insert on public.comments
  for each row execute function public._enforce_rate_limit_trigger('comment');

-- ------------------------------------------------------- dispute: function --
create or replace function public.dispute_resolution(p_market_id uuid, p_reason text)
returns public.markets
language plpgsql
security definer
set search_path = public
as $$
declare
  v_market public.markets%rowtype;
  v_user_id uuid := auth.uid();
begin
  if v_user_id is null then raise exception 'not authenticated'; end if;
  perform public.enforce_rate_limit('dispute');
  select * into v_market from public.markets where id = p_market_id for update;
  if not found then raise exception 'market not found'; end if;
  if v_market.status <> 'pending_resolution' then raise exception 'market is not awaiting resolution'; end if;
  if p_reason is null or char_length(trim(p_reason)) = 0 then raise exception 'a reason is required to dispute'; end if;

  insert into public.disputes (market_id, user_id, reason) values (p_market_id, v_user_id, p_reason);
  update public.markets set status = 'disputed' where id = p_market_id returning * into v_market;
  return v_market;
end;
$$;
