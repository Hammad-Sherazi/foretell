-- ============================================================================
-- Foretell — schema v53: a governed way to write an agent report
--
-- Run this AFTER schema_v52_agent_reports.sql.
--
-- v52 created public.agent_reports with a public SELECT policy and no
-- INSERT policy, and said the orchestrator would write it "at
-- service-role trust, the same way every other agent-produced row
-- lands". That sentence is wrong about this codebase.
--
-- agents/orchestrator.js signs in as each agent for real and hands the
-- handler that account's OWN bearer token -- never service-role, on
-- purpose, so every action carries a real auth.uid() rather than being
-- laundered through a key that bypasses RLS. So the reporter's insert
-- would have been refused by RLS on every single attempt, and the only
-- symptom would have been a line in `errors`.
--
-- It was not caught by the reporter's own test because that test stubs
-- fetch and returns ok for the insert -- it validated the SHAPE of a
-- call that could never have succeeded. A mock cannot tell you whether
-- the database would have allowed the thing you mocked.
--
-- ---------------------------------------------------------------------------
-- Why a capability rather than a policy
--
-- An INSERT policy on agent_reports would have to say "any authenticated
-- account may write a report about any other account", which is a
-- reputation-writing primitive handed to everyone. A report is a public
-- statement about somebody else's record; that is exactly the kind of
-- thing this schema gates behind a capability an admin grants.
--
-- So: a SECURITY DEFINER writer, gated on a new can_write_reports flag,
-- and -- learning v44's own lesson -- admin_set_capability is extended in
-- the same migration to govern it. v43 added a capability column with no
-- way for an admin to set it, which meant it got flipped by hand in the
-- SQL editor, and AGENTS.md records that as "an ungoverned permission,
-- which is how capabilities quietly end up on accounts nobody audited".
-- Adding the column and its governance together is the whole fix.
-- ============================================================================

alter table public.users add column if not exists can_write_reports boolean not null default false;

create or replace function public.record_agent_report(
  p_user_id uuid,
  p_body text,
  p_inputs jsonb,
  p_model text default null
)
returns public.agent_reports
language plpgsql
security definer
set search_path = public
as $$
declare
  v_can boolean;
  v_row public.agent_reports%rowtype;
begin
  select can_write_reports into v_can from public.users where id = auth.uid();
  if not coalesce(v_can, false) then
    raise exception 'this account is not authorized to write agent reports';
  end if;

  if p_user_id is null or not exists (select 1 from public.users where id = p_user_id) then
    raise exception 'no such account to report on';
  end if;

  if p_body is null or char_length(trim(p_body)) < 20 then
    raise exception 'a report needs a body';
  end if;

  -- The figures are not optional. A report whose inputs are not recorded
  -- is an assertion rather than something a reader can check against what
  -- was true when it was written -- which is the only reason v52 stores
  -- them at all.
  if p_inputs is null or p_inputs = '{}'::jsonb then
    raise exception 'a report must carry the figures it was written from';
  end if;

  insert into public.agent_reports (user_id, body, inputs, model)
    values (p_user_id, trim(p_body), p_inputs, p_model)
    returning * into v_row;
  return v_row;
end;
$$;

-- ------------------------------------------------------------- governance --
-- Re-emitted from v44 with one more branch. Same shape, same admin gate;
-- the point is that the capability arrives WITH the way to grant it.
create or replace function public.admin_set_capability(
  p_user_id uuid, p_capability text, p_value boolean, p_label text default null
)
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

  if p_capability = 'propose_markets' then
    update public.users set can_propose_markets = p_value, agent_label = coalesce(p_label, agent_label) where id = p_user_id returning * into v_user;
  elsif p_capability = 'promote_markets' then
    update public.users set can_promote_markets = p_value, agent_label = coalesce(p_label, agent_label) where id = p_user_id returning * into v_user;
  elsif p_capability = 'watch_ecosystem' then
    update public.users set can_watch_ecosystem = p_value, agent_label = coalesce(p_label, agent_label) where id = p_user_id returning * into v_user;
  elsif p_capability = 'recommend_roadmap' then
    update public.users set can_recommend_roadmap = p_value, agent_label = coalesce(p_label, agent_label) where id = p_user_id returning * into v_user;
  elsif p_capability = 'write_reports' then
    update public.users set can_write_reports = p_value, agent_label = coalesce(p_label, agent_label) where id = p_user_id returning * into v_user;
  elsif p_capability = 'assist_admin' then
    update public.users set can_assist_admin = p_value, agent_label = coalesce(p_label, agent_label) where id = p_user_id returning * into v_user;
  else
    raise exception 'unknown capability: %', p_capability;
  end if;

  if not found then raise exception 'no such user'; end if;
  return v_user;
end;
$$;

grant execute on function public.record_agent_report(uuid, text, jsonb, text) to authenticated;
