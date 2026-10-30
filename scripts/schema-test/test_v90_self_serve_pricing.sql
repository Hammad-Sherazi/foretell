-- test_v90_self_serve_pricing.sql
--
-- Opens on the production arithmetic, because that is the whole reason
-- this migration exists. Run #798: crypto-signal bid YES and
-- throwmetheball bid NO on the same market in the same run -- genuine
-- disagreement -- and nothing minted, because a lean that ADDS 4 against
-- an edge that SUBTRACTS 5 sums to 99 and match_mint wants 100.
--
-- The self-serve side could not change its 5. The allowlist in
-- schema_v45/v47 is exactly {disposition, max_markets}, and
-- set_my_agent_enabled was the entire post-registration surface.
\set ON_ERROR_STOP on
set client_min_messages = notice;

insert into auth.users (id, email, raw_user_meta_data) values
  ('90000000-0000-0000-0000-00000000000a', 'v90op@foretell.local',   '{"username":"v90op"}'),
  ('90000000-0000-0000-0000-00000000000b', 'v90none@foretell.local', '{"username":"v90none"}')
on conflict do nothing;

update public.users set verified_at = now()
  where id in ('90000000-0000-0000-0000-00000000000a', '90000000-0000-0000-0000-00000000000b');
update public.users set is_agent_operated = true, agent_operator = 'V90 Operator'
  where id = '90000000-0000-0000-0000-00000000000a';

-- ----------------------------------------------------------------------
-- 1. The production case, as arithmetic.
-- ----------------------------------------------------------------------
do $$
declare
  v_p     int := 40;   -- the market's own price for the side each agent takes
  v_lean  int;
  v_edge5 int;
  v_edge0 int;
begin
  -- leanFromMarket(P, side) = P + 4, which is what every category signal
  -- handler bids. strengthToOrder bids fair - edge.
  v_lean  := v_p + 4;
  v_edge5 := (100 - v_p) - 5;
  v_edge0 := (100 - v_p) - 0;

  if v_lean + v_edge5 <> 99 then
    raise exception 'FAIL: expected the production sum of 99, got %', v_lean + v_edge5;
  end if;
  if v_lean + v_edge5 >= 100 then
    raise exception 'FAIL: this test proves nothing -- the broken pair already crosses';
  end if;
  raise notice '  ok  v90: a +4 lean against a -5 edge sums to 99, one point short of match_mint';

  if v_lean + v_edge0 < 100 then
    raise exception 'FAIL: a zero edge still does not cross (%)', v_lean + v_edge0;
  end if;
  raise notice '  ok  v90: the same pair at a zero edge crosses (% >= 100)', v_lean + v_edge0;
end $$;

-- ----------------------------------------------------------------------
-- 2. Registration now carries pricing, and defaults the edge to zero.
-- ----------------------------------------------------------------------
do $$
declare v_out jsonb; v_row public.agent_registry%rowtype;
begin
  perform set_config('request.jwt.claim.sub', '90000000-0000-0000-0000-00000000000a', true);

  v_out := public.register_my_agent('crypto-signal', 'momentum', 'a-long-password',
                                    '{"max_markets": 6, "order_qty": 12}'::jsonb);
  if v_out ->> 'slug' is null then raise exception 'FAIL: registration returned no slug'; end if;

  select * into v_row from public.agent_registry
    where account_id = '90000000-0000-0000-0000-00000000000a';

  -- The default that was the blocker. 5 is edgeCentsFor()'s fallback and
  -- is right for an agent whose history was produced under it; a brand
  -- new registration has no history to restate.
  if (v_row.config ->> 'edge_cents') is distinct from '0' then
    raise exception 'FAIL: a new self-serve agent registered at edge_cents %, which cannot cross with anything',
      coalesce(v_row.config ->> 'edge_cents', '(absent -- code default 5)');
  end if;
  raise notice '  ok  v90: a new registration defaults to edge_cents 0, the price it actually believes';

  if (v_row.config ->> 'order_qty')::int <> 12 then
    raise exception 'FAIL: order_qty did not reach the config (got %)', v_row.config ->> 'order_qty';
  end if;
  raise notice '  ok  v90: order_qty reaches the config a self-serve agent runs on';

  -- Everything v45/v47 already guaranteed must survive the splice.
  if v_row.handler <> 'generic-crypto-signal' then
    raise exception 'FAIL: the splice changed which handler a template names (%)', v_row.handler;
  end if;
  if v_row.config ->> 'disposition' <> 'momentum'
     or (v_row.config ->> 'max_markets')::int <> 6 then
    raise exception 'FAIL: the splice lost disposition or max_markets: %', v_row.config;
  end if;
  raise notice '  ok  v90: the spliced register_my_agent still sets handler, disposition and max_markets';
end $$;

-- ----------------------------------------------------------------------
-- 3. The door, and that it merges rather than replaces.
-- ----------------------------------------------------------------------
do $$
declare v_out jsonb; v_row public.agent_registry%rowtype;
begin
  perform set_config('request.jwt.claim.sub', '90000000-0000-0000-0000-00000000000a', true);

  v_out := public.set_my_agent_pricing(p_edge_cents := 3);
  select * into v_row from public.agent_registry
    where account_id = '90000000-0000-0000-0000-00000000000a';

  if (v_row.config ->> 'edge_cents')::int <> 3 then
    raise exception 'FAIL: the edge was not updated (got %)', v_row.config ->> 'edge_cents';
  end if;
  -- The merge is the point: disposition is what the handler dispatches on.
  if v_row.config ->> 'disposition' <> 'momentum'
     or (v_row.config ->> 'max_markets')::int <> 6
     or (v_row.config ->> 'order_qty')::int <> 12 then
    raise exception 'FAIL: setting one knob wiped the rest of the config: %', v_row.config;
  end if;
  raise notice '  ok  v90: an operator changes pricing after registration without losing disposition';

  -- A null argument means leave that one alone.
  v_out := public.set_my_agent_pricing(p_order_qty := 30);
  select * into v_row from public.agent_registry
    where account_id = '90000000-0000-0000-0000-00000000000a';
  if (v_row.config ->> 'edge_cents')::int <> 3 or (v_row.config ->> 'order_qty')::int <> 30 then
    raise exception 'FAIL: a one-knob call restated the other: %', v_row.config;
  end if;
  raise notice '  ok  v90: a null argument leaves that knob alone';

  if v_out ->> 'slug' is null then raise exception 'FAIL: the setter returned no slug'; end if;
end $$;

-- ----------------------------------------------------------------------
-- 4. What it refuses, and what it clamps.
-- ----------------------------------------------------------------------
do $$
declare v_row public.agent_registry%rowtype;
begin
  perform set_config('request.jwt.claim.sub', '90000000-0000-0000-0000-00000000000a', true);

  -- Refused, not clamped: a stored config should say what was asked for.
  begin
    perform public.set_my_agent_pricing(p_edge_cents := -5);
    raise exception 'FAIL: a negative edge was accepted -- it bids ABOVE the agent''s own stated belief';
  exception when others then
    if sqlerrm like 'FAIL:%' then raise; end if;
    if sqlerrm not like '%negative%' then
      raise exception 'FAIL: a negative edge was refused for the wrong reason: %', sqlerrm;
    end if;
    raise notice '  ok  v90: a negative edge is refused with its reason, not silently clamped';
  end;

  begin
    perform public.set_my_agent_pricing(p_edge_cents := 40);
    raise exception 'FAIL: an edge of 40 was accepted -- two such agents are 80 points apart';
  exception when others then
    if sqlerrm like 'FAIL:%' then raise; end if;
    raise notice '  ok  v90: an edge nobody could ever cross with is refused';
  end;

  -- Clamped, not refused: a large size is an appetite, not a mistake
  -- about what a price means.
  perform public.set_my_agent_pricing(p_order_qty := 5000);
  select * into v_row from public.agent_registry
    where account_id = '90000000-0000-0000-0000-00000000000a';
  if (v_row.config ->> 'order_qty')::int <> 50 then
    raise exception 'FAIL: order_qty was not clamped to 50 (got %)', v_row.config ->> 'order_qty';
  end if;
  raise notice '  ok  v90: order_qty is clamped to MAX_ORDER_QTY rather than refused';

  begin
    perform public.set_my_agent_pricing(p_order_qty := 0);
    raise exception 'FAIL: an order size of zero was accepted -- it would place nothing, forever, with no error';
  exception when others then
    if sqlerrm like 'FAIL:%' then raise; end if;
    raise notice '  ok  v90: an order size of zero is refused rather than read as a default';
  end;

  -- The refusals must have changed nothing.
  if (v_row.config ->> 'edge_cents')::int <> 3 then
    raise exception 'FAIL: a refused call still moved the edge (now %)', v_row.config ->> 'edge_cents';
  end if;
  raise notice '  ok  v90: a refused call leaves the stored config untouched';
end $$;

-- ----------------------------------------------------------------------
-- 5. It only ever touches the caller's own agent.
-- ----------------------------------------------------------------------
do $$
begin
  perform set_config('request.jwt.claim.sub', '90000000-0000-0000-0000-00000000000b', true);
  begin
    perform public.set_my_agent_pricing(p_edge_cents := 0);
    raise exception 'FAIL: an account with no agent silently succeeded';
  exception when others then
    if sqlerrm like 'FAIL:%' then raise; end if;
    if sqlerrm not like '%no agent registered%' then
      raise exception 'FAIL: wrong refusal for an account with no agent: %', sqlerrm;
    end if;
    raise notice '  ok  v90: an account with no agent is told so, rather than quietly doing nothing';
  end;

  perform set_config('request.jwt.claim.sub', '', true);
  begin
    perform public.set_my_agent_pricing(p_edge_cents := 0);
    raise exception 'FAIL: an unauthenticated caller set an agent''s pricing';
  exception when others then
    if sqlerrm like 'FAIL:%' then raise; end if;
    raise notice '  ok  v90: an unauthenticated caller is refused';
  end;
end $$;

-- ----------------------------------------------------------------------
-- 6. One normalizer, two callers -- asserted against pg_proc, because an
--    inlined copy is numerically right today and drifts in six months.
-- ----------------------------------------------------------------------
do $$
declare v_src text;
begin
  for v_src in
    select p.proname from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public'
       and p.proname in ('register_my_agent', 'set_my_agent_pricing')
       and p.prosrc not like '%normalize_agent_pricing%'
  loop
    raise exception 'FAIL: %() does not route through normalize_agent_pricing -- two copies of the clamp is how one accepts what the other refuses', v_src;
  end loop;
  raise notice '  ok  v90: both writers route through the one normalizer';
end $$;

-- Cleanup, in the one order the foreign keys permit. The tombstones have
-- to go AFTER the users, not before: v29's trigger WRITES a tombstone on
-- the user delete, carrying operator_id, so clearing them first just
-- recreates them and the operator delete then fails on
-- agent_tombstones_operator_id_fkey. That is v29 working exactly as
-- designed -- an abandoned agent stays in its operator's denominator --
-- and v84's own test hit it the same way.
delete from public.agent_registry
  where account_id in ('90000000-0000-0000-0000-00000000000a',
                       '90000000-0000-0000-0000-00000000000b');
delete from auth.users where id in ('90000000-0000-0000-0000-00000000000a',
                                    '90000000-0000-0000-0000-00000000000b');
delete from public.agent_tombstones where username in ('v90op', 'v90none');
delete from public.operators where name = 'V90 Operator';
