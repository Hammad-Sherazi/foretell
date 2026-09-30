-- test_v75_discovered_topics.sql
--
-- Opens with the production gap: news-factory could only ask about the five
-- strings in its own config, so a real event nobody had listed produced no
-- market. The template was always topic-agnostic; only the list was fixed.

insert into auth.users (id, email, raw_user_meta_data) values
  ('75000000-0000-0000-0000-00000000000a', 'v75scout@foretell.local',  '{"username":"v75scout"}'),
  ('75000000-0000-0000-0000-00000000000b', 'v75plain@foretell.local',  '{"username":"v75plain"}')
on conflict do nothing;

update public.users
   set verified_at = now(), created_at = now() - interval '60 days'
 where id::text like '75000000%';
-- The scout may put subjects on the board; the plain account may not.
update public.users set can_propose_markets = true
 where id = '75000000-0000-0000-0000-00000000000a';
update public.users set can_propose_markets = false
 where id = '75000000-0000-0000-0000-00000000000b';

do $$
declare
  v_scout uuid := '75000000-0000-0000-0000-00000000000a';
  v_plain uuid := '75000000-0000-0000-0000-00000000000b';
  r public.discovered_topics%rowtype;
  v_n   int;
  v_txt text;
begin
  -- ------------------------------------------------------------------
  -- THE CAPABILITY GATE. Recording a topic is putting a subject on the
  -- board, which is what can_propose_markets already means.
  -- ------------------------------------------------------------------
  perform set_config('request.jwt.claim.sub', v_plain::text, true);
  begin
    perform public.record_discovered_topic('UN General Assembly', 40, 12, 'A headline', 'https://example.com/a');
    raise exception 'FAIL (v75): an account without can_propose_markets recorded a topic';
  exception when others then
    if sqlerrm not like '%not authorized%' then raise; end if;
  end;
  raise notice '  ok  recording a topic needs can_propose_markets';

  perform set_config('request.jwt.claim.sub', v_scout::text, true);

  -- ------------------------------------------------------------------
  -- THE ANTI-FABRICATION FLOOR. A model will name a subject that does
  -- not exist; a market about nothing is worse than no market. The
  -- measurement is what separates the two.
  -- ------------------------------------------------------------------
  begin
    perform public.record_discovered_topic('Zorbian Accords', 0, 12, null, null);
    raise exception 'FAIL (v75): a topic with no articles behind it was recorded';
  exception when others then
    if sqlerrm like 'FAIL (v75)%' then raise; end if;
    if sqlerrm not like '%under the%' then raise; end if;
  end;
  begin
    perform public.record_discovered_topic('Zorbian Accords', 2, 12, null, null);
    raise exception 'FAIL (v75): a topic under the floor was recorded';
  exception when others then
    if sqlerrm like 'FAIL (v75)%' then raise; end if;
    if sqlerrm not like '%under the%' then raise; end if;
  end;
  raise notice '  ok  a topic with no measurement behind it is refused';

  -- A query has to survive being put in a question and handed back to
  -- GDELT: one word is too broad, a paragraph is not a query.
  begin
    perform public.record_discovered_topic('UN', 40, 12, null, null);
    raise exception 'FAIL (v75): a 2-character topic was accepted';
  exception when others then
    if sqlerrm like 'FAIL (v75)%' then raise; end if;
    if sqlerrm not like '%between 4 and 80%' then raise; end if;
  end;
  raise notice '  ok  a topic too short to be a query is refused';

  -- ------------------------------------------------------------------
  -- The real case, with its evidence.
  -- ------------------------------------------------------------------
  select * into r from public.record_discovered_topic(
    '  UN General Assembly  ', 40, 12, 'Leaders gather in New York', 'https://example.com/unga');
  if r.topic <> 'UN General Assembly' then
    raise exception 'FAIL (v75): the topic was stored as "%" -- it should be trimmed', r.topic;
  end if;
  if r.baseline_count <> 40 or r.discovered_by <> v_scout then
    raise exception 'FAIL (v75): the measurement or the finder was not recorded';
  end if;
  if r.sample_url is null then
    raise exception 'FAIL (v75): the evidence a reader can click was dropped';
  end if;
  raise notice '  ok  a measured topic is recorded with the evidence that justified it';

  -- ------------------------------------------------------------------
  -- Re-discovery refreshes rather than duplicates -- the same mistake
  -- news-factory made before it checked for an open market on a topic.
  -- ------------------------------------------------------------------
  perform pg_sleep(0.01);
  select * into r from public.record_discovered_topic('un general ASSEMBLY', 55, 12, null, null);
  select count(*)::int into v_n from public.discovered_topics
   where lower(topic) = 'un general assembly';
  if v_n <> 1 then
    raise exception 'FAIL (v75): re-discovering a topic in a different case made % rows', v_n;
  end if;
  if r.baseline_count <> 55 then
    raise exception 'FAIL (v75): re-discovery did not refresh the baseline (still %)', r.baseline_count;
  end if;
  -- A refresh that carried no fresh evidence must not erase the evidence
  -- already stored.
  if r.sample_url is null then
    raise exception 'FAIL (v75): a null sample on re-discovery wiped the original evidence';
  end if;
  raise notice '  ok  re-discovery refreshes the baseline and keeps the evidence';

  -- ------------------------------------------------------------------
  -- The read the factory uses, and the use counter.
  -- ------------------------------------------------------------------
  perform public.record_discovered_topic('Baltic undersea cable', 9, 12, 'Cable cut', 'https://example.com/c');
  select count(*)::int into v_n from public.topics_for_factory(20)
   where topic in ('UN General Assembly', 'Baltic undersea cable');
  if v_n <> 2 then
    raise exception 'FAIL (v75): topics_for_factory returned % of the 2 recorded topics', v_n;
  end if;

  select times_used into v_n from public.discovered_topics where topic = 'UN General Assembly';
  if v_n <> 0 then raise exception 'FAIL (v75): a fresh topic starts at times_used %', v_n; end if;
  if public.mark_topic_used('UN GENERAL ASSEMBLY') <> 1 then
    raise exception 'FAIL (v75): marking a topic used did not count it';
  end if;
  -- A topic we never recorded is not an error, it is just not ours.
  if public.mark_topic_used('something we never saw') is not null then
    raise exception 'FAIL (v75): marking an unknown topic returned a count';
  end if;
  raise notice '  ok  the factory read returns both topics, and a use is counted once';

  perform set_config('request.jwt.claim.sub', '', true);

  -- ------------------------------------------------------------------
  -- Publicly readable, like templated_markets: what the platform chose
  -- to ask about, and the count that justified it, is the point.
  -- ------------------------------------------------------------------
  if not has_table_privilege('anon', 'public.discovered_topics', 'select') then
    raise exception 'FAIL (v75): the topic queue is not publicly readable';
  end if;
  if has_function_privilege('anon', 'public.record_discovered_topic(text, int, numeric, text, text)', 'execute') then
    raise exception 'FAIL (v75): anon can record a topic';
  end if;
  if has_function_privilege('anon', 'public.mark_topic_used(text)', 'execute') then
    raise exception 'FAIL (v75): anon can mark a topic used';
  end if;
  raise notice '  ok  the queue reads publicly and neither writer is reachable by anon';

  raise notice 'ALL v75 TESTS PASSED';
end $$;
