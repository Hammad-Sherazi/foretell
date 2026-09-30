-- test_v67_forecast_stall.sql
--
-- The assertion that matters most is `no_opportunity`. Flagging an agent
-- for not forecasting when the board gave it nothing to forecast on is
-- the same mistake as decaying a tester because our runner had failed
-- them -- it punishes someone for our silence and calls it their
-- idleness.

insert into auth.users (id, email, raw_user_meta_data) values
  ('67000000-0000-0000-0000-00000000000a', 'v67stall@foretell.local',  '{"username":"v67stall"}'),
  ('67000000-0000-0000-0000-00000000000b', 'v67active@foretell.local', '{"username":"v67active"}'),
  ('67000000-0000-0000-0000-00000000000c', 'v67bot@foretell.local',    '{"username":"v67bot"}'),
  ('67000000-0000-0000-0000-00000000000d', 'v67human@foretell.local',  '{"username":"v67human"}'),
  ('67000000-0000-0000-0000-00000000000e', 'v67fresh@foretell.local',  '{"username":"v67fresh"}'),
  ('67000000-0000-0000-0000-00000000000f', 'v67maker@foretell.local',  '{"username":"v67maker"}')
on conflict do nothing;

update public.users
   set verified_at = now(), balance = 1000000, is_agent_operated = true,
       created_at = now() - interval '60 days'
 where id::text like '67000000%';
-- The human is not automated; the bot is the other lane; the fresh
-- account really is new.
update public.users set is_agent_operated = false
 where id = '67000000-0000-0000-0000-00000000000d';
update public.users set is_bot = true, is_agent_operated = false, balance = 0
 where id = '67000000-0000-0000-0000-00000000000c';
update public.users set created_at = now() - interval '1 day'
 where id = '67000000-0000-0000-0000-00000000000e';

-- Five open markets, all by the maker, so every other account has real
-- opportunities it did not take.
insert into public.markets (id, question, creator_id, status, closes_at)
select ('67000000-0000-0000-0000-0000000001' || lpad(i::text, 2, '0'))::uuid,
       'v67 market ' || i, '67000000-0000-0000-0000-00000000000f', 'open', now() + interval '7 days'
  from generate_series(1, 5) i
on conflict do nothing;

-- The stalled agent traded, but eight days ago.
insert into public.orders (user_id, market_id, outcome, side, price, qty, status, created_at)
values ('67000000-0000-0000-0000-00000000000a', '67000000-0000-0000-0000-000000000101',
        'YES', 'buy', 40, 1, 'open', now() - interval '8 days');
-- The active one traded an hour ago.
insert into public.orders (user_id, market_id, outcome, side, price, qty, status, created_at)
values ('67000000-0000-0000-0000-00000000000b', '67000000-0000-0000-0000-000000000102',
        'YES', 'buy', 40, 1, 'open', now() - interval '1 hour');

do $$
declare
  v_stall  uuid := '67000000-0000-0000-0000-00000000000a';
  v_active uuid := '67000000-0000-0000-0000-00000000000b';
  v_bot    uuid := '67000000-0000-0000-0000-00000000000c';
  v_human  uuid := '67000000-0000-0000-0000-00000000000d';
  v_fresh  uuid := '67000000-0000-0000-0000-00000000000e';
  r record;
  v_n int;
begin
  -- ------------------------------------------------------------------
  -- An agent with real chances that took none.
  -- ------------------------------------------------------------------
  select * into r from public.agent_forecast_activity(v_stall);
  if r.status <> 'stalled' then
    raise exception 'FAIL (v67): 8 days without a call reads as "%" (opps=%)', r.status, r.opportunities;
  end if;
  if r.lane <> 'order' then
    raise exception 'FAIL (v67): a trading agent is scored on the "%" lane', r.lane;
  end if;
  if r.days_since < 7 then
    raise exception 'FAIL (v67): days_since is % for an 8-day-old call', r.days_since;
  end if;
  raise notice '  ok  an agent with % chances and no call in % days reads stalled', r.opportunities, round(r.days_since);

  select * into r from public.agent_forecast_activity(v_active);
  if r.status <> 'active' then
    raise exception 'FAIL (v67): an agent that traded an hour ago reads "%"', r.status;
  end if;
  raise notice '  ok  an agent that called recently reads active';

  -- ------------------------------------------------------------------
  -- THE ONE THAT MATTERS: no opportunity is not a penalty.
  -- Give the stalled agent an order on every open market and its status
  -- must leave 'stalled' even though its last call is still 8 days old,
  -- because there is now nothing left it could have called.
  -- ------------------------------------------------------------------
  insert into public.orders (user_id, market_id, outcome, side, price, qty, status, created_at)
  select v_stall, m.id, 'YES', 'buy', 40, 1, 'open', now() - interval '8 days'
    from public.markets m
   where m.status = 'open'
     and not exists (select 1 from public.orders o where o.market_id = m.id and o.user_id = v_stall);

  -- An open market is not the whole count. agent_forecast_activity()
  -- also counts a market that CLOSED inside the window -- a chance you
  -- had and did not take is still a chance, which is the right rule and
  -- is why this is not a bug in v70.
  --
  -- It does mean the precondition for this assertion is "no unentered
  -- market closed in the last `stall` days", and that cannot be
  -- established by placing orders: schema_v36 refuses an order on a
  -- closed market, so there is genuinely nothing the agent can do about
  -- one at this point. The harness runs every test against ONE shared
  -- database, so other fixtures' recently-resolved markets land in that
  -- count -- this assertion used to pass only because there happened to
  -- be fewer than forecast_min_opportunities() of them, and it broke the
  -- day a third test resolved a market. Age them out explicitly, so the
  -- precondition is stated rather than inherited from whoever else ran.
  update public.markets
     set closes_at = now() - interval '400 days'
   where status <> 'open'
     and creator_id <> '67000000-0000-0000-0000-00000000000f';

  select * into r from public.agent_forecast_activity(v_stall);
  if r.status <> 'no_opportunity' then
    raise exception 'FAIL (v67): an agent with nothing left to call reads "%" (opps=%)',
      r.status, r.opportunities;
  end if;
  if r.days_since < 7 then
    raise exception 'FAIL (v67): the stale last call was rewritten, not reclassified';
  end if;
  raise notice '  ok  an agent with no chances left is not blamed for the quiet board';

  -- ------------------------------------------------------------------
  -- Lanes. A bot cannot place an order at all, so reading `orders` for
  -- one would report every bot permanently stalled.
  -- ------------------------------------------------------------------
  perform set_config('request.jwt.claim.sub', v_bot::text, true);
  perform public.submit_bot_signal('67000000-0000-0000-0000-000000000103', 'YES', 60, 'v67');
  perform set_config('request.jwt.claim.sub', '', true);

  select * into r from public.agent_forecast_activity(v_bot);
  if r.lane <> 'signal' then
    raise exception 'FAIL (v67): a bot is scored on the "%" lane', r.lane;
  end if;
  if r.status <> 'active' then
    raise exception 'FAIL (v67): a bot that just signalled reads "%"', r.status;
  end if;
  raise notice '  ok  a bot is read on its signals, not on orders it can never place';

  -- ------------------------------------------------------------------
  -- Who is exempt, and why.
  -- ------------------------------------------------------------------
  select * into r from public.agent_forecast_activity(v_fresh);
  if r.status <> 'new' then
    raise exception 'FAIL (v67): an account one day old reads "%"', r.status;
  end if;
  raise notice '  ok  a brand-new account is "new", never stalled';

  if exists (select 1 from public.stalled_agents() where user_id = v_human) then
    raise exception 'FAIL (v67): a human who is not automated was flagged as a stalled agent';
  end if;
  raise notice '  ok  a human trader is not judged as a forecasting agent';

  -- ------------------------------------------------------------------
  -- The board read lists the right accounts and nobody else.
  -- ------------------------------------------------------------------
  insert into public.markets (id, question, creator_id, status, closes_at) values
    ('67000000-0000-0000-0000-0000000001ff', 'v67 fresh chances',
     '67000000-0000-0000-0000-00000000000f', 'open', now() + interval '7 days');
  insert into public.markets (id, question, creator_id, status, closes_at)
  select ('67000000-0000-0000-0000-0000000002' || lpad(i::text, 2, '0'))::uuid,
         'v67 more ' || i, '67000000-0000-0000-0000-00000000000f', 'open', now() + interval '7 days'
    from generate_series(1, 3) i;

  select count(*)::int into v_n from public.stalled_agents() where user_id = v_stall;
  if v_n <> 1 then
    raise exception 'FAIL (v67): fresh chances did not put the stalled agent back on the board';
  end if;
  if exists (select 1 from public.stalled_agents() where user_id = v_active) then
    raise exception 'FAIL (v67): an active agent is on the stalled board';
  end if;
  raise notice '  ok  new chances re-flag a stalled agent, and never an active one';

  -- ------------------------------------------------------------------
  -- It cannot touch a score, structurally. A `stable` function is
  -- read-only to Postgres -- this is the invariant asserted rather than
  -- promised, the same way v60 scans pg_proc for challenge_points.
  -- ------------------------------------------------------------------
  if (select provolatile from pg_proc where proname = 'agent_forecast_activity') <> 's' then
    raise exception 'FAIL (v67): agent_forecast_activity is not STABLE, so it could write';
  end if;
  if (select provolatile from pg_proc where proname = 'stalled_agents') <> 's' then
    raise exception 'FAIL (v67): stalled_agents is not STABLE, so it could write';
  end if;
  raise notice '  ok  both reads are STABLE, so neither can move a balance or a score';

  raise notice 'ALL v67 TESTS PASSED';
end $$;
