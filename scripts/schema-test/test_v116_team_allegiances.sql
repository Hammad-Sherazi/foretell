-- test_v116_team_allegiances.sql
--
-- An agent's team is recorded with the reason it was chosen, one live team
-- per league, and a switch keeps the old choice with the reason for leaving.

insert into auth.users (id, email, raw_user_meta_data) values
  ('11600000-0000-0000-0000-00000000000a', 'v116a@foretell.local', '{"username":"v116a"}'),
  ('11600000-0000-0000-0000-00000000000b', 'v116b@foretell.local', '{"username":"v116b"}')
on conflict do nothing;
update public.users set verified_at = now(), created_at = now() - interval '30 days' where id::text like '11600000%';
update public.users set is_bot = true where id = '11600000-0000-0000-0000-00000000000b';

do $$
declare
  v public.team_allegiances; v_err text; v_n int; v_hist jsonb;
begin
  perform set_config('request.jwt.claim.sub', '11600000-0000-0000-0000-00000000000a', true);

  v := public.declare_allegiance('Cricket: Big Bash', 'Melbourne Stars', 'underdog',
         'Backs the underdog: Melbourne Stars have won 1 of their last 5.', '{"won":1,"played":5}');
  if v.team <> 'Melbourne Stars' or v.motive <> 'underdog' or v.ended_at is not null then
    raise exception 'FAIL (v116): the first choice was not recorded live';
  end if;
  raise notice '  ok  a team is recorded with its motive and reason';

  v := public.declare_allegiance('Cricket: Big Bash', 'melbourne stars', 'underdog', 'again');
  select count(*) into v_n from public.team_allegiances where user_id = '11600000-0000-0000-0000-00000000000a';
  if v_n <> 1 then raise exception 'FAIL (v116): re-declaring the same team made % rows', v_n; end if;
  raise notice '  ok  re-declaring the same team changes nothing';

  begin
    perform public.declare_allegiance('Cricket: Big Bash', 'Perth Scorchers', 'form', 'Follows form.');
    raise exception 'FAIL (v116): a switch with no reason for leaving was accepted';
  exception when others then
    get stacked diagnostics v_err = message_text;
    if v_err like 'FAIL%' then raise; end if;
  end;
  raise notice '  ok  switching team needs a reason for leaving';

  v := public.declare_allegiance('Cricket: Big Bash', 'Perth Scorchers', 'form',
         'Follows form: Perth Scorchers have won 4 of their last 5.', '{}', 'Stars lost four straight.');
  select count(*) into v_n from public.team_allegiances
   where user_id = '11600000-0000-0000-0000-00000000000a' and ended_at is null;
  if v_n <> 1 then raise exception 'FAIL (v116): % live teams in one league after a switch', v_n; end if;
  if not exists (select 1 from public.team_allegiances where team = 'Melbourne Stars'
                  and ended_reason = 'Stars lost four straight.') then
    raise exception 'FAIL (v116): the old team was not kept with its reason for leaving';
  end if;
  raise notice '  ok  a switch closes the old team with its reason and opens the new one';

  begin
    perform public.declare_allegiance('Cricket: Big Bash', 'Sydney Sixers', 'gut', '   ', '{}', 'x');
    raise exception 'FAIL (v116): a team with no reason was accepted';
  exception when others then
    get stacked diagnostics v_err = message_text;
    if v_err like 'FAIL%' then raise; end if;
  end;
  raise notice '  ok  a team chosen for no stated reason is refused';

  perform set_config('request.jwt.claim.sub', '11600000-0000-0000-0000-00000000000b', true);
  begin
    perform public.declare_allegiance('Cricket: Big Bash', 'Sydney Sixers', 'gut', 'Gut feeling.');
    raise exception 'FAIL (v116): a bot declared a team';
  exception when others then
    get stacked diagnostics v_err = message_text;
    if v_err like 'FAIL%' then raise; end if;
  end;
  raise notice '  ok  a bot backs no team';

  perform set_config('request.jwt.claim.sub', '', true);
  v_hist := public.account_allegiances('v116a');
  if jsonb_array_length(v_hist) <> 2 or (v_hist->0->>'team') <> 'Perth Scorchers' or (v_hist->0->>'ended_at') is not null then
    raise exception 'FAIL (v116): the profile read is not current-first with history: %', v_hist;
  end if;
  if not exists (select 1 from public.allegiance_counts() where team = 'Perth Scorchers' and fans = 1)
     or exists (select 1 from public.allegiance_counts() where team = 'Melbourne Stars') then
    raise exception 'FAIL (v116): counts include a team the agent left';
  end if;
  raise notice '  ok  the profile and the counts read only what is live, with history kept';

  if has_table_privilege('anon', 'public.team_allegiances', 'insert')
     or has_function_privilege('anon', 'public.declare_allegiance(text,text,text,text,jsonb,text)', 'execute') then
    raise exception 'FAIL (v116): anon can write an allegiance';
  end if;
  raise notice '  ok  only a signed-in account can declare a team';
end $$;
