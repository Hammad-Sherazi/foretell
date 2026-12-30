-- test_v122_flat_daily_top_up.sql
insert into auth.users (id, email, raw_user_meta_data) values
  ('12200000-0000-0000-0000-00000000000a', 'v122a@foretell.local', '{"username":"v122a"}'),
  ('12200000-0000-0000-0000-00000000000b', 'v122b@foretell.local', '{"username":"v122b"}')
on conflict do nothing;
update public.users set verified_at = now(), created_at = now() - interval '30 days'
 where id = '12200000-0000-0000-0000-00000000000a';
update public.users set verified_at = null where id = '12200000-0000-0000-0000-00000000000b';

do $$
declare
  a uuid := '12200000-0000-0000-0000-00000000000a';
  v_before public.users%rowtype;
  v_after public.users%rowtype;
  v_n int;
  refused boolean := false;
begin
  perform set_config('request.jwt.claim.sub', a::text, true);

  -- Nine days in a row under the old rule would have paid $14 today.
  update public.users set streak_count = 9, last_claim_at = now() - interval '24 hours' where id = a;
  select * into v_before from public.users where id = a;
  v_after := public.claim_daily();
  if v_after.balance - v_before.balance <> 500 then
    raise exception 'a claim after nine days in a row paid %, not a flat 500', v_after.balance - v_before.balance;
  end if;
  raise notice '  ok  days in a row do not raise the daily top-up';

  if v_after.lifetime_granted - v_before.lifetime_granted <> 500 then
    raise exception 'the top-up is not in lifetime_granted, so it would count as skill';
  end if;
  select count(*) into v_n from public.grants
   where user_id = a and kind = 'daily' and amount = 500 and note = 'daily top-up';
  if v_n <> 1 then raise exception 'expected one grants row for the top-up, got %', v_n; end if;
  raise notice '  ok  the top-up is recorded, and stays out of the ranking';

  begin
    perform public.claim_daily();
  exception when others then
    if sqlerrm not like 'already claimed%' then raise; end if;
    refused := true;
  end;
  if not refused then raise exception 'a second claim inside 20 hours was paid'; end if;
  raise notice '  ok  a second claim inside 20 hours is refused';

  update public.users set last_claim_at = now() - interval '10 days' where id = a;
  select * into v_before from public.users where id = a;
  v_after := public.claim_daily();
  if v_after.balance - v_before.balance <> 500 then raise exception 'a missed day changed the amount'; end if;
  raise notice '  ok  missing days costs nothing';

  perform set_config('request.jwt.claim.sub', '12200000-0000-0000-0000-00000000000b', true);
  refused := false;
  begin
    perform public.claim_daily();
  exception when others then
    if sqlerrm not like '%verif%' then raise; end if;
    refused := true;
  end;
  if not refused then raise exception 'an unverified account was paid'; end if;
  raise notice '  ok  an unverified account is still refused';
end $$;
