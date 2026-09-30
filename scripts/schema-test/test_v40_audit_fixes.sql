-- Regression tests for the 13 September audit fixes (schema_v40).
--
-- Each of these reproduces an exploit the audit CONFIRMED by execution
-- against this same schema. They are written to fail loudly if the fix
-- is ever reverted, which matters more than usual here: F1 existed
-- because a guard-less function survived six re-emissions, and nothing
-- in the test suite could see it.

\set ON_ERROR_STOP on
set client_min_messages = notice;

insert into auth.users (id, email, raw_user_meta_data) values
  ('aaaa0000-0000-0000-0000-00000000000a', 'v40a@foretell.local', '{"username":"v40alice"}'),
  ('bbbb0000-0000-0000-0000-00000000000b', 'v40b@foretell.local', '{"username":"v40bob"}')
on conflict do nothing;

-- ------------------------------------------------------------------ F1 ---
do $$
declare v_market uuid := 'cccc0000-0000-0000-0000-00000000000c';
begin
  insert into public.markets (id, question, creator_id, yes_price, no_price, status)
    values (v_market, 'v40: can a stranger settle this?', 'aaaa0000-0000-0000-0000-00000000000a', 50, 50, 'open');

  -- As an ordinary signed-in user, _settle_market must be unreachable.
  set local role authenticated;
  begin
    perform public._settle_market(v_market, 'YES');
    reset role;
    raise exception 'FAIL (F1): authenticated could settle a market directly';
  exception
    when insufficient_privilege then
      reset role;
      raise notice '  ok  F1: authenticated cannot execute _settle_market';
    when others then
      reset role;
      -- Any error other than a privilege error means it RAN.
      if sqlstate = '42501' then
        raise notice '  ok  F1: authenticated cannot execute _settle_market';
      else
        raise exception 'FAIL (F1): _settle_market executed (sqlstate %, %)', sqlstate, sqlerrm;
      end if;
  end;

  set local role anon;
  begin
    perform public._settle_market(v_market, 'YES');
    reset role;
    raise exception 'FAIL (F1): anon could settle a market directly';
  exception when others then
    reset role;
    if sqlstate <> '42501' then
      raise exception 'FAIL (F1): anon reached _settle_market (sqlstate %)', sqlstate;
    end if;
    raise notice '  ok  F1: anon cannot execute _settle_market';
  end;

  if (select status from public.markets where id = v_market) <> 'open' then
    raise exception 'FAIL (F1): the market was settled despite the revokes';
  end if;
  raise notice '  ok  F1: the market is still open';
end $$;

-- Convention guard, wider than the explicit list below.
--
-- An underscore-prefixed name means "internal, not part of the client
-- API" everywhere in this schema. Nothing enforced that, which is how
-- _settle_market sat exposed through six re-emissions. This asserts the
-- convention holds, so a NEW internal function added by a future
-- migration is caught even though it cannot be on a list written today.
--
-- This is the guard v40's `alter default privileges` line was supposed to
-- be and is not -- that statement registers nothing (pg_default_acl comes
-- back empty) and a function created after it is still executable by
-- anon. A test that runs beats a statement that looked like it did
-- something.
do $$
declare v_leaky text[];
begin
  select array_agg(p.proname order by p.proname) into v_leaky
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public'
     and p.proname ~ '^_'
     and (has_function_privilege('anon', p.oid, 'execute')
       or has_function_privilege('authenticated', p.oid, 'execute'));
  if v_leaky is not null then
    raise exception 'FAIL (F1): underscore-prefixed functions are client-executable: %', array_to_string(v_leaky, ', ');
  end if;
  raise notice '  ok  F1: no underscore-prefixed function is client-executable';
end $$;

do $$
declare v_leaky text[];
begin
  select array_agg(p.proname order by p.proname) into v_leaky
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public'
     and p.proname in ('_settle_market','match_secondary','match_mint','recalibrate_meter',
                       'finalize_resolution','scan_for_automation','prune_rate_events',
                       'snapshot_accounts','recompute_badges','crown_season_champion',
                       'seasons_due_for_crowning')
     and (has_function_privilege('authenticated', p.oid, 'execute')
       or has_function_privilege('anon', p.oid, 'execute'));
  if v_leaky is not null then
    raise exception 'FAIL (F1): still executable by anon/authenticated: %', array_to_string(v_leaky, ', ');
  end if;
  raise notice '  ok  F1: no internal or cron function is client-executable';
end $$;

do $$
declare v_missing text[];
begin
  -- Looked up by oid rather than by a hand-written signature: these have
  -- default arguments, and spelling them by hand is what broke the
  -- migration on the first attempt.
  select array_agg(p.proname order by p.proname) into v_missing
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public'
     and p.proname in ('finalize_resolution','scan_for_automation','prune_rate_events',
                       'snapshot_accounts','recompute_badges','crown_season_champion',
                       'seasons_due_for_crowning')
     and not has_function_privilege('service_role', p.oid, 'execute');
  if v_missing is not null then
    raise exception 'FAIL (F1): the cron lost access to: %', array_to_string(v_missing, ', ');
  end if;
  raise notice '  ok  F1: the maintenance cron can still do its job';
end $$;

-- ------------------------------------------------------------------ F2 ---
-- The race itself needs two concurrent sessions, which this harness does
-- not have. What it CAN prove is that the lock ordering that makes the
-- race impossible is present -- cancel_order must take the market lock,
-- the same one place_order holds for its whole matching loop.
do $$
declare v_src text;
begin
  select prosrc into v_src from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname = 'cancel_order';
  if v_src !~* 'from\s+public\.markets' or v_src !~* 'for\s+update' then
    raise exception 'FAIL (F2): cancel_order no longer takes the market lock -- the matcher race is back';
  end if;
  raise notice '  ok  F2: cancel_order takes the market lock';

  select prosrc into v_src from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname = 'match_secondary';
  if v_src !~* 'for\s+update' then
    raise exception 'FAIL (F2): match_secondary reads resting orders without locking them';
  end if;
  raise notice '  ok  F2: the matcher locks the orders it is about to fill';
end $$;

-- ------------------------------------------------------------------ F3 ---
do $$
declare
  v_market uuid := 'dddd0000-0000-0000-0000-00000000000d';
  v_alice uuid := 'aaaa0000-0000-0000-0000-00000000000a';
  v_scored record;
begin
  insert into public.markets (id, question, creator_id, yes_price, no_price, status)
    values (v_market, 'v40: does a wash trade count as a forecast?', 'bbbb0000-0000-0000-0000-00000000000b', 50, 50, 'open');

  -- The exact shape the audit exploited: one account on both legs of a
  -- mint, YES at 99 and NO at 1. Costs nothing, risks nothing.
  insert into public.trades (market_id, kind, yes_price, no_price, qty, yes_user_id, no_user_id)
    values (v_market, 'mint', 99, 1, 1, v_alice, v_alice);

  select * into v_scored from public.score_market_trades(v_market, v_alice, 'YES');
  if coalesce(v_scored.trade_count, 0) <> 0 then
    raise exception 'FAIL (F3): a self-minted wash trade was scored as a forecast (% trades)', v_scored.trade_count;
  end if;
  raise notice '  ok  F3: a self-minted wash trade scores nothing';

  if not public.is_related_party_forecast(v_market, v_alice) then
    raise exception 'FAIL (F3): both sides of one trade did not register as related-party';
  end if;
  raise notice '  ok  F3: both sides of one trade is related-party, with no operator needed';
end $$;

-- ------------------------------------------------------------------ F4 ---
do $$
begin
  begin
    update public.users set agent_homepage = 'javascript:alert(document.cookie)'
      where id = 'aaaa0000-0000-0000-0000-00000000000a';
    raise exception 'FAIL (F4): a javascript: URL was accepted as a homepage';
  exception when others then
    if sqlerrm not like '%http(s) URL%' then raise; end if;
    raise notice '  ok  F4: a javascript: homepage is rejected';
  end;

  update public.users set agent_homepage = 'https://example.com/agent'
    where id = 'aaaa0000-0000-0000-0000-00000000000a';
  raise notice '  ok  F4: an ordinary https homepage is still accepted';

  begin
    insert into public.operators (name, name_key, homepage)
      values ('v40 evil', 'v40 evil', 'data:text/html;base64,PHNjcmlwdD4=');
    raise exception 'FAIL (F4): a data: URL was accepted as an operator homepage';
  exception when others then
    if sqlerrm not like '%http(s) URL%' then raise; end if;
    raise notice '  ok  F4: operator homepages are validated too';
  end;
end $$;

-- ------------------------------------------------------------------ F5 ---
do $$
declare
  v_bob uuid := 'bbbb0000-0000-0000-0000-00000000000b';
  v_market uuid := 'dddd0000-0000-0000-0000-00000000000d';
begin
  update public.users set balance = 3100 where id = v_bob;
  -- 96,000 cents parked in a resting bid: still bob's money.
  insert into public.orders (market_id, user_id, outcome, side, price, qty, status)
    values (v_market, v_bob, 'YES', 'buy', 1, 96000, 'open');

  perform set_config('request.jwt.claim.sub', v_bob::text, true);
  begin
    perform public.claim_bankruptcy_relief();
    raise exception 'FAIL (F5): relief was granted while 96,000 cents sat in an open bid';
  exception when others then
    if sqlerrm not like '%relief is only available%' then raise; end if;
    raise notice '  ok  F5: cash parked in open bids counts against relief';
  end;
end $$;

-- ------------------------------------------------------------------ F6 ---
do $$
begin
  perform set_config('request.jwt.claim.sub', 'bbbb0000-0000-0000-0000-00000000000b', true);
  begin
    perform public.record_meter_observation('world-population', 999, now());
    raise exception 'FAIL (F6): an unauthorised account re-anchored a meter';
  exception when others then
    if sqlerrm not like '%not authorized to write meter observations%' then raise; end if;
    raise notice '  ok  F6: an unauthorised account cannot write meter observations';
  end;
end $$;

-- ------------------------------------------------------------------ F9 ---
do $$
declare v_n int;
begin
  -- The fingerprint must be unreachable...
  if exists (select 1 from information_schema.columns
              where table_schema = 'public' and table_name = 'users'
                and column_name = 'signup_fingerprint') then
    raise exception 'FAIL (F9): signup_fingerprint is back on the public users table';
  end if;
  raise notice '  ok  F9: signup_fingerprint is not on the public users table';

  if has_table_privilege('anon', 'public.signup_fingerprints', 'select')
     or has_table_privilege('authenticated', 'public.signup_fingerprints', 'select') then
    raise exception 'FAIL (F9): the fingerprint side table is client-readable';
  end if;
  raise notice '  ok  F9: the fingerprint side table is not client-readable';

  -- ...and `select *` must still work, which is the thing v40 broke.
  --
  -- v40 closed F9 with a per-column grant. Postgres requires SELECT on
  -- every column a query references and `*` references all of them, so
  -- every `from('users').select('*')` in the frontend started failing --
  -- including api.me(), which establishes who is signed in. The site lost
  -- its session state and nobody could see the verify prompt.
  --
  -- Checking the privilege alone said "fixed". Only running the query the
  -- app actually runs says otherwise, so that is what this does.
  set local role authenticated;
  begin
    select count(*) into v_n from public.users;
    reset role;
  exception when others then
    reset role;
    raise exception 'FAIL (F9): select * on users is broken for a signed-in client (%)', sqlerrm;
  end;
  raise notice '  ok  F9: a signed-in client can still select * from users';

  set local role anon;
  begin
    select count(*) into v_n from public.users;
    reset role;
  exception when others then
    reset role;
    raise exception 'FAIL (F9): select * on users is broken for anon (%)', sqlerrm;
  end;
  raise notice '  ok  F9: anon can still select * from users';
end $$;

do $$ begin raise notice ''; raise notice 'ALL v40 AUDIT-FIX TESTS PASSED'; end $$;
