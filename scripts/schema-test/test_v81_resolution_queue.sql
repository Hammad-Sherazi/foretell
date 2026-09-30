-- test_v81_resolution_queue.sql
--
-- A plpgsql body is not validated when it is created, only when it is CALLED
-- (schema_v57's lesson). So this calls all three.
--
-- It opens on the distinction the whole migration exists to draw: a market
-- inside its challenge window and a market whose window closed hours ago are
-- both "pending" to every count that existed before, and they need opposite
-- responses -- one is the safety design working, the other means the sweep is
-- not running.

insert into auth.users (id, email, raw_user_meta_data) values
  ('81000000-0000-0000-0000-00000000000a', 'v81admin@foretell.local', '{"username":"v81admin"}'),
  ('81000000-0000-0000-0000-00000000000b', 'v81maker@foretell.local', '{"username":"v81maker"}'),
  ('81000000-0000-0000-0000-00000000000c', 'v81plain@foretell.local', '{"username":"v81plain"}')
on conflict do nothing;

update public.users set is_admin = true where id = '81000000-0000-0000-0000-00000000000a';

-- THE HARNESS SHARES ONE DATABASE across every test file, so other fixtures
-- have left markets in these states. Every assertion below is scoped to this
-- file's own market ids or is a DELTA -- the leakage test_v67 was passing on
-- luck for, and which test_v80 had to be rewritten for.
-- Every row is backdated three days, and that is load-bearing rather than
-- cosmetic: see the falsification note further down. A fixture inserted
-- moments ago sits inside the grace period however its close is computed,
-- so the edit that would really break the no-stated-close rule slipped
-- through a check that looked like it covered it.
insert into public.markets (id, question, description, creator_id, status,
                            proposed_outcome, proposed_by, proposed_at,
                            dispute_window_hours, closes_at, category, created_at) values
  -- inside its window: proposed an hour ago, 24h to run
  ('81000000-0000-0000-0000-0000000000f1', 'v81 waiting', '', '81000000-0000-0000-0000-00000000000b',
   'pending_resolution', 'YES', '81000000-0000-0000-0000-00000000000b', now() - interval '1 hour',
   24, now() - interval '2 hours', 'v81test', now() - interval '3 days'),
  -- window closed 6 hours ago and it is still sitting there
  ('81000000-0000-0000-0000-0000000000f2', 'v81 ready', '', '81000000-0000-0000-0000-00000000000b',
   'pending_resolution', 'NO', '81000000-0000-0000-0000-00000000000b', now() - interval '30 hours',
   24, now() - interval '31 hours', 'v81test', now() - interval '3 days'),
  -- disputed: finalize_resolution() will refuse this forever, only a human clears it
  ('81000000-0000-0000-0000-0000000000f3', 'v81 disputed', '', '81000000-0000-0000-0000-00000000000b',
   'disputed', 'YES', '81000000-0000-0000-0000-00000000000b', now() - interval '40 hours',
   24, now() - interval '41 hours', 'v81test', now() - interval '3 days'),
  -- THE LEAK: still open, closed long ago, nobody ever proposed anything
  ('81000000-0000-0000-0000-0000000000f4', 'v81 stalled', '', '81000000-0000-0000-0000-00000000000b',
   'open', null, null, null, 24, now() - interval '20 hours', 'v81test', now() - interval '3 days'),
  -- closed one hour ago, INSIDE the grace period: the orchestrator runs
  -- hourly and a factory resolves at the top of its run, so one missed run is
  -- normal. Flagging this would be a flag firing on correct behaviour.
  ('81000000-0000-0000-0000-0000000000f5', 'v81 just closed', '', '81000000-0000-0000-0000-00000000000b',
   'open', null, null, null, 24, now() - interval '1 hour', 'v81test', now() - interval '3 days'),
  -- no closes_at at all: a hand-created market has no stated close, so there
  -- is no moment it is late against and reporting it would invent a deadline
  ('81000000-0000-0000-0000-0000000000f6', 'v81 no close', '', '81000000-0000-0000-0000-00000000000b',
   'open', null, null, null, 24, null, 'v81test', now() - interval '3 days')
on conflict do nothing;

insert into public.templated_markets (market_id, template, params, resolves_at) values
  ('81000000-0000-0000-0000-0000000000f4', 'v81_template', '{}'::jsonb, now() - interval '20 hours')
on conflict do nothing;

do $$
declare
  v_row record;
  v_n int;
begin
  set local role authenticated;
  set local request.jwt.claim.sub = '81000000-0000-0000-0000-00000000000a';

  -- 1. The three states are told apart, which is the point of the migration.
  select * into v_row from public.resolution_queue()
   where market_id = '81000000-0000-0000-0000-0000000000f1';
  if v_row.state is distinct from 'waiting' then
    raise exception 'a market inside its challenge window reads "%" -- it is not overdue, it is the safety design', v_row.state;
  end if;
  if v_row.hours_until_ready <= 0 then
    raise exception 'a market 23 hours from ready reports % hours until ready', v_row.hours_until_ready;
  end if;
  raise notice '  ok  a market inside its window reads as waiting, not as a backlog';

  select * into v_row from public.resolution_queue()
   where market_id = '81000000-0000-0000-0000-0000000000f2';
  if v_row.state is distinct from 'ready' then
    raise exception 'a market whose window closed 6 hours ago reads "%"', v_row.state;
  end if;
  -- Signed, not clamped: "ready 6 hours ago" and "ready in 6 hours" are
  -- opposite facts and greatest(0, ...) renders them identically.
  if v_row.hours_overdue < 5 or v_row.hours_overdue > 7 then
    raise exception 'a market ready 6 hours ago reports % hours overdue', v_row.hours_overdue;
  end if;
  if v_row.hours_until_ready >= 0 then
    raise exception 'an already-ready market reports % hours UNTIL ready -- the sign was clamped away', v_row.hours_until_ready;
  end if;
  raise notice '  ok  a finalizable market is distinguishable, and says how long it has waited';

  select * into v_row from public.resolution_queue()
   where market_id = '81000000-0000-0000-0000-0000000000f3';
  if v_row.state is distinct from 'disputed' then
    raise exception 'a disputed market reads "%" -- finalize_resolution() refuses it forever, so it is not merely ready', v_row.state;
  end if;
  raise notice '  ok  a disputed market is not counted as finalizable';

  -- 2. THE LEAK. This is the half that was invisible: not in the queue at
  -- all, counted as open on every board, and refused every order by v36.
  select count(*) into v_n from public.stalled_markets()
   where market_id = '81000000-0000-0000-0000-0000000000f4';
  if v_n <> 1 then
    raise exception 'a market closed 20 hours ago with nothing proposed is not reported as stalled';
  end if;
  raise notice '  ok  a closed market nobody ever proposed a resolution for is reported';

  -- 3. And the two things that must NOT be reported, because a flag that
  -- fires on correct behaviour trains everyone to ignore it (schema_v68).
  select count(*) into v_n from public.stalled_markets()
   where market_id = '81000000-0000-0000-0000-0000000000f5';
  if v_n <> 0 then
    raise exception 'a market closed 1 hour ago is flagged stalled, inside the % hour grace -- one missed hourly run is normal',
      public.resolution_grace_hours();
  end if;
  raise notice '  ok  a market inside the grace period is not flagged';

  -- THREE FALSIFICATION ATTEMPTS BEFORE THIS FIRED, and each failure was
  -- informative rather than just annoying:
  --
  --   1. Deleting `is not null` from stalled_markets(): no effect. SQL's
  --      three-valued logic already drops the row, since `now() > null +
  --      interval` is null rather than true.
  --   2. Replacing the comparison with `coalesce(closes_at, created_at)` --
  --      the edit that reads like a robustness improvement: no effect either,
  --      because `is not null` still excluded the row.
  --   3. Both at once: STILL no effect, because every fixture market had been
  --      inserted moments earlier and so sat inside the grace period whichever
  --      timestamp was used. The rows are backdated three days now, which is
  --      what a hand-created market with no close really looks like.
  --
  -- With that fixed, (3) reports this line by name. So the two guards in the
  -- migration are belt and braces rather than one clause and a restatement of
  -- it, and this assertion is on the outcome rather than on either of them.
  select count(*) into v_n from public.stalled_markets()
   where market_id = '81000000-0000-0000-0000-0000000000f6';
  if v_n <> 0 then
    raise exception 'a market with no closes_at is flagged stalled -- it has no stated close, so there is no moment it is late against';
  end if;
  raise notice '  ok  a market with no stated close is not given an invented deadline';

  -- 4. The responsible account, which is what turns a count into a fix.
  -- propose_resolution() requires auth.uid() = creator_id, so exactly one
  -- account can ever resolve a given market.
  select * into v_row from public.stalled_markets()
   where market_id = '81000000-0000-0000-0000-0000000000f4';
  if v_row.responsible_username is distinct from 'v81maker' then
    raise exception 'the stalled market names "%" as responsible, not its creator', v_row.responsible_username;
  end if;
  if v_row.responsible_is_registered_agent then
    raise exception 'an account with no enabled registry row reads as a registered agent -- nothing is scheduled to fix this market';
  end if;
  raise notice '  ok  a stalled market names the one account able to resolve it';

  -- 5. The summary is composed from the two reads, not re-derived, so the
  -- numbers on one page cannot disagree with the rows under them.
  select * into v_row from public.resolution_health();
  if v_row.waiting < 1 or v_row.ready < 1 or v_row.disputed < 1 or v_row.stalled < 1 then
    raise exception 'resolution_health reports waiting=%, ready=%, disputed=%, stalled=% with one of each present',
      v_row.waiting, v_row.ready, v_row.disputed, v_row.stalled;
  end if;
  if v_row.oldest_ready_hours is null then
    raise exception 'oldest_ready_hours is null with a market ready 6 hours ago';
  end if;
  raise notice '  ok  the summary counts agree with the rows beneath it';

  reset role;
end $$;

-- 6. Admin-gated, all three. These name which account proposed an outcome
-- that is under challenge, and a public list of that is an editorial position
-- on an unfinished process. Same gate as cron_health() and pending_theses().
do $$
declare v_blocked int := 0;
begin
  set local role authenticated;
  set local request.jwt.claim.sub = '81000000-0000-0000-0000-00000000000c';

  begin perform * from public.resolution_queue(); exception when others then v_blocked := v_blocked + 1; end;
  begin perform * from public.stalled_markets(); exception when others then v_blocked := v_blocked + 1; end;
  begin perform * from public.resolution_health(); exception when others then v_blocked := v_blocked + 1; end;

  if v_blocked <> 3 then
    raise exception 'only % of 3 resolution reads refused a non-admin', v_blocked;
  end if;
  raise notice '  ok  all three reads refuse a non-admin';
  reset role;
end $$;

-- 7. Read-only, enforced by Postgres rather than promised in a comment. A
-- read that could resolve a market would be a second settlement path beside
-- _settle_market(), which is the one thing this migration must not become.
do $$
declare v_vol text;
begin
  select string_agg(p.proname || '=' || p.provolatile::text, ', ' order by p.proname)
    into v_vol
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public'
     and p.proname in ('resolution_queue', 'stalled_markets', 'resolution_health');
  if v_vol <> 'resolution_health=s, resolution_queue=s, stalled_markets=s' then
    raise exception 'a resolution read is not STABLE: %', v_vol;
  end if;
  raise notice '  ok  every resolution read is STABLE, so none of them can settle anything';
end $$;

-- ---------------------------------------------------------------------------
-- CLEANUP, and it is not tidiness.
--
-- THE HARNESS RUNS EVERY TEST AGAINST ONE SHARED DATABASE, and this file is
-- the only one that creates a market which is `open` AND past its `closes_at`
-- -- the exact state schema_v36's trigger refuses every order on. test_v67's
-- own fixture gives its agent an order on every open market to prove "nothing
-- left to call" is not a penalty, and that insert dies on one of these.
--
-- Leaving them behind would mean this file silently reshapes what every later
-- test sees, which is the leakage test_v74 had to state a precondition for and
-- test_v80 had to be rewritten into deltas for. Every assertion above has
-- already run, so nothing is lost by removing the rows -- and the alternative,
-- loosening someone else's assertion to accommodate my fixture, would weaken a
-- real check to make a new one convenient.
delete from public.templated_markets
 where market_id in (
   '81000000-0000-0000-0000-0000000000f1', '81000000-0000-0000-0000-0000000000f2',
   '81000000-0000-0000-0000-0000000000f3', '81000000-0000-0000-0000-0000000000f4',
   '81000000-0000-0000-0000-0000000000f5', '81000000-0000-0000-0000-0000000000f6');
delete from public.markets
 where id in (
   '81000000-0000-0000-0000-0000000000f1', '81000000-0000-0000-0000-0000000000f2',
   '81000000-0000-0000-0000-0000000000f3', '81000000-0000-0000-0000-0000000000f4',
   '81000000-0000-0000-0000-0000000000f5', '81000000-0000-0000-0000-0000000000f6');
