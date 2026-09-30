-- ============================================================================
-- Foretell — schema v56: a superadmin tier, and the one power it adds
--
-- Run this AFTER schema_v55_model_tokens.sql.
--
-- ---------------------------------------------------------------------------
-- What this actually adds, because most of the asked-for dashboard
-- already exists
--
-- Asked for: marketplace revenue, agent counts, who the admins are and
-- managing them, model usage in tokens and calls, markets created, and
-- "overriding all admin areas". Walking that list against the schema:
--
--   revenue        -> platform_fee_total()        (v54) exists
--   model usage    -> model_call_stats()          (v49/v55) exists
--   per-agent use  -> model_usage_by_agent()      (v50/v55) exists
--   agents/markets -> plain counts, no new capability
--   admin areas    -> is_admin already reaches every one of them
--
-- So exactly ONE item on that list is a power nobody currently has:
-- **appointing and removing admins.** AGENTS.md states the rule it
-- breaks in plain terms -- is_admin is "never grantable from the app --
-- set by hand in SQL" -- and that rule is load-bearing, because
-- approving an agent recommendation is what runs admin_resolve_market(),
-- which moves money.
--
-- ---------------------------------------------------------------------------
-- How the invariant is preserved rather than deleted
--
-- The rule is not dropped, it is moved up one level. is_admin becomes
-- grantable from the app BY A SUPERADMIN, and **is_superadmin is itself
-- never grantable from the app** -- there is deliberately no function
-- here that sets it. It is set by hand in SQL, exactly as is_admin used
-- to be.
--
-- So the chain is never app-reachable end to end: an attacker who takes
-- an admin account still cannot make more admins, and one who takes a
-- superadmin account can make admins but cannot make superadmins or
-- widen their own tier. The thing that was true before -- "you cannot
-- climb this ladder from inside the product" -- is still true, one rung
-- higher.
--
-- And it is bought with an audit trail. Granting from SQL left no record
-- of who did it or why; every change through this function writes an
-- immutable admin_audit row. That is a net improvement in
-- accountability over the hand-edit it replaces, which is most of the
-- argument for allowing it at all.
--
-- ---------------------------------------------------------------------------
-- What this deliberately does NOT do
--
-- It does not make is_superadmin imply is_admin, and it does not rewrite
-- the dozen is_admin gates scattered across v17/v28/v43/v44/v49/v50/v53
-- to also accept a superadmin. Re-emitting every one of those to widen a
-- check is a large change to functions this schema treats as settled,
-- for no capability gain: a superadmin should simply also hold is_admin,
-- set together in the same SQL statement that makes them one. The setup
-- snippet at the bottom of this file does exactly that.
-- ============================================================================

alter table public.users add column if not exists is_superadmin boolean not null default false;

comment on column public.users.is_superadmin is
  'Deliberately NOT grantable from the app -- no function in this schema sets it. Set by hand in SQL, the same treatment is_admin had before schema_v56 moved that rung up.';

-- ---------------------------------------------------------------------------
-- The audit trail, which is what makes app-granting defensible
-- ---------------------------------------------------------------------------
create table if not exists public.admin_audit (
  id uuid primary key default gen_random_uuid(),
  actor_id uuid not null references public.users(id) on delete set null,
  target_id uuid not null references public.users(id) on delete cascade,
  action text not null check (action in ('grant_admin', 'revoke_admin')),
  reason text,
  created_at timestamptz not null default now()
);

create index if not exists admin_audit_created_idx on public.admin_audit (created_at desc);

alter table public.admin_audit enable row level security;
-- No policies and no grants: same treatment as cron_runs, model_calls
-- and agent_registry. Reachable only through the superadmin-gated read
-- below, or by service-role. An audit trail the audited can edit is not
-- one.

-- ---------------------------------------------------------------------------
-- Making "zero grants" true again, for this table and the two before it
--
-- Found by this migration's own test asserting admin_audit had no
-- anon/authenticated grant, and failing.
--
-- schema_v13 set `alter default privileges ... grant select on tables to
-- anon, authenticated` so every future PUBLICLY-READABLE table would get
-- its read access automatically -- which it does, and which was the
-- right fix for the problem v13 was solving. The side effect is that
-- every PRIVATE table created since v13 has silently inherited a SELECT
-- grant too, including two whose own migration headers state they have
-- "RLS on, zero policies, zero grants":
--
--   cron_runs    (v28)
--   model_calls  (v49)
--
-- This is not an exposure. RLS is enabled on all of them with zero
-- policies, and RLS is the real boundary -- a grant without a policy
-- still reads nothing. But the claim those files make was not true, the
-- second layer of defence was not there, and anyone who later adds a
-- policy to one of these believing grants still block it would be
-- wrong. So the grants come off, and the claim becomes accurate.
--
-- Idempotent, and harmless on the pre-v13 tables that never had it.
revoke all on public.admin_audit from anon, authenticated;
revoke all on public.cron_runs from anon, authenticated;
revoke all on public.model_calls from anon, authenticated;
revoke all on public.agent_registry from anon, authenticated;
revoke all on public._app_secrets from anon, authenticated;

-- ---------------------------------------------------------------------------
-- The one new power
-- ---------------------------------------------------------------------------
create or replace function public.superadmin_set_admin(
  p_user_id uuid,
  p_value boolean,
  p_reason text default null
)
returns public.users
language plpgsql
security definer
set search_path = public
as $$
declare
  v_actor uuid := auth.uid();
  v_target public.users%rowtype;
begin
  if not coalesce((select is_superadmin from public.users where id = v_actor), false) then
    raise exception 'superadmin only';
  end if;

  select * into v_target from public.users where id = p_user_id;
  if not found then
    raise exception 'no such account';
  end if;

  -- A superadmin's own admin flag is managed in SQL alongside their
  -- superadmin flag, and not from in here. Otherwise a superadmin can
  -- remove another superadmin's access to the admin surfaces from the
  -- app, which is a peer demoting a peer through a door built for
  -- appointing ordinary admins.
  if v_target.is_superadmin then
    raise exception 'this account is a superadmin -- its access is managed in SQL, not from the app';
  end if;

  -- Idempotent rather than an error: clicking the same toggle twice
  -- should not read as a failure, but it also should not write a second
  -- audit row claiming a change that did not happen.
  if v_target.is_admin is not distinct from p_value then
    return v_target;
  end if;

  update public.users set is_admin = p_value where id = p_user_id returning * into v_target;

  insert into public.admin_audit (actor_id, target_id, action, reason)
    values (v_actor, p_user_id,
            case when p_value then 'grant_admin' else 'revoke_admin' end,
            nullif(btrim(coalesce(p_reason, '')), ''));

  return v_target;
end;
$$;

-- ---------------------------------------------------------------------------
-- Reads. All superadmin-gated: who holds power, and how it was acquired.
-- ---------------------------------------------------------------------------
create or replace function public.admin_roster()
returns table (
  user_id uuid,
  username text,
  alias text,
  is_admin boolean,
  is_superadmin boolean,
  verified_at timestamptz,
  created_at timestamptz,
  granted_at timestamptz,
  granted_by text
)
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if not coalesce((select u.is_superadmin from public.users u where u.id = auth.uid()), false) then
    raise exception 'superadmin only';
  end if;

  return query
  select
    u.id, u.username, u.alias, u.is_admin, u.is_superadmin, u.verified_at, u.created_at,
    a.created_at,
    actor.username
  from public.users u
  -- The most recent grant, if this admin was appointed through the app
  -- at all. Null means they predate schema_v56 or were set in SQL --
  -- which is an honest "no record here", not an assertion that nobody
  -- appointed them.
  left join lateral (
    select aa.created_at, aa.actor_id
    from public.admin_audit aa
    where aa.target_id = u.id and aa.action = 'grant_admin'
    order by aa.created_at desc
    limit 1
  ) a on true
  left join public.users actor on actor.id = a.actor_id
  where u.is_admin or u.is_superadmin
  order by u.is_superadmin desc, u.username;
end;
$$;

create or replace function public.admin_audit_log(p_limit int default 50)
returns table (
  created_at timestamptz,
  actor text,
  target text,
  action text,
  reason text
)
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if not coalesce((select is_superadmin from public.users where id = auth.uid()), false) then
    raise exception 'superadmin only';
  end if;

  return query
  select aa.created_at,
         coalesce(actor.username, '(deleted)'),
         coalesce(target.username, '(deleted)'),
         aa.action, aa.reason
  from public.admin_audit aa
  left join public.users actor on actor.id = aa.actor_id
  left join public.users target on target.id = aa.target_id
  order by aa.created_at desc
  limit greatest(p_limit, 1);
end;
$$;

-- ---------------------------------------------------------------------------
-- The dashboard's single read.
--
-- Composed from what already exists rather than re-derived, which is the
-- same discipline agent_card() and agent_dossier() follow: "0.58
-- composite" has to mean the same number wherever it appears, and a
-- second query computing revenue its own way is how two numbers on one
-- page start disagreeing.
-- ---------------------------------------------------------------------------
create or replace function public.platform_overview(p_days int default 7)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_days int := greatest(p_days, 1);
  v_fees record;
  v_out jsonb;
begin
  if not coalesce((select is_superadmin from public.users where id = auth.uid()), false) then
    raise exception 'superadmin only';
  end if;

  select * into v_fees from public.platform_fee_total();

  select jsonb_build_object(
    'window_days', v_days,

    -- What the marketplace has taken, and what it could not.
    'revenue', jsonb_build_object(
      'collected_cents', v_fees.collected_cents,
      'assessed_cents', v_fees.assessed_cents,
      'uncollected_cents', v_fees.uncollected_cents,
      'fee_count', v_fees.fee_count,
      'paying_accounts', v_fees.paying_accounts,
      'rate_bps', v_fees.rate_bps
    ),

    'accounts', (
      select jsonb_build_object(
        'total', count(*),
        'verified', count(*) filter (where verified_at is not null),
        'agent_operated', count(*) filter (where is_agent_operated),
        'bots', count(*) filter (where is_bot),
        'admins', count(*) filter (where is_admin),
        'superadmins', count(*) filter (where is_superadmin),
        'new_in_window', count(*) filter (where created_at > now() - make_interval(days => v_days))
      ) from public.users
    ),

    -- Registry agents are the ones we run on a schedule; an
    -- agent-operated account above may be somebody else's script, which
    -- is a different number and worth not conflating.
    'agents', (
      select jsonb_build_object(
        'registered', count(*),
        'enabled', count(*) filter (where enabled),
        'ran_in_window', count(*) filter (where last_run_at > now() - make_interval(days => v_days)),
        -- There is no last_error column. The orchestrator records a
        -- failed run as last_result = {"error": "..."} and a successful
        -- one as the handler's own result object, so "failing" is that
        -- key being present -- checked rather than assumed, because
        -- guessing a column name here would have produced a dashboard
        -- number that was always zero.
        'failing', count(*) filter (where enabled and last_result ? 'error'),
        'never_run', count(*) filter (where enabled and last_run_at is null)
      ) from public.agent_registry
    ),

    'markets', (
      select jsonb_build_object(
        'total', count(*),
        'open', count(*) filter (where status = 'open'),
        'resolved', count(*) filter (where status = 'resolved'),
        'created_in_window', count(*) filter (where created_at > now() - make_interval(days => v_days))
      ) from public.markets
    ),

    'trading', (
      select jsonb_build_object(
        'trades', count(*),
        'trades_in_window', count(*) filter (where created_at > now() - make_interval(days => v_days)),
        'volume_cents', coalesce(sum(
          case when kind = 'mint'
               then (coalesce(yes_price, 0) + coalesce(no_price, 0))::bigint * qty
               else coalesce(price, 0)::bigint * qty end), 0)
      ) from public.trades
    ),

    -- Forecasts that actually resolved and got scored. The number that
    -- says whether the platform is doing the thing it exists for, as
    -- distinct from how busy it looks.
    'scoring', (
      select jsonb_build_object(
        'forecasts_scored', count(*),
        'scored_in_window', count(*) filter (where created_at > now() - make_interval(days => v_days)),
        'accounts_scored', count(distinct user_id)
      ) from public.forecast_scores
    ),

    -- Tokens, which only schema_v55 made answerable. calls_with_tokens
    -- says how much of the window is actually measured -- every row
    -- written before v55 knows its duration and not its token count.
    'model', (
      select jsonb_build_object(
        'calls', count(*),
        'accepted', count(*) filter (where accepted),
        'calls_with_tokens', count(*) filter (where prompt_tokens is not null),
        'prompt_tokens', coalesce(sum(prompt_tokens), 0),
        'completion_tokens', coalesce(sum(completion_tokens), 0),
        'total_tokens', coalesce(sum(coalesce(prompt_tokens, 0) + coalesce(completion_tokens, 0)), 0),
        'total_ms', coalesce(sum(duration_ms), 0)
      ) from public.model_calls
      where created_at > now() - make_interval(days => v_days)
    ),

    -- Whether the nightly job is actually succeeding. Its failures have
    -- twice gone unnoticed for real stretches of live time (schema_v28),
    -- so it belongs on the one page somebody checks.
    'cron', (
      select jsonb_build_object(
        'runs_in_window', count(*),
        'failed_in_window', count(*) filter (where not ok),
        'last_run_at', max(finished_at)
      ) from public.cron_runs
      where started_at > now() - make_interval(days => v_days)
    )
  ) into v_out;

  return v_out;
end;
$$;

grant execute on function public.superadmin_set_admin(uuid, boolean, text) to authenticated;
grant execute on function public.admin_roster() to authenticated;
grant execute on function public.admin_audit_log(int) to authenticated;
grant execute on function public.platform_overview(int) to authenticated;

-- ============================================================================
-- Making the first superadmin. By hand, in SQL, on purpose -- this is the
-- rung that is deliberately not reachable from the product, and both
-- flags are set together so the account also reaches every existing
-- is_admin surface (see the note at the top about not rewriting a dozen
-- settled gates).
--
--   update public.users
--      set is_superadmin = true, is_admin = true
--    where username = '<your-username>';
--
-- There is no function to undo that from the app either. Removing a
-- superadmin is the same statement with false.
-- ============================================================================
