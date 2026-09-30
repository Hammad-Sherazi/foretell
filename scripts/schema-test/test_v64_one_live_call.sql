-- test_v64_one_live_call.sql
--
-- Opens with the production case for each finding, same discipline as
-- the congress/moltbook/threshold regression suites.

insert into auth.users (id, email, raw_user_meta_data) values
  ('64000000-0000-0000-0000-00000000000a', 'v64human@foretell.local', '{"username":"v64human"}'),
  ('64000000-0000-0000-0000-00000000000b', 'v64bot@foretell.local',   '{"username":"v64bot"}'),
  ('64000000-0000-0000-0000-00000000000c', 'v64maker@foretell.local', '{"username":"v64maker"}'),
  ('64000000-0000-0000-0000-00000000000d', 'v64admin@foretell.local', '{"username":"v64admin"}')
on conflict do nothing;

update public.users
   set verified_at = now(), challenge_points = 100, balance = 1000000,
       created_at = now() - interval '30 days'
 where id::text like '64000000%';
update public.users set is_bot = true, balance = 0
 where id = '64000000-0000-0000-0000-00000000000b';
update public.users set is_admin = true
 where id = '64000000-0000-0000-0000-00000000000d';

insert into public.markets (id, question, creator_id, status, closes_at) values
  ('64000000-0000-0000-0000-0000000000f1',
   'Will HR 10352 (119th Congress) get a floor vote within 10 days?',
   '64000000-0000-0000-0000-00000000000c', 'open', now() + interval '7 days')
on conflict do nothing;

do $$
declare
  v_human uuid := '64000000-0000-0000-0000-00000000000a';
  v_bot   uuid := '64000000-0000-0000-0000-00000000000b';
  v_admin uuid := '64000000-0000-0000-0000-00000000000d';
  v_mkt   uuid := '64000000-0000-0000-0000-0000000000f1';
  v_live int;
  v_all int;
  v_row record;
  v_err text;
begin
  -- ------------------------------------------------------------------
  -- THE PRODUCTION CASE: the same account, the same market, twice. It
  -- used to leave two rows, and both leaderboards count rows.
  -- ------------------------------------------------------------------
  perform set_config('request.jwt.claim.sub', v_human::text, true);
  perform public.submit_prediction(v_mkt, 'YES', 60, 'first read');
  perform public.submit_prediction(v_mkt, 'NO', 45, 'changed my mind');

  select count(*) into v_live from public.spectator_predictions
   where market_id = v_mkt and user_id = v_human and superseded_at is null;
  select count(*) into v_all from public.spectator_predictions
   where market_id = v_mkt and user_id = v_human;
  if v_live <> 1 then
    raise exception 'FAIL (v64): % live predictions on one market, so the board counts it % times', v_live, v_live;
  end if;
  raise notice '  ok  a second prediction replaces the first rather than counting twice';

  -- The revision is allowed, and the earlier call is still on the
  -- record. Refusing the second call would make revising impossible,
  -- which is the behaviour this platform exists to measure.
  if v_all <> 2 then
    raise exception 'FAIL (v64): the superseded prediction was destroyed (% rows kept)', v_all;
  end if;
  if not exists (
    select 1 from public.spectator_predictions
     where market_id = v_mkt and user_id = v_human
       and superseded_at is null and outcome = 'NO' and confidence = 45
  ) then
    raise exception 'FAIL (v64): the live prediction is not the newest one';
  end if;
  raise notice '  ok  the revision is kept, and the earlier call stays readable';

  -- The database holds the rule, not the caller. A direct insert past
  -- the function -- which is what every future caller that forgets
  -- looks like -- is refused.
  begin
    insert into public.spectator_predictions (market_id, user_id, outcome, confidence)
      values (v_mkt, v_human, 'YES', 70);
    raise exception 'FAIL (v64): a direct duplicate insert was accepted';
  exception when others then
    get stacked diagnostics v_err = message_text;
    if v_err like 'FAIL (v64)%' then raise; end if;
    if v_err not like '%spectator_predictions_one_live_idx%' then
      raise exception 'FAIL (v64): wrong error on a duplicate insert: %', v_err;
    end if;
  end;
  raise notice '  ok  the constraint holds even when the function is bypassed';

  -- ------------------------------------------------------------------
  -- THE WEATHERBOT CASE, which AGENTS.md already records: ten identical
  -- signals on ONE market, read as ten wrong answers the moment it
  -- resolved the other way. hasOwnSignal() patched the one handler that
  -- remembered; this is the rule itself.
  -- ------------------------------------------------------------------
  perform set_config('request.jwt.claim.sub', v_bot::text, true);
  for i in 1..10 loop
    perform public.submit_bot_signal(v_mkt, 'NO', 70, 'hourly run ' || i);
  end loop;
  select count(*) into v_live from public.bot_signals
   where market_id = v_mkt and bot_id = v_bot and superseded_at is null;
  if v_live <> 1 then
    raise exception 'FAIL (v64): ten hourly runs left % live signals, not 1', v_live;
  end if;
  raise notice '  ok  ten identical hourly signals leave one live call, not ten';

  -- ------------------------------------------------------------------
  -- The decline rate counted challenges nobody was ever asked about.
  -- v62 made an unstaked challenge land `accepted` at creation, so
  -- every public call pointed at an account read as consent it never
  -- gave. Live run: accepted=2, declined=1 for an account that had
  -- genuinely answered exactly twice.
  -- ------------------------------------------------------------------
  perform set_config('request.jwt.claim.sub', v_admin::text, true);
  perform public.create_challenge(v_mkt, v_human, 'YES', null);
  perform public.create_challenge(v_mkt, v_human, 'NO', null, null, 10);

  select * into v_row from public.challenge_record(v_human);
  if v_row.accepted <> 0 or v_row.declined <> 0 then
    raise exception 'FAIL (v64): an unanswered challenge already counts (accepted=%, declined=%)',
      v_row.accepted, v_row.declined;
  end if;
  if v_row.unstaked_calls <> 1 then
    raise exception 'FAIL (v64): the unstaked public call is not reported (%)', v_row.unstaked_calls;
  end if;
  if v_row.decline_rate is not null then
    raise exception 'FAIL (v64): a rate was reported before any answerable challenge was answered (%)',
      v_row.decline_rate;
  end if;
  raise notice '  ok  an unstaked call is reported, and never counted as consent';

  -- Answer the staked one, and only that one moves the rate.
  perform set_config('request.jwt.claim.sub', v_human::text, true);
  perform public.decline_challenge(
    (select id from public.challenges
      where market_id = v_mkt and challenged_id = v_human and stake_points > 0 limit 1));
  select * into v_row from public.challenge_record(v_human);
  if v_row.declined <> 1 or v_row.decline_rate <> 1.0 then
    raise exception 'FAIL (v64): declining one of one answerable challenge is not 100%% (declined=%, rate=%)',
      v_row.declined, v_row.decline_rate;
  end if;
  raise notice '  ok  the rate is computed over answerable challenges only';

  -- ------------------------------------------------------------------
  -- An admin cannot be a bot. Both directions, and the direct write.
  -- ------------------------------------------------------------------
  perform set_config('request.jwt.claim.sub', v_admin::text, true);
  begin
    perform public.declare_as_bot('v64 operator', null);
    raise exception 'FAIL (v64): an admin declared itself a bot';
  exception when others then
    get stacked diagnostics v_err = message_text;
    if v_err like 'FAIL (v64)%' then raise; end if;
    if v_err not like '%cannot be declared a bot%' then
      raise exception 'FAIL (v64): wrong error declaring an admin as a bot: %', v_err;
    end if;
  end;
  raise notice '  ok  an admin cannot declare itself a bot';

  begin
    update public.users set is_admin = true where id = v_bot;
    raise exception 'FAIL (v64): a declared bot was granted admin';
  exception when others then
    get stacked diagnostics v_err = message_text;
    if v_err like 'FAIL (v64)%' then raise; end if;
    if v_err not like '%cannot also hold admin%' then
      raise exception 'FAIL (v64): wrong error granting admin to a bot: %', v_err;
    end if;
  end;
  raise notice '  ok  a bot cannot be granted admin, including by a direct write';

  -- Deliberately still allowed: agent-operated is an honesty label, not
  -- a claim about money, and an admin account run by a script should
  -- say so. Asserted so a later "tidy-up" has to argue with a test.
  perform set_config('request.jwt.claim.sub', v_admin::text, true);
  perform public.declare_as_agent_operated('v64 operator', null);
  if not (select is_agent_operated from public.users where id = v_admin) then
    raise exception 'FAIL (v64): an admin could not disclose that a script runs it';
  end if;
  raise notice '  ok  an admin can still declare itself agent-operated';

  raise notice 'ALL v64 TESTS PASSED';
end $$;
