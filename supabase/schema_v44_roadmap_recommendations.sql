-- ============================================================================
-- Foretell — schema v44: roadmap recommendations (ecosystem watch, Phase B)
--
-- Run this AFTER schema_v43_ecosystem_watch.sql.
--
-- BUILT BUT DORMANT, DELIBERATELY. This migration creates the table, the
-- capability and the two RPCs. It grants can_recommend_roadmap to
-- nobody, and there is no agent that calls file_roadmap_recommendation
-- yet. Phase A has run exactly one production cycle and lost 9 of its 11
-- entities to a GDELT rate limit, so there is not yet a body of
-- observations worth synthesizing. The brief is explicit: "Ship and run
-- Phase A for at least one full cycle before enabling Phase B, so there's
-- real data to synthesize from rather than an empty table."
--
-- Applying this file changes nothing about how the platform behaves. It
-- only means the schema is ready when the decision to enable it is made.
--
-- ---------------------------------------------------------------------------
-- Why this is a separate table from agent_recommendations
--
-- agent_recommendations gates a real privileged action: approving one
-- runs admin_resolve_market, which moves money. Its whole design exists
-- to keep an agent from executing that directly.
--
-- A roadmap note has no dangerous version of "approve". There is nothing
-- for a human to execute by acknowledging one; acknowledging only records
-- that somebody read it. Folding this into agent_recommendations would
-- mean inheriting check constraints and a review path built around an
-- action that does not exist here, and -- worse -- would blur the line
-- between "an agent suggested we look at X" and "an agent asked to move
-- money". That line is the entire point of this phase being separate.
--
-- The guardrail, stated so a future change has to argue with it: nothing
-- in this file may call, wrap, or chain into any function that moves
-- money, changes a balance, resolves a market, or restricts a user. If a
-- later task wants "approve" to do something beyond setting a status,
-- that is a different feature and needs its own design review, not an
-- edit here.
-- ============================================================================

-- ----------------------------------------------------------------- table ----
create table if not exists public.roadmap_recommendations (
  id uuid primary key default gen_random_uuid(),
  filed_by uuid not null references public.users(id) on delete cascade,
  title text not null,
  body text not null,
  -- Which observations this is drawn from. A plain uuid[] rather than a
  -- join table: these are read together, always, and never queried from
  -- the observation side. The admin UI shows them inline so the
  -- reasoning is checkable against the source facts rather than merely
  -- asserted -- which is the only thing that makes an LLM-drafted note
  -- worth reading at all.
  supporting_observation_ids uuid[] not null default '{}',
  status text not null default 'pending'
    check (status in ('pending', 'acknowledged', 'dismissed')),
  reviewed_by uuid references public.users(id) on delete set null,
  reviewed_at timestamptz,
  created_at timestamptz not null default now(),

  constraint roadmap_title_not_blank check (char_length(trim(title)) > 0),
  constraint roadmap_body_not_blank check (char_length(trim(body)) > 0),
  -- A reviewed row must say who and when; an unreviewed one must not
  -- claim either. Without this, a status could drift from its audit
  -- trail and the trail is the only reason review exists here.
  constraint roadmap_review_is_complete check (
    (status = 'pending' and reviewed_by is null and reviewed_at is null)
    or (status <> 'pending' and reviewed_by is not null and reviewed_at is not null)
  )
);

create index if not exists roadmap_recommendations_status_idx
  on public.roadmap_recommendations (status, created_at desc);
create index if not exists roadmap_recommendations_filed_by_idx
  on public.roadmap_recommendations (filed_by, created_at desc);

-- ------------------------------------------------------------------- RLS ----
alter table public.roadmap_recommendations enable row level security;

create policy "public read roadmap recommendations"
  on public.roadmap_recommendations for select using (true);

-- Deliberately no insert/update/delete policy for anyone, including
-- authenticated. Writes go through the two SECURITY DEFINER functions
-- below and nowhere else -- same treatment every money-touching table
-- already gets, applied here even though nothing here touches money,
-- because "every mutation goes through a checked function" is easier to
-- audit than "every mutation except these ones".

-- ------------------------------------------------------------ capability ----
-- Parallel to can_assist_admin and can_watch_ecosystem, and separate from
-- both on purpose. v43 already argued this for observation capture:
-- triaging a moderation queue, recording a fact about an outside company,
-- and opining on product direction are three different kinds of judgment.
-- An account that may do one should not thereby be able to do another.
alter table public.users
  add column if not exists can_recommend_roadmap boolean not null default false;

-- ------------------------------------------------------------------ file ----
create or replace function public.file_roadmap_recommendation(
  p_title text,
  p_body text,
  p_observation_ids uuid[] default '{}'
)
returns public.roadmap_recommendations
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user public.users%rowtype;
  v_row public.roadmap_recommendations%rowtype;
  v_known int;
  v_asked int;
begin
  -- filed_by comes from auth.uid(), never an argument, so an agent
  -- cannot file under someone else's name. Same shape as
  -- record_entity_observation and register_signal_source.
  select * into v_user from public.users where id = auth.uid();
  if not found then raise exception 'not authenticated'; end if;
  if not coalesce(v_user.can_recommend_roadmap, false) then
    raise exception 'this account is not authorized to file roadmap recommendations';
  end if;

  if p_title is null or char_length(trim(p_title)) = 0 then
    raise exception 'a recommendation needs a title';
  end if;
  if p_body is null or char_length(trim(p_body)) = 0 then
    raise exception 'a recommendation needs a body';
  end if;

  -- Every cited observation must exist. A recommendation citing a
  -- dangling id reads as evidence-backed while being unfalsifiable,
  -- which is strictly worse than one citing nothing -- and this table's
  -- only claim to being worth reading is that its reasoning can be
  -- checked against real source facts.
  v_asked := coalesce(array_length(p_observation_ids, 1), 0);
  if v_asked > 0 then
    select count(*) into v_known
      from public.entity_observations
     where id = any(p_observation_ids);
    if v_known <> v_asked then
      raise exception 'supporting_observation_ids references % observation(s) that do not exist',
        v_asked - v_known;
    end if;
  end if;

  insert into public.roadmap_recommendations (filed_by, title, body, supporting_observation_ids)
    values (v_user.id, trim(p_title), trim(p_body), coalesce(p_observation_ids, '{}'))
    returning * into v_row;

  -- No privileged side effect of any kind, by design. Nothing below this
  -- line, now or later.
  return v_row;
end;
$$;

-- ---------------------------------------------------------------- review ----
create or replace function public.review_roadmap_recommendation(
  p_id uuid,
  p_status text
)
returns public.roadmap_recommendations
language plpgsql
security definer
set search_path = public
as $$
declare
  v_is_admin boolean;
  v_row public.roadmap_recommendations%rowtype;
begin
  select is_admin into v_is_admin from public.users where id = auth.uid();
  if not coalesce(v_is_admin, false) then raise exception 'admin only'; end if;

  if p_status not in ('acknowledged', 'dismissed') then
    raise exception 'status must be acknowledged or dismissed';
  end if;

  update public.roadmap_recommendations
     set status = p_status, reviewed_by = auth.uid(), reviewed_at = now()
   where id = p_id
   returning * into v_row;
  if not found then raise exception 'no such recommendation'; end if;

  -- Also no privileged side effect. This exists purely so there is a
  -- record of who read what and what they decided about it -- not to
  -- trigger anything. See the guardrail note at the top of this file.
  return v_row;
end;
$$;

-- --------------------------------------------------------------- reading ----
-- Pending first, each with its supporting observations inline, so the
-- reasoning can be checked against the source facts in one read rather
-- than by cross-referencing ids by hand.
create or replace function public.roadmap_queue(p_limit int default 50)
returns table (
  id uuid, title text, body text, status text,
  filed_by uuid, filed_by_username text,
  reviewed_by uuid, reviewed_at timestamptz, created_at timestamptz,
  supporting jsonb
)
language sql
stable
set search_path = public
as $$
  select
    r.id, r.title, r.body, r.status,
    r.filed_by, u.username,
    r.reviewed_by, r.reviewed_at, r.created_at,
    coalesce(
      (select jsonb_agg(
                jsonb_build_object(
                  'id', o.id, 'entity', e.name, 'kind', o.kind,
                  'summary', o.summary, 'source_url', o.source_url,
                  'observed_at', o.observed_at
                ) order by o.observed_at desc
              )
         from public.entity_observations o
         join public.watchlist_entities e on e.id = o.entity_id
        where o.id = any(r.supporting_observation_ids)),
      '[]'::jsonb
    ) as supporting
  from public.roadmap_recommendations r
  join public.users u on u.id = r.filed_by
  order by (r.status = 'pending') desc, r.created_at desc
  limit greatest(1, p_limit);
$$;

-- ------------------------------------------------- admin_set_capability ----
-- Extended with the fourth capability, same pattern as the existing
-- three. Note this also adds watch_ecosystem, which v43 introduced as a
-- column without a way for an admin to set it -- it had to be flipped by
-- hand in the SQL editor, which is exactly the kind of gap that leaves a
-- permission ungoverned.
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
  if p_capability not in ('propose_markets', 'promote_markets', 'assist_admin',
                          'watch_ecosystem', 'recommend_roadmap') then
    raise exception 'unknown capability';
  end if;

  if p_capability = 'propose_markets' then
    update public.users set can_propose_markets = p_value, agent_label = coalesce(p_label, agent_label) where id = p_user_id returning * into v_user;
  elsif p_capability = 'promote_markets' then
    update public.users set can_promote_markets = p_value, agent_label = coalesce(p_label, agent_label) where id = p_user_id returning * into v_user;
  elsif p_capability = 'watch_ecosystem' then
    update public.users set can_watch_ecosystem = p_value, agent_label = coalesce(p_label, agent_label) where id = p_user_id returning * into v_user;
  elsif p_capability = 'recommend_roadmap' then
    update public.users set can_recommend_roadmap = p_value, agent_label = coalesce(p_label, agent_label) where id = p_user_id returning * into v_user;
  else
    update public.users set can_assist_admin = p_value, agent_label = coalesce(p_label, agent_label) where id = p_user_id returning * into v_user;
  end if;
  if not found then raise exception 'user not found'; end if;
  return v_user;
end;
$$;

-- ---------------------------------------------------------------- grants ----
grant select on public.roadmap_recommendations to anon, authenticated;
grant execute on function public.roadmap_queue(int) to anon, authenticated;
grant execute on function public.file_roadmap_recommendation(text, text, uuid[]) to authenticated;
grant execute on function public.review_roadmap_recommendation(uuid, text) to authenticated;

-- No account is granted can_recommend_roadmap here. Enabling Phase B is a
-- separate, deliberate decision that also requires choosing an LLM
-- provider and a per-run budget -- see the brief. When that decision is
-- made, the grant is:
--
--   select public.admin_set_capability(
--     (select id from public.users where username = '<the scout>'),
--     'recommend_roadmap', true);
