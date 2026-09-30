-- test_v84_operator_sync.sql
--
-- Opens on the production case: an account provisioned the way every
-- scripts/setup-*.js file provisions one -- a direct write of the TEXT
-- column at service-role trust, never touching declare_as_agent_operated()
-- -- and therefore unaffiliated to is_related_party_forecast() until now.

insert into auth.users (id, email, raw_user_meta_data) values
  ('84000000-0000-0000-0000-00000000000a', 'v84factory@foretell.local', '{"username":"v84factory"}'),
  ('84000000-0000-0000-0000-00000000000b', 'v84signal@foretell.local',  '{"username":"v84signal"}'),
  ('84000000-0000-0000-0000-00000000000c', 'v84other@foretell.local',   '{"username":"v84other"}'),
  ('84000000-0000-0000-0000-00000000000d', 'v84pinned@foretell.local',  '{"username":"v84pinned"}')
on conflict do nothing;

do $$
declare
  v_factory uuid := '84000000-0000-0000-0000-00000000000a';
  v_signal  uuid := '84000000-0000-0000-0000-00000000000b';
  v_other   uuid := '84000000-0000-0000-0000-00000000000c';
  v_pinned  uuid := '84000000-0000-0000-0000-00000000000d';
  v_op_a uuid; v_op_b uuid; v_op_pinned uuid; v_deliberate uuid;
  v_market uuid := '84000000-0000-0000-0000-0000000000f1';
  v_before boolean; v_after boolean;
  v_linked int; v_ops int;
begin
  -- ------------------------------------------------------------------
  -- 1. The write every setup script actually makes.
  -- ------------------------------------------------------------------
  update public.users
     set is_agent_operated = true,
         agent_operator = 'V84 Agent Ops',
         agent_declared_at = now(),
         verified_at = now()
   where id in (v_factory, v_signal);

  select operator_id into v_op_a from public.users where id = v_factory;
  select operator_id into v_op_b from public.users where id = v_signal;

  if v_op_a is null then
    raise exception 'a service-role write of agent_operator left operator_id null -- the trigger did not fire';
  end if;
  if v_op_a <> v_op_b then
    raise exception 'two accounts naming the same operator got different rows (% vs %)', v_op_a, v_op_b;
  end if;
  raise notice '  ok  a direct text write links both accounts to one operator row';

  -- ------------------------------------------------------------------
  -- 2. THE POINT OF THE MIGRATION. v39 deliberately does not match two
  --    nulls, so before this fix a factory and its own signal agent read
  --    as arm's length -- the exact laundering case v39 exists to catch.
  -- ------------------------------------------------------------------
  insert into public.markets (id, creator_id, question, description, status, category, closes_at)
  values (v_market, v_factory, 'v84: does the operator link reach v39?', 'fixture', 'open', 'crypto',
          now() + interval '1 day')
  on conflict do nothing;

  v_after := public.is_related_party_forecast(v_market, v_signal);
  if not v_after then
    raise exception 'same-operator laundering still reads as arm''s length';
  end if;

  -- And the inverse, which is v39's own rule and must not have moved:
  -- two accounts with NO operator are not related to each other.
  v_before := public.is_related_party_forecast(v_market, v_other);
  if v_before then
    raise exception 'an unaffiliated account was related to the creator -- nulls are being matched';
  end if;
  raise notice '  ok  the factory and its own signal agent are now a related party; a stranger is not';

  -- ------------------------------------------------------------------
  -- 3. An operator_id already set is never relinked, however the text
  --    changes. Moving one is a scoring-relevant act, not a side-effect
  --    of editing a display string -- the same rule v29's own backfill
  --    used.
  -- ------------------------------------------------------------------
  insert into public.operators (name, name_key)
  values ('V84 Deliberate', 'v84 deliberate')
  on conflict (name_key) do update set name = excluded.name
  returning id into v_deliberate;

  update public.users
     set is_agent_operated = true, operator_id = v_deliberate, agent_operator = 'V84 Deliberate'
   where id = v_pinned;

  update public.users set agent_operator = 'V84 Something Else' where id = v_pinned;

  select operator_id into v_op_pinned from public.users where id = v_pinned;
  if v_op_pinned <> v_deliberate then
    raise exception 'editing the display text silently moved an account between operators';
  end if;
  raise notice '  ok  an explicitly set operator_id is not relinked by a text edit';

  -- ------------------------------------------------------------------
  -- 4. Case and whitespace fold, so one operator is one row.
  -- ------------------------------------------------------------------
  update public.users set agent_operator = '  v84 AGENT ops  ', operator_id = null
   where id = v_other;
  update public.users set is_agent_operated = true where id = v_other;

  select count(*) into v_ops from public.operators where name_key = 'v84 agent ops';
  if v_ops <> 1 then
    raise exception 'case/whitespace produced % operator rows for one name', v_ops;
  end if;
  if (select operator_id from public.users where id = v_other) <> v_op_a then
    raise exception 'a differently-cased name got its own operator row';
  end if;
  raise notice '  ok  case and surrounding whitespace fold to one operator row';

  -- ------------------------------------------------------------------
  -- 5. Empty text declares nothing.
  -- ------------------------------------------------------------------
  update public.users set agent_operator = '   ', operator_id = null where id = v_other;
  if (select operator_id from public.users where id = v_other) is not null then
    raise exception 'whitespace-only text created an operator';
  end if;
  raise notice '  ok  a blank operator name links nothing rather than inventing a row';

  -- ------------------------------------------------------------------
  -- 6. The backfill is callable and idempotent. It is a FUNCTION so that
  --    this can run it at all -- an inline backfill in the migration
  --    executes once, at apply time, before any fixture exists (v72).
  -- ------------------------------------------------------------------
  --
  -- The trigger has to be turned off to create the case at all, and that
  -- is the honest way to write it: with v84 applied a stranded row cannot
  -- be produced any more, so the only rows the backfill is for are the
  -- ones that already existed when it ran. Simulating them means
  -- simulating a database without the trigger.
  alter table public.users disable trigger sync_operator_id;
  update public.users
     set agent_operator = 'V84 Agent Ops', operator_id = null
   where id = v_other;
  alter table public.users enable trigger sync_operator_id;

  if (select operator_id from public.users where id = v_other) is not null then
    raise exception 'the fixture failed to strand a row -- the backfill check would be vacuous';
  end if;

  v_linked := public.backfill_operator_links();
  if (select operator_id from public.users where id = v_other) is null then
    raise exception 'backfill_operator_links() left a declared account unlinked';
  end if;
  if v_linked < 1 then
    raise exception 'backfill reported % rows but linked one -- the count is wrong', v_linked;
  end if;

  v_linked := public.backfill_operator_links();
  if v_linked <> 0 then
    raise exception 'a second backfill relinked % rows -- it is not idempotent', v_linked;
  end if;
  raise notice '  ok  the backfill links a stranded account, and a second run is a true no-op';

  -- ------------------------------------------------------------------
  -- 7. The trigger function is not client-executable (schema_v40).
  -- ------------------------------------------------------------------
  if has_function_privilege('anon', 'public._sync_operator_id()', 'EXECUTE')
     or has_function_privilege('authenticated', 'public._sync_operator_id()', 'EXECUTE')
     or has_function_privilege('anon', 'public.backfill_operator_links()', 'EXECUTE')
     or has_function_privilege('authenticated', 'public.backfill_operator_links()', 'EXECUTE') then
    raise exception 'a mutating v84 function is client-executable';
  end if;
  raise notice '  ok  neither new function is reachable by anon or authenticated';

  -- Clean up: this fixture creates an OPEN market, and test_v67 asserts on
  -- what an agent could have entered. Leaving it behind changes somebody
  -- else's arithmetic (the harness runs one shared database), and test_v81
  -- had to learn that the same way.
  delete from public.markets where id = v_market;
  delete from public.users where id in (v_factory, v_signal, v_other, v_pinned);
  delete from auth.users where id in (v_factory, v_signal, v_other, v_pinned);
  -- Deleting the accounts fires v29's _tombstone_deleted_user(), which
  -- captures operator_id -- so the operator rows cannot go until their
  -- tombstones do. That is v29 working exactly as designed (the whole
  -- point is that an abandoned agent stays in its operator's denominator),
  -- and it is asserted rather than worked around, the same way v61's
  -- challenge_ledger foreign key was.
  if not exists (select 1 from public.agent_tombstones where operator_id = v_op_a) then
    raise exception 'a deleted agent left no tombstone carrying its operator';
  end if;
  delete from public.agent_tombstones
   where id in (v_factory, v_signal, v_other, v_pinned);
  delete from public.operators where name_key in ('v84 agent ops', 'v84 deliberate', 'v84 something else');
  raise notice '  ok  a deleted agent is tombstoned with its operator, and holds that row down';
end;
$$;
