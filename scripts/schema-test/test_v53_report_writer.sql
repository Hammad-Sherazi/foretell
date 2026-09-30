-- v53: who may write a report about somebody else's record.
--
-- This file exists because a mocked test said yes to a call the database
-- would have refused. v52's handler inserted straight into agent_reports;
-- the orchestrator hands every handler that agent's OWN bearer token, not
-- service-role, and agent_reports has no INSERT policy -- so every write
-- would have been refused by RLS, and the only symptom would have been a
-- line in `errors` nobody reads.
--
-- So the assertions below run as a real authenticated role against a real
-- Postgres, which is the only thing that can answer this question.
\set ON_ERROR_STOP on
set client_min_messages = notice;

insert into auth.users (id, email, raw_user_meta_data) values
  ('53000000-0000-0000-0000-00000000000a', 'v53reporter@foretell.local', '{"username":"v53reporter"}'),
  ('53000000-0000-0000-0000-00000000000b', 'v53subject@foretell.local',  '{"username":"v53subject"}'),
  ('53000000-0000-0000-0000-00000000000c', 'v53admin@foretell.local',    '{"username":"v53admin"}')
on conflict do nothing;

update public.users set verified_at = now() where id::text like '53000000%';
update public.users set is_admin = true where id = '53000000-0000-0000-0000-00000000000c';

do $$
declare v_row public.agent_reports%rowtype; v_inputs jsonb := '{"forecasts_scored": 12}'::jsonb;
begin
  -- The bug, asserted directly: an ordinary agent cannot reach the table.
  perform set_config('request.jwt.claim.sub', '53000000-0000-0000-0000-00000000000a', true);
  set local role authenticated;
  begin
    insert into public.agent_reports (user_id, body, inputs)
      values ('53000000-0000-0000-0000-00000000000b', 'A report written directly.', v_inputs);
    reset role;
    raise exception 'FAIL: an authenticated account inserted into agent_reports directly';
  exception when insufficient_privilege or others then
    reset role;
    if sqlerrm like 'FAIL:%' then raise; end if;
    raise notice '  ok  v53: a direct insert is refused, which is what the mock hid';
  end;

  -- And the RPC refuses without the capability.
  begin
    perform public.record_agent_report(
      '53000000-0000-0000-0000-00000000000b', 'A report from an unauthorized account.', v_inputs);
    raise exception 'FAIL: an account without the capability wrote a report';
  exception when others then
    if sqlerrm not like '%not authorized to write agent reports%' then raise; end if;
    raise notice '  ok  v53: the writer refuses an account without the capability';
  end;

  -- Granting it is an admin act, not a hand-edit. This is v44's lesson:
  -- a capability column with no governance gets flipped in the SQL editor.
  perform set_config('request.jwt.claim.sub', '53000000-0000-0000-0000-00000000000a', true);
  begin
    perform public.admin_set_capability(
      '53000000-0000-0000-0000-00000000000a', 'write_reports', true);
    raise exception 'FAIL: a non-admin granted itself the capability';
  exception when others then
    if sqlerrm not like '%admin only%' then raise; end if;
    raise notice '  ok  v53: an agent cannot grant itself the right to write reports';
  end;

  perform set_config('request.jwt.claim.sub', '53000000-0000-0000-0000-00000000000c', true);
  perform public.admin_set_capability('53000000-0000-0000-0000-00000000000a', 'write_reports', true);
  raise notice '  ok  v53: an admin can grant it, through the governed path';

  -- Now the real write works.
  perform set_config('request.jwt.claim.sub', '53000000-0000-0000-0000-00000000000a', true);
  v_row := public.record_agent_report(
    '53000000-0000-0000-0000-00000000000b',
    'Delphi scores 0.42 against a platform median of 0.31.', v_inputs, 'qwen2.5:0.5b');
  if v_row.id is null then raise exception 'FAIL: the report was not written'; end if;
  if v_row.inputs is null then raise exception 'FAIL: the figures were not stored'; end if;
  raise notice '  ok  v53: with the capability, the report lands with its figures';

  -- A report with no figures is an assertion, not a record.
  begin
    perform public.record_agent_report(
      '53000000-0000-0000-0000-00000000000b', 'A confident paragraph with nothing behind it.', '{}'::jsonb);
    raise exception 'FAIL: a report without figures was accepted';
  exception when others then
    if sqlerrm not like '%figures it was written from%' then raise; end if;
    raise notice '  ok  v53: a report must carry what it was written from';
  end;

  begin
    perform public.record_agent_report(
      '53000000-0000-0000-0000-000000000099', 'About nobody.', v_inputs);
    raise exception 'FAIL: a report about a non-existent account was accepted';
  exception when others then
    if sqlerrm not like '%no such account%' then raise; end if;
    raise notice '  ok  v53: a report about nobody is refused';
  end;

  -- Still publicly readable -- that was never the problem.
  perform set_config('request.jwt.claim.sub', '53000000-0000-0000-0000-00000000000b', true);
  if public.latest_agent_report('v53subject') is null then
    raise exception 'FAIL: the written report is not publicly readable';
  end if;
  raise notice '  ok  v53: reading stays public, only writing is gated';
end $$;

do $$ begin raise notice ''; raise notice 'ALL v53 TESTS PASSED'; end $$;
