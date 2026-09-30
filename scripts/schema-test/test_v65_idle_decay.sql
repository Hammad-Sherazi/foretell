-- test_v65_idle_decay.sql
--
-- The assertion that matters is the first one: decay must not move
-- skill_score by a single cent. Everything else in this migration is
-- ordinary bookkeeping; that one is the rule the whole design exists to
-- respect, and it is one careless UPDATE away from being false.

insert into auth.users (id, email, raw_user_meta_data) values
  ('65000000-0000-0000-0000-00000000000a', 'v65idle@foretell.local',   '{"username":"v65idle"}'),
  ('65000000-0000-0000-0000-00000000000b', 'v65active@foretell.local', '{"username":"v65active"}'),
  ('65000000-0000-0000-0000-00000000000c', 'v65bot@foretell.local',    '{"username":"v65bot"}'),
  ('65000000-0000-0000-0000-00000000000d', 'v65poor@foretell.local',   '{"username":"v65poor"}'),
  ('65000000-0000-0000-0000-00000000000e', 'v65new@foretell.local',    '{"username":"v65new"}')
on conflict do nothing;

update public.users
   set verified_at = now(), balance = 100000, lifetime_granted = 100000,
       created_at = now() - interval '60 days'
 where id::text like '65000000%';
update public.users set balance = 10000 where id = '65000000-0000-0000-0000-00000000000d';
update public.users set is_bot = true, balance = 0 where id = '65000000-0000-0000-0000-00000000000c';

insert into public.markets (id, question, creator_id, status, closes_at) values
  ('65000000-0000-0000-0000-0000000000f1', 'v65 market',
   '65000000-0000-0000-0000-00000000000b', 'open', now() + interval '30 days')
on conflict do nothing;

-- Real activity, backdated. An order 30 days old (dormant), one an hour
-- old (active), and the poor account also long idle.
insert into public.orders (user_id, market_id, outcome, side, price, qty, status, created_at) values
  ('65000000-0000-0000-0000-00000000000a', '65000000-0000-0000-0000-0000000000f1', 'YES', 'buy', 40, 1, 'open', now() - interval '30 days'),
  ('65000000-0000-0000-0000-00000000000b', '65000000-0000-0000-0000-0000000000f1', 'YES', 'buy', 40, 1, 'open', now() - interval '1 hour'),
  ('65000000-0000-0000-0000-00000000000d', '65000000-0000-0000-0000-0000000000f1', 'YES', 'buy', 40, 1, 'open', now() - interval '30 days');

do $$
declare
  v_idle   uuid := '65000000-0000-0000-0000-00000000000a';
  v_active uuid := '65000000-0000-0000-0000-00000000000b';
  v_bot    uuid := '65000000-0000-0000-0000-00000000000c';
  v_poor   uuid := '65000000-0000-0000-0000-00000000000d';
  v_new    uuid := '65000000-0000-0000-0000-00000000000e';
  v_before bigint;
  v_after  bigint;
  v_bal    bigint;
  v_lg     bigint;
  v_row    record;
  v_n      int;
  v_pool   record;
begin
  -- ------------------------------------------------------------------
  -- THE INVARIANCE. skill_score before and after a real decay run.
  -- Read from leaderboard() itself, not recomputed here, so this tests
  -- the number the site actually shows.
  -- ------------------------------------------------------------------
  select skill_score into v_before from public.leaderboard(500) where id = v_idle;
  if v_before is null then
    raise exception 'FAIL (v65): the fixture account is not on the leaderboard at all';
  end if;

  -- schema_v66 gave this a dry-run parameter, so it returns one row per
  -- decayed account rather than a count. The test tracks what is
  -- deployed now, not what v65 returned on the day it shipped.
  select count(*)::int into v_n from public.decay_idle_balances(false);
  if v_n < 1 then
    raise exception 'FAIL (v65): the sweep decayed % accounts, so nothing was tested', v_n;
  end if;

  select skill_score into v_after from public.leaderboard(500) where id = v_idle;
  if v_after <> v_before then
    raise exception 'FAIL (v65): decay moved skill_score from % to % -- the whole design is broken',
      v_before, v_after;
  end if;
  raise notice '  ok  decay does not move skill_score by a single cent (% both sides)', v_before;

  -- And it really did take money, so the assertion above is not passing
  -- because nothing happened.
  select balance, lifetime_granted into v_bal, v_lg from public.users where id = v_idle;
  if v_bal >= 100000 then
    raise exception 'FAIL (v65): balance did not fall (%)', v_bal;
  end if;
  if (100000 - v_bal) <> (100000 - v_lg) then
    raise exception 'FAIL (v65): balance fell by % but lifetime_granted by % -- they must match',
      100000 - v_bal, 100000 - v_lg;
  end if;
  -- 0.50% of 100000 = 500 cents.
  if (100000 - v_bal) <> 500 then
    raise exception 'FAIL (v65): expected 500 cents at 50bps, took %', 100000 - v_bal;
  end if;
  raise notice '  ok  it really took 500c, and took it from both columns equally';

  -- The audit trail is the grant row, and it is negative.
  if not exists (
    select 1 from public.grants where user_id = v_idle and kind = 'decay' and amount = -500
  ) then
    raise exception 'FAIL (v65): no negative grant row recorded the decay';
  end if;
  raise notice '  ok  the decay is on the record as a negative grant';

  -- ------------------------------------------------------------------
  -- Who is exempt, and why.
  -- ------------------------------------------------------------------
  select balance into v_bal from public.users where id = v_active;
  if v_bal <> 100000 then
    raise exception 'FAIL (v65): an account active an hour ago was decayed';
  end if;
  raise notice '  ok  a recently active account is untouched';

  select balance into v_bal from public.users where id = v_poor;
  if v_bal <> 10000 then
    raise exception 'FAIL (v65): decayed through the floor to %', v_bal;
  end if;
  raise notice '  ok  a balance already at the floor is left alone';

  if exists (select 1 from public.grants where user_id = v_bot and kind = 'decay') then
    raise exception 'FAIL (v65): a bot was decayed, though it is forbidden to hold money';
  end if;
  raise notice '  ok  bots are exempt, having no balance to decay';

  -- ------------------------------------------------------------------
  -- The flag. `new` is a distinct state from `dormant` on purpose: an
  -- account that has never acted has not STOPPED acting, and flagging a
  -- fresh signup as a loser before it has had a turn is wrong.
  -- ------------------------------------------------------------------
  select * into v_row from public.account_activity(v_new);
  if v_row.status <> 'new' then
    raise exception 'FAIL (v65): an account that never acted reads as "%"', v_row.status;
  end if;
  if exists (select 1 from public.grants where user_id = v_new and kind = 'decay') then
    raise exception 'FAIL (v65): an account that never acted was decayed';
  end if;
  raise notice '  ok  never-acted is "new", not dormant, and is not decayed';

  select * into v_row from public.account_activity(v_idle);
  if v_row.status <> 'dormant' or v_row.days_idle < 29 then
    raise exception 'FAIL (v65): 30 days idle reads as "%" at % days', v_row.status, v_row.days_idle;
  end if;
  if v_row.decayed_cents <> 500 or v_row.decay_events <> 1 then
    raise exception 'FAIL (v65): the flag does not report what was taken (% over % events)',
      v_row.decayed_cents, v_row.decay_events;
  end if;
  raise notice '  ok  the flag reports the state and what idleness has cost';

  -- THE POINT OF THE WHOLE MECHANIC: one action clears it, immediately.
  -- Through the real path: comments carry v6's rate-limit trigger, which
  -- checks auth.uid(), so this has to be a genuinely signed-in insert.
  perform set_config('request.jwt.claim.sub', v_idle::text, true);
  insert into public.comments (user_id, market_id, body)
    values (v_idle, '65000000-0000-0000-0000-0000000000f1', 'still holding, here is why');
  perform set_config('request.jwt.claim.sub', '', true);
  select * into v_row from public.account_activity(v_idle);
  if v_row.status <> 'active' then
    raise exception 'FAIL (v65): after acting the flag still reads "%"', v_row.status;
  end if;
  raise notice '  ok  a single action clears the flag at once -- a comment counts, not just a trade';

  -- And the sweep agrees: it must not decay an account twice for one
  -- idle spell once that account has come back.
  perform public.decay_idle_balances(false);
  select count(*)::int into v_n from public.grants where user_id = v_idle and kind = 'decay';
  if v_n <> 1 then
    raise exception 'FAIL (v65): a returned account was decayed again (% events)', v_n;
  end if;
  raise notice '  ok  a returned account is not swept again';

  if not exists (select 1 from public.activity_flags() where user_id = v_poor) then
    raise exception 'FAIL (v65): activity_flags() omits a dormant account';
  end if;
  if exists (select 1 from public.activity_flags() where user_id = v_active) then
    raise exception 'FAIL (v65): activity_flags() flags an active account';
  end if;
  raise notice '  ok  activity_flags() lists exactly the accounts a board should mark';

  -- ------------------------------------------------------------------
  -- The pool. One trigger, both directions, driven by the sign.
  -- ------------------------------------------------------------------
  select * into v_pool from public.reward_pool();
  if v_pool.funded_cents < 500 then
    raise exception 'FAIL (v65): decay did not fund the pool (%)', v_pool.funded_cents;
  end if;
  insert into public.grants (user_id, amount, kind, note)
    values (v_active, 2000, 'daily', 'v65 fixture claim');
  select * into v_row from public.reward_pool();
  if v_row.drawn_cents <> v_pool.drawn_cents + 2000 then
    raise exception 'FAIL (v65): a grant did not draw from the pool (% -> %)',
      v_pool.drawn_cents, v_row.drawn_cents;
  end if;
  raise notice '  ok  decay funds the pool and a grant draws from it, on one rule';

  raise notice 'ALL v65 TESTS PASSED';
end $$;
