-- test_v119_pipeline_safeguards.sql
--
-- The abort log, changes of mind waiting for a person, and one use per story.

insert into auth.users (id, email, raw_user_meta_data) values
  ('11900000-0000-0000-0000-00000000000a', 'v119a@foretell.local', '{"username":"v119a"}'),
  ('11900000-0000-0000-0000-00000000000b', 'v119b@foretell.local', '{"username":"v119b"}'),
  ('11900000-0000-0000-0000-00000000000c', 'v119c@foretell.local', '{"username":"v119c"}'),
  ('11900000-0000-0000-0000-00000000000d', 'v119d@foretell.local', '{"username":"v119d"}')
on conflict do nothing;
update public.users set is_agent_operated = true where id in ('11900000-0000-0000-0000-00000000000a', '11900000-0000-0000-0000-00000000000b');
update public.users set can_plan = true where id = '11900000-0000-0000-0000-00000000000b';
update public.users set is_admin = true where id = '11900000-0000-0000-0000-00000000000d';

do $$
declare
  a uuid := '11900000-0000-0000-0000-00000000000a'; b uuid := '11900000-0000-0000-0000-00000000000b';
  c uuid := '11900000-0000-0000-0000-00000000000c'; d uuid := '11900000-0000-0000-0000-00000000000d';
  k text := 'news_' || repeat('a', 24);
  v_m uuid; v_n int; v_before bigint; v_after bigint; r public.pipeline_aborts; rv public.reversal_reviews; v_ok boolean;
  procedure_failed boolean;
begin
  insert into public.markets (question, creator_id) values ('v119 market', d) returning id into v_m;
  select sum(balance) into v_before from public.users;

  perform set_config('request.jwt.claim.sub', a::text, true);
  r := public.record_pipeline_abort(v_m, 'low_confidence', 'first');
  r := public.record_pipeline_abort(v_m, 'low_confidence', 'second');
  perform public.record_pipeline_abort(v_m, 'reversal', 'x');
  perform public.record_pipeline_abort(null, 'model_timeout', 'x');
  r := public.record_pipeline_abort(null, 'model_timeout', 'x');
  select count(*) into v_n from public.pipeline_aborts where user_id = a;
  if v_n <> 3 or r.times <> 2 then raise exception 'FAIL (v119): % rows, last counted %', v_n, r.times; end if;
  raise notice '  ok  the same refusal is one row a day, counted';

  procedure_failed := false;
  begin perform public.record_pipeline_abort(v_m, 'felt_like_it', 'x'); exception when check_violation then procedure_failed := true; end;
  if not procedure_failed then raise exception 'FAIL (v119): a reason off the list was stored'; end if;
  raise notice '  ok  only a listed reason can be logged';

  perform set_config('request.jwt.claim.sub', c::text, true);
  procedure_failed := false;
  begin perform public.record_pipeline_abort(v_m, 'reversal', 'x'); exception when others then procedure_failed := sqlerrm like '%declared agent%'; end;
  if not procedure_failed then raise exception 'FAIL (v119): a person wrote to the pipeline log'; end if;
  raise notice '  ok  only an agent writes to the log';

  -- reversals
  perform set_config('request.jwt.claim.sub', a::text, true);
  rv := public.flag_reversal(v_m, 'YES', 'one');
  rv := public.flag_reversal(v_m, 'YES', 'two');
  select count(*) into v_n from public.reversal_reviews where user_id = a and status = 'pending';
  if v_n <> 1 or rv.detail <> 'two' then raise exception 'FAIL (v119): % pending, detail %', v_n, rv.detail; end if;
  raise notice '  ok  one change of mind is one review';

  procedure_failed := false;
  begin perform public.review_reversal(rv.id, true); exception when others then procedure_failed := sqlerrm = 'admin only'; end;
  if not procedure_failed then raise exception 'FAIL (v119): an agent allowed its own reversal'; end if;
  raise notice '  ok  an agent cannot allow its own reversal';

  perform set_config('request.jwt.claim.sub', d::text, true);
  rv := public.review_reversal(rv.id, true);
  if rv.status <> 'allowed' or rv.reviewed_by <> d or rv.reviewed_at is null then raise exception 'FAIL (v119): review not recorded'; end if;
  procedure_failed := false;
  begin perform public.review_reversal(rv.id, false); exception when others then procedure_failed := sqlerrm like 'no such reversal%'; end;
  if not procedure_failed then raise exception 'FAIL (v119): a decided review was decided again'; end if;
  select count(*) into v_n from public.orders where market_id = v_m;
  if v_n <> 0 then raise exception 'FAIL (v119): allowing a reversal placed an order'; end if;
  raise notice '  ok  an admin decides once, and deciding places nothing';

  -- stories
  perform set_config('request.jwt.claim.sub', a::text, true);
  procedure_failed := false;
  begin perform public.claim_feed_item(k); exception when others then procedure_failed := sqlerrm like '%turn news into markets%'; end;
  if not procedure_failed then raise exception 'FAIL (v119): any agent can use up the day''s stories'; end if;
  raise notice '  ok  only an agent that turns news into markets claims a story';

  perform set_config('request.jwt.claim.sub', b::text, true);
  if not public.claim_feed_item(k, 'https://a.com/1', now()) then raise exception 'FAIL (v119): the first claim was refused'; end if;
  if public.claim_feed_item(k) then raise exception 'FAIL (v119): a story was claimed twice'; end if;
  update public.feed_items_used set used_at = now() - interval '8 days' where item_id = k;
  if not public.claim_feed_item(k) then raise exception 'FAIL (v119): a week-old headline could not come round again'; end if;
  if public.claim_feed_item(k) then raise exception 'FAIL (v119): a renewed story was claimed twice'; end if;
  raise notice '  ok  a story is claimed once, and may come round again after a week';

  select sum(balance) into v_after from public.users;
  if v_before is distinct from v_after then raise exception 'FAIL (v119): a balance changed'; end if;
  if has_table_privilege('authenticated', 'public.pipeline_aborts', 'insert') and not (select relrowsecurity from pg_class where oid = 'public.pipeline_aborts'::regclass) then
    raise exception 'FAIL (v119): the log can be written directly'; end if;
  if has_function_privilege('anon', 'public.review_reversal(uuid, boolean)', 'execute') then raise exception 'FAIL (v119): anon can review'; end if;
  raise notice '  ok  no balance moved, and the tables are closed to direct writes';
end $$;
