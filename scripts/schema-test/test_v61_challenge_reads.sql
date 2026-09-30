-- test_v61_challenge_reads.sql
--
-- v60 added status, stake_points and expiry and nothing could read any
-- of them: challenges_for_market() was written before those columns
-- existed. A market page would have shown a staked, unanswered
-- challenge identically to an accepted duel.

insert into auth.users (id, email, raw_user_meta_data) values
  ('61000000-0000-0000-0000-00000000000a', 'v61a@foretell.local', '{"username":"v61a"}'),
  ('61000000-0000-0000-0000-00000000000b', 'v61b@foretell.local', '{"username":"v61b"}')
on conflict do nothing;

update public.users
   set verified_at = now(), challenge_points = 100, created_at = now() - interval '30 days'
 where id::text like '61000000%';

insert into public.markets (id, question, creator_id, status, closes_at)
values ('61000000-0000-0000-0000-0000000000f1', 'v61 market',
        '61000000-0000-0000-0000-00000000000b', 'open', now() + interval '7 days')
on conflict do nothing;

do $$
declare
  v_a uuid := '61000000-0000-0000-0000-00000000000a';
  v_b uuid := '61000000-0000-0000-0000-00000000000b';
  v_ch public.challenges%rowtype;
  v_row jsonb;
  v_inbox jsonb;
begin
  perform set_config('request.jwt.claim.sub', v_a::text, true);
  v_ch := public.create_challenge(
    '61000000-0000-0000-0000-0000000000f1', v_b, 'YES', null, null, 15);

  v_row := public.challenges_for_market('61000000-0000-0000-0000-0000000000f1') -> 0;
  if v_row ->> 'status' <> 'proposed' then
    raise exception 'FAIL (v61): status missing or wrong: %', v_row ->> 'status';
  end if;
  if (v_row ->> 'stake_points')::int <> 15 then
    raise exception 'FAIL (v61): stake missing: %', v_row ->> 'stake_points';
  end if;
  if v_row ->> 'expires_at' is null then
    raise exception 'FAIL (v61): expiry missing, so a UI cannot tell a live challenge from a dead one';
  end if;
  raise notice '  ok  the market read carries status, stake and expiry';

  -- The v20 fields the market page already renders must survive.
  if v_row ->> 'challenger_username' is null or v_row ->> 'challenged_outcome' is null then
    raise exception 'FAIL (v61): the re-emit dropped a v20 field';
  end if;
  raise notice '  ok  every field v20 returned is still returned';

  -- The inbox is the CALLER's queue, not a public board.
  perform set_config('request.jwt.claim.sub', v_b::text, true);
  v_inbox := public.challenges_awaiting_me();
  if jsonb_array_length(v_inbox) <> 1 then
    raise exception 'FAIL (v61): the challenged account sees % rows, expected 1',
      jsonb_array_length(v_inbox);
  end if;
  if (v_inbox -> 0) ->> 'question' is null then
    raise exception 'FAIL (v61): the inbox does not say which market';
  end if;
  raise notice '  ok  the challenged account sees it, with the market named';

  perform set_config('request.jwt.claim.sub', v_a::text, true);
  if jsonb_array_length(public.challenges_awaiting_me()) <> 0 then
    raise exception 'FAIL (v61): the CHALLENGER sees its own challenge as awaiting an answer';
  end if;
  raise notice '  ok  the challenger does not see its own challenge in its inbox';

  -- An expired challenge must not appear with an Accept button that
  -- accept_challenge() would refuse.
  update public.challenges set expires_at = now() - interval '1 minute' where id = v_ch.id;
  perform set_config('request.jwt.claim.sub', v_b::text, true);
  if jsonb_array_length(public.challenges_awaiting_me()) <> 0 then
    raise exception 'FAIL (v61): an expired challenge is still offered as answerable';
  end if;
  raise notice '  ok  an expired challenge leaves the inbox rather than offering a dead button';

  -- Cleanup refused the first time this was written, and the refusal is
  -- the right behaviour: challenge_ledger references the challenge, so a
  -- duel that moved points cannot be deleted out from under its own
  -- audit trail. Asserted rather than worked around.
  perform set_config('request.jwt.claim.sub', '', true);
  begin
    delete from public.challenges where id = v_ch.id;
    raise exception 'FAIL (v61): a challenge with ledger history was deletable';
  exception when foreign_key_violation then
    null;
  end;
  raise notice '  ok  a challenge that moved points cannot be deleted from under its ledger';

  raise notice 'ALL v61 TESTS PASSED';
end $$;
