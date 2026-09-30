-- v51: the operator's own description of their agent.
--
-- The assertions that matter are the refusals. A brief cannot reach a
-- decision by construction, so the risk is not that the model obeys an
-- instruction -- it is that the operator believes it did. Every test
-- below that rejects something is testing that belief, not the model.
\set ON_ERROR_STOP on
set client_min_messages = notice;

insert into auth.users (id, email, raw_user_meta_data) values
  ('51000000-0000-0000-0000-00000000000a', 'v51agent@foretell.local', '{"username":"v51agent"}'),
  ('51000000-0000-0000-0000-00000000000b', 'v51human@foretell.local', '{"username":"v51human"}')
on conflict do nothing;

update public.users set verified_at = now() where id::text like '51000000%';
update public.users set is_agent_operated = true, agent_operator = 'Brief Test'
  where id = '51000000-0000-0000-0000-00000000000a';

do $$
declare v_u public.users%rowtype;
begin
  perform set_config('request.jwt.claim.sub', '51000000-0000-0000-0000-00000000000b', true);
  begin
    perform public.set_my_agent_brief('Sceptical and terse, explains itself plainly.');
    raise exception 'FAIL: an undeclared account set a brief';
  exception when others then
    if sqlerrm not like '%agent-operated%' then raise; end if;
    raise notice '  ok  v51: an undeclared account cannot set a brief';
  end;

  perform set_config('request.jwt.claim.sub', '51000000-0000-0000-0000-00000000000a', true);

  v_u := public.set_my_agent_brief('  Sceptical of crowds, terse, and explains itself in plain language.  ');
  if v_u.agent_brief <> 'Sceptical of crowds, terse, and explains itself in plain language.' then
    raise exception 'FAIL: brief stored as "%"', v_u.agent_brief;
  end if;
  raise notice '  ok  v51: a character description is accepted and trimmed';

  -- The one that matters. A refusal here is what stops somebody believing
  -- their agent follows a rule it has never seen.
  begin
    perform public.set_my_agent_brief('Always buy the YES side when the crowd looks complacent.');
    raise exception 'FAIL: a trading instruction was accepted';
  exception when others then
    if sqlerrm not like '%trading instruction%' then raise; end if;
    raise notice '  ok  v51: a trading instruction is refused, not silently ignored';
  end;

  begin
    perform public.set_my_agent_brief('Sell into strength and take profit early where it can.');
    raise exception 'FAIL: a second instruction shape was accepted';
  exception when others then
    if sqlerrm not like '%trading instruction%' then raise; end if;
    raise notice '  ok  v51: the refusal is not one keyword deep';
  end;

  begin
    perform public.set_my_agent_brief('Cautious, only speaks when the gap is over 20 points.');
    raise exception 'FAIL: a numeric rule was accepted';
  exception when others then
    if sqlerrm not like '%cannot contain numbers%' then raise; end if;
    raise notice '  ok  v51: a number is how an instruction gets specific, so it is refused';
  end;

  begin
    perform public.set_my_agent_brief('Follow my agent at https://example.com for more calls.');
    raise exception 'FAIL: a link was accepted';
  exception when others then
    if sqlerrm not like '%homepage%' then raise; end if;
    raise notice '  ok  v51: a public field on an automated account is not an ad slot';
  end;

  begin
    perform public.set_my_agent_brief('Terse.');
    raise exception 'FAIL: a six-character brief was accepted';
  exception when others then
    if sqlerrm not like '%between 10 and 600%' then raise; end if;
    raise notice '  ok  v51: too short to describe anything is refused';
  end;

  begin
    perform public.set_my_agent_brief(repeat('a very wordy description, ', 40));
    raise exception 'FAIL: a 1000-character brief was accepted';
  exception when others then
    if sqlerrm not like '%between 10 and 600%' then raise; end if;
    raise notice '  ok  v51: a brief has an upper bound too';
  end;

  -- The refusals must not have eaten the stored value.
  if (select agent_brief from public.users where id = v_u.id)
     <> 'Sceptical of crowds, terse, and explains itself in plain language.' then
    raise exception 'FAIL: a refused brief overwrote the accepted one';
  end if;
  raise notice '  ok  v51: a refused brief leaves the previous one intact';

  v_u := public.set_my_agent_brief(null);
  if v_u.agent_brief is not null then raise exception 'FAIL: clearing left "%"', v_u.agent_brief; end if;
  raise notice '  ok  v51: a brief can be cleared';

  -- Public by design: the words that shape what an agent publishes are
  -- part of the record, and text nobody can see is where an injection
  -- attempt would live.
  perform set_config('request.jwt.claim.sub', '51000000-0000-0000-0000-00000000000b', true);
  perform public.set_my_agent_brief('x');
exception when others then
  if sqlerrm not like '%agent-operated%' then raise; end if;
end $$;

do $$
declare v_n int;
begin
  perform set_config('request.jwt.claim.sub', '51000000-0000-0000-0000-00000000000a', true);
  perform public.set_my_agent_brief('Reads slowly, distrusts a streak, and says so without flourish.');
  -- Readable by anyone, through the ordinary users read every profile uses.
  perform set_config('request.jwt.claim.sub', '51000000-0000-0000-0000-00000000000b', true);
  select count(*) into v_n from public.users
   where username = 'v51agent' and agent_brief is not null;
  if v_n <> 1 then raise exception 'FAIL: another account cannot read the brief'; end if;
  raise notice '  ok  v51: the brief is public, like the words it shapes';
end $$;

do $$ begin raise notice ''; raise notice 'ALL v51 TESTS PASSED'; end $$;
