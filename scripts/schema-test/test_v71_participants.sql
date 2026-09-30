-- test_v71_participants.sql
--
-- Opens with the shape that would actually break this number: ONE
-- account that has both traded and predicted on the same market. The
-- obvious implementation -- count the positions, count the predictions,
-- add them -- reports two forecasters where there is one, and the error
-- grows with exactly the accounts that participate most. That is the
-- inflation weatherbot's ten identical signals produced on
-- bot_leaderboard(), arriving by a different route.
--
-- A NOTE ON superseded_at, recorded because the first version of this
-- file asserted it and the assertion was vacuous. schema_v64 guarantees
-- at most one LIVE spectator_prediction/bot_signal per (market,
-- account), so filtering on it cannot change a count of DISTINCT
-- ACCOUNTS -- three signals from one bot are one account either way.
-- The filter is in market_participants() for consistency with every
-- other reader of those tables, not because it is load-bearing here,
-- and it is deliberately NOT asserted: a test that passes with the
-- thing it checks deleted is worse than no test. Verified by deleting
-- it and watching the original assertion pass.

insert into auth.users (id, email, raw_user_meta_data) values
  ('71000000-0000-0000-0000-00000000000a', 'v71bot@foretell.local',    '{"username":"v71bot"}'),
  ('71000000-0000-0000-0000-00000000000b', 'v71holder@foretell.local', '{"username":"v71holder"}'),
  ('71000000-0000-0000-0000-00000000000c', 'v71both@foretell.local',   '{"username":"v71both"}'),
  ('71000000-0000-0000-0000-00000000000d', 'v71bidder@foretell.local', '{"username":"v71bidder"}'),
  ('71000000-0000-0000-0000-00000000000e', 'v71maker@foretell.local',  '{"username":"v71maker"}')
on conflict do nothing;

update public.users set verified_at = now(), balance = 1000000
 where id::text like '71000000%';
update public.users set is_bot = true
 where id = '71000000-0000-0000-0000-00000000000a';

insert into public.markets (id, question, creator_id, status, category, closes_at) values
  ('71000000-0000-0000-0000-000000000101', 'v71 busy market',
   '71000000-0000-0000-0000-00000000000e', 'open', 'crypto', now() + interval '30 days'),
  ('71000000-0000-0000-0000-000000000102', 'v71 silent market',
   '71000000-0000-0000-0000-00000000000e', 'open', 'crypto', now() + interval '30 days');

-- THE PRODUCTION SHAPE: one bot, one market, three signals, two of them
-- already superseded by the newer one.
insert into public.bot_signals (market_id, bot_id, outcome, confidence, created_at, superseded_at) values
  ('71000000-0000-0000-0000-000000000101', '71000000-0000-0000-0000-00000000000a',
   'NO', 60, now() - interval '3 hours', now() - interval '2 hours'),
  ('71000000-0000-0000-0000-000000000101', '71000000-0000-0000-0000-00000000000a',
   'NO', 62, now() - interval '2 hours', now() - interval '1 hour'),
  ('71000000-0000-0000-0000-000000000101', '71000000-0000-0000-0000-00000000000a',
   'NO', 64, now() - interval '1 hour', null);

-- One plain holder.
insert into public.positions (user_id, market_id, outcome, shares) values
  ('71000000-0000-0000-0000-00000000000b', '71000000-0000-0000-0000-000000000101', 'YES', 12);

-- One account that BOTH holds and predicted. One participant, two
-- breakdowns -- the double-count this function must not make.
insert into public.positions (user_id, market_id, outcome, shares) values
  ('71000000-0000-0000-0000-00000000000c', '71000000-0000-0000-0000-000000000101', 'NO', 4);
insert into public.spectator_predictions (market_id, user_id, outcome, confidence) values
  ('71000000-0000-0000-0000-000000000101', '71000000-0000-0000-0000-00000000000c', 'NO', 70);

-- One account with only a resting buy order, and one whose order is
-- fully filled -- a filled order is history, not a live stance.
insert into public.orders (user_id, market_id, outcome, side, price, qty, filled, status) values
  ('71000000-0000-0000-0000-00000000000d', '71000000-0000-0000-0000-000000000101', 'YES', 'buy', 30, 10, 0, 'open'),
  ('71000000-0000-0000-0000-00000000000e', '71000000-0000-0000-0000-000000000101', 'YES', 'buy', 30, 10, 10, 'open');

do $$
declare
  v_busy   uuid := '71000000-0000-0000-0000-000000000101';
  v_silent uuid := '71000000-0000-0000-0000-000000000102';
  r        record;
  v_src    text;
  v_vol    char;
  v_n      int;
begin
  -- ------------------------------------------------------------------
  -- THE CASE THIS EXISTS FOR: one account, two kinds of stance, ONE
  -- participant.
  -- ------------------------------------------------------------------
  -- On this market: v71holder holds, v71both holds AND predicted,
  -- v71bidder has a live bid, v71bot has a live signal, v71maker's
  -- order is fully filled. Four distinct accounts have a live stance.
  --
  -- Summing the breakdowns instead gives 2 + 1 + 2 = 5, and v71both is
  -- the account counted twice. That is the number this must not print.
  select * into r from public.market_participants() p where p.market_id = v_busy;

  if r.participants <> 4 then
    raise exception 'FAIL (v71): participants = %, expected 4 -- an account that both holds and predicts is being counted twice',
      r.participants;
  end if;
  if r.holds <> 2 or r.bids <> 1 or r.predicts <> 2 then
    raise exception 'FAIL (v71): holds/bids/predicts = %/%/%, expected 2/1/2',
      r.holds, r.bids, r.predicts;
  end if;
  raise notice '  ok  one account, two kinds of stance, one participant (4, not 5)';

  -- The breakdowns deliberately over-sum. Asserted so that a later edit
  -- "fixing" them into a partition has to argue with a test rather than
  -- silently discarding one of an account's real actions.
  if r.holds + r.bids + r.predicts <= r.participants then
    raise exception 'FAIL (v71): the breakdown sums to <= the total, so the overlap has been silently dropped';
  end if;
  raise notice '  ok  the breakdown is not a partition, and the test says so';

  -- ------------------------------------------------------------------
  -- A filled order is not a live bid.
  -- ------------------------------------------------------------------
  select count(*) into v_n from public.market_participants() p
   where p.market_id = v_busy;
  update public.orders set filled = qty
   where market_id = v_busy and user_id = '71000000-0000-0000-0000-00000000000d';
  select * into r from public.market_participants() p where p.market_id = v_busy;
  if r.bids <> 0 then
    raise exception 'FAIL (v71): a fully filled order still counts as a live bid';
  end if;
  raise notice '  ok  a fully filled order stops being a live bid';
  update public.orders set filled = 0
   where market_id = v_busy and user_id = '71000000-0000-0000-0000-00000000000d';

  -- ------------------------------------------------------------------
  -- A market nobody has touched returns NO ROW, not a zero.
  -- ------------------------------------------------------------------
  select count(*) into v_n from public.market_participants() p
   where p.market_id = v_silent;
  if v_n <> 0 then
    raise exception 'FAIL (v71): an untouched market returned % rows', v_n;
  end if;
  raise notice '  ok  an untouched market returns no row (the UI renders that, never a blank)';

  -- ------------------------------------------------------------------
  -- THE GUARDRAIL THE BRIEF NAMES: this may not touch scoring.
  -- ------------------------------------------------------------------
  -- Two independent proofs, because a comment is not one. STABLE is
  -- enforced by Postgres -- the function cannot write. The source scan
  -- is what stops a later edit reaching into a scoring path to "enrich"
  -- the count, which would make a display number an input to a rank.
  select provolatile into v_vol from pg_proc
   where oid = 'public.market_participants()'::regprocedure;
  if v_vol <> 's' then
    raise exception 'FAIL (v71): market_participants() is not STABLE (provolatile = %)', v_vol;
  end if;

  select prosrc into v_src from pg_proc
   where oid = 'public.market_participants()'::regprocedure;
  if v_src ~* '(score_forecast|standing_scores|brier_scores|forecast_scores|leaderboard|skill_score|fair_line|resolution_snapshots)' then
    raise exception 'FAIL (v71): market_participants() reaches into a scoring path -- this read is display only';
  end if;
  raise notice '  ok  display only: STABLE, and it names no scoring function';

  -- ------------------------------------------------------------------
  -- It has to be callable by someone who is not logged in.
  -- ------------------------------------------------------------------
  -- A market card renders for a first-time visitor with no session at
  -- all -- that visitor IS the audience for this number.
  if not has_function_privilege('anon', 'public.market_participants()', 'execute') then
    raise exception 'FAIL (v71): anon cannot execute market_participants(), so a logged-out visitor sees no count';
  end if;
  raise notice '  ok  a logged-out visitor can read the count';
end $$;
