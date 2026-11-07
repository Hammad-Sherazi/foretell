-- test_v92_operator_ownership.sql
--
-- Opens on the production case: a stranger declaring itself under the
-- operator that runs this platform's own agents, by typing the name.

insert into auth.users (id, email, raw_user_meta_data) values
  ('92000000-0000-0000-0000-00000000000a', 'v92first@foretell.local',   '{"username":"v92first"}'),
  ('92000000-0000-0000-0000-00000000000b', 'v92second@foretell.local',  '{"username":"v92second"}'),
  ('92000000-0000-0000-0000-00000000000c', 'v92strange@foretell.local', '{"username":"v92stranger"}'),
  ('92000000-0000-0000-0000-00000000000d', 'v92legacy@foretell.local',  '{"username":"v92legacy"}'),
  ('92000000-0000-0000-0000-00000000000e', 'v92bot@foretell.local',     '{"username":"v92bot"}')
on conflict do nothing;

do $$
declare
  v_first   uuid := '92000000-0000-0000-0000-00000000000a';
  v_second  uuid := '92000000-0000-0000-0000-00000000000b';
  v_strange uuid := '92000000-0000-0000-0000-00000000000c';
  v_legacy  uuid := '92000000-0000-0000-0000-00000000000d';
  v_bot     uuid := '92000000-0000-0000-0000-00000000000e';
  v_op uuid; v_owner uuid; v_n int; v_again int;
  v_claimed boolean;
begin
  -- ------------------------------------------------------------------
  -- 0. The backfill. An operator that predates this migration gets its
  --    earliest member as owner -- not its latest, which would hand it
  --    to whoever joined most recently, the exact direction being
  --    guarded. Built here the way production looks: a service-role
  --    text write, which is how every scripts/setup-*.js provisions.
  -- ------------------------------------------------------------------
  update public.users
     set is_agent_operated = true, verified_at = now(),
         agent_operator = 'V92 Legacy Ops', agent_declared_at = now(),
         created_at = now() - interval '10 days'
   where id = v_first;
  update public.users
     set is_agent_operated = true, verified_at = now(),
         agent_operator = 'V92 Legacy Ops', agent_declared_at = now(),
         created_at = now() - interval '1 day'
   where id = v_legacy;

  select operator_id into v_op from public.users where id = v_first;
  if v_op is null then
    raise exception 'TEST FAILED: v84 did not link the text write -- this fixture cannot test anything';
  end if;
  select owner_id into v_owner from public.operators where id = v_op;
  if v_owner is not null then
    raise exception 'TEST FAILED: an operator created by a service-role write already had an owner before the backfill';
  end if;

  v_n := public.backfill_operator_owners();
  select owner_id into v_owner from public.operators where id = v_op;
  if v_owner is distinct from v_first then
    raise exception 'TEST FAILED: the backfill gave the operator to %, not its earliest member', v_owner;
  end if;
  raise notice '  ok  the backfill gives an existing operator to its earliest member, not its latest';

  -- A second run must change nothing, or a later member could take it.
  v_again := public.backfill_operator_owners();
  if v_again <> 0 then
    raise exception 'TEST FAILED: a second backfill reassigned % operator(s) -- it is not idempotent', v_again;
  end if;
  raise notice '  ok  the backfill is idempotent (second run reassigned 0)';

  -- ------------------------------------------------------------------
  -- 1. THE PRODUCTION CASE. A stranger types the name.
  -- ------------------------------------------------------------------
  perform set_config('request.jwt.claim.sub', v_strange::text, true);
  begin
    perform public.declare_as_agent_operated('V92 Legacy Ops', null);
    perform set_config('request.jwt.claim.sub', '', true);
    raise exception 'TEST FAILED: a stranger attached itself to another account''s operator just by typing the name';
  exception when sqlstate 'P0001' then
    if sqlerrm like 'TEST FAILED%' then raise; end if;
    perform set_config('request.jwt.claim.sub', '', true);
    raise notice '  ok  a stranger cannot join an owned operator by typing its name';
  end;

  if exists (select 1 from public.users where id = v_strange and operator_id = v_op) then
    raise exception 'TEST FAILED: the declaration was refused but the account was linked anyway';
  end if;
  if (select is_agent_operated from public.users where id = v_strange) then
    raise exception 'TEST FAILED: the refusal left the account half-declared';
  end if;
  raise notice '  ok  the refusal leaves nothing half-written';

  -- ------------------------------------------------------------------
  -- 2. The same block via declare_as_bot, which resolves names through
  --    the identical on-conflict and was equally unguarded.
  -- ------------------------------------------------------------------
  perform set_config('request.jwt.claim.sub', v_bot::text, true);
  begin
    perform public.declare_as_bot('V92 Legacy Ops', null);
    perform set_config('request.jwt.claim.sub', '', true);
    raise exception 'TEST FAILED: declare_as_bot let a stranger into an owned operator';
  exception when sqlstate 'P0001' then
    if sqlerrm like 'TEST FAILED%' then raise; end if;
    perform set_config('request.jwt.claim.sub', '', true);
    raise notice '  ok  declare_as_bot is guarded too, not just the agent-operated lane';
  end;

  -- ------------------------------------------------------------------
  -- 3. The owner's OWN second agent still gets in. A guard that blocked
  --    this would stop anyone running more than one agent, which is the
  --    thing operator_standing()'s denominator exists to measure.
  -- ------------------------------------------------------------------
  perform set_config('request.jwt.claim.sub', v_first::text, true);
  update public.users set operator_id = v_op where id = v_second;
  perform set_config('request.jwt.claim.sub', '', true);
  if (select operator_id from public.users where id = v_second) is distinct from v_op then
    raise exception 'TEST FAILED: the operator''s own owner could not add a second agent';
  end if;
  raise notice '  ok  the owner can still add their own further agents';

  -- ------------------------------------------------------------------
  -- 4. SERVICE-ROLE PROVISIONING IS UNAFFECTED. auth.uid() is null on
  --    that path and every scripts/setup-*.js uses it. If this fails,
  --    the migration has broken agent provisioning platform-wide.
  -- ------------------------------------------------------------------
  perform set_config('request.jwt.claim.sub', '', true);
  update public.users
     set is_agent_operated = true, agent_operator = 'V92 Legacy Ops'
   where id = v_strange;
  if (select operator_id from public.users where id = v_strange) is distinct from v_op then
    raise exception 'TEST FAILED: a service-role provisioning write was refused -- setup-*.js is broken';
  end if;
  raise notice '  ok  service-role provisioning still attaches agents to an owned operator';

  -- put it back so later assertions read a clean stranger
  update public.users set operator_id = null, is_agent_operated = false,
                          agent_operator = null where id = v_strange;

  -- ------------------------------------------------------------------
  -- 5. An UNOWNED operator stays joinable, or every operator predating
  --    this migration that the backfill could not resolve is stranded.
  -- ------------------------------------------------------------------
  update public.operators set owner_id = null where id = v_op;
  perform set_config('request.jwt.claim.sub', v_strange::text, true);
  perform public.declare_as_agent_operated('V92 Legacy Ops', null);
  perform set_config('request.jwt.claim.sub', '', true);
  if (select operator_id from public.users where id = v_strange) is distinct from v_op then
    raise exception 'TEST FAILED: an unowned operator refused a join -- every unresolved operator is stranded';
  end if;
  raise notice '  ok  an operator with no owner stays joinable';

  -- ------------------------------------------------------------------
  -- 6. claim_operator(): only from inside, only when unowned, and never
  --    a transfer. schema_v56's rule -- the ladder must be unclimbable
  --    from inside the product, or the guard is one call from undone.
  -- ------------------------------------------------------------------
  perform set_config('request.jwt.claim.sub', v_second::text, true);
  perform public.claim_operator(v_op);
  perform set_config('request.jwt.claim.sub', '', true);
  select owner_id into v_owner from public.operators where id = v_op;
  if v_owner is distinct from v_second then
    raise exception 'TEST FAILED: claim_operator did not record the claimant as owner';
  end if;
  raise notice '  ok  an account already under an unowned operator can claim it';

  perform set_config('request.jwt.claim.sub', v_strange::text, true);
  begin
    perform public.claim_operator(v_op);
    perform set_config('request.jwt.claim.sub', '', true);
    raise exception 'TEST FAILED: claim_operator transferred an owned operator to another account';
  exception when sqlstate 'P0001' then
    if sqlerrm like 'TEST FAILED%' then raise; end if;
    perform set_config('request.jwt.claim.sub', '', true);
    raise notice '  ok  an owned operator cannot be taken over from the app';
  end;

  -- ------------------------------------------------------------------
  -- 6b. What the page reads. The claim button must appear for exactly
  --     the account that claim_operator() would accept and no other, or
  --     it is a dead button -- which this codebase's own rule says is
  --     worse than an explained absence.
  -- ------------------------------------------------------------------
  update public.operators set owner_id = null where id = v_op;
  perform set_config('request.jwt.claim.sub', v_second::text, true);
  if not (public.operator_standing(v_op)->>'viewer_can_claim')::boolean then
    raise exception 'TEST FAILED: an account under an unclaimed operator is not offered the claim';
  end if;
  perform set_config('request.jwt.claim.sub', v_legacy::text, true);
  if (public.operator_standing(v_op)->>'viewer_can_claim')::boolean
     and not exists (select 1 from public.users where id = v_legacy and operator_id = v_op) then
    raise exception 'TEST FAILED: an account NOT under this operator is offered a claim it would be refused';
  end if;
  perform set_config('request.jwt.claim.sub', '', true);
  if (public.operator_standing(v_op)->>'viewer_can_claim')::boolean then
    raise exception 'TEST FAILED: a logged-out reader is offered a claim button';
  end if;
  perform set_config('request.jwt.claim.sub', v_second::text, true);
  perform public.claim_operator(v_op);
  if (public.operator_standing(v_op)->>'viewer_can_claim')::boolean then
    raise exception 'TEST FAILED: the claim button is still offered after the operator was claimed';
  end if;
  if public.operator_standing(v_op)->>'owner_username' is distinct from 'v92second' then
    raise exception 'TEST FAILED: the page does not name the owner (got %)',
      public.operator_standing(v_op)->>'owner_username';
  end if;
  perform set_config('request.jwt.claim.sub', '', true);
  raise notice '  ok  the claim button is offered to exactly the account that could use it, and the owner is named';

  -- ------------------------------------------------------------------
  -- 7. The refusal names the operator, not an internal id. Someone who
  --    picked a name in good faith has to be able to tell what they hit.
  -- ------------------------------------------------------------------
  update public.users set operator_id = null, is_agent_operated = false,
                          agent_operator = null where id = v_strange;
  perform set_config('request.jwt.claim.sub', v_strange::text, true);
  begin
    perform public.declare_as_agent_operated('V92 Legacy Ops', null);
    v_claimed := false;
  exception when sqlstate 'P0001' then
    v_claimed := sqlerrm like '%V92 Legacy Ops%';
  end;
  perform set_config('request.jwt.claim.sub', '', true);
  if not v_claimed then
    raise exception 'TEST FAILED: the refusal did not name the operator it was about';
  end if;
  raise notice '  ok  the refusal names the operator in words, not an id';
end $$;

-- ----------------------------------------------------------------------
-- 8. The guard fires AFTER v84's sync_operator_id. Asserted structurally
--    because no reachable path depends on it today -- both declare
--    functions set operator_id explicitly, so a behavioural
--    falsification of the ordering does not fire. It is defence for a
--    future session path that writes the text and leaves the id to v84,
--    which this trigger would wave through if it ran first.
-- ----------------------------------------------------------------------
do $$
declare v_guard text; v_sync text;
begin
  select tgname into v_guard from pg_trigger
   where tgrelid = 'public.users'::regclass and tgname like '%guard_operator_claim';
  select tgname into v_sync from pg_trigger
   where tgrelid = 'public.users'::regclass and tgname like '%sync_operator_id';
  if v_guard is null or v_sync is null then
    raise exception 'TEST FAILED: expected both the guard and v84''s sync trigger on public.users (guard=%, sync=%)', v_guard, v_sync;
  end if;
  if v_guard <= v_sync then
    raise exception 'TEST FAILED: % sorts before %, so the guard runs before operator_id is resolved', v_guard, v_sync;
  end if;
  raise notice '  ok  the guard is named to fire after v84 resolves the operator text (% > %)', v_guard, v_sync;
end $$;

-- ----------------------------------------------------------------------
-- 9. The writers are not reachable by anon/authenticated (schema_v58: a
--    function anon can execute must either be gated or not mutate).
--    claim_operator IS gated -- it checks auth.uid() -- so it stays
--    executable by authenticated, which is the whole point of it.
-- ----------------------------------------------------------------------
do $$
begin
  if has_function_privilege('anon', 'public.backfill_operator_owners()', 'execute')
     or has_function_privilege('authenticated', 'public.backfill_operator_owners()', 'execute') then
    raise exception 'TEST FAILED: backfill_operator_owners() mutates and is executable by anon/authenticated';
  end if;
  if not has_function_privilege('authenticated', 'public.claim_operator(uuid)', 'execute') then
    raise exception 'TEST FAILED: claim_operator is gated but authenticated cannot call it, so nobody can claim anything';
  end if;
  raise notice '  ok  the ungated writer is revoked; the gated one stays callable';
end $$;
