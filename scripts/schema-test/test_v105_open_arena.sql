-- schema_v105: idempotent writes and a market that can be frozen.
--
-- Opens on the production case an idempotency key exists for: a retry
-- after a lost response must return the SAME order, not a second one.
do $$
declare
  v_u1 uuid := gen_random_uuid();
  v_u2 uuid := gen_random_uuid();
  v_m uuid;
  v_o1 public.orders%rowtype;
  v_o2 public.orders%rowtype;
  v_n int;
  v_until timestamptz;
  v_locked boolean;
  v_left int;
  v_msg text;
begin
  insert into auth.users (id, email) values
    (v_u1, 'v105a@test.local'), (v_u2, 'v105b@test.local');
  update public.users set balance = 100000, verified_at = now() where id in (v_u1, v_u2);

  insert into public.markets (id, creator_id, question, status, closes_at, yes_price, no_price)
  values (gen_random_uuid(), v_u1, 'v105: will this settle?', 'open', now() + interval '1 day', 50, 50)
  returning id into v_m;

  -- === 1. the retry ===================================================
  perform set_config('request.jwt.claim.sub', v_u1::text, true);
  set local role authenticated;

  v_o1 := public.place_order_idempotent(v_m, 'YES', 'buy', 40, 5, 'retry-key-0001');
  v_o2 := public.place_order_idempotent(v_m, 'YES', 'buy', 40, 5, 'retry-key-0001');

  if v_o1.id <> v_o2.id then
    raise exception 'a retry created a SECOND order (% then %) -- this is the exact bug an '
      'idempotency key exists to prevent', v_o1.id, v_o2.id;
  end if;
  select count(*) into v_n from public.orders where user_id = v_u1 and market_id = v_m;
  if v_n <> 1 then
    raise exception 'the retry left % orders on the book, expected 1', v_n;
  end if;
  raise notice '  ok  a retry with the same key returns the same order, and places only one';

  -- The same key, different arguments, still returns the first order.
  -- That is correct and worth pinning: the key identifies the ATTEMPT,
  -- not the payload, so a client that retried with a drifted price must
  -- not get a second order either.
  v_o2 := public.place_order_idempotent(v_m, 'NO', 'buy', 90, 99, 'retry-key-0001');
  if v_o2.id <> v_o1.id then
    raise exception 'the same key with different arguments produced a new order';
  end if;
  raise notice '  ok  the key identifies the attempt, not the payload';

  -- A second order is still perfectly legal under a NEW key. The
  -- mechanism must not make placing two orders on purpose impossible.
  v_o2 := public.place_order_idempotent(v_m, 'YES', 'buy', 41, 5, 'retry-key-0002');
  if v_o2.id = v_o1.id then
    raise exception 'a fresh key returned the earlier order -- deliberate repeats are blocked';
  end if;
  raise notice '  ok  a fresh key still places a genuinely new order';

  -- === 2. keys are scoped per account =================================
  -- A global key space would let one account block a key another was
  -- about to use, which is a denial of service with no error message.
  perform set_config('request.jwt.claim.sub', v_u2::text, true);
  v_o2 := public.place_order_idempotent(v_m, 'NO', 'buy', 45, 5, 'retry-key-0001');
  if v_o2.id = v_o1.id then
    raise exception 'another account''s key collided -- the key space is not per-account';
  end if;
  raise notice '  ok  one account''s key cannot collide with another''s';

  -- === 3. a key too short to be unique is refused =====================
  begin
    perform public.place_order_idempotent(v_m, 'YES', 'buy', 40, 1, '1');
    raise exception 'a one-character key was accepted -- every write would collide with its own';
  exception when others then
    get stacked diagnostics v_msg = message_text;
    if v_msg like '%was accepted%' then raise; end if;
    if v_msg not like '%at least 8 characters%' then
      raise exception 'a short key was refused for the wrong reason: %', v_msg;
    end if;
  end;
  raise notice '  ok  a key too short to be unique is refused, with the reason';

  -- === 4. a failed order marks its key, not hangs it ==================
  -- in_flight forever would leave a client unable to tell "it worked" from
  -- "it never ran", which is the ambiguity the whole mechanism removes.
  perform set_config('request.jwt.claim.sub', v_u1::text, true);
  begin
    perform public.place_order_idempotent(v_m, 'YES', 'buy', 400, 5, 'bad-order-key-01');
    raise exception 'an illegal price was accepted';
  exception when others then
    get stacked diagnostics v_msg = message_text;
    if v_msg like '%was accepted%' then raise; end if;
  end;
  select status into v_msg from public.idempotency_keys
   where user_id = v_u1 and key = 'bad-order-key-01';
  if v_msg <> 'failed' then
    raise exception 'a failed order left its key %, so a retry can never tell what happened',
      coalesce(v_msg, 'MISSING');
  end if;
  raise notice '  ok  a failed order marks its key failed rather than leaving it in flight';

  -- === 5. the freeze ==================================================
  reset role;
  v_until := public.lock_market(v_m, 60, 'wicket');
  if v_until is null then
    raise exception 'locking an open market returned nothing';
  end if;

  perform set_config('request.jwt.claim.sub', v_u1::text, true);
  set local role authenticated;
  begin
    perform public.place_order(v_m, 'YES', 'buy', 42, 5);
    raise exception 'an order was accepted on a FROZEN market -- this is the latency '
      'arbitrage the lock exists to stop';
  exception when others then
    get stacked diagnostics v_msg = message_text;
    if v_msg like '%FROZEN market%' then raise; end if;
    if v_msg not like '%frozen until%' then
      raise exception 'the order was refused for the wrong reason: %', v_msg;
    end if;
  end;
  raise notice '  ok  a frozen market refuses orders, and says when they reopen';

  -- The state is readable WITHOUT having an order rejected first.
  -- Otherwise a client learns about a lock only by hitting it, which
  -- teaches it to retry into the same wall.
  select locked, seconds_left into v_locked, v_left
    from public.market_lock_state(v_m);
  if not v_locked or v_left <= 0 or v_left > 60 then
    raise exception 'market_lock_state reported locked=%, seconds_left=%', v_locked, v_left;
  end if;
  raise notice '  ok  a lock is readable before an order is attempted';

  -- === 6. a lock extends, never shortens ==============================
  -- Two events landing together must not let the second one's shorter
  -- window release the first one's freeze.
  reset role;
  perform public.lock_market(v_m, 5, 'second event');
  select locked_until into v_until from public.markets where id = v_m;
  if v_until < now() + interval '30 seconds' then
    raise exception 'a 5-second lock shortened a 60-second one -- concurrent events can '
      'release each other''s freeze';
  end if;
  raise notice '  ok  a second lock extends rather than shortens';

  -- === 7. the bounds ==================================================
  begin
    perform public.lock_market(v_m, 100000, 'forever');
    raise exception 'an unbounded lock was accepted -- a typo would halt trading with no '
      'way back';
  exception when others then
    get stacked diagnostics v_msg = message_text;
    if v_msg like '%was accepted%' then raise; end if;
    if v_msg not like '%1 to 900 seconds%' then raise; end if;
  end;
  begin
    perform public.lock_market(v_m, 0, 'no-op');
    raise exception 'a zero-second lock was accepted -- a control that does nothing';
  exception when others then
    get stacked diagnostics v_msg = message_text;
    if v_msg like '%was accepted%' then raise; end if;
  end;
  raise notice '  ok  a lock is bounded at both ends';

  -- === 8. an unlocked market is allowed, not unknown ==================
  -- MEASURED, NOT ASSUMED: removing the `is not null` from the trigger
  -- does NOT make this fail, because now() < null is null rather than
  -- true and SQL's three-valued logic already drops the row. So the
  -- explicit guard is belt and braces here, kept because stalled_markets
  -- and v96's jsonb_typeof both show how easily a later edit turns that
  -- accident into a bug -- `coalesce(locked_until, created_at)` reads
  -- like a robustness improvement and would freeze every market forever.
  update public.markets set locked_until = null, locked_reason = null where id = v_m;
  perform set_config('request.jwt.claim.sub', v_u1::text, true);
  set local role authenticated;
  perform public.place_order(v_m, 'YES', 'buy', 43, 1);
  raise notice '  ok  a market with no lock trades normally';

  select locked, seconds_left into v_locked, v_left from public.market_lock_state(v_m);
  if v_locked or v_left <> 0 then
    raise exception 'an unlocked market reads locked=%, seconds_left=%', v_locked, v_left;
  end if;
  raise notice '  ok  no lock reads as unlocked, not as unknown';

  -- === 9. who can freeze trading =====================================
  if has_function_privilege('authenticated', 'public.lock_market(uuid, int, text)', 'execute')
     or has_function_privilege('anon', 'public.lock_market(uuid, int, text)', 'execute') then
    raise exception 'a session can freeze trading -- lock_market must be service_role only';
  end if;
  if has_function_privilege('anon', 'public.prune_idempotency_keys(int)', 'execute') then
    raise exception 'anon can prune idempotency keys';
  end if;
  raise notice '  ok  only service_role can freeze a market or prune keys';

  -- === 10. the race is arbitrated by the constraint, not by a check ====
  --
  -- schema_v47 is the precedent and the reason this is structural: a
  -- check-then-insert with nothing holding the gap is reachable by a
  -- double-click, and that one really did surface a raw unique-violation
  -- in production. The race exists only BETWEEN two sessions, so a
  -- single-session test cannot tell the two orderings apart -- v47
  -- needed a shell test with one session holding an uncommitted row.
  -- Asserted on the source instead, which is honest about what it checks.
  select pg_get_functiondef(p.oid) into v_msg
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname = 'place_order_idempotent';
  if position('insert into public.idempotency_keys' in v_msg) = 0
     or position('unique_violation' in v_msg) = 0 then
    raise exception 'the key is not inserted and the violation not caught -- the race is '
      'arbitrated by a check, which schema_v47 showed is reachable';
  end if;
  if position('insert into public.idempotency_keys' in v_msg)
     > position('select * into v_existing' in v_msg)
     and position('select * into v_existing' in v_msg) > 0 then
    raise exception 'the key is READ before it is inserted -- two concurrent calls can both '
      'believe they are first';
  end if;
  raise notice '  ok  the unique constraint arbitrates the race, not a check-then-insert';

  -- === 11. retry keys are private ====================================
  if has_table_privilege('anon', 'public.idempotency_keys', 'select') then
    raise exception 'anon can read retry keys -- schema_v13''s default grant was not revoked';
  end if;
  raise notice '  ok  retry keys are not readable by anon';

  reset role;
  delete from public.orders where market_id = v_m;
  delete from public.idempotency_keys where user_id in (v_u1, v_u2);
  -- rate_events has no cascade from auth.users, and place_order writes one
  -- per call. FK-safe order, the same correction test_v61 needed when
  -- challenge_ledger refused to let its challenges be deleted.
  delete from public.rate_events where user_id in (v_u1, v_u2);
  delete from public.positions where user_id in (v_u1, v_u2);
  delete from public.markets where id = v_m;
  delete from auth.users where id in (v_u1, v_u2);
end $$;
