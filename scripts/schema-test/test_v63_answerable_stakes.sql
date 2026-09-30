-- test_v63_answerable_stakes.sql
--
-- Both of these were found by RUNNING the thing against the live
-- project, not by reading it, so both open with the production case.

insert into auth.users (id, email, raw_user_meta_data) values
  ('63000000-0000-0000-0000-00000000000a', 'v63a@foretell.local', '{"username":"v63a"}'),
  ('63000000-0000-0000-0000-00000000000b', 'v63b@foretell.local', '{"username":"v63b"}')
on conflict do nothing;

update public.users
   set verified_at = now(), challenge_points = 100, balance = 1000000,
       created_at = now() - interval '30 days'
 where id::text like '63000000%';

-- m1 closed already; m2 closes soon but really is open; m3 is past
-- trading entirely; m4 never carried a close at all.
insert into public.markets (id, question, creator_id, status, closes_at) values
  ('63000000-0000-0000-0000-0000000000f1', 'v63 closed market',
   '63000000-0000-0000-0000-00000000000b', 'open', now() - interval '1 hour'),
  ('63000000-0000-0000-0000-0000000000f2', 'v63 closing soon',
   '63000000-0000-0000-0000-00000000000b', 'open', now() + interval '10 minutes'),
  ('63000000-0000-0000-0000-0000000000f3', 'v63 pending resolution',
   '63000000-0000-0000-0000-00000000000b', 'pending_resolution', now() + interval '7 days'),
  ('63000000-0000-0000-0000-0000000000f4', 'v63 no close',
   '63000000-0000-0000-0000-00000000000b', 'open', null)
on conflict do nothing;

do $$
declare
  v_a uuid := '63000000-0000-0000-0000-00000000000a';
  v_b uuid := '63000000-0000-0000-0000-00000000000b';
  v_ch public.challenges%rowtype;
  v_points int;
  v_rows int;
  v_budget record;
  v_season uuid;
  v_err text;
begin
  perform set_config('request.jwt.claim.sub', v_a::text, true);

  -- ------------------------------------------------------------------
  -- THE PRODUCTION CASE. A staked challenge on a market whose closes_at
  -- has passed used to succeed, escrow the stake, and then be refused by
  -- accept_challenge() on the very first call:
  --   "this challenge expired at 2026-09-19 21:33:53.439+00"
  -- ------------------------------------------------------------------
  begin
    v_ch := public.create_challenge(
      '63000000-0000-0000-0000-0000000000f1', v_b, 'YES', null, null, 20);
    raise exception 'FAIL (v63): a staked challenge was created on a closed market, expiring at %',
      v_ch.expires_at;
  exception when others then
    get stacked diagnostics v_err = message_text;
    if v_err like 'FAIL (v63)%' then raise; end if;
    if v_err not like '%expire before it could be answered%' then
      raise exception 'FAIL (v63): wrong error staking on a closed market: %', v_err;
    end if;
  end;
  raise notice '  ok  a stake with no answer window is refused';

  -- And refused BEFORE any points move, which is the half that made the
  -- old behaviour cost something rather than merely fail.
  select challenge_points into v_points from public.users where id = v_a;
  if v_points <> 100 then
    raise exception 'FAIL (v63): the refused stake still moved points (%)', v_points;
  end if;
  select count(*) into v_rows from public.challenges where challenger_id = v_a;
  if v_rows <> 0 then
    raise exception 'FAIL (v63): the refused stake still left a challenge row';
  end if;
  raise notice '  ok  nothing was escrowed and no row was written';

  -- The unstaked call on the SAME market is untouched. It costs nothing
  -- and stands on its own whether or not the other side answers, which
  -- is exactly what v20 built and v62 restored.
  v_ch := public.create_challenge(
    '63000000-0000-0000-0000-0000000000f1', v_b, 'YES', null);
  if v_ch.status <> 'accepted' then
    raise exception 'FAIL (v63): an unstaked challenge on a closed market became "%"', v_ch.status;
  end if;
  raise notice '  ok  an unstaked challenge on the same market is still a public call';

  -- A market past trading altogether fails the same way, because
  -- accept_challenge() requires status 'open'.
  begin
    v_ch := public.create_challenge(
      '63000000-0000-0000-0000-0000000000f3', v_b, 'YES', null, null, 20);
    raise exception 'FAIL (v63): a staked challenge was created on a pending_resolution market';
  exception when others then
    get stacked diagnostics v_err = message_text;
    if v_err like 'FAIL (v63)%' then raise; end if;
    if v_err not like '%nobody could accept a staked challenge%' then
      raise exception 'FAIL (v63): wrong error staking on a pending market: %', v_err;
    end if;
  end;
  raise notice '  ok  a stake on a market past trading is refused too';

  -- DELIBERATELY NOT a minimum window. Ten minutes is thin and thin is
  -- real -- the challenged account genuinely can accept, and an
  -- unanswered stake coming back through expiry is the designed path.
  -- Asserted so nobody "tidies" this into an arbitrary minimum.
  v_ch := public.create_challenge(
    '63000000-0000-0000-0000-0000000000f2', v_b, 'YES', null, null, 20);
  if v_ch.status <> 'proposed' or v_ch.expires_at is null then
    raise exception 'FAIL (v63): a short but real window was refused';
  end if;
  if v_ch.expires_at > now() + interval '11 minutes' then
    raise exception 'FAIL (v63): the expiry ran past the market close (%)', v_ch.expires_at;
  end if;
  perform set_config('request.jwt.claim.sub', v_b::text, true);
  v_ch := public.accept_challenge(v_ch.id);
  if v_ch.status <> 'accepted' then
    raise exception 'FAIL (v63): a short-window challenge could not actually be accepted';
  end if;
  raise notice '  ok  a short window is still a window, and can be answered';

  -- No close at all means the full 48 hours, unclamped.
  perform set_config('request.jwt.claim.sub', v_a::text, true);
  v_ch := public.create_challenge(
    '63000000-0000-0000-0000-0000000000f4', v_b, 'YES', null, null, 10);
  if v_ch.expires_at < now() + interval '47 hours' then
    raise exception 'FAIL (v63): a market with no close clamped the window to % anyway', v_ch.expires_at;
  end if;
  raise notice '  ok  a market with no close gets the full 48h window';

  -- ------------------------------------------------------------------
  -- forecast_budget() returned ZERO ROWS with no season running, which
  -- is the opposite of what schema_v59's own header promises and is why
  -- the wallet panel has rendered nothing on every load since it
  -- shipped. Note this cannot be written as `select * into v_budget` --
  -- that is exactly how test_v59 asked the question, and a row of nulls
  -- and no row at all are indistinguishable through it. Count instead.
  -- ------------------------------------------------------------------
  select count(*) into v_rows from public.forecast_budget(v_a);
  if v_rows <> 1 then
    raise exception 'FAIL (v63): forecast_budget returned % rows with no season running', v_rows;
  end if;
  select * into v_budget from public.forecast_budget(v_a);
  if v_budget.season_id is not null or v_budget.cap is not null then
    raise exception 'FAIL (v63): invented a season where none runs (% / %)',
      v_budget.season_id, v_budget.cap;
  end if;
  if v_budget.used <> 0 or v_budget.free_entries <> 0 then
    raise exception 'FAIL (v63): counted entries against a season that does not exist';
  end if;
  raise notice '  ok  with no season it returns one honest row, so the panel can say "uncapped"';

  -- The rewrite moved the season out of the entered-markets FROM list
  -- and into a join, so the counting itself needs re-proving.
  insert into public.seasons (name, starts_at, ends_at, rules_text, forecast_cap)
  values ('v63 season', now() - interval '1 hour', now() + interval '30 days',
          'test season', 5)
  returning id into v_season;

  insert into public.orders (user_id, market_id, outcome, side, price, qty, status) values
    (v_a, '63000000-0000-0000-0000-0000000000f2', 'YES', 'buy', 40, 1, 'open'),
    (v_a, '63000000-0000-0000-0000-0000000000f4', 'YES', 'buy', 40, 1, 'open');

  select * into v_budget from public.forecast_budget(v_a);
  if v_budget.season_id <> v_season or v_budget.cap <> 5 then
    raise exception 'FAIL (v63): the running season is not reported (% / %)',
      v_budget.season_id, v_budget.cap;
  end if;
  if v_budget.used <> 2 or v_budget.remaining <> 3 then
    raise exception 'FAIL (v63): the rewrite broke the count (used=%, remaining=%)',
      v_budget.used, v_budget.remaining;
  end if;
  raise notice '  ok  with a season running it still counts entries correctly';

  -- Cleanup, so later tests in the chain see no live season.
  delete from public.orders where user_id = v_a;
  delete from public.seasons where id = v_season;

  raise notice 'ALL v63 TESTS PASSED';
end $$;
