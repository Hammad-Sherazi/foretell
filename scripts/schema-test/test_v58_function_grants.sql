-- test_v58_function_grants.sql -- the grant default is fail-open.
--
-- Postgres grants EXECUTE ON FUNCTION TO PUBLIC by default. `create or
-- replace` keeps whatever grants a function already had, but DROP
-- discards them -- so a migration that drops and recreates a function
-- silently hands it back to PUBLIC, including anon. schema_v55 did
-- exactly that to model_call_stats and model_usage_by_agent, undoing
-- the explicit `to authenticated` v49/v50 had written.
--
-- Nothing caught it. test_v40_audit_fixes.sql checks a hardcoded list
-- of eleven function names frozen before schema_v43; seventeen
-- migrations have landed since, adding admin_roster,
-- superadmin_set_admin, platform_overview, agent_dossier, cron_health
-- and more, none of them covered.
--
-- Today every one of those carries its own in-body gate, so there is no
-- exposure. But that is a fact about people remembering, checked by
-- nobody, and the failure mode is fail-OPEN: forget the gate and the
-- function is immediately world-callable, with no error anywhere.
--
-- The rule below is the invariant AGENTS.md already states -- "money
-- never moves without a SECURITY DEFINER function checking auth.uid()
-- itself" -- turned into something a machine checks:
--
--   A function anon can execute must either be gated, or not mutate.
--
-- Read-only is deliberately fine. Public recomputability is the whole
-- premise of the methodology: anyone must be able to call
-- score_forecast() or leaderboard() and get the same numbers we do.

do $$
declare
  r record;
  v_bad text[] := '{}';
  v_checked int := 0;
  -- Gates, including the ones that sit one call deep. A function that
  -- delegates its check is gated; the probe that wrote this test missed
  -- record_meter_observation for exactly that reason and wrongly read
  -- it as open.
  v_gate_patterns text[] := array[
    'auth.uid()', 'is_admin', 'is_superadmin',
    'assert_may_write_meters', 'enforce_rate_limit', 'trust_tier'
  ];
  -- The one documented exception. mark_verified() is called by
  -- api/verify.js after Cloudflare has confirmed a Turnstile token; it
  -- authenticates by the shared secret in _app_secrets rather than by
  -- auth.uid(), because the caller is a server, not a session. Listed
  -- by name with its reason rather than matched by a pattern, so a
  -- second function taking this shape has to be argued for.
  v_allowed text[] := array['mark_verified'];
  v_gated boolean;
  g text;
begin
  for r in
    select p.oid, p.proname, p.prosrc
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
      join pg_type t on t.oid = p.prorettype
     where n.nspname = 'public'
       and p.prokind = 'f'
       -- Trigger functions cannot be invoked directly ("can only be
       -- called as trigger"), so a grant on one confers nothing.
       and t.typname <> 'trigger'
       and has_function_privilege('anon', p.oid, 'execute')
       -- Only mutating functions are in scope; a read is public on purpose.
       and (p.prosrc ~* '\minsert\s+into\s+public\.'
         or p.prosrc ~* '\mupdate\s+public\.'
         or p.prosrc ~* '\mdelete\s+from\s+public\.')
  loop
    v_checked := v_checked + 1;
    if r.proname = any(v_allowed) then continue; end if;
    v_gated := false;
    foreach g in array v_gate_patterns loop
      if position(g in r.prosrc) > 0 then v_gated := true; exit; end if;
    end loop;
    if not v_gated then
      v_bad := v_bad || r.proname;
    end if;
  end loop;

  if v_checked = 0 then
    raise exception 'FAIL (v58): the scan matched no functions at all, so it proves nothing';
  end if;
  if array_length(v_bad, 1) > 0 then
    raise exception 'FAIL (v58): anon can execute these mutating, ungated functions: %',
      array_to_string(v_bad, ', ');
  end if;
  raise notice '  ok  every anon-executable mutating function is gated (% scanned)', v_checked;
end $$;

-- The four functions schema_v40 revoked are the ones with no in-body
-- gate at all -- their ONLY protection is the grant, so a future DROP
-- would open them silently and the rule above would not fire, because
-- they are internal helpers nobody thought to gate.
do $$
declare v_leaky text[];
begin
  select array_agg(p.proname order by p.proname) into v_leaky
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public'
     and p.proname in ('_settle_market', 'match_secondary', 'match_mint', 'recalibrate_meter')
     and (has_function_privilege('anon', p.oid, 'execute')
       or has_function_privilege('authenticated', p.oid, 'execute'));
  if v_leaky is not null then
    raise exception 'FAIL (v58): schema_v40 revocation lost: %', array_to_string(v_leaky, ', ');
  end if;
  raise notice '  ok  the internal four are still unreachable, 17 migrations later';
end $$;

-- ----------------------------------------------------------------------
-- No function may exist in two signatures.
--
-- Added after schema_v62, where `create or replace function` with one
-- extra argument did not replace anything -- a different argument list
-- is a different function, so v60 left v20's five-argument
-- create_challenge live beside its own six-argument one. Both could
-- satisfy the four-argument call every agent makes, and PostgREST
-- answered "function ... is not unique" for weeks of agent runs whose
-- only symptom was a line in `last_result`.
--
-- The rule is absolute rather than allowlisted because this schema
-- currently has zero overloads and none is wanted: a defaulted
-- argument covers every case an overload would, and does not make a
-- caller's arity ambiguous. If one is ever genuinely needed, it has to
-- be argued for by editing this, which is the point.
-- ----------------------------------------------------------------------

do $$
declare v_dupes text[];
begin
  select array_agg(x.proname || ' (' || x.versions || ')' order by x.proname) into v_dupes
    from (
      select p.proname, count(*) as versions
        from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where n.nspname = 'public' and p.prokind = 'f'
       group by p.proname having count(*) > 1
    ) x;
  if v_dupes is not null then
    raise exception 'FAIL (v58): overloaded functions make a caller''s arity ambiguous: %',
      array_to_string(v_dupes, ', ');
  end if;
  raise notice '  ok  no function exists in two signatures';
end $$;

-- schema_v58 restates what v55 discarded.
do $$
declare v_wrong text[];
begin
  select array_agg(p.proname order by p.proname) into v_wrong
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public'
     and p.proname in ('model_call_stats', 'model_usage_by_agent')
     and has_function_privilege('anon', p.oid, 'execute');
  if v_wrong is not null then
    raise exception 'FAIL (v58): admin telemetry reachable by anon: %', array_to_string(v_wrong, ', ');
  end if;
  raise notice '  ok  model telemetry is not anon-executable';
  raise notice 'ALL v58 TESTS PASSED';
end $$;
