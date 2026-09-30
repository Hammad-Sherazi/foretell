-- test_v73_arena_digest.sql
--
-- Opens with the rule schema_v52 exists to enforce and that the
-- grounding check cannot: NO PHRASE MAY CONTRADICT THE NUMBERS SHIPPED
-- BESIDE IT. A model handed 4 and 9 can write "more than last week"
-- about the 4 with every number grounded, so the direction word is
-- decided here in SQL and asserted here in SQL.

insert into auth.users (id, email, raw_user_meta_data) values
  ('73000000-0000-0000-0000-00000000000a', 'v73writer@foretell.local', '{"username":"v73writer"}'),
  ('73000000-0000-0000-0000-00000000000b', 'v73right@foretell.local',  '{"username":"v73right"}'),
  ('73000000-0000-0000-0000-00000000000c', 'v73wrong@foretell.local',  '{"username":"v73wrong"}'),
  ('73000000-0000-0000-0000-00000000000d', 'v73maker@foretell.local',  '{"username":"v73maker"}')
on conflict do nothing;

update public.users
   set verified_at = now(), balance = 1000000, created_at = now() - interval '60 days'
 where id::text like '73000000%';

-- A market that resolved inside the window with published calls on BOTH
-- sides. That is the only shape where "who was right" is a fact rather
-- than a restatement of the outcome.
-- Opened, called on both sides, THEN resolved -- in that order, because
-- schema_v36's BEFORE INSERT trigger refuses a call on a resolved
-- market and refuses it on a direct insert too, not only through the
-- RPC. The first draft of this fixture inserted the calls against an
-- already-resolved row and was correctly rejected; a test fixture is
-- not entitled to an exemption from a guard the platform enforces.
insert into public.markets (id, question, creator_id, status, category, closes_at)
values ('73000000-0000-0000-0000-0000000000f1', 'v73 did the crowd split on this',
        '73000000-0000-0000-0000-00000000000d', 'open', 'crypto', now() + interval '7 days');

insert into public.spectator_predictions (market_id, user_id, outcome, confidence, created_at)
values ('73000000-0000-0000-0000-0000000000f1', '73000000-0000-0000-0000-00000000000b',
        'YES', 70, now() - interval '3 days'),
       ('73000000-0000-0000-0000-0000000000f1', '73000000-0000-0000-0000-00000000000c',
        'NO', 65, now() - interval '3 days');

update public.markets
   set status = 'resolved', winning_outcome = 'YES',
       resolved_at = now() - interval '1 day', closes_at = now() - interval '2 days'
 where id = '73000000-0000-0000-0000-0000000000f1';

-- Real trades on BOTH sides of the window boundary, because the
-- direction-word check below can only fire on an observation where
-- value and previous actually differ. The first version of this fixture
-- had zero trades in both windows, so the comparison branch never ran
-- and flipping 'more'/'less' in the migration passed the test. Three
-- inside the 7-day window and one before it makes the comparison live.
insert into public.trades (market_id, kind, yes_user_id, no_user_id, yes_price, no_price, qty, created_at)
select '73000000-0000-0000-0000-0000000000f1', 'mint',
       '73000000-0000-0000-0000-00000000000b', '73000000-0000-0000-0000-00000000000c',
       40, 60, 1, now() - make_interval(days => i)
  from unnest(array[1, 2, 3, 10]) i;

do $$
declare
  v_writer uuid := '73000000-0000-0000-0000-00000000000a';
  v_blob   jsonb;
  v_o      jsonb;
  v_row    public.arena_digests%rowtype;
  v_err    text;
  v_n      int;
  v_src    text;
begin
  -- ------------------------------------------------------------------
  -- THE RULE THIS PATTERN EXISTS FOR.
  -- ------------------------------------------------------------------
  select public.arena_digest_inputs(7) into v_blob;

  v_n := 0;
  for v_o in select * from jsonb_array_elements(v_blob->'observations') loop
    if v_o->>'previous' is not null and v_o->>'value' is not null
       and (v_o->>'value')::numeric <> (v_o->>'previous')::numeric then
      v_n := v_n + 1;
      if (v_o->>'value')::numeric > (v_o->>'previous')::numeric
         and (v_o->>'phrase' ilike '%fewer%' or v_o->>'phrase' ilike '%less%'
              or v_o->>'phrase' ilike '%downward%') then
        raise exception 'FAIL (v73): "%" says down, but % > %',
          v_o->>'phrase', v_o->>'value', v_o->>'previous';
      end if;
      if (v_o->>'value')::numeric < (v_o->>'previous')::numeric
         and (v_o->>'phrase' ilike '%more%' or v_o->>'phrase' ilike '%upward%') then
        raise exception 'FAIL (v73): "%" says up, but % < %',
          v_o->>'phrase', v_o->>'value', v_o->>'previous';
      end if;
    end if;
  end loop;

  -- The loop above compares nothing when every value equals its
  -- previous, and a check that quietly compares nothing is the
  -- vacuous-pass failure every scan in this repo is written to avoid.
  -- Found the honest way: flipping 'more'/'less' in the migration
  -- passed, because the first fixture had zero trades on both sides of
  -- the window.
  if v_n = 0 then
    raise exception 'FAIL (v73): no observation had a value different from its previous, so the direction check compared nothing';
  end if;
  raise notice '  ok  no phrase contradicts the numbers shipped beside it (% compared)', v_n;

  -- Every observation carries one. An observation without a phrase is a
  -- number the model has to interpret, which is the whole thing this
  -- pattern refuses to allow.
  select count(*) into v_n from jsonb_array_elements(v_blob->'observations') o
   where o->>'phrase' is null or length(o->>'phrase') = 0;
  if v_n > 0 then
    raise exception 'FAIL (v73): % observations carry no direction word', v_n;
  end if;
  raise notice '  ok  every observation decides its own direction in SQL';

  -- ------------------------------------------------------------------
  -- A settled disagreement names the winner, not just the outcome.
  -- ------------------------------------------------------------------
  select o into v_o from jsonb_array_elements(v_blob->'observations') o
   where o->>'metric' = 'settled_disagreement';
  if v_o is null then
    raise exception 'FAIL (v73): a market that resolved with calls on both sides was not found';
  end if;
  if v_o->>'winner' <> 'v73right' or v_o->>'loser' <> 'v73wrong' then
    raise exception 'FAIL (v73): winner/loser came back %/% -- the YES caller won a YES market',
      v_o->>'winner', v_o->>'loser';
  end if;
  raise notice '  ok  the settled disagreement names who called it and who did not';

  -- ------------------------------------------------------------------
  -- A quiet week is a real digest, not an error.
  -- ------------------------------------------------------------------
  -- Asked over a one-day window that contains no resolution and no
  -- trade. "Nothing happened" is news on a platform whose open problem
  -- is liquidity, and the caller is told rather than left to infer it.
  select public.arena_digest_inputs(1) into v_blob;
  if v_blob->'observations' = '[]'::jsonb then
    raise exception 'FAIL (v73): a quiet window produced no observations at all';
  end if;
  raise notice '  ok  a quiet window still produces a real digest';

  -- ------------------------------------------------------------------
  -- Publishing is a capability, not a policy.
  -- ------------------------------------------------------------------
  perform set_config('request.jwt.claim.sub', v_writer::text, true);
  select public.arena_digest_inputs(7) into v_blob;
  begin
    perform public.record_arena_digest(
      (v_blob->>'period_start')::timestamptz, (v_blob->>'period_end')::timestamptz,
      'a body long enough to be a real digest', v_blob, 'test');
    raise exception 'FAIL (v73): an account without write_reports published a digest';
  exception when others then
    v_err := sqlerrm;
    if v_err like 'FAIL (v73)%' then raise; end if;
    if v_err not like '%not authorized%' then
      raise exception 'FAIL (v73): refused for the wrong reason: %', v_err;
    end if;
  end;
  raise notice '  ok  publishing a digest needs the write_reports capability';

  update public.users set can_write_reports = true where id = v_writer;
  perform set_config('request.jwt.claim.sub', v_writer::text, true);
  select * into v_row from public.record_arena_digest(
    (v_blob->>'period_start')::timestamptz, (v_blob->>'period_end')::timestamptz,
    'a body long enough to be a real digest', v_blob, 'test');
  raise notice '  ok  the capability holder can publish';

  -- ------------------------------------------------------------------
  -- One digest per period. A weekly agent that runs twice must not
  -- publish twice.
  -- ------------------------------------------------------------------
  perform public.record_arena_digest(
    (v_blob->>'period_start')::timestamptz, (v_blob->>'period_end')::timestamptz,
    'a second body, replacing the first one entirely', v_blob, 'test');
  select count(*) into v_n from public.arena_digests
   where period_end = (v_blob->>'period_end')::timestamptz;
  if v_n <> 1 then
    raise exception 'FAIL (v73): % digests for one period -- a re-run duplicated it', v_n;
  end if;
  select body into v_src from public.arena_digests
   where period_end = (v_blob->>'period_end')::timestamptz;
  if v_src not like 'a second body%' then
    raise exception 'FAIL (v73): the re-run did not replace the earlier body';
  end if;
  raise notice '  ok  a second run for the same period replaces rather than duplicates';

  -- ------------------------------------------------------------------
  -- The figures are not optional.
  -- ------------------------------------------------------------------
  begin
    perform public.record_arena_digest(
      now() - interval '30 days', now() - interval '23 days',
      'a body long enough to be a real digest', '{}'::jsonb, 'test');
    raise exception 'FAIL (v73): a digest with no recorded figures was accepted';
  exception when others then
    v_err := sqlerrm;
    if v_err like 'FAIL (v73)%' then raise; end if;
    if v_err not like '%figures%' then
      raise exception 'FAIL (v73): refused for the wrong reason: %', v_err;
    end if;
  end;
  raise notice '  ok  a digest must carry the figures it was written from';

  -- ------------------------------------------------------------------
  -- The read returns null, not an empty set, when there is nothing.
  -- ------------------------------------------------------------------
  if public.latest_arena_digest() is null then
    raise exception 'FAIL (v73): latest_arena_digest() returned SQL null -- a caller cannot tell that from a failed call';
  end if;
  raise notice '  ok  latest_arena_digest() always answers';

  -- ------------------------------------------------------------------
  -- DISPLAY ONLY, and the digest is not a forecaster.
  -- ------------------------------------------------------------------
  select prosrc into v_src from pg_proc
   where oid = 'public.arena_digest_inputs(int)'::regprocedure;
  if v_src ~* '(insert into public\.forecast_scores|update public\.forecast_scores|score_forecast\()' then
    raise exception 'FAIL (v73): the digest reaches into the scoring path';
  end if;

  if not ('arena-digest' = any(public.non_forecasting_handlers())) then
    raise exception 'FAIL (v73): arena-digest is not exempt, so it will read "stalled" forever for doing its job';
  end if;
  raise notice '  ok  display only, and the digest agent is not judged as a forecaster';
end $$;
