-- test_v120_no_points_on_challenges.sql
insert into auth.users (id, email, raw_user_meta_data) values
  ('12000000-0000-0000-0000-00000000000a', 'v120a@foretell.local', '{"username":"v120a"}'),
  ('12000000-0000-0000-0000-00000000000b', 'v120b@foretell.local', '{"username":"v120b"}')
on conflict do nothing;
update public.users
   set verified_at = now(), challenge_points = 100, created_at = now() - interval '30 days'
 where id::text like '12000000%';
insert into public.markets (id, question, creator_id, status, closes_at)
select ('12000000-0000-0000-0000-0000000000f' || i)::uuid, 'v120 market ' || i,
       '12000000-0000-0000-0000-00000000000b', 'open', now() + interval '7 days'
  from generate_series(1, 4) i
on conflict do nothing;

-- Two challenges from before this migration, with points already held.
alter table public.challenges disable trigger challenges_no_points;
do $$
begin
  perform set_config('request.jwt.claim.sub', '12000000-0000-0000-0000-00000000000a', true);
  perform public.create_challenge('12000000-0000-0000-0000-0000000000f3', '12000000-0000-0000-0000-00000000000b', 'YES', null, null, 20);
  perform public.create_challenge('12000000-0000-0000-0000-0000000000f4', '12000000-0000-0000-0000-00000000000b', 'YES', null, null, 10);
  perform set_config('request.jwt.claim.sub', '12000000-0000-0000-0000-00000000000b', true);
  perform public.accept_challenge((select id from public.challenges where market_id = '12000000-0000-0000-0000-0000000000f4'));
end $$;
alter table public.challenges enable trigger challenges_no_points;

do $$
declare
  a uuid := '12000000-0000-0000-0000-00000000000a';
  b uuid := '12000000-0000-0000-0000-00000000000b';
  m uuid := '12000000-0000-0000-0000-0000000000f1';
  v_ch public.challenges%rowtype;
  v_old uuid;
  v_n int;
  v_a int;
  v_b int;
  refused boolean;
begin
  perform set_config('request.jwt.claim.sub', a::text, true);
  v_ch := public.create_challenge(m, b, 'YES', null);
  if v_ch.status <> 'accepted' or v_ch.stake_points <> 0 then raise exception 'FAIL (v120): a plain challenge broke'; end if;
  raise notice '  ok  a challenge without points is public straight away';

  refused := false;
  begin perform public.create_challenge('12000000-0000-0000-0000-0000000000f2', b, 'YES', null, null, 5);
  exception when others then refused := sqlerrm like 'challenges carry no points%'; end;
  select count(*) into v_n from public.challenges where market_id = '12000000-0000-0000-0000-0000000000f2';
  select challenge_points into v_a from public.users where id = a;
  if not refused or v_n <> 0 or v_a <> 70 then raise exception 'FAIL (v120): refused=%, rows=%, points=%', refused, v_n, v_a; end if;
  raise notice '  ok  a direct call with points is refused, and holds nothing';

  refused := false;
  begin update public.challenges set stake_points = 5 where id = v_ch.id;
  exception when others then refused := sqlerrm like 'challenges carry no points%'; end;
  if not refused then raise exception 'FAIL (v120): points were added afterwards'; end if;
  raise notice '  ok  points cannot be added to an existing challenge';

  -- From before: may not be taken up, must be able to end.
  select id into v_old from public.challenges where market_id = '12000000-0000-0000-0000-0000000000f3';
  perform set_config('request.jwt.claim.sub', b::text, true);
  refused := false;
  begin perform public.accept_challenge(v_old);
  exception when others then refused := sqlerrm like 'challenges carry no points%'; end;
  select challenge_points into v_b from public.users where id = b;
  if not refused or v_b <> 90 then raise exception 'FAIL (v120): an old offer was accepted (points %)', v_b; end if;
  v_ch := public.decline_challenge(v_old);
  select challenge_points into v_a from public.users where id = a;
  if v_ch.status <> 'declined' or v_a <> 90 then raise exception 'FAIL (v120): decline left % points', v_a; end if;
  raise notice '  ok  an old offer cannot be accepted, and declining still returns the points';

  perform set_config('request.jwt.claim.sub', '', true);
  update public.challenges set winner_id = a, resolved_at = now() where market_id = '12000000-0000-0000-0000-0000000000f4';
  select challenge_points into v_a from public.users where id = a;
  if v_a <> 110 then raise exception 'FAIL (v120): an old accepted challenge did not settle (%)', v_a; end if;
  raise notice '  ok  one accepted before today still settles as promised';
end $$;
