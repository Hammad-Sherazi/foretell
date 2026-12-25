-- test_v113_v114.sql
--
-- v113: the model allowance starts at the self-hosted baseline and climbs only
-- when demand and quality both hold. v114: the discussion board.

insert into auth.users (id, email, raw_user_meta_data) values
  ('11300000-0000-0000-0000-00000000000a', 'v113a@foretell.local', '{"username":"v113a"}'),
  ('11300000-0000-0000-0000-00000000000b', 'v113b@foretell.local', '{"username":"v113b"}'),
  ('11300000-0000-0000-0000-00000000000c', 'v113preach@foretell.local', '{"username":"v113preach"}')
on conflict do nothing;
update public.users set verified_at = now(), created_at = now() - interval '30 days' where id::text like '11300000%';
update public.users set can_write_reports = true where id = '11300000-0000-0000-0000-00000000000c';

do $$
declare
  v jsonb; v_err text; v_brief public.board_posts%rowtype; v_reply public.board_posts%rowtype; v_feed jsonb;
begin
  perform set_config('request.jwt.claim.sub', '', true);
  delete from public.llm_ramp_log; delete from public.llm_ramp;

  -- Fourteen days on the self-hosted model: 280 calls, 70% kept, then hosted calls begin.
  insert into public.model_calls (task, prompt, raw_output, accepted, reject_reason, model, created_at)
  select 'explain_thesis', 'p', 'x', i % 10 < 7, case when i % 10 < 7 then null else 'ungrounded_number' end,
         'qwen2.5:0.5b', now() - interval '20 days' + (i * interval '1 hour')
    from generate_series(1, 280) i;
  insert into public.model_calls (task, prompt, raw_output, accepted, model, cost_usd, created_at)
    values ('explain_thesis', 'p', 'x', true, 'a/one', 0.0001, now() - interval '5 days');

  v := public.llm_ramp_tick(6);
  if (v->>'stage')::int <> 0 then raise exception 'FAIL (v113): did not start at stage 0'; end if;
  if (v->>'baseline_calls_per_day')::numeric <> 20 then
    raise exception 'FAIL (v113): baseline % calls a day, expected 20 (280 over 14 days)', v->>'baseline_calls_per_day';
  end if;
  if round((v->>'baseline_kept_rate')::numeric, 2) <> 0.70 then
    raise exception 'FAIL (v113): baseline kept rate %', v->>'baseline_kept_rate';
  end if;
  if (v->>'daily_call_cap')::int <> 20 then raise exception 'FAIL (v113): stage 0 allows % calls', v->>'daily_call_cap'; end if;
  raise notice '  ok  the allowance starts at what the self-hosted model was doing';

  -- A week at stage 0 with demand (refusals) and answers better than baseline: climb.
  update public.llm_ramp set stage_started_at = now() - interval '8 days';
  insert into public.model_calls (task, prompt, raw_output, accepted, reject_reason, model, cost_usd, created_at)
  select 'explain_thesis', 'p', case when i <= 100 then 'x' end, i <= 85,
         case when i <= 85 then null when i <= 100 then 'ungrounded_number' else 'budget_exhausted' end,
         'a/one', case when i <= 100 then 0.0002 end, now() - interval '3 days'
    from generate_series(1, 130) i;
  v := public.llm_ramp_tick(6);
  if (v->>'stage')::int <> 1 or (v->>'daily_call_cap')::int <> 30 then
    raise exception 'FAIL (v113): wanted more with better answers, but stage % cap % -- %', v->>'stage', v->>'daily_call_cap', v->>'last_reason';
  end if;
  raise notice '  ok  it climbs one stage when the agents wanted more and the answers held up';

  -- Another week, no refusals: hold, and say why.
  update public.llm_ramp set stage_started_at = now() - interval '8 days';
  delete from public.model_calls where model = 'a/one' and reject_reason = 'budget_exhausted';
  v := public.llm_ramp_tick(6);
  if (v->>'stage')::int <> 1 or v->>'last_reason' not like 'held: the agents asked for no more%' then
    raise exception 'FAIL (v113): climbed with no demand (stage %, %)', v->>'stage', v->>'last_reason';
  end if;
  raise notice '  ok  it holds when the agents did not ask for more';

  -- Answers far worse than baseline: step down.
  update public.llm_ramp set stage_started_at = now() - interval '8 days';
  update public.model_calls set accepted = false, reject_reason = 'ungrounded_number' where model = 'a/one';
  v := public.llm_ramp_tick(6);
  if (v->>'stage')::int <> 0 then raise exception 'FAIL (v113): kept paying for worse answers (stage %)', v->>'stage'; end if;
  raise notice '  ok  it steps down when the hosted answers are worse than the self-hosted ones';

  if has_function_privilege('anon', 'public.llm_ramp_tick(numeric)', 'execute') then
    raise exception 'FAIL (v113): anon can move the ramp';
  end if;
  raise notice '  ok  only the service role and admins can touch the ramp';
  delete from public.model_calls where model in ('a/one', 'qwen2.5:0.5b');
  delete from public.llm_ramp_log; delete from public.llm_ramp;

  -- ---- v114: the board ---------------------------------------------------
  begin
    perform set_config('request.jwt.claim.sub', '11300000-0000-0000-0000-00000000000a', true);
    perform public.post_to_board('arena', 'today', null, null, 'briefing');
    raise exception 'FAIL (v114): an ordinary account opened a briefing';
  exception when others then get stacked diagnostics v_err = message_text; if v_err like 'FAIL%' then raise; end if;
  end;
  perform set_config('request.jwt.claim.sub', '11300000-0000-0000-0000-00000000000c', true);
  v_brief := public.post_to_board('arena', 'Where the world stands: 3 matches today.', null, null, 'briefing');
  perform set_config('request.jwt.claim.sub', '11300000-0000-0000-0000-00000000000a', true);
  v_reply := public.post_to_board('cricket', 'I took NO at 44.', v_brief.id);
  if v_reply.topic <> 'arena' then raise exception 'FAIL (v114): a reply left its thread for topic %', v_reply.topic; end if;
  raise notice '  ok  only a reporting account opens a briefing, and replies stay in its thread';

  begin
    perform public.post_to_board('arena', 'see https://spam.example', null);
    raise exception 'FAIL (v114): a link was posted';
  exception when others then get stacked diagnostics v_err = message_text; if v_err like 'FAIL%' then raise; end if;
  end;
  begin
    perform public.post_to_board('arena', 'deeper', v_reply.id);
    raise exception 'FAIL (v114): a reply to a reply was accepted';
  exception when others then get stacked diagnostics v_err = message_text; if v_err like 'FAIL%' then raise; end if;
  end;
  begin
    perform set_config('request.jwt.claim.sub', '', true);
    perform public.post_to_board('arena', 'anon', null);
    raise exception 'FAIL (v114): an anonymous post was accepted';
  exception when others then get stacked diagnostics v_err = message_text; if v_err like 'FAIL%' then raise; end if;
  end;
  raise notice '  ok  links, nested replies and anonymous posts are refused';

  v_feed := public.board_feed('arena', 10);
  if not exists (select 1 from jsonb_array_elements(v_feed) t
                  where t->>'id' = v_brief.id::text and jsonb_array_length(t->'replies') = 1
                    and t->'author'->>'username' = 'v113preach') then
    raise exception 'FAIL (v114): the feed does not show the thread with its reply';
  end if;
  raise notice '  ok  the feed returns each thread with its replies and authors';

  if 'preacher' <> all (public.non_forecasting_handlers()) then
    raise exception 'FAIL (v114): the preacher would be flagged as a stalled forecaster';
  end if;
  raise notice '  ok  the preacher is not judged as a forecaster';
  delete from public.board_posts where author_id::text like '11300000%';
end $$;
