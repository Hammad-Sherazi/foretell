-- test_v60_challenge_escrow.sql

insert into auth.users (id, email, raw_user_meta_data) values
  ('60000000-0000-0000-0000-00000000000a', 'v60alice@foretell.local', '{"username":"v60alice"}'),
  ('60000000-0000-0000-0000-00000000000b', 'v60bob@foretell.local',   '{"username":"v60bob"}'),
  ('60000000-0000-0000-0000-00000000000c', 'v60carol@foretell.local', '{"username":"v60carol"}')
on conflict do nothing;

update public.users
   set verified_at = now(), balance = 100000, challenge_points = 100,
       created_at = now() - interval '30 days'
 where id::text like '60000000%';

insert into public.markets (id, question, creator_id, status, closes_at)
select ('60000000-0000-0000-0000-0000000001' || lpad(i::text, 2, '0'))::uuid,
       'v60 market ' || i, '60000000-0000-0000-0000-00000000000c', 'open', now() + interval '7 days'
  from generate_series(1, 5) i
on conflict do nothing;

do $$
declare
  v_alice uuid := '60000000-0000-0000-0000-00000000000a';  -- challenger
  v_bob   uuid := '60000000-0000-0000-0000-00000000000b';  -- challenged
  v_ch public.challenges%rowtype;
  v_a int; v_b int; v_net int;
  v_rec record;
  v_err text;
begin
  -- ------------------------------------------------------------------
  -- Escrow happens at creation, not at settlement.
  -- ------------------------------------------------------------------
  perform set_config('request.jwt.claim.sub', v_alice::text, true);
  v_ch := public.create_challenge(
    '60000000-0000-0000-0000-000000000101', v_bob, 'YES', null, null, 30);

  select challenge_points into v_a from public.users where id = v_alice;
  if v_a <> 70 then raise exception 'FAIL (v60): challenger not debited at creation (%)', v_a; end if;
  if v_ch.status <> 'proposed' then raise exception 'FAIL (v60): status is %', v_ch.status; end if;
  raise notice '  ok  the stake is escrowed when the challenge is made, not when it settles';

  -- The challenged side has paid nothing yet.
  select challenge_points into v_b from public.users where id = v_bob;
  if v_b <> 100 then raise exception 'FAIL (v60): challenged was debited before accepting (%)', v_b; end if;
  raise notice '  ok  the challenged side pays nothing until it agrees';

  -- ------------------------------------------------------------------
  -- Only the challenged account may answer.
  -- ------------------------------------------------------------------
  begin
    perform set_config('request.jwt.claim.sub', v_alice::text, true);
    perform public.accept_challenge(v_ch.id);
    raise exception 'FAIL (v60): the challenger accepted its own challenge';
  exception when others then
    get stacked diagnostics v_err = message_text;
    if v_err like 'FAIL (v60)%' then raise; end if;
    if v_err not like 'only the account that was challenged%' then
      raise exception 'FAIL (v60): wrong error: %', v_err;
    end if;
  end;
  raise notice '  ok  only the challenged account can answer';

  -- ------------------------------------------------------------------
  -- Accept: both sides are now escrowed.
  -- ------------------------------------------------------------------
  perform set_config('request.jwt.claim.sub', v_bob::text, true);
  v_ch := public.accept_challenge(v_ch.id);
  select challenge_points into v_b from public.users where id = v_bob;
  if v_b <> 70 or v_ch.status <> 'accepted' then
    raise exception 'FAIL (v60): accept did not escrow (points=%, status=%)', v_b, v_ch.status;
  end if;
  raise notice '  ok  accepting matches the stake and both sides are held';

  -- Answering twice is refused.
  begin
    perform public.accept_challenge(v_ch.id);
    raise exception 'FAIL (v60): accepted twice';
  exception when others then
    get stacked diagnostics v_err = message_text;
    if v_err like 'FAIL (v60)%' then raise; end if;
  end;
  raise notice '  ok  a challenge cannot be answered twice';

  -- ------------------------------------------------------------------
  -- Settlement: this is the exact write _settle_market() performs.
  -- ------------------------------------------------------------------
  update public.challenges
     set winner_id = v_alice, resolved_at = now()
   where id = v_ch.id;

  select challenge_points into v_a from public.users where id = v_alice;
  select challenge_points into v_b from public.users where id = v_bob;
  select status into v_ch.status from public.challenges where id = v_ch.id;
  if v_a <> 130 or v_b <> 70 then
    raise exception 'FAIL (v60): pot not transferred (alice=%, bob=%)', v_a, v_b;
  end if;
  if v_ch.status <> 'settled' then
    raise exception 'FAIL (v60): status after settlement is %', v_ch.status;
  end if;
  raise notice '  ok  the winner takes the pot (130 / 70) and the row reads settled';

  -- Points are conserved: nothing is minted or burned by a duel.
  select sum(delta)::int into v_net from public.challenge_ledger where challenge_id = v_ch.id;
  if v_net <> 0 then
    raise exception 'FAIL (v60): the ledger for one challenge nets to %, not 0', v_net;
  end if;
  raise notice '  ok  the ledger nets to zero -- a duel moves points, never mints them';

  -- ------------------------------------------------------------------
  -- Declining refunds, and is a public record rather than a deletion.
  -- ------------------------------------------------------------------
  perform set_config('request.jwt.claim.sub', v_alice::text, true);
  v_ch := public.create_challenge(
    '60000000-0000-0000-0000-000000000102', v_bob, 'YES', null, null, 20);
  select challenge_points into v_a from public.users where id = v_alice;
  if v_a <> 110 then raise exception 'FAIL (v60): second escrow wrong (%)', v_a; end if;

  perform set_config('request.jwt.claim.sub', v_bob::text, true);
  v_ch := public.decline_challenge(v_ch.id);
  select challenge_points into v_a from public.users where id = v_alice;
  if v_a <> 130 or v_ch.status <> 'declined' then
    raise exception 'FAIL (v60): decline did not refund (alice=%, status=%)', v_a, v_ch.status;
  end if;
  if not exists (select 1 from public.challenges where id = v_ch.id and status = 'declined') then
    raise exception 'FAIL (v60): the declined challenge did not survive as a record';
  end if;
  raise notice '  ok  declining refunds the challenger and stays on the record';

  -- ------------------------------------------------------------------
  -- Ignoring it returns the stake rather than holding it forever.
  -- ------------------------------------------------------------------
  perform set_config('request.jwt.claim.sub', v_alice::text, true);
  v_ch := public.create_challenge(
    '60000000-0000-0000-0000-000000000103', v_bob, 'YES', null, null, 25);
  update public.challenges set expires_at = now() - interval '1 minute' where id = v_ch.id;
  perform public.expire_stale_challenges();
  select challenge_points into v_a from public.users where id = v_alice;
  if v_a <> 130 then raise exception 'FAIL (v60): expiry did not refund (%)', v_a; end if;
  raise notice '  ok  an ignored challenge expires and releases the stake';

  -- ------------------------------------------------------------------
  -- A challenge nobody accepted moves no points, even once the market
  -- resolves and _settle_market() stamps a winner on it.
  -- ------------------------------------------------------------------
  perform set_config('request.jwt.claim.sub', v_alice::text, true);
  v_ch := public.create_challenge(
    '60000000-0000-0000-0000-000000000104', v_bob, 'YES', null, null, 40);
  select challenge_points into v_a from public.users where id = v_alice;
  update public.challenges set winner_id = v_alice, resolved_at = now() where id = v_ch.id;
  select challenge_points into v_net from public.users where id = v_alice;
  if v_net <> v_a then
    raise exception 'FAIL (v60): an unaccepted challenge paid out (% -> %)', v_a, v_net;
  end if;
  raise notice '  ok  a challenge never accepted pays nobody, even with a winner stamped';

  -- ------------------------------------------------------------------
  -- You cannot stake what you do not have.
  -- ------------------------------------------------------------------
  begin
    perform public.create_challenge(
      '60000000-0000-0000-0000-000000000105', v_bob, 'YES', null, null, 100000);
    raise exception 'FAIL (v60): staked more points than held';
  exception when others then
    get stacked diagnostics v_err = message_text;
    if v_err like 'FAIL (v60)%' then raise; end if;
    if v_err not like 'not enough challenge points%' then
      raise exception 'FAIL (v60): wrong error for an oversized stake: %', v_err;
    end if;
  end;
  raise notice '  ok  a stake larger than the pool is refused';

  -- ------------------------------------------------------------------
  -- The decline rate is public, which is what stops ducking being free.
  -- ------------------------------------------------------------------
  select * into v_rec from public.challenge_record(v_bob);
  if v_rec.accepted <> 1 or v_rec.declined <> 1 then
    raise exception 'FAIL (v60): record wrong (accepted=%, declined=%)', v_rec.accepted, v_rec.declined;
  end if;
  if v_rec.decline_rate is null or v_rec.decline_rate <> 0.5 then
    raise exception 'FAIL (v60): decline_rate is %', v_rec.decline_rate;
  end if;
  raise notice '  ok  challenge_record reports a real decline rate (0.5 on 1 of 2)';

  perform set_config('request.jwt.claim.sub', '', true);
  raise notice 'ALL v60 TESTS PASSED';
end $$;

-- ----------------------------------------------------------------------
-- The invariant the whole design rests on: this currency is not a score.
-- ----------------------------------------------------------------------
do $$
declare v_leak text[];
begin
  select array_agg(p.proname order by p.proname) into v_leak
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public'
     and p.proname in ('score_forecast', 'standing_scores', 'brier_scores',
                       'leaderboard', 'score_market_trades', 'operator_standing',
                       'season_leaderboard', 'standing_for_agent', 'agent_card',
                       'brier_scores_by_category', 'fair_line')
     and p.prosrc ilike '%challenge_points%';
  if v_leak is not null then
    raise exception 'FAIL (v60): challenge points leaked into scoring: %', array_to_string(v_leak, ', ');
  end if;
  raise notice '  ok  challenge points appear in no scoring function';
end $$;

do $$
declare v_src text;
begin
  select prosrc into v_src from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname = '_settle_market';
  if v_src ilike '%challenge_points%' or v_src ilike '%challenge_ledger%' then
    raise exception 'FAIL (v60): _settle_market was threaded with escrow logic';
  end if;
  raise notice '  ok  _settle_market is untouched -- the payout reacts to what it wrote';
end $$;
