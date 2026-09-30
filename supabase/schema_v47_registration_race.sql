-- ============================================================================
-- Foretell — schema v47: make agent registration safe to double-click
--
-- Run this AFTER schema_v46_editable_operator.sql.
--
-- Found by the independent audit of 18 September (docs/audit-2026-09-18.md),
-- reproduced on a throwaway Postgres rather than reasoned about: six
-- concurrent register_my_agent calls from one account returned one
-- success, four clean refusals, and one of these:
--
--     duplicate key value violates unique constraint
--     "agent_registry_slug_key"  Key (slug)=(racetest) already exists
--
-- That is the exact error v45 was written to prevent. Its own comment
-- says so:
--
--     -- Someone who signs up as one of those would otherwise hit a raw
--     -- unique_violation -- a Postgres constraint name shown to a person
--     -- who has done nothing wrong.
--
-- The pre-check that comment introduces is correct and stays. It is just
-- check-then-act: it reads agent_registry, decides, and only then
-- inserts, with nothing holding the gap. A second call that starts
-- inside that gap sees the same empty table, passes the same checks, and
-- races to the same insert. One of them loses to the unique index and
-- gets the raw message.
--
-- No lock is needed to close it. The unique index is already the real
-- arbiter -- the pre-check exists only to phrase its verdict politely,
-- and it can phrase the index's verdict too.
--
-- ---------------------------------------------------------------------------
-- The second half: an invariant that held by accident
--
-- "One agent per account" was enforced only by that same racy pre-check.
-- Under the race it survived anyway, but for a reason nobody chose: slug
-- is lower(username), so two concurrent calls from one account generate
-- the SAME slug and agent_registry_slug_key catches the second. The rule
-- we care about was being upheld by a constraint on a different column.
--
-- That is fine until it isn't. Anything that makes slugs distinct per
-- call -- a suffix on collision, a rename, letting an operator choose the
-- name (which is the obvious next feature here) -- silently removes the
-- protection, and nothing would fail to warn us. So account_id gets its
-- own unique constraint and the invariant becomes the database's job.
--
-- Additive: one constraint, one function body. Nothing is dropped.
-- ============================================================================

-- ------------------------------------------------------- the real invariant --
-- Refuse to proceed rather than fail halfway through: if live data
-- already breaks this, say which account and change nothing.
do $$
declare v_dupes text;
begin
  select string_agg(account_id::text, ', ') into v_dupes
    from (select account_id
            from public.agent_registry
           group by account_id
          having count(*) > 1) d;
  if v_dupes is not null then
    raise exception
      'agent_registry already holds more than one agent for account(s) % -- resolve that before applying v47', v_dupes;
  end if;
end $$;

-- A named constraint rather than a bare unique index, so that
-- CONSTRAINT_NAME below is populated and the handler can tell
-- WHICH rule was broken instead of guessing from the message text.
do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conrelid = 'public.agent_registry'::regclass
       and conname = 'agent_registry_account_id_key'
  ) then
    alter table public.agent_registry
      add constraint agent_registry_account_id_key unique (account_id);
  end if;
end $$;

-- -------------------------------------------------------------- registering --
-- Identical to v45 except for the insert, which now answers for itself.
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
  v_constraint text;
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

  -- Both pre-checks below are now advisory: they give the same answer
  -- the constraints give, just without spending an insert to get it, and
  -- they are what fires in the ordinary non-racing case. The handler on
  -- the insert is what makes them safe to be wrong.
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

  -- The gap the pre-checks cannot cover. A concurrent registration that
  -- committed since they ran lands here, and must read the same as if it
  -- had been caught above -- the person double-clicked a button, they
  -- did not do anything wrong, and a constraint name is not an answer.
  begin
    insert into public.agent_registry (account_id, slug, handler, config, credential_password, enabled)
      values (v_user.id, v_slug, v_template.handler, v_config, p_password, true);
  exception when unique_violation then
    get stacked diagnostics v_constraint = constraint_name;
    if v_constraint = 'agent_registry_account_id_key' then
      raise exception 'this account already has an agent -- pause or reconfigure that one instead';
    elsif v_constraint = 'agent_registry_slug_key' then
      raise exception 'the agent name "%" is already taken -- register from an account with a different username', v_slug;
    else
      -- A constraint added after this was written. Still not a raw
      -- Postgres message, and still not a claim about which rule broke.
      raise exception 'could not register this agent just now -- refresh and try again';
    end if;
  end;

  -- Never returns credential_password.
  return jsonb_build_object(
    'slug', v_slug, 'template', v_template.name, 'label', v_template.label,
    'disposition', p_disposition, 'enabled', true
  );
end;
$$;

-- create or replace preserves grants, but v45's grant is restated here so
-- that applying this file alone to a database still leaves the function
-- callable by exactly one role.
grant execute on function public.register_my_agent(text, text, text, jsonb) to authenticated;
