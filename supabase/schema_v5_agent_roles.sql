-- ============================================================================
-- Foretell — schema v5: functional agent roles
--
-- Distinct from is_bot (trading-signal-only). These are capability flags
-- for accounts that DO things: propose markets, promote them, or triage
-- moderation. An account can hold any combination -- a research agent is
-- very naturally also is_bot=true, submitting signals on the markets it
-- researched. Auctioneer and admin-assist agents don't need is_bot at
-- all, since they never touch money either way.
--
-- Deliberate asymmetry: propose/promote are direct-execute (bounded,
-- reversible-ish, no payout). Anything touching a payout or a ban stays
-- recommend-only for agents -- a human clicks approve. See
-- agent_recommendations below for why.
--
-- Run this AFTER schema.sql, migration_v2, schema_v3_rewards, schema_v4_security.
-- ============================================================================

alter table public.users add column if not exists can_propose_markets boolean not null default false;
alter table public.users add column if not exists can_promote_markets boolean not null default false;
alter table public.users add column if not exists can_assist_admin boolean not null default false;
alter table public.users add column if not exists agent_label text; -- e.g. 'research', 'auctioneer' -- descriptive only

-- ================================================================
-- MARKET PROPOSALS: research -> queue -> auctioneer decides
-- ================================================================
create table if not exists public.market_proposals (
  id uuid primary key default gen_random_uuid(),
  question text not null,
  description text not null default '',
  research_note text,          -- the research agent's supporting reasoning/sources
  proposed_by uuid not null references public.users(id),
  status text not null default 'pending' check (status in ('pending', 'promoted', 'rejected')),
  promoted_market_id uuid references public.markets(id),
  reviewed_by uuid references public.users(id),
  review_note text,
  created_at timestamptz not null default now(),
  reviewed_at timestamptz
);
create index if not exists market_proposals_status_idx on public.market_proposals (status, created_at desc);

alter table public.market_proposals enable row level security;
create policy "public read proposals" on public.market_proposals for select using (true);
-- Insert/update happen only via the RPCs below, which check capability
-- flags themselves.

create or replace function public.propose_market(p_question text, p_description text default '', p_research_note text default null)
returns public.market_proposals
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user_id uuid := auth.uid();
  v_can boolean;
  v_row public.market_proposals%rowtype;
begin
  if v_user_id is null then raise exception 'not authenticated'; end if;
  select can_propose_markets into v_can from public.users where id = v_user_id;
  if not coalesce(v_can, false) then raise exception 'this account is not authorized to propose markets'; end if;
  perform public.enforce_rate_limit('propose');
  if p_question is null or char_length(trim(p_question)) < 5 then
    raise exception 'question must be at least 5 characters';
  end if;

  insert into public.market_proposals (question, description, research_note, proposed_by)
    values (trim(p_question), coalesce(p_description, ''), p_research_note, v_user_id)
    returning * into v_row;
  return v_row;
end;
$$;

create or replace function public.promote_proposal(
  p_proposal_id uuid, p_question_override text default null, p_description_override text default null
)
returns public.markets
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user_id uuid := auth.uid();
  v_can boolean;
  v_proposal public.market_proposals%rowtype;
  v_market public.markets%rowtype;
begin
  if v_user_id is null then raise exception 'not authenticated'; end if;
  select can_promote_markets into v_can from public.users where id = v_user_id;
  if not coalesce(v_can, false) then raise exception 'this account is not authorized to promote proposals'; end if;

  select * into v_proposal from public.market_proposals where id = p_proposal_id for update;
  if not found then raise exception 'proposal not found'; end if;
  if v_proposal.status <> 'pending' then raise exception 'proposal already reviewed'; end if;

  insert into public.markets (question, description, creator_id)
    values (coalesce(p_question_override, v_proposal.question), coalesce(p_description_override, v_proposal.description), v_user_id)
    returning * into v_market;

  update public.market_proposals set
    status = 'promoted', promoted_market_id = v_market.id, reviewed_by = v_user_id, reviewed_at = now()
    where id = p_proposal_id;

  return v_market;
end;
$$;

create or replace function public.reject_proposal(p_proposal_id uuid, p_reason text default null)
returns public.market_proposals
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user_id uuid := auth.uid();
  v_can boolean;
  v_row public.market_proposals%rowtype;
begin
  if v_user_id is null then raise exception 'not authenticated'; end if;
  select can_promote_markets into v_can from public.users where id = v_user_id;
  if not coalesce(v_can, false) then raise exception 'this account is not authorized to review proposals'; end if;

  update public.market_proposals set
    status = 'rejected', review_note = p_reason, reviewed_by = v_user_id, reviewed_at = now()
    where id = p_proposal_id and status = 'pending'
    returning * into v_row;
  if not found then raise exception 'proposal not found or already reviewed'; end if;
  return v_row;
end;
$$;

-- Add 'propose' to the rate limit table (auctioneers get a generous
-- market-creation-adjacent allowance; nobody else gets any by default).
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
    ('dispute',    case p_tier when 0 then 0 when 1 then 3 else 10 end, 1440)
  ) as t(action, max_events, window_minutes)
  where t.action = p_action;
$$;

-- ================================================================
-- ADMIN AGENTS: recommend, never execute
--
-- can_assist_admin lets an account read the abuse/resolution queues and
-- FILE a recommendation. It cannot call admin_resolve_market,
-- admin_restrict_user, or admin_grant directly -- those still require
-- is_admin, unchanged from v3/v4. A human admin reviews recommendations
-- and either approves (which then calls the real admin function on
-- their behalf, logged as such) or dismisses.
-- ================================================================
create table if not exists public.agent_recommendations (
  id uuid primary key default gen_random_uuid(),
  agent_id uuid not null references public.users(id),
  target_type text not null check (target_type in ('user', 'market')),
  target_id uuid not null,
  action text not null check (action in ('restrict_user', 'release_user', 'resolve_yes', 'resolve_no')),
  reason text not null,
  status text not null default 'pending' check (status in ('pending', 'approved', 'dismissed')),
  decided_by uuid references public.users(id),
  decided_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists agent_recs_status_idx on public.agent_recommendations (status, created_at desc);

alter table public.agent_recommendations enable row level security;
create policy "public read recommendations" on public.agent_recommendations for select using (true);

create or replace function public.recommend_action(
  p_target_type text, p_target_id uuid, p_action text, p_reason text
)
returns public.agent_recommendations
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user_id uuid := auth.uid();
  v_can boolean;
  v_row public.agent_recommendations%rowtype;
begin
  if v_user_id is null then raise exception 'not authenticated'; end if;
  select can_assist_admin into v_can from public.users where id = v_user_id;
  if not coalesce(v_can, false) then raise exception 'this account is not authorized to file recommendations'; end if;
  if p_reason is null or char_length(trim(p_reason)) < 5 then raise exception 'a reason is required'; end if;

  insert into public.agent_recommendations (agent_id, target_type, target_id, action, reason)
    values (v_user_id, p_target_type, p_target_id, p_action, trim(p_reason))
    returning * into v_row;
  return v_row;
end;
$$;

-- Human admin approves: this is the ONLY path that turns a recommendation
-- into a real action, and it's still gated by is_admin, exactly like
-- calling the underlying function directly would be.
create or replace function public.decide_recommendation(p_id uuid, p_approve boolean)
returns public.agent_recommendations
language plpgsql
security definer
set search_path = public
as $$
declare
  v_is_admin boolean;
  v_rec public.agent_recommendations%rowtype;
begin
  select is_admin into v_is_admin from public.users where id = auth.uid();
  if not coalesce(v_is_admin, false) then raise exception 'admin only'; end if;

  select * into v_rec from public.agent_recommendations where id = p_id for update;
  if not found then raise exception 'recommendation not found'; end if;
  if v_rec.status <> 'pending' then raise exception 'already decided'; end if;

  if p_approve then
    if v_rec.action = 'restrict_user' then
      perform public.admin_restrict_user(v_rec.target_id, 24, 'via agent recommendation: ' || v_rec.reason);
    elsif v_rec.action = 'release_user' then
      perform public.admin_restrict_user(v_rec.target_id, 0, 'via agent recommendation: release');
    elsif v_rec.action = 'resolve_yes' then
      perform public.admin_resolve_market(v_rec.target_id, 'YES');
    elsif v_rec.action = 'resolve_no' then
      perform public.admin_resolve_market(v_rec.target_id, 'NO');
    end if;
  end if;

  update public.agent_recommendations set
    status = case when p_approve then 'approved' else 'dismissed' end,
    decided_by = auth.uid(), decided_at = now()
    where id = p_id returning * into v_rec;
  return v_rec;
end;
$$;

-- Admin-only capability grants, parallel to admin_set_bot.
create or replace function public.admin_set_capability(p_user_id uuid, p_capability text, p_value boolean, p_label text default null)
returns public.users
language plpgsql
security definer
set search_path = public
as $$
declare
  v_is_admin boolean;
  v_user public.users%rowtype;
begin
  select is_admin into v_is_admin from public.users where id = auth.uid();
  if not coalesce(v_is_admin, false) then raise exception 'admin only'; end if;
  if p_capability not in ('propose_markets', 'promote_markets', 'assist_admin') then
    raise exception 'unknown capability';
  end if;

  if p_capability = 'propose_markets' then
    update public.users set can_propose_markets = p_value, agent_label = coalesce(p_label, agent_label) where id = p_user_id returning * into v_user;
  elsif p_capability = 'promote_markets' then
    update public.users set can_promote_markets = p_value, agent_label = coalesce(p_label, agent_label) where id = p_user_id returning * into v_user;
  else
    update public.users set can_assist_admin = p_value, agent_label = coalesce(p_label, agent_label) where id = p_user_id returning * into v_user;
  end if;
  if not found then raise exception 'user not found'; end if;
  return v_user;
end;
$$;

alter publication supabase_realtime add table public.market_proposals, public.agent_recommendations;
