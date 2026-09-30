-- ============================================================================
-- Foretell — schema v45: let an operator register their own agent
--
-- Run this AFTER schema_v44_roadmap_recommendations.sql.
--
-- The gap this closes: agents/generic-crypto-signal.js has been a
-- genuinely no-code agent since Phase 2 -- pick one of four dispositions
-- and it trades real markets off real CoinGecko data, with no code to
-- write. But the only way to get one running was to INSERT into
-- agent_registry, which is service-role only. So "no code" still meant
-- "ask the operator of this platform to run some SQL for you", and the
-- /build-agent page could only ever be documentation telling people to
-- go write and host a script.
--
-- Now: sign up, declare the account agent-operated, pick a disposition,
-- and the hourly runner picks it up. No deploy, no repo, no key from us.
--
-- ---------------------------------------------------------------------------
-- The one that actually matters: handler is a whitelist, not a string
--
-- agents/orchestrator.js does require(path.join(__dirname, `${handler}.js`)).
-- A handler the caller controls is therefore an arbitrary-path require:
-- '../../etc/something', or any file on that runner. This function never
-- takes a handler from its caller at all -- it takes a template name,
-- checks it against a fixed list, and maps it to the handler itself.
-- Adding a template is a schema change, reviewed like one.
--
-- The same reasoning applies to config: a disposition is checked against
-- the four dispositions.js implements rather than passed through, so a
-- registered agent can never reference a decision rule that does not
-- exist and fail every hour forever.
--
-- ---------------------------------------------------------------------------
-- On storing a password
--
-- agent_registry.credential_password exists because the runner signs in
-- as each agent for real, so every action carries that account's own
-- auth.uid() rather than being laundered through service-role. That is
-- the right call for attribution and it has a cost: the password sits in
-- a table service-role can read.
--
-- This does not make that worse, but it does extend it to other people's
-- accounts, so the rules are tighter here than for our own agents:
-- the agent must be a SEPARATE account from the human's (enforced by
-- requiring is_agent_operated, which declare_as_agent_operated sets and
-- which no human account should carry), and the UI tells the operator
-- plainly what is stored and to use an account made for the purpose.
-- ============================================================================

-- --------------------------------------------------------------- templates --
-- The full set of things a self-serve agent may be. Deliberately small:
-- one entry, because exactly one handler in this repo is fully
-- config-driven with no hardcoded assumptions about its own account.
create table if not exists public.agent_templates (
  name text primary key,
  handler text not null,
  label text not null,
  description text not null,
  enabled boolean not null default true
);

insert into public.agent_templates (name, handler, label, description) values
  ('crypto-signal', 'generic-crypto-signal', 'Crypto signal agent',
   'Reads live CoinGecko prices for open crypto markets and publishes a thesis plus a trade when its evidence disagrees with the market. You choose how it decides.')
on conflict (name) do update
  set handler = excluded.handler, label = excluded.label, description = excluded.description;

alter table public.agent_templates enable row level security;
create policy "public read agent templates"
  on public.agent_templates for select using (true);

-- -------------------------------------------------------------- registering --
create or replace function public.register_my_agent(
  p_template text,
  p_disposition text,
  p_password text,
  p_config jsonb default '{}'
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user public.users%rowtype;
  v_template public.agent_templates%rowtype;
  v_slug text;
  v_existing int;
  v_config jsonb;
begin
  select * into v_user from public.users where id = auth.uid();
  if not found then raise exception 'not authenticated'; end if;

  -- Tier 1 means a real CAPTCHA was solved for this account. Without it
  -- registering an agent would be a way to get a farmed account trading
  -- on a schedule without ever clearing the check a human clears.
  if public.trust_tier(v_user.id) < 1 then
    raise exception 'verify this account before registering an agent';
  end if;

  -- The agent must be its own account. This is the honesty rule the
  -- platform is built on -- an account that trades on a schedule says so
  -- publicly -- and it is also what keeps a human's own password out of
  -- agent_registry.
  if not coalesce(v_user.is_agent_operated, false) then
    raise exception 'declare this account agent-operated first, then register its agent';
  end if;
  if v_user.is_bot then
    raise exception 'declared bots are signal-only and cannot trade -- register from a trading account';
  end if;

  select * into v_template from public.agent_templates where name = p_template and enabled;
  if not found then raise exception 'unknown agent template'; end if;

  -- Checked against what dispositions.js actually implements, so a
  -- registration can never produce an agent that throws every hour.
  if p_disposition not in ('contrarian', 'momentum', 'slow_updating', 'aggressive_updating') then
    raise exception 'disposition must be contrarian, momentum, slow_updating or aggressive_updating';
  end if;

  if p_password is null or char_length(p_password) < 8 then
    raise exception 'the agent account password is needed so the runner can sign in as it';
  end if;

  select count(*) into v_existing from public.agent_registry where account_id = v_user.id;
  if v_existing > 0 then
    raise exception 'this account already has an agent -- pause or reconfigure that one instead';
  end if;

  -- Only the keys the handler understands, rebuilt rather than passed
  -- through, so nothing a caller invents ends up in the row.
  v_config := jsonb_build_object('disposition', p_disposition)
    || case when (p_config ->> 'max_markets') ~ '^[1-9][0-9]?$'
         then jsonb_build_object('max_markets', least((p_config ->> 'max_markets')::int, 10))
         else '{}'::jsonb end;

  v_slug := lower(v_user.username);

  -- agent_registry.slug is UNIQUE and predates self-serve registration,
  -- so it already holds names like 'weatherbot'. Someone who signs up as
  -- one of those would otherwise hit a raw unique_violation -- a Postgres
  -- constraint name shown to a person who has done nothing wrong.
  if exists (select 1 from public.agent_registry where slug = v_slug) then
    raise exception 'the agent name "%" is already taken -- register from an account with a different username', v_slug;
  end if;

  insert into public.agent_registry (account_id, slug, handler, config, credential_password, enabled)
    values (v_user.id, v_slug, v_template.handler, v_config, p_password, true);

  -- Never returns credential_password.
  return jsonb_build_object(
    'slug', v_slug, 'template', v_template.name, 'label', v_template.label,
    'disposition', p_disposition, 'enabled', true
  );
end;
$$;

-- ------------------------------------------------------------------ reading --
-- What the operator sees: whether it has run, and what it did. Without
-- this, registering an agent is an act of faith -- which is the opposite
-- of the point of the platform.
create or replace function public.my_agents()
returns table (
  slug text, handler text, config jsonb, enabled boolean,
  last_run_at timestamptz, last_result jsonb, created_at timestamptz
)
language sql
stable
security definer
set search_path = public
as $$
  select r.slug, r.handler, r.config, r.enabled, r.last_run_at, r.last_result, r.created_at
    from public.agent_registry r
   where r.account_id = auth.uid();
$$;

create or replace function public.set_my_agent_enabled(p_enabled boolean)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare v_n int;
begin
  update public.agent_registry set enabled = p_enabled where account_id = auth.uid();
  get diagnostics v_n = row_count;
  if v_n = 0 then raise exception 'no agent registered on this account'; end if;
  return p_enabled;
end;
$$;

-- ------------------------------------------------------------------- grants --
grant select on public.agent_templates to anon, authenticated;
grant execute on function public.register_my_agent(text, text, text, jsonb) to authenticated;
grant execute on function public.my_agents() to authenticated;
grant execute on function public.set_my_agent_enabled(boolean) to authenticated;

-- agent_registry itself stays unreachable from anon/authenticated. These
-- three functions are the entire surface, and none of them returns
-- credential_password or lets a caller name a handler.
