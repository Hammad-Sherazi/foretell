-- test_v62_unstaked_challenges.sql
--
-- The regression: v60 put every challenge in `proposed`, and nothing
-- anywhere calls accept_challenge() -- not the orchestrator, not a
-- handler. Four signal agents create challenges with no stake, so every
-- one of them waited 48h for an answer that could never come.

insert into auth.users (id, email, raw_user_meta_data) values
  ('62000000-0000-0000-0000-00000000000a', 'v62a@foretell.local', '{"username":"v62a"}'),
  ('62000000-0000-0000-0000-00000000000b', 'v62b@foretell.local', '{"username":"v62b"}')
on conflict do nothing;

update public.users
   set verified_at = now(), challenge_points = 100, created_at = now() - interval '30 days'
 where id::text like '62000000%';

insert into public.markets (id, question, creator_id, status, closes_at)
select ('62000000-0000-0000-0000-0000000000f' || i)::uuid, 'v62 market ' || i,
       '62000000-0000-0000-0000-00000000000b', 'open', now() + interval '7 days'
  from generate_series(1, 3) i
on conflict do nothing;

do $$
declare
  v_a uuid := '62000000-0000-0000-0000-00000000000a';
  v_b uuid := '62000000-0000-0000-0000-00000000000b';
  v_ch public.challenges%rowtype;
  v_points int;
  v_inbox jsonb;
begin
  perform set_config('request.jwt.claim.sub', v_a::text, true);

  -- THE PRODUCTION CASE: exactly what agents/lib/foretell.js sends --
  -- four arguments, no stake. Under v60 this sat `proposed` forever.
  v_ch := public.create_challenge(
    '62000000-0000-0000-0000-0000000000f1', v_b, 'YES', null);
  if v_ch.status <> 'accepted' then
    raise exception 'FAIL (v62): an agent challenge is "%s", so it will expire unanswered', v_ch.status;
  end if;
  if v_ch.accepted_at is null then
    raise exception 'FAIL (v62): accepted with no accepted_at';
  end if;
  raise notice '  ok  the agent call path (no stake) is a public record immediately';

  -- An accepted challenge has nothing left to expire, so it must not
  -- carry a deadline the nightly sweep would act on.
  if v_ch.expires_at is not null then
    raise exception 'FAIL (v62): an already-accepted challenge carries an expiry';
  end if;
  if public.expire_stale_challenges() > 0 then
    raise exception 'FAIL (v62): the nightly sweep expired an unstaked, accepted challenge';
  end if;
  raise notice '  ok  it carries no expiry, and the nightly sweep leaves it alone';

  -- No consent was asked for, so it must not sit in anyone's queue.
  perform set_config('request.jwt.claim.sub', v_b::text, true);
  v_inbox := public.challenges_awaiting_me();
  if jsonb_array_length(v_inbox) <> 0 then
    raise exception 'FAIL (v62): an unstaked challenge is queued for an answer nobody owes';
  end if;
  raise notice '  ok  it does not sit in the challenged account''s inbox';

  -- A STAKED one is unchanged: consent is what a stake requires.
  perform set_config('request.jwt.claim.sub', v_a::text, true);
  v_ch := public.create_challenge(
    '62000000-0000-0000-0000-0000000000f2', v_b, 'YES', null, null, 20);
  if v_ch.status <> 'proposed' or v_ch.expires_at is null then
    raise exception 'FAIL (v62): a staked challenge no longer needs an answer (status=%, expires=%)',
      v_ch.status, v_ch.expires_at;
  end if;
  select challenge_points into v_points from public.users where id = v_a;
  if v_points <> 80 then
    raise exception 'FAIL (v62): a staked challenge stopped escrowing (%)', v_points;
  end if;
  raise notice '  ok  a staked challenge still needs consent, and still escrows';

  perform set_config('request.jwt.claim.sub', v_b::text, true);
  if jsonb_array_length(public.challenges_awaiting_me()) <> 1 then
    raise exception 'FAIL (v62): the staked challenge is not in the inbox';
  end if;
  raise notice '  ok  the staked one is the only thing in the inbox';

  -- An unstaked challenge settles as a public record with no points
  -- moving, which is v20's behaviour exactly.
  perform set_config('request.jwt.claim.sub', '', true);
  update public.challenges set winner_id = v_a, resolved_at = now()
   where market_id = '62000000-0000-0000-0000-0000000000f1';
  select challenge_points into v_points from public.users where id = v_a;
  if v_points <> 80 then
    raise exception 'FAIL (v62): an unstaked duel moved points (%)', v_points;
  end if;
  raise notice '  ok  an unstaked duel records a winner and moves nothing';

  raise notice 'ALL v62 TESTS PASSED';
end $$;

-- The contradiction that caused this: v60 argued one thing and did
-- another. This asserts the two agree now, from the deployed function
-- rather than from the file.
do $$
declare v_src text;
begin
  select prosrc into v_src from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname = 'create_challenge';
  if v_src !~* 'p_stake_points\s*>\s*0\s+then\s+''proposed''' then
    raise exception 'FAIL (v62): create_challenge no longer makes status conditional on a stake';
  end if;
  raise notice '  ok  consent is conditional on a stake, in the deployed function';
end $$;

-- The overload. v60's `create or replace` with a new argument added a
-- second function instead of replacing the first, and a four-argument
-- call -- what every agent sends -- could satisfy either.
do $$
declare v_n int;
begin
  select count(*) into v_n from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname = 'create_challenge';
  if v_n <> 1 then
    raise exception 'FAIL (v62): % versions of create_challenge exist; a 4-arg agent call is ambiguous', v_n;
  end if;
  raise notice '  ok  exactly one create_challenge exists, so an agent call resolves';
end $$;
