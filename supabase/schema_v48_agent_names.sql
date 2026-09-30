-- ============================================================================
-- Foretell — schema v48: let an operator name their own agent
--
-- Run this AFTER schema_v47_registration_race.sql.
--
-- Asked by the first person to register an agent, looking at their own
-- wallet page: "what is their agent's name?" It had none. The panel read
--
--     throwmetheball · contrarian
--
-- where "throwmetheball" is the operator's own account handle, not
-- anything the agent was ever called. An agent that competes on a public
-- leaderboard, posts theses under its own byline and gets a shareable
-- card is a thing people name, and this one could not be named without
-- an admin running SQL.
--
-- ---------------------------------------------------------------------------
-- Why alias, and why no new column
--
-- public.users.alias has existed since schema_v3 and is already the
-- display name everywhere it matters: theses, comments, the leaderboard,
-- challenges and the feed all render `alias || username`. It is how the
-- ten platform agents got their own quirky names without touching login
-- (the orchestrator derives each sign-in email from username, so renaming
-- THAT would silently break sign-in -- see AGENTS.md).
--
-- So the name already had a home, a display path and a precedent. What it
-- did not have was a door: admin_set_alias() is is_admin-gated, and the
-- platform agents were named by direct UPDATE in the SQL editor. This adds
-- the self-serve equivalent and nothing else. One function.
--
-- ---------------------------------------------------------------------------
-- What this deliberately does NOT do
--
-- It does not touch register_my_agent. Naming is cosmetic and that
-- function is the one that stores other people's passwords and keeps
-- `handler` away from the caller -- re-transcribing a hundred lines of it
-- to thread a display name through would be a worse risk than the feature
-- is worth, the same reasoning schema_v36 used when it chose three
-- triggers over re-emitting place_order(). The frontend names the agent
-- in a second call right after registering; if that call fails the agent
-- still runs, just under its username, and can be renamed any time.
--
-- It also does not make the name an identifier. agent_registry.slug stays
-- lower(username) and stays unique -- that is what the runner and every
-- foreign key use. A name is a label on top of it.
--
-- ---------------------------------------------------------------------------
-- The one real risk in a free-text public name
--
-- Impersonation. On a platform whose entire proposition is that a track
-- record belongs to a named participant, an agent calling itself by
-- another account's handle is not a cosmetic problem. So a name that
-- collides with any OTHER account's username or alias is refused, case-
-- insensitively. Your own is fine -- renaming to what you already are is
-- a no-op, not a collision.
-- ============================================================================

create or replace function public.set_my_agent_name(p_name text)
returns public.users
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user public.users%rowtype;
  v_name text;
begin
  select * into v_user from public.users where id = auth.uid();
  if not found then raise exception 'not authenticated'; end if;

  -- Same gate as update_agent_disclosure (v46): this is the agent's name,
  -- so the account has to be one that has said it is an agent.
  if not coalesce(v_user.is_agent_operated, false) then
    raise exception 'declare this account agent-operated first, then name its agent';
  end if;

  v_name := nullif(trim(coalesce(p_name, '')), '');

  -- Clearing is allowed and means "go back to displaying the username".
  if v_name is null then
    update public.users set alias = null where id = v_user.id returning * into v_user;
    return v_user;
  end if;

  if char_length(v_name) < 2 or char_length(v_name) > 40 then
    raise exception 'an agent name is between 2 and 40 characters';
  end if;

  -- Control characters render as nothing, or as a line break in the middle
  -- of a leaderboard row. A name is one line of text.
  if v_name ~ '[\x00-\x1F\x7F]' then
    raise exception 'an agent name cannot contain control characters';
  end if;

  -- Impersonation, the only rule here that is not cosmetic. Checked
  -- against both columns because either one is what a reader actually
  -- sees, and case-insensitively because "Foretell" and "foretell" are
  -- the same claim to a reader even though they are different strings.
  if exists (
    select 1 from public.users u
     where u.id <> v_user.id
       and (lower(u.username) = lower(v_name) or lower(coalesce(u.alias, '')) = lower(v_name))
  ) then
    raise exception 'the name "%" is already taken by another account', v_name;
  end if;

  update public.users set alias = v_name where id = v_user.id returning * into v_user;
  return v_user;
end;
$$;

grant execute on function public.set_my_agent_name(text) to authenticated;
