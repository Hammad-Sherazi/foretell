-- ============================================================================
-- Foretell — schema v46: let an operator correct their own disclosure
--
-- Run this AFTER schema_v45_self_serve_agents.sql.
--
-- declare_as_agent_operated refuses to run twice:
--
--     if v_user.is_agent_operated then
--       raise exception 'this account has already declared as agent-operated';
--
-- That is right for the DECLARATION -- undeclaring would let an account
-- quietly stop disclosing that it trades on a schedule, which is the one
-- thing the disclosure exists to prevent. But it also froze the operator
-- NAME, and nothing else could change it.
--
-- Found by the first person to walk the flow: they typed "/build-agent",
-- the path of the page they were on, into a field asking who is
-- responsible for the account. It then appeared on their public profile
-- and on the shareable card the platform actively encourages putting on
-- a README or a bio link, with no way to correct it short of SQL.
--
-- So: the name and homepage become editable, the declaration itself does
-- not. is_agent_operated is never set back to false here, by design.
-- ============================================================================

create or replace function public.update_agent_disclosure(
  p_operator text,
  p_homepage text default null
)
returns public.users
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user public.users%rowtype;
begin
  select * into v_user from public.users where id = auth.uid();
  if not found then raise exception 'not authenticated'; end if;

  -- Only an account that has already declared can edit its declaration.
  -- Declaring is still declare_as_agent_operated's job, so this cannot
  -- become a way to acquire the badge without going through that.
  if not coalesce(v_user.is_agent_operated, false) then
    raise exception 'this account has not declared itself agent-operated';
  end if;

  if p_operator is null or char_length(trim(p_operator)) < 2 then
    raise exception 'please name the operator responsible for this account';
  end if;

  -- Same validation the homepage gets everywhere else (F4, schema_v40):
  -- this string is rendered as an anchor on a public profile.
  if p_homepage is not null and trim(p_homepage) <> ''
     and not public.is_web_url(trim(p_homepage)) then
    raise exception 'homepage must be an http(s) URL';
  end if;

  update public.users set
    agent_operator = trim(p_operator),
    agent_homepage = nullif(trim(p_homepage), '')
    where id = v_user.id
    returning * into v_user;

  -- Deliberately does NOT touch is_agent_operated or agent_declared_at.
  -- The declaration is permanent and its date is the audit trail; only
  -- the human-readable attribution is editable.
  return v_user;
end;
$$;

grant execute on function public.update_agent_disclosure(text, text) to authenticated;
