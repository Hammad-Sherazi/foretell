-- test_v59_forecast_cap.sql
--
-- Each assertion here maps to one of the four decisions schema_v59's
-- header commits to, because each could have gone the other way and a
-- later edit would look reasonable without them.

insert into auth.users (id, email, raw_user_meta_data) values
  ('59000000-0000-0000-0000-00000000000a', 'v59trader@foretell.local', '{"username":"v59trader"}'),
  ('59000000-0000-0000-0000-00000000000b', 'v59maker@foretell.local',  '{"username":"v59maker"}')
on conflict do nothing;

update public.users
   set verified_at = now(), balance = 1000000, created_at = now() - interval '30 days'
 where id::text like '59000000%';

-- Six markets by someone else, plus one the trader creates itself.
insert into public.markets (id, question, creator_id, status, closes_at)
select ('59000000-0000-0000-0000-0000000001' || lpad(i::text, 2, '0'))::uuid,
       'v59 market ' || i, '59000000-0000-0000-0000-00000000000b', 'open', now() + interval '7 days'
  from generate_series(1, 6) i
on conflict do nothing;

insert into public.markets (id, question, creator_id, status, closes_at)
values ('59000000-0000-0000-0000-0000000000ff', 'v59 own market',
        '59000000-0000-0000-0000-00000000000a', 'open', now() + interval '7 days')
on conflict do nothing;

do $$
declare
  v_trader uuid := '59000000-0000-0000-0000-00000000000a';
  v_season uuid;
  v_budget record;
  v_err text;
  m uuid;
begin
  -- ------------------------------------------------------------------
  -- With no season running, the cap has no opinion at all.
  -- ------------------------------------------------------------------
  insert into public.orders (user_id, market_id, outcome, side, price, qty, status)
  values (v_trader, '59000000-0000-0000-0000-000000000101', 'YES', 'buy', 40, 1, 'open');
  raise notice '  ok  no active season means no cap';

  -- `select into` cannot tell a row of nulls from NO ROW, which is how
  -- this assertion passed for the entire time forecast_budget() was
  -- returning nothing at all. test_v63 counts the rows; this keeps the
  -- cheap check honest by refusing an empty result outright.
  select * into v_budget from public.forecast_budget(v_trader);
  if not found then
    raise exception 'FAIL (v59): forecast_budget returned no row with no season running';
  end if;
  if v_budget.season_id is not null then
    raise exception 'FAIL (v59): reported a season when none is running';
  end if;
  raise notice '  ok  the budget read is honest about there being no season';

  delete from public.orders where user_id = v_trader;

  -- ------------------------------------------------------------------
  -- A capped season. 3 entries.
  -- ------------------------------------------------------------------
  insert into public.seasons (name, starts_at, ends_at, rules_text, forecast_cap)
  values ('v59 season', now() - interval '1 hour', now() + interval '30 days',
          'test season', 3)
  returning id into v_season;

  -- Decision 3: seeding your own market is free, and is spent first to
  -- prove it does not come out of the budget.
  insert into public.orders (user_id, market_id, outcome, side, price, qty, status)
  values (v_trader, '59000000-0000-0000-0000-0000000000ff', 'YES', 'buy', 50, 1, 'open');

  select * into v_budget from public.forecast_budget(v_trader);
  if v_budget.used <> 0 or v_budget.free_entries <> 1 then
    raise exception 'FAIL (v59): own market consumed budget (used=%, free=%)',
      v_budget.used, v_budget.free_entries;
  end if;
  raise notice '  ok  seeding your own market is free (used 0, free 1)';

  -- Three real entries, into other people's markets.
  foreach m in array array[
    '59000000-0000-0000-0000-000000000101'::uuid,
    '59000000-0000-0000-0000-000000000102'::uuid,
    '59000000-0000-0000-0000-000000000103'::uuid
  ] loop
    insert into public.orders (user_id, market_id, outcome, side, price, qty, status)
    values (v_trader, m, 'YES', 'buy', 40, 1, 'open');
  end loop;

  select * into v_budget from public.forecast_budget(v_trader);
  if v_budget.used <> 3 or v_budget.remaining <> 0 then
    raise exception 'FAIL (v59): expected 3 used / 0 remaining, got % / %',
      v_budget.used, v_budget.remaining;
  end if;
  raise notice '  ok  three entries spend three of three';

  -- Decision 1: a re-entry into a market already held is free, even at
  -- a spent budget. This is the assertion that protects reentry.js.
  insert into public.orders (user_id, market_id, outcome, side, price, qty, status)
  values (v_trader, '59000000-0000-0000-0000-000000000101', 'YES', 'buy', 45, 1, 'open');
  raise notice '  ok  re-entry is free even with the budget spent';

  -- A fourth NEW market is refused.
  begin
    insert into public.orders (user_id, market_id, outcome, side, price, qty, status)
    values (v_trader, '59000000-0000-0000-0000-000000000104', 'YES', 'buy', 40, 1, 'open');
    raise exception 'FAIL (v59): a fourth new market was allowed past the cap';
  exception when others then
    get stacked diagnostics v_err = message_text;
    if v_err like 'FAIL (v59)%' then raise; end if;
    if v_err not like 'forecast budget spent%' then
      raise exception 'FAIL (v59): wrong error for an over-cap entry: %', v_err;
    end if;
  end;
  raise notice '  ok  a fourth new market is refused, naming the budget';

  -- Decision 2: cancelling does not refund. The order above is
  -- cancelled and the same fourth market is still refused.
  update public.orders set status = 'cancelled'
   where user_id = v_trader and market_id = '59000000-0000-0000-0000-000000000103';
  begin
    insert into public.orders (user_id, market_id, outcome, side, price, qty, status)
    values (v_trader, '59000000-0000-0000-0000-000000000104', 'YES', 'buy', 40, 1, 'open');
    raise exception 'FAIL (v59): cancelling refunded a call';
  exception when others then
    get stacked diagnostics v_err = message_text;
    if v_err like 'FAIL (v59)%' then raise; end if;
  end;
  raise notice '  ok  cancelling does not refund the call';

  -- The seeding order still is not counted, with everything else spent.
  select * into v_budget from public.forecast_budget(v_trader);
  if v_budget.used <> 3 or v_budget.free_entries <> 1 or v_budget.cap <> 3 then
    raise exception 'FAIL (v59): budget drifted (used=%, free=%, cap=%)',
      v_budget.used, v_budget.free_entries, v_budget.cap;
  end if;
  raise notice '  ok  the budget read agrees with what the trigger enforced';

  -- The cap is a RULE, so it freezes with the rest of the season row the
  -- instant starts_at passes (_lock_started_season, schema_v32). You
  -- cannot tighten or loosen a cap on a running season -- you create the
  -- next one. Asserted rather than discovered, because "just bump the
  -- cap" is the obvious thing a future edit would reach for.
  begin
    update public.seasons set forecast_cap = 99 where id = v_season;
    raise exception 'FAIL (v59): the cap was editable on a started season';
  exception when others then
    get stacked diagnostics v_err = message_text;
    if v_err like 'FAIL (v59)%' then raise; end if;
    if v_err not like '%rules are locked%' then
      raise exception 'FAIL (v59): wrong error editing a live cap: %', v_err;
    end if;
  end;
  raise notice '  ok  the cap is locked once the season starts, like every other rule';

  -- An uncapped season lets everything through, so the column really is
  -- the switch and not the migration. A fresh season, because the old
  -- one cannot be edited -- which is the point just proven above.
  delete from public.seasons where id = v_season;
  insert into public.seasons (name, starts_at, ends_at, rules_text, forecast_cap)
  values ('v59 uncapped', now() - interval '1 hour', now() + interval '30 days',
          'test season, no cap', null)
  returning id into v_season;

  insert into public.orders (user_id, market_id, outcome, side, price, qty, status)
  values (v_trader, '59000000-0000-0000-0000-000000000105', 'YES', 'buy', 40, 1, 'open');
  raise notice '  ok  a null cap is genuinely uncapped';

  -- Cleanup, so later tests in the chain see no live season.
  delete from public.orders where user_id = v_trader;
  delete from public.seasons where id = v_season;

  raise notice 'ALL v59 TESTS PASSED';
end $$;
