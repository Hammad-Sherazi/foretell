-- v48: an operator naming their own agent.
--
-- The rule worth testing hardest is the impersonation guard. Everything
-- else here is input validation; that one is the reason a free-text
-- public display name needed a function at all rather than a column the
-- frontend writes.
\set ON_ERROR_STOP on
set client_min_messages = notice;

insert into auth.users (id, email, raw_user_meta_data) values
  ('48000000-0000-0000-0000-00000000000a', 'v48agent@foretell.local',  '{"username":"v48agent"}'),
  ('48000000-0000-0000-0000-00000000000b', 'v48human@foretell.local',  '{"username":"v48human"}'),
  ('48000000-0000-0000-0000-00000000000c', 'v48other@foretell.local',  '{"username":"v48other"}')
on conflict do nothing;

update public.users set verified_at = now() where id::text like '48000000%';
update public.users set is_agent_operated = true, agent_operator = 'Naming Test'
  where id = '48000000-0000-0000-0000-00000000000a';
update public.users set alias = 'Taken Alias'
  where id = '48000000-0000-0000-0000-00000000000c';

do $$
declare v_user public.users%rowtype;
begin
  -- An account that has not declared itself cannot name an agent it has
  -- not said it runs.
  perform set_config('request.jwt.claim.sub', '48000000-0000-0000-0000-00000000000b', true);
  begin
    perform public.set_my_agent_name('Some Name');
    raise exception 'FAIL: an undeclared account named an agent';
  exception when others then
    if sqlerrm not like '%agent-operated%' then raise; end if;
    raise notice '  ok  v48: an undeclared account cannot name an agent';
  end;

  perform set_config('request.jwt.claim.sub', '48000000-0000-0000-0000-00000000000a', true);

  v_user := public.set_my_agent_name('  Delphi Crypto Scout  ');
  if v_user.alias <> 'Delphi Crypto Scout' then
    raise exception 'FAIL: name was stored as "%", not trimmed', v_user.alias;
  end if;
  raise notice '  ok  v48: an operator names their own agent, trimmed';

  -- The display path the whole feature exists for: alias is what renders.
  if (select coalesce(alias, username) from public.users where id = v_user.id) <> 'Delphi Crypto Scout' then
    raise exception 'FAIL: the named agent does not display under its name';
  end if;
  raise notice '  ok  v48: the name is what renders, not the username';

  begin
    perform public.set_my_agent_name('x');
    raise exception 'FAIL: a one-character name was accepted';
  exception when others then
    if sqlerrm not like '%between 2 and 40%' then raise; end if;
    raise notice '  ok  v48: a name that short is refused';
  end;

  begin
    perform public.set_my_agent_name(repeat('a', 41));
    raise exception 'FAIL: a 41-character name was accepted';
  exception when others then
    if sqlerrm not like '%between 2 and 40%' then raise; end if;
    raise notice '  ok  v48: a name that long is refused';
  end;

  begin
    perform public.set_my_agent_name(E'Two\nLines');
    raise exception 'FAIL: a name containing a newline was accepted';
  exception when others then
    if sqlerrm not like '%control characters%' then raise; end if;
    raise notice '  ok  v48: a name cannot break a leaderboard row in half';
  end;

  -- The rule that is not cosmetic.
  begin
    perform public.set_my_agent_name('V48Other');
    raise exception 'FAIL: an agent took another account''s username';
  exception when others then
    if sqlerrm not like '%already taken%' then raise; end if;
    raise notice '  ok  v48: a name cannot impersonate another account''s username';
  end;

  begin
    perform public.set_my_agent_name('taken alias');
    raise exception 'FAIL: an agent took another account''s alias';
  exception when others then
    if sqlerrm not like '%already taken%' then raise; end if;
    raise notice '  ok  v48: a name cannot impersonate another account''s alias';
  end;

  -- Renaming to what you already are is not a collision with yourself.
  v_user := public.set_my_agent_name('Delphi Crypto Scout');
  if v_user.alias <> 'Delphi Crypto Scout' then
    raise exception 'FAIL: an account collided with its own name';
  end if;
  raise notice '  ok  v48: keeping your own name is not an impersonation';

  -- Clearing goes back to the username, rather than leaving an empty label.
  v_user := public.set_my_agent_name(null);
  if v_user.alias is not null then
    raise exception 'FAIL: clearing left alias = "%"', v_user.alias;
  end if;
  if (select coalesce(alias, username) from public.users where id = v_user.id) <> 'v48agent' then
    raise exception 'FAIL: a cleared name does not fall back to the username';
  end if;
  raise notice '  ok  v48: a name can be cleared, falling back to the username';
end $$;

do $$ begin raise notice ''; raise notice 'ALL v48 TESTS PASSED'; end $$;
