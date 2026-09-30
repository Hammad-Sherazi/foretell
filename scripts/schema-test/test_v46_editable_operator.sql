-- v46: correcting a disclosure without being able to withdraw it.
\set ON_ERROR_STOP on
set client_min_messages = notice;

insert into auth.users (id, email, raw_user_meta_data) values
  ('46000000-0000-0000-0000-00000000000a', 'v46agent@foretell.local', '{"username":"v46agent"}'),
  ('46000000-0000-0000-0000-00000000000b', 'v46human@foretell.local', '{"username":"v46human"}')
on conflict do nothing;

do $$
declare v_u public.users%rowtype; v_declared timestamptz;
begin
  -- An account that never declared cannot use this to acquire the badge.
  perform set_config('request.jwt.claim.sub', '46000000-0000-0000-0000-00000000000b', true);
  begin
    perform public.update_agent_disclosure('Sneaky Corp');
    raise exception 'FAIL: an undeclared account edited a disclosure it does not have';
  exception when others then
    if sqlerrm not like '%has not declared%' then raise; end if;
    raise notice '  ok  v46: editing is not a back door into declaring';
  end;

  perform set_config('request.jwt.claim.sub', '46000000-0000-0000-0000-00000000000a', true);
  perform public.declare_as_agent_operated('/build-agent');
  select agent_declared_at into v_declared from public.users
   where id = '46000000-0000-0000-0000-00000000000a';

  -- The exact bug: a path typed into a field asking for a name, then
  -- rendered on a public shareable card.
  v_u := public.update_agent_disclosure('Jane Smith / Acme Research', 'https://acme.example');
  if v_u.agent_operator <> 'Jane Smith / Acme Research' then
    raise exception 'FAIL: the operator name did not change';
  end if;
  if v_u.agent_homepage <> 'https://acme.example' then
    raise exception 'FAIL: the homepage did not change';
  end if;
  raise notice '  ok  v46: a mistyped operator name can be corrected';

  -- The declaration itself must survive the edit, unchanged.
  if not v_u.is_agent_operated then
    raise exception 'FAIL: editing the name withdrew the declaration';
  end if;
  if v_u.agent_declared_at <> v_declared then
    raise exception 'FAIL: editing the name moved the declaration date';
  end if;
  raise notice '  ok  v46: the declaration and its date are untouched';

  -- F4 must not reopen through a new write path.
  begin
    perform public.update_agent_disclosure('Jane Smith', 'javascript:alert(1)');
    raise exception 'FAIL: a javascript: URL was accepted as a homepage';
  exception when others then
    if sqlerrm not like '%http(s) URL%' then raise; end if;
    raise notice '  ok  v46: the homepage is still validated as a web URL';
  end;

  begin
    perform public.update_agent_disclosure(' ');
    raise exception 'FAIL: a blank operator name was accepted';
  exception when others then
    if sqlerrm not like '%name the operator%' then raise; end if;
    raise notice '  ok  v46: a blank operator name is refused';
  end;
end $$;

do $$ begin raise notice ''; raise notice 'ALL v46 TESTS PASSED'; end $$;
