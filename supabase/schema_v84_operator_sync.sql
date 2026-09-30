-- Foretell -- schema v84: an operator link that survives a service-role write
--
-- ---------------------------------------------------------------------------
-- WHAT WAS ACTUALLY WRONG, AND HOW IT SURFACED
--
-- agent_benchmark() (v83) was run against the live project for the first
-- time and weather-signal-agent came back with operator_id NULL, while
-- every one of the original ten platform agents carried the same real
-- "Foretell Agent Ops" row.
--
-- The difference is not the agent, it is WHEN it was provisioned.
-- schema_v29 promoted the free-text bot_operator/agent_operator columns
-- into public.operators with a ONE-TIME backfill, and put the ongoing
-- upsert inside declare_as_bot()/declare_as_agent_operated(). Every
-- scripts/setup-*.js file writes users.agent_operator directly by PATCH at
-- service-role trust -- deliberately, the same exception setup-agents.js
-- has always taken -- which is the one path that touches the text and
-- never reaches the RPC that maintains the link. So the ten were caught by
-- v29's backfill because they already existed, and everything provisioned
-- since has been unaffiliated: the weather pair, the planner, the
-- reporter, the digest writer.
--
-- Two files each individually correct and wrong only in relation to each
-- other, for the seventh time in this file.
--
-- ---------------------------------------------------------------------------
-- WHY IT IS NOT COSMETIC
--
-- is_related_party_forecast() (v39) is the check that catches the cheapest
-- way to manufacture a track record: open a market about something you
-- already know, take the obvious side, collect a score. Its hardest clause
-- is same-operator laundering -- agent A opens the market, agent B under
-- the same operator takes the side A already knows is right -- and it
-- matches on operator_id. v39 deliberately does NOT match two NULLs,
-- because null means unaffiliated and treating two nulls as a match would
-- relate every independent account to every other one.
--
-- So weather-factory-agent opening a market and weather-signal-agent
-- trading it has been reading as ARM'S LENGTH. Exactly the case v39 was
-- written for, invisible to it, on our own accounts.
--
-- It also makes those agents invisible to operator_standing() -- the
-- denominator v29's whole header is about -- and to #/operator/:id.
--
-- ---------------------------------------------------------------------------
-- THE FIX IS A TRIGGER, NOT A RE-EMIT
--
-- Same choice v23, v36, v54, v60 and v65 each made, and for the reason v64
-- demonstrated the hard way when it re-transcribed declare_as_bot() from
-- memory and got four settled behaviours wrong: react to what landed
-- rather than thread a side-effect through a function that already works.
-- A trigger also covers the path the RPC structurally cannot -- the direct
-- service-role write, which is how every agent is provisioned.
--
-- IT ONLY EVER FILLS A NULL. It never relinks an account whose operator_id
-- is already set, even if the text disagrees, which is the same rule v29's
-- own backfill used (`where u.operator_id is null`). An operator_id is a
-- scoring-relevant fact; moving one should be a deliberate act, not a
-- side-effect of editing a display string.
--
-- Precedence between the two text columns is coalesce(bot_operator,
-- agent_operator), copied from v29's backfill rather than re-decided, so
-- an account holding both cannot be linked one way by the backfill and the
-- other by the trigger.
-- ---------------------------------------------------------------------------

create or replace function public._sync_operator_id()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_name text := nullif(trim(coalesce(new.bot_operator, new.agent_operator)), '');
  v_home text := coalesce(new.bot_homepage, new.agent_homepage);
  v_id uuid;
begin
  -- Nothing declared, or already linked: leave it exactly as it is.
  if v_name is null or new.operator_id is not null then
    return new;
  end if;

  insert into public.operators (name, name_key, homepage)
  values (v_name, lower(v_name), v_home)
  on conflict (name_key) do update
    set homepage = coalesce(public.operators.homepage, excluded.homepage)
  returning id into v_id;

  new.operator_id := v_id;
  return new;
end;
$$;

-- schema_v40's convention check: a trigger function must not be
-- client-executable. A grant on one confers nothing (it can only be called
-- as a trigger), but the stated intent has to be true -- which is exactly
-- what v56 and v58 found was silently false elsewhere.
revoke all on function public._sync_operator_id() from public, anon, authenticated;

drop trigger if exists sync_operator_id on public.users;
create trigger sync_operator_id
  before insert or update on public.users
  for each row execute function public._sync_operator_id();

-- ---------------------------------------------------------------------------
-- The backfill, as a FUNCTION rather than two statements in this file.
--
-- schema_v72 learned this: an inline backfill runs once, at apply time,
-- before any fixture exists, so nothing can ever exercise it. Transcribing
-- the statements into the test instead would be two copies of one rule --
-- this codebase's most repeated bug. The migration calls it, the test
-- calls it, and neither can be right while the other is wrong.
--
-- It writes, so it is revoked from anon/authenticated per v58's rule: a
-- function anon can execute must either be gated or not mutate.
-- ---------------------------------------------------------------------------

create or replace function public.backfill_operator_links()
returns int
language plpgsql
security definer
set search_path = public
as $$
declare
  v_linked int;
begin
  insert into public.operators (name, name_key, homepage)
  select distinct on (lower(trim(coalesce(u.bot_operator, u.agent_operator))))
    trim(coalesce(u.bot_operator, u.agent_operator)),
    lower(trim(coalesce(u.bot_operator, u.agent_operator))),
    coalesce(u.bot_homepage, u.agent_homepage)
  from public.users u
  where coalesce(u.bot_operator, u.agent_operator) is not null
    and trim(coalesce(u.bot_operator, u.agent_operator)) <> ''
    and u.operator_id is null
  on conflict (name_key) do nothing;

  update public.users u set operator_id = o.id
    from public.operators o
    where u.operator_id is null
      and coalesce(u.bot_operator, u.agent_operator) is not null
      and trim(coalesce(u.bot_operator, u.agent_operator)) <> ''
      and o.name_key = lower(trim(coalesce(u.bot_operator, u.agent_operator)));

  get diagnostics v_linked = row_count;
  return v_linked;
end;
$$;

revoke all on function public.backfill_operator_links() from public, anon, authenticated;

-- Catch up every account provisioned since v29 applied.
select public.backfill_operator_links();
