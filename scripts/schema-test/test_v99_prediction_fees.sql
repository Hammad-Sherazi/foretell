-- schema_v99: a cut of stating a prediction.
--
-- The assertion that matters most is NOT that a fee is collected -- it
-- is that a prediction from a zero-balance account still lands.
-- schema_v19 gave 'prediction' a real tier-0 allowance specifically so
-- someone can build a track record "before they have a funded, verified
-- account -- including zero-balance", and a fee that refused one would
-- delete the whole point of that migration. So the fee is assessed,
-- collects nothing, and never blocks. The gap between assessed and
-- collected is the honest revenue figure: what the model would yield
-- against what the balance design permits.
--
-- A listing fee was part of this migration and was taken out after it
-- broke three settled fixtures in three successive harness runs. The
-- migration header records what happened and what the two proper ways
-- to do it are. What remains here asserts that no such fee exists, so
-- adding one back fails in this file rather than in test_v65 with a
-- message about decay.

\set ON_ERROR_STOP on

-- ---------------------------------------------------------------------
-- Fixtures, and the fees that are charged on insert.
-- ---------------------------------------------------------------------
do $$
declare
  v_c uuid; v_p uuid; v_broke uuid; v_bot uuid;
  v_m uuid;
  v_bal_before bigint; v_bal_after bigint;
  v_assessed bigint; v_collected bigint; v_n int;
begin
  v_c     := '99000000-0000-0000-0000-00000000000c'::uuid;  -- creates a market
  v_p     := '99000000-0000-0000-0000-00000000000f'::uuid;  -- predicts, funded
  v_broke := '99000000-0000-0000-0000-00000000000e'::uuid;  -- predicts, empty
  v_bot   := '99000000-0000-0000-0000-00000000000b'::uuid;  -- signals, a bot

  insert into auth.users (id, email, raw_user_meta_data) values
    (v_c,     'v99c@foretell.local', '{"username":"v99c"}'),
    (v_p,     'v99p@foretell.local', '{"username":"v99p"}'),
    (v_broke, 'v99e@foretell.local', '{"username":"v99e"}'),
    (v_bot,   'v99b@foretell.local', '{"username":"v99b"}');

  update public.users set balance = 0 where id = v_broke;
  update public.users set is_bot = true, balance = 0 where id = v_bot;

  insert into public.markets
    (id, creator_id, question, description, status, closes_at)
  values
    (gen_random_uuid(), v_c, 'v99 fixture market', 'fixture', 'open', now() + interval '2 hours')
  returning id into v_m;

  -- Creating a market costs nothing, and resolving one costs nothing.
  -- A listing fee was in this migration and was removed: it broke three
  -- settled fixtures because nineteen test files create a market and
  -- then read a balance. Asserted here so a future attempt to add one
  -- back fails in this file, next to the reason, rather than nineteen
  -- files away with a message about decay or raided collateral.
  select count(*) into v_n from public.platform_fees where market_id = v_m;
  if v_n <> 0 then
    raise exception 'creating a market charged a fee -- see the schema_v99 header before adding one';
  end if;
  raise notice '  ok  creating a market charges nothing (no listing fee: see the header)';

  -- -----------------------------------------------------------------
  -- A funded account pays for a prediction.
  -- -----------------------------------------------------------------
  select balance into v_bal_before from public.users where id = v_p;
  insert into public.spectator_predictions (market_id, user_id, outcome, confidence)
  values (v_m, v_p, 'YES', 70);
  select balance into v_bal_after from public.users where id = v_p;
  if v_bal_before - v_bal_after <> public.prediction_fee_cents() then
    raise exception 'a prediction moved the balance by %c, expected %c',
      v_bal_before - v_bal_after, public.prediction_fee_cents();
  end if;
  raise notice '  ok  stating a prediction charges prediction_fee_cents() (%c)',
    public.prediction_fee_cents();

  -- -----------------------------------------------------------------
  -- THE ONE THAT MATTERS. An empty balance still gets to predict.
  -- -----------------------------------------------------------------
  insert into public.spectator_predictions (market_id, user_id, outcome, confidence)
  values (v_m, v_broke, 'NO', 60);

  select count(*) into v_n from public.spectator_predictions
    where market_id = v_m and user_id = v_broke;
  if v_n <> 1 then
    raise exception 'a zero-balance account could not state a prediction -- schema_v19''s tier-0 allowance is broken';
  end if;
  raise notice '  ok  a zero-balance account still predicts: the fee never blocks (v19)';

  select assessed_cents, collected_cents into v_assessed, v_collected
    from public.platform_fees where user_id = v_broke and basis = 'prediction';
  if v_assessed <> public.prediction_fee_cents() or v_collected <> 0 then
    raise exception 'an empty balance should be assessed %c and collect 0, got assessed % collected %',
      public.prediction_fee_cents(), v_assessed, v_collected;
  end if;
  raise notice '  ok  the shortfall is recorded, not forced: assessed %c, collected 0c', v_assessed;

  if (select balance from public.users where id = v_broke) < 0 then
    raise exception 'a balance was driven negative by a fee';
  end if;
  raise notice '  ok  no balance is ever driven negative';

  -- -----------------------------------------------------------------
  -- A bot signal is assessed and collects nothing, by construction.
  -- -----------------------------------------------------------------
  insert into public.bot_signals (market_id, bot_id, outcome, confidence)
  values (v_m, v_bot, 'YES', 55);
  select assessed_cents, collected_cents into v_assessed, v_collected
    from public.platform_fees where user_id = v_bot and basis = 'prediction';
  if v_assessed is null then
    raise exception 'a bot signal was not assessed at all -- the model''s yield is understated';
  end if;
  if v_collected <> 0 then
    raise exception 'a bot with no balance collected %c', v_collected;
  end if;
  raise notice '  ok  a bot signal is assessed (%c) and collects nothing, which is the point', v_assessed;
end $$;

-- ---------------------------------------------------------------------
-- The basis constraint and the code agree, in both directions.
-- ---------------------------------------------------------------------
-- A basis the code emits that the CHECK refuses would abort the
-- settlement or the prediction itself, not just the fee -- the shape
-- that cost v49 a whole run's telemetry when one unlisted reject_reason
-- failed an entire batch. Read from the catalog rather than restated
-- here, so this cannot pass while carrying its own stale copy.
do $$
declare
  v_def text;
  v_missing text;
begin
  select pg_get_constraintdef(oid) into v_def
    from pg_constraint where conname = 'platform_fees_basis_check';
  if v_def is null then
    raise exception 'could not read platform_fees_basis_check -- this check is testing nothing';
  end if;

  select string_agg(b, ', ') into v_missing
    from unnest(array['buy', 'sell', 'payout', 'prediction']) as b
   where v_def not like '%''' || b || '''%';
  if v_missing is not null then
    raise exception 'the code emits basis % which the constraint refuses', v_missing;
  end if;
  raise notice '  ok  every basis the code emits is accepted by the constraint (read from the catalog)';

  begin
    insert into public.platform_fees
      (user_id, market_id, trade_id, basis, gross_cents, rate_bps, assessed_cents, collected_cents)
    values
      ('99000000-0000-0000-0000-00000000000c'::uuid, null, null, 'not_a_basis', 1, 0, 1, 0);
    raise exception 'platform_fees accepted an unlisted basis -- the constraint is gone';
  exception when check_violation then
    null;
  end;
  raise notice '  ok  platform_fees still refuses a basis nothing emits';
end $$;

-- ---------------------------------------------------------------------
-- The flat collector is not reachable from a session.
-- ---------------------------------------------------------------------
-- v58's rule: a function anon can execute must either be gated or not
-- mutate. This one moves money and has no in-body gate, so its only
-- protection is the grant -- the same reason v40 revoked
-- _settle_market, match_secondary and match_mint.
do $$
begin
  if has_function_privilege('anon', 'public._collect_flat_fee(uuid, uuid, text, bigint)', 'execute')
     or has_function_privilege('authenticated', 'public._collect_flat_fee(uuid, uuid, text, bigint)', 'execute') then
    raise exception '_collect_flat_fee is callable from a session -- anyone could charge anyone';
  end if;
  raise notice '  ok  _collect_flat_fee is reachable by neither anon nor authenticated';
end $$;

-- ---------------------------------------------------------------------
-- Cleanup.
-- ---------------------------------------------------------------------
do $$
declare
  v_ids uuid[] := array[
    '99000000-0000-0000-0000-00000000000c',
    '99000000-0000-0000-0000-00000000000f',
    '99000000-0000-0000-0000-00000000000e',
    '99000000-0000-0000-0000-00000000000b'
  ]::uuid[];
begin
  delete from public.platform_fees where user_id = any(v_ids);
  delete from public.spectator_predictions where user_id = any(v_ids);
  delete from public.bot_signals where bot_id = any(v_ids);
  delete from public.markets where creator_id = any(v_ids);
  delete from auth.users where id = any(v_ids);
end $$;
