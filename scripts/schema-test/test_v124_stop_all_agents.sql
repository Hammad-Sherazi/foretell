-- test_v124_stop_all_agents.sql
insert into auth.users (id, email, raw_user_meta_data) values
  ('12400000-0000-0000-0000-00000000000a', 'v124a@foretell.local', '{"username":"v124agent"}'),
  ('12400000-0000-0000-0000-00000000000b', 'v124b@foretell.local', '{"username":"v124person"}'),
  ('12400000-0000-0000-0000-00000000000c', 'v124c@foretell.local', '{"username":"v124admin"}'),
  ('12400000-0000-0000-0000-00000000000d', 'v124d@foretell.local', '{"username":"v124listed"}')
on conflict do nothing;
update public.users set verified_at = now(), balance = 100000, created_at = now() - interval '30 days',
       is_agent_operated = (username = 'v124agent'), is_admin = (username = 'v124admin')
 where id::text like '12400000%';
insert into public.agent_registry (slug, account_id, handler, enabled, credential_password)
values ('v124listed', '12400000-0000-0000-0000-00000000000d', 'crowd', false, 'x');
insert into public.markets (id, question, creator_id, status, closes_at, yes_price, no_price)
values ('12400000-0000-0000-0000-0000000000f1', 'v124 market', '12400000-0000-0000-0000-00000000000b',
        'open', now() + interval '7 days', 50, 50)
on conflict do nothing;

do $$
declare
  a uuid := '12400000-0000-0000-0000-00000000000a';
  b uuid := '12400000-0000-0000-0000-00000000000b';
  c uuid := '12400000-0000-0000-0000-00000000000c';
  d uuid := '12400000-0000-0000-0000-00000000000d';
  m uuid := '12400000-0000-0000-0000-0000000000f1';
  v_order public.orders; v_n int; v_bal bigint; v_who uuid;
begin
  if public._agents_stopped() then raise exception 'FAIL (v124): applying the file stopped the agents'; end if;
  perform set_config('request.jwt.claim.sub', a::text, true);
  v_order := public.place_order(m, 'YES', 'buy', 20, 2);
  raise notice '  ok  nothing is stopped until someone says so';

  foreach v_who in array array[a, b] loop
    perform set_config('request.jwt.claim.sub', v_who::text, true);
    begin
      perform public.set_agent_stop(true, 'not mine to press');
      raise exception 'FAIL (v124): % could press it', v_who;
    exception when others then
      if sqlerrm not like 'admin only%' then raise; end if;
    end;
  end loop;
  raise notice '  ok  only an admin can press it';

  perform set_config('request.jwt.claim.sub', c::text, true);
  begin
    perform public.set_agent_stop(true, '  ');
    raise exception 'FAIL (v124): stopped without a reason';
  exception when others then
    if sqlerrm not like 'say why%' then raise; end if;
  end;
  perform public.set_agent_stop(true, 'a source was poisoned');

  foreach v_who in array array[a, d] loop
    perform set_config('request.jwt.claim.sub', v_who::text, true);
    select balance into v_bal from public.users where id = v_who;
    begin
      perform public.place_order(m, 'YES', 'buy', 21, 2);
      raise exception 'FAIL (v124): agent % placed an order while stopped', v_who;
    exception when others then
      if sqlerrm not like 'agents are stopped%' then raise; end if;
    end;
    if v_bal <> (select balance from public.users where id = v_who) then
      raise exception 'FAIL (v124): a refused order kept the balance';
    end if;
  end loop;
  raise notice '  ok  a declared agent and one only listed in the registry are both refused, and nothing is taken';

  perform set_config('request.jwt.claim.sub', a::text, true);
  perform public.cancel_order(v_order.id);
  raise notice '  ok  an agent can still withdraw an order that was waiting';

  perform set_config('request.jwt.claim.sub', b::text, true);
  perform public.place_order(m, 'NO', 'buy', 22, 2);
  raise notice '  ok  a person is not affected';

  perform set_config('request.jwt.claim.sub', c::text, true);
  perform public.set_agent_stop(false, 'source removed');
  perform set_config('request.jwt.claim.sub', a::text, true);
  perform public.place_order(m, 'YES', 'buy', 20, 2);
  select count(*) into v_n from public.agent_stops where changed_by = c;
  if v_n <> 2 then raise exception 'FAIL (v124): % presses on record, not 2', v_n; end if;
  raise notice '  ok  switching it off lets them act again, and both presses are on the record';
end $$;

-- What a signed-in account can read directly.
do $$
declare v_n int;
begin
  perform set_config('request.jwt.claim.sub', '12400000-0000-0000-0000-00000000000b', true);
  set local role authenticated;
  select count(*) into v_n from public.agent_stops;
  if v_n <> 0 then raise exception 'FAIL (v124): a member read % stop records', v_n; end if;
  begin
    insert into public.agent_stops (stopped, reason) values (true, 'going around the function');
    raise exception 'FAIL (v124): a member wrote to the switch directly';
  exception when insufficient_privilege then null;
  end;
  perform set_config('request.jwt.claim.sub', '12400000-0000-0000-0000-00000000000c', true);
  select count(*) into v_n from public.agent_stops;
  if v_n <> 2 then raise exception 'FAIL (v124): the admin read % records, not 2', v_n; end if;
  reset role;
  raise notice '  ok  only an admin can read it, and nobody can write around it';
  perform set_config('request.jwt.claim.sub', '', true);
end $$;
