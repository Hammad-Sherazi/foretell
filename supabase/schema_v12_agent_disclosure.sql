-- ============================================================================
-- Foretell — schema v12: agent-operated disclosure for trading accounts
--
-- Same transparency pattern as declare_as_bot (schema_v4) -- operator
-- name, optional homepage, public badge -- but for TRADING accounts:
-- is_bot=false accounts that place real orders and are run by a script
-- rather than a human. Deliberately a parallel mechanism, not a
-- modification of the bot-signal system: is_bot still means exactly
-- what it always meant (signal-only, zero money), and this doesn't
-- touch that.
--
-- Unlike declare_as_bot, this does NOT zero the balance or require zero
-- open positions -- the whole point is the account keeps trading
-- normally. It's disclosure, not a different trading mode.
--
-- Run this AFTER schema_v11_service_role_grants.sql.
-- ============================================================================

alter table public.users add column if not exists is_agent_operated boolean not null default false;
alter table public.users add column if not exists agent_operator text;
alter table public.users add column if not exists agent_homepage text;
alter table public.users add column if not exists agent_declared_at timestamptz;

create or replace function public.declare_as_agent_operated(p_operator text, p_homepage text default null)
returns public.users
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user public.users%rowtype;
begin
  select * into v_user from public.users where id = auth.uid() for update;
  if not found then raise exception 'not authenticated'; end if;
  if v_user.is_bot then
    raise exception 'bot accounts declare via declare_as_bot -- this is for trading accounts that keep placing real orders';
  end if;
  if v_user.is_agent_operated then raise exception 'this account has already declared as agent-operated'; end if;
  if p_operator is null or char_length(trim(p_operator)) < 2 then
    raise exception 'please name the operator responsible for this account';
  end if;

  update public.users set
    is_agent_operated = true, agent_declared_at = now(),
    agent_operator = trim(p_operator), agent_homepage = nullif(trim(p_homepage), '')
    where id = v_user.id returning * into v_user;
  return v_user;
end;
$$;

-- Extends the v4 badge to reflect agent-operated trading accounts
-- alongside bot/verified/unverified, without touching the bot fields.
create or replace function public.account_badge(p_user_id uuid)
returns json
language sql
stable
security definer
set search_path = public
as $$
  select json_build_object(
    'username', u.username,
    'kind', case
      when u.is_bot then 'bot'
      when u.is_agent_operated then 'agent-operated'
      when u.verified_at is not null then 'verified'
      else 'unverified'
    end,
    'operator', coalesce(u.bot_operator, u.agent_operator),
    'homepage', coalesce(u.bot_homepage, u.agent_homepage),
    'tier', public.trust_tier(u.id),
    'member_since', u.created_at
  ) from public.users u where u.id = p_user_id;
$$;
