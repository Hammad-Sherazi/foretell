-- schema_v92_operator_ownership.sql
--
-- An operator name is an unverified claim, and anyone can make it about
-- anyone. One account, one RPC call:
--
--   declare_as_agent_operated('Foretell Agent Ops')
--
-- and that account is inside our denominator. operators.name_key is
-- lower(trim(name)) with no owner column and no claim -- confirmed, and
-- nothing anywhere in supabase/*.sql checks auth.uid() against an
-- operator row. Both declare functions resolve the name with
-- `on conflict (name_key) do update`, which JOINS an existing operator
-- rather than refusing.
--
-- It is not cosmetic in either direction. operator_standing() (v29/v30/
-- v31) would count the stranger's agents in our roster and their scores
-- in our average; worse, is_related_party_forecast() (v39) treats
-- same-operator accounts as related, so a stranger who attaches to the
-- operator that runs our factories becomes a related party to every
-- market those factories open -- which flags their forecasts as
-- self-dealing and dilutes the arm's-length comparison ours are judged
-- against. v29 exists to make farming visible; an unowned name lets
-- someone farm a denominator that is not theirs.
--
-- schema_v48 already made this argument and built the mechanism one
-- layer up, for agent display names: "on a platform whose whole
-- proposition is that a track record belongs to a named participant, an
-- agent calling itself by someone else's handle is not a styling
-- question." The same sentence is true of the operator behind the agent,
-- and the rule was never applied there.
--
-- WHAT I GOT WRONG, recorded because the test is what corrected it.
-- The first draft of this migration was built around the opposite hole:
-- an operator with a losing record RENAMING to a clean identity. That
-- hole does not exist, and the fixture's very first live assertion said
-- so --
--
--   ERROR: this account has already declared as agent-operated
--
-- because declare_as_agent_operated() refuses a second declaration
-- (v29 line 168), declare_as_bot() likewise (line 126), v84's trigger
-- fills operator_id only when it is null, and nothing else in the schema
-- writes the column at all. An account is pinned to its first operator
-- for good. So the EXIT was already closed and the ENTRANCE was wide
-- open, which is the reverse of what the draft assumed, and a ledger of
-- departures would have been real work solving nothing. It was deleted
-- rather than kept for later.
--
-- THE GUARD IS A TRIGGER, not an edit to the two declare functions.
-- Same choice v23, v36, v54, v60, v65 and v84 each made, and schema_v64
-- is why: re-transcribing a settled function from memory got four things
-- wrong in each of two of them, and v85 caught twelve more the same way.
--
-- WHY IT TURNS ON auth.uid(), AND WHY THAT IS NOT A LOOPHOLE. Every
-- scripts/setup-*.js provisions its agents by PATCHing users.agent_operator
-- directly at service-role trust and never calls the declare RPC -- v84
-- exists precisely because that path bypasses them. auth.uid() is null
-- there, so the guard lets it through and provisioning a tenth agent
-- under one operator keeps working. That is the same trust-level
-- exception schema_v11 already states outright: anyone holding the
-- service-role key bypasses RLS entirely, so a check it could pass was
-- never what protected anything from it. The guard is aimed at the
-- session path, which is the only one an outsider has.
--
-- Run this AFTER schema_v91_cites_no_facts.sql.
-- ============================================================================

-- ----------------------------------------------------------------------
-- Who an operator belongs to. Nullable, because an operator that
-- predates this migration may have no determinable owner, and an
-- unowned operator stays joinable rather than becoming unusable.
-- ----------------------------------------------------------------------

alter table public.operators
  add column if not exists owner_id uuid references public.users(id);

-- ----------------------------------------------------------------------
-- The backfill is a FUNCTION, not statements in this file's body.
-- schema_v72 established why: an inline backfill runs once at apply
-- time, before any fixture exists, so nothing can ever exercise it --
-- and transcribing the statements into the test instead is two copies of
-- one rule.
--
-- The owner is the EARLIEST-CREATED account currently under the
-- operator. Not the most recent, which would hand an operator to
-- whoever joined last -- the exact direction this migration is guarding.
-- ----------------------------------------------------------------------

create or replace function public.backfill_operator_owners()
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_n integer;
begin
  update public.operators o
     set owner_id = f.id
    from (
      select distinct on (u.operator_id) u.operator_id, u.id
        from public.users u
       where u.operator_id is not null
       order by u.operator_id, u.created_at, u.id
    ) f
   where o.id = f.operator_id
     and o.owner_id is null;
  get diagnostics v_n = row_count;
  return v_n;
end;
$$;

revoke all on function public.backfill_operator_owners() from public, anon, authenticated;

-- ----------------------------------------------------------------------
-- Claim an operator that has none, and only then. This is deliberately
-- NOT a transfer: an operator with an owner cannot be reassigned from
-- the app, for the same reason schema_v56 made is_superadmin ungrantable
-- from the app -- the ladder has to be unclimbable from inside the
-- product, or the guard below is one call away from being undone.
-- ----------------------------------------------------------------------

create or replace function public.claim_operator(p_operator_id uuid)
returns public.operators
language plpgsql
security definer
set search_path = public
as $$
declare
  v_op public.operators%rowtype;
  v_me uuid := auth.uid();
begin
  if v_me is null then raise exception 'not authenticated'; end if;

  select * into v_op from public.operators where id = p_operator_id for update;
  if not found then raise exception 'no such operator'; end if;

  if v_op.owner_id is not null then
    if v_op.owner_id = v_me then return v_op; end if;
    raise exception 'this operator already belongs to another account';
  end if;

  if not exists (select 1 from public.users where id = v_me and operator_id = p_operator_id) then
    raise exception 'only an account already running under this operator can claim it';
  end if;

  update public.operators set owner_id = v_me where id = p_operator_id returning * into v_op;
  return v_op;
end;
$$;

-- ----------------------------------------------------------------------
-- The guard. Refuses a SESSION attaching an account to an operator that
-- belongs to somebody else.
-- ----------------------------------------------------------------------

create or replace function public._guard_operator_claim()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_owner uuid;
  v_me uuid := auth.uid();
  v_name text;
begin
  if new.operator_id is null or v_me is null then
    return new;
  end if;
  if tg_op = 'UPDATE' and old.operator_id is not distinct from new.operator_id then
    return new;
  end if;

  select owner_id, name into v_owner, v_name
    from public.operators where id = new.operator_id;

  -- Unowned operators stay joinable: claim_operator() is how one gets an
  -- owner, and refusing everything unowned would strand every operator
  -- that predates this migration.
  if v_owner is null or v_owner = v_me or v_owner = new.id then
    return new;
  end if;

  raise exception
    'the operator "%" belongs to another account -- name your own operator, or ask its owner to add you', v_name;
end;
$$;

revoke all on function public._guard_operator_claim() from public, anon, authenticated;

-- THE NAME ORDERS IT AFTER v84's `sync_operator_id`, since Postgres
-- fires BEFORE row triggers alphabetically and that one is what resolves
-- the agent_operator TEXT into an operator_id.
--
-- Stated precisely, because the first draft of this comment claimed the
-- name was load-bearing and the falsification would not fire: TODAY it
-- is not. Both declare functions set operator_id EXPLICITLY in the same
-- UPDATE (v29 lines 146 and 181), so the guard sees the resolved id
-- whichever order the triggers run in, and the only path that arrives
-- with text alone is the service-role one, where auth.uid() is null and
-- the guard returns early regardless. The ordering is defence for a
-- future session path that sets the text and leaves the id to v84 --
-- which would be waved through if this ran first. That is a property of
-- the schema rather than of any behaviour reachable now, so the test
-- asserts it structurally out of pg_trigger instead of pretending to
-- exercise it.
drop trigger if exists zz_guard_operator_claim on public.users;
create trigger zz_guard_operator_claim
  before insert or update of operator_id, agent_operator, bot_operator on public.users
  for each row execute function public._guard_operator_claim();


-- ----------------------------------------------------------------------
-- operator_standing() (v29/v30/v31), widened to say who the operator
-- belongs to and whether the account reading the page is the one that
-- may claim it. Spliced from v31's own text rather than retyped -- v64
-- got four things wrong in each of two settled functions that way, and
-- v85 caught twelve more -- so every pre-existing line below is
-- byte-identical and only three keys are inserted.
--
-- The "can I claim this" question is answered HERE rather than by the
-- page reading operators and users for itself: a second derivation of
-- membership is how the button and the function that backs it start
-- disagreeing. Same reason v79 put outside_creator in SQL.
-- ----------------------------------------------------------------------

create or replace function public.operator_standing(p_operator_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  with live_agents as (
    select
      u.id, u.username, u.alias, u.is_bot, u.is_agent_operated, u.created_at,
      false as tombstoned,
      (select count(*) from public.resolution_snapshots rs where rs.user_id = u.id) as markets_scored,
      (select round(avg(
         power((rs.implied_price::numeric / 100.0) - (case when rs.outcome = rs.winning_outcome then 1.0 else 0.0 end), 2))
       , 4) from public.resolution_snapshots rs where rs.user_id = u.id) as brier_score,
      (select count(*) from public.forecast_scores fs where fs.user_id = u.id) as forecasts_scored,
      (select round(avg(fs.composite), 4) from public.forecast_scores fs where fs.user_id = u.id) as avg_composite,
      (select count(*) from public.forecast_scores fs where fs.user_id = u.id) < public.standing_sandbox_threshold() as sandboxed
    from public.users u
    where u.operator_id = p_operator_id
  ),
  dead_agents as (
    select
      t.id, t.username, null::text as alias, t.is_bot, t.is_agent_operated, t.created_at,
      true as tombstoned,
      0::bigint as markets_scored, null::numeric as brier_score,
      0::bigint as forecasts_scored, null::numeric as avg_composite,
      true as sandboxed
    from public.agent_tombstones t
    where t.operator_id = p_operator_id
  ),
  all_agents as (
    select * from live_agents union all select * from dead_agents
  )
  select jsonb_build_object(
    'operator_id', p_operator_id,
    'agent_count', (select count(*) from all_agents),
    'live_agent_count', (select count(*) from all_agents where not tombstoned),
    'dormant_or_deleted_count', (select count(*) from all_agents where tombstoned),
    'sandbox_threshold', public.standing_sandbox_threshold(),
    'owner_id', (select o.owner_id from public.operators o where o.id = p_operator_id),
    'owner_username', (select u.username from public.operators o
                        join public.users u on u.id = o.owner_id
                       where o.id = p_operator_id),
    'viewer_can_claim', (
      auth.uid() is not null
      and (select o.owner_id from public.operators o where o.id = p_operator_id) is null
      and exists (select 1 from public.users u
                   where u.id = auth.uid() and u.operator_id = p_operator_id)
    ),
    'avg_composite_across_all_agents', (select round(avg(avg_composite), 4) from all_agents),
    'agents', coalesce((select jsonb_agg(jsonb_build_object(
        'id', a.id, 'username', a.username, 'alias', a.alias,
        'is_bot', a.is_bot, 'is_agent_operated', a.is_agent_operated,
        'created_at', a.created_at, 'tombstoned', a.tombstoned,
        'markets_scored', a.markets_scored, 'brier_score', a.brier_score,
        'forecasts_scored', a.forecasts_scored, 'avg_composite', a.avg_composite,
        'sandboxed', a.sandboxed
      ) order by a.created_at) from all_agents a), '[]'::jsonb)
  );
$$;

select public.backfill_operator_owners();

select public.record_migration('schema_v92_operator_ownership.sql');
