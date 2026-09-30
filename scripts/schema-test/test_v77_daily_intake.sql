-- test_v77_daily_intake.sql
--
-- Opens on the thing this table is most likely to become by accident: a
-- news site. A row must carry OUR reading, the source's own text must stay
-- in evidence where it is checkable, and the log must show what was passed
-- over as well as what was taken.

insert into auth.users (id, email, raw_user_meta_data) values
  ('77000000-0000-0000-0000-00000000000a', 'v77planner@foretell.local', '{"username":"v77planner"}'),
  ('77000000-0000-0000-0000-00000000000b', 'v77plain@foretell.local',   '{"username":"v77plain"}'),
  ('77000000-0000-0000-0000-00000000000c', 'v77admin@foretell.local',   '{"username":"v77admin"}')
on conflict do nothing;

update public.users
   set verified_at = now(), created_at = now() - interval '60 days'
 where id::text like '77000000%';
update public.users set can_plan = true  where id = '77000000-0000-0000-0000-00000000000a';
update public.users set can_plan = false, is_admin = false where id = '77000000-0000-0000-0000-00000000000b';
update public.users set is_admin = true  where id = '77000000-0000-0000-0000-00000000000c';

do $$
declare
  v_planner uuid := '77000000-0000-0000-0000-00000000000a';
  v_plain   uuid := '77000000-0000-0000-0000-00000000000b';
  v_admin   uuid := '77000000-0000-0000-0000-00000000000c';
  r  public.intake_items;
  r2 public.intake_items;
  d  public.intake_days;
  v_blob jsonb;
  v_n   int;
  v_txt text;
  v_bool boolean;
  v_today date := (now() at time zone 'utc')::date;
begin
  -- ==================================================================
  -- IT CHOOSES NOTHING. Every read is STABLE -- Postgres enforces that as
  -- read-only -- and none of them reaches into a scoring function. An
  -- intake log that could move a rank would be a second scoring path,
  -- which is the one thing this codebase has no tolerance for.
  -- ==================================================================
  select count(*) into v_n
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public'
     and p.proname in ('intake_calendar', 'intake_for_day', 'intake_day_inputs')
     and p.provolatile = 'v';
  if v_n <> 0 then
    raise exception 'FAIL (v77): % intake read(s) are VOLATILE -- a display read must not be able to write', v_n;
  end if;

  select count(*) into v_n
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public'
     and p.proname in ('intake_calendar', 'intake_for_day', 'intake_day_inputs', 'record_intake_item')
     and (p.prosrc ~* 'score_forecast|forecast_scores|standing_scores|brier_scores|leaderboard|fair_line|skill_score');
  if v_n <> 0 then
    raise exception 'FAIL (v77): an intake function reaches into the scoring path';
  end if;
  raise notice '  ok  the intake log is read-only and touches no score';

  -- ==================================================================
  -- THE CAPABILITY GATE. Recording what the platform noticed is the
  -- record of deciding what it pays attention to, which is what can_plan
  -- already means.
  -- ==================================================================
  perform set_config('request.jwt.claim.sub', v_plain::text, true);
  begin
    perform public.record_intake_item('news', 'headline', 'A thing happened', 'gdelt');
    raise exception 'FAIL (v77): an account without can_plan recorded intake';
  exception when others then
    if sqlerrm like 'FAIL (v77)%' then raise; end if;
    if sqlerrm not like '%not authorized%' then raise; end if;
  end;
  raise notice '  ok  recording intake needs can_plan';

  perform set_config('request.jwt.claim.sub', v_planner::text, true);

  -- ==================================================================
  -- A KIND OUTSIDE THE LIST IS REFUSED. The page groups by kind, so a
  -- free-text one fragments into near-duplicates nobody can filter.
  -- ==================================================================
  begin
    perform public.record_intake_item('news', 'vibes', 'Something felt off today', 'gdelt');
    raise exception 'FAIL (v77): an arbitrary kind was accepted';
  exception when others then
    if sqlerrm like 'FAIL (v77)%' then raise; end if;
    if sqlerrm not like '%violates check%' and sqlerrm not like '%kind%' then raise; end if;
  end;
  raise notice '  ok  a kind outside the reviewed list is refused';

  -- ==================================================================
  -- THE HAPPY PATH, AND THE EVIDENCE RULE. The reading is ours; the
  -- source's own words and figures live in evidence with a URL, so the
  -- interpretation is checkable against the thing interpreted.
  -- ==================================================================
  r := public.record_intake_item(
    'news', 'headline',
    'Coverage of the assembly is heavy enough to price a mention-count question',
    'gdelt', 'https://example.com/story',
    '{"headline": "World leaders gather as assembly opens", "articles": 61, "window_hours": 12}'::jsonb,
    true, 'named in 61 articles in 12h');
  if r.id is null then raise exception 'FAIL (v77): a valid intake row was refused'; end if;
  if r.observed_on <> v_today then
    raise exception 'FAIL (v77): observed_on is % but the UTC day is %', r.observed_on, v_today;
  end if;
  if r.evidence->>'headline' is null then
    raise exception 'FAIL (v77): the source text was not kept in evidence';
  end if;
  raise notice '  ok  a row carries our reading plus the evidence behind it';

  -- ==================================================================
  -- ONE ROW PER (DAY, CATEGORY, KIND, READING). The planner runs hourly
  -- and will see the same story all day; twenty rows for one recurring
  -- headline would read as twenty observations.
  -- ==================================================================
  r2 := public.record_intake_item(
    'news', 'headline',
    '  Coverage of the assembly is heavy enough to price a mention-count question  ',
    'gdelt', 'https://example.com/story',
    '{"headline": "World leaders gather as assembly opens", "articles": 88, "window_hours": 12}'::jsonb,
    false, null);
  if r2.id <> r.id then
    raise exception 'FAIL (v77): the same reading stacked a second row instead of refreshing';
  end if;
  if (r2.evidence->>'articles')::int <> 88 then
    raise exception 'FAIL (v77): a re-sighting did not refresh the evidence (got %)', r2.evidence->>'articles';
  end if;
  -- And selection is sticky in the true direction only: seeing the story
  -- again after acting on it must not un-record that we acted.
  if not r2.selected then
    raise exception 'FAIL (v77): a re-sighting cleared the record that this input was acted on';
  end if;
  raise notice '  ok  a recurring story refreshes one row and keeps the fact it was used';

  -- ==================================================================
  -- WHAT WAS PASSED OVER IS THE INTERESTING HALF. A log of only the
  -- inputs that became markets flatters the planner.
  -- ==================================================================
  perform public.record_intake_item('news', 'headline',
    'A local-interest story with nothing checkable in it', 'gdelt', null,
    '{"headline": "Town fair returns for its ninth year"}'::jsonb, false, 'no checkable quantity');
  perform public.record_intake_item('crypto', 'price_move',
    'Solana moved far enough overnight that tomorrow is genuinely open', 'coingecko', null,
    '{"coin_id": "solana", "change_24h_pct": -7.4}'::jsonb, true, 'largest absolute mover');
  perform public.record_intake_item('crypto', 'price_move',
    'Litecoin barely moved, so a threshold question would answer itself', 'coingecko', null,
    '{"coin_id": "litecoin", "change_24h_pct": 0.3}'::jsonb, false, 'move too small to be a question');
  perform public.record_intake_item('markets', 'untraded_market',
    'A market has been open six hours with nobody taking a position', 'foretell', null,
    '{"participants": 0}'::jsonb, true, 'flagged for another look');

  v_blob := public.intake_day_inputs(v_today);
  if (v_blob->>'items')::int < 5 then
    raise exception 'FAIL (v77): only % items recorded, expected at least 5', v_blob->>'items';
  end if;
  if (v_blob->>'taken')::int >= (v_blob->>'items')::int then
    raise exception 'FAIL (v77): every input reads as taken (% of %) -- the passed-over half is missing',
      v_blob->>'taken', v_blob->>'items';
  end if;
  raise notice '  ok  the log records what was passed over, not only what was used';

  -- ==================================================================
  -- THE DIRECTION WORD IS COMPUTED, NOT LEFT TO THE MODEL. llm.js grounds
  -- numbers and cannot catch a comparison stated backwards -- schema_v52
  -- and v73's lesson, and the reason every phrase here comes from SQL.
  -- ==================================================================
  v_txt := v_blob->>'volume_phrase';
  if v_txt is null then raise exception 'FAIL (v77): no volume_phrase was computed'; end if;
  -- Yesterday has nothing in it, so today must not read as a decrease.
  if v_txt like '%less than%' then
    raise exception 'FAIL (v77): today has % items against 0 yesterday but reads "%"',
      v_blob->>'items', v_txt;
  end if;
  if (v_blob->>'previous_items')::int <> 0 then
    raise exception 'FAIL (v77): fixture drift -- yesterday should be empty';
  end if;
  raise notice '  ok  the day''s direction word is computed and agrees with its own counts';

  -- ==================================================================
  -- THE OVERVIEW RECOMPUTES ITS OWN COUNTS. Numbers printed beside the
  -- prose are the database's, so the two halves cannot disagree.
  -- ==================================================================
  d := public.record_intake_day(v_today, 'Five real inputs, two worth acting on.', true);
  if d.item_count <> (v_blob->>'items')::int then
    raise exception 'FAIL (v77): the overview stored % items but the day has %',
      d.item_count, v_blob->>'items';
  end if;
  if not d.model_written then
    raise exception 'FAIL (v77): model_written was not recorded, so a reader cannot tell who wrote it';
  end if;

  begin
    perform public.record_intake_day(v_today, '   ', false);
    raise exception 'FAIL (v77): an empty overview was accepted';
  exception when others then
    if sqlerrm like 'FAIL (v77)%' then raise; end if;
    if sqlerrm not like '%needs a body%' then raise; end if;
  end;
  raise notice '  ok  an overview recomputes its own counts and refuses to be empty';

  -- ==================================================================
  -- READS ARE ADMIN-ONLY, AND REFUSE RATHER THAN RETURN NOTHING. An empty
  -- list would make "not allowed" and "nothing happened" the same answer.
  -- ==================================================================
  perform set_config('request.jwt.claim.sub', v_plain::text, true);
  begin
    perform public.intake_for_day(v_today);
    raise exception 'FAIL (v77): a non-admin read a day of intake';
  exception when others then
    if sqlerrm like 'FAIL (v77)%' then raise; end if;
    if sqlerrm not like '%admin only%' then raise; end if;
  end;
  begin
    perform * from public.intake_calendar(30);
    raise exception 'FAIL (v77): a non-admin read the intake calendar';
  exception when others then
    if sqlerrm like 'FAIL (v77)%' then raise; end if;
    if sqlerrm not like '%admin only%' then raise; end if;
  end;
  raise notice '  ok  a non-admin is refused rather than handed an empty page';

  -- ==================================================================
  -- THE DAY VIEW, GROUPED. This is what stops the page being one blob:
  -- a day arrives already split by beat, in one round trip.
  -- ==================================================================
  perform set_config('request.jwt.claim.sub', v_admin::text, true);
  v_blob := public.intake_for_day(v_today);
  if (v_blob->>'date')::date <> v_today then
    raise exception 'FAIL (v77): asked for % and got %', v_today, v_blob->>'date';
  end if;
  if jsonb_array_length(v_blob->'categories') < 3 then
    raise exception 'FAIL (v77): a day with news, crypto and markets rows grouped into % categories',
      jsonb_array_length(v_blob->'categories');
  end if;
  if v_blob->'overview'->>'body' is null then
    raise exception 'FAIL (v77): the day view did not carry its own overview';
  end if;
  -- Every entry must carry the evidence, or the reading is unfalsifiable.
  if exists (
    select 1 from jsonb_array_elements(v_blob->'categories') c,
                  jsonb_array_elements(c->'entries') e
     where e->'evidence' is null
  ) then
    raise exception 'FAIL (v77): an entry reached the page with no evidence behind it';
  end if;
  raise notice '  ok  a day arrives grouped by beat, with its overview and its evidence';

  -- Asking for no date gives the most recent day that has something, not
  -- today -- an empty page at 00:30 UTC reads as broken rather than early.
  v_blob := public.intake_for_day(null);
  if v_blob->>'date' is null then
    raise exception 'FAIL (v77): the default day view came back empty while intake exists';
  end if;
  raise notice '  ok  the default view is the latest day with something in it';

  -- ==================================================================
  -- WHICH DAYS ARE COMPLETE AND UNWRITTEN. Today is never offered: a day
  -- still in progress cannot be summarised, and writing it at 09:00 would
  -- freeze a sentence about a third of a day.
  -- ==================================================================
  insert into public.intake_items (observed_on, category, kind, reading, source, recorded_by)
  values (v_today - 2, 'crypto', 'price_move', 'A mover from two days ago', 'coingecko', v_planner)
  on conflict do nothing;

  perform set_config('request.jwt.claim.sub', v_planner::text, true);
  if not exists (select 1 from public.intake_days_awaiting_overview(5) where observed_on = v_today - 2) then
    raise exception 'FAIL (v77): a complete day with no overview was not offered for one';
  end if;

  -- Today must be excluded because it is INCOMPLETE, not because it happens
  -- to have an overview already. Removing today's overview first is what
  -- makes this assertion real: with it in place the `not exists` clause
  -- excluded today whatever the date rule said, and loosening the date
  -- comparison to `<=` still passed. Found by falsifying, which is the only
  -- reason it is written this way.
  delete from public.intake_days where observed_on = v_today;
  if exists (select 1 from public.intake_days_awaiting_overview(5) where observed_on = v_today) then
    raise exception 'FAIL (v77): today was offered for an overview while it is still in progress';
  end if;
  -- Put it back, so the day-view assertions above stay true of the fixture.
  perform public.record_intake_day(v_today, 'Five real inputs, two worth acting on.', true);
  raise notice '  ok  today is excluded for being incomplete, not for already being written';

  -- ==================================================================
  -- PRUNING keeps the window and nothing else. Ungated and deterministic,
  -- same shape as prune_expired_directives().
  -- ==================================================================
  insert into public.intake_items (observed_on, category, kind, reading, source, recorded_by)
  values (v_today - 400, 'news', 'headline', 'Something from long ago', 'gdelt', v_planner)
  on conflict do nothing;
  select count(*) into v_n from public.intake_items where observed_on >= v_today - 2;
  perform public.prune_intake_items(120);
  if exists (select 1 from public.intake_items where observed_on = v_today - 400) then
    raise exception 'FAIL (v77): pruning left a row far outside the window';
  end if;

  if (select count(*) from public.intake_items where observed_on >= v_today - 2) <> v_n then
    raise exception 'FAIL (v77): pruning took a row inside the window';
  end if;
  raise notice '  ok  pruning takes what is outside the window and spares what is in it';

  perform set_config('request.jwt.claim.sub', '', true);
end $$;

-- The table itself is reachable only through those functions. schema_v13's
-- default-privileges rule grants SELECT on every new table automatically,
-- which is right for a public one and wrong here -- the same cleanup
-- schema_v56 had to do for cron_runs and model_calls.
do $$
declare v_n int;
begin
  select count(*) into v_n from pg_policies
   where schemaname = 'public' and tablename in ('intake_items', 'intake_days');
  if v_n <> 0 then
    raise exception 'FAIL (v77): intake tables carry % policy/policies -- they should be function-only', v_n;
  end if;

  select count(*) into v_n from information_schema.role_table_grants
   where table_schema = 'public' and table_name in ('intake_items', 'intake_days')
     and grantee in ('anon', 'authenticated');
  if v_n <> 0 then
    raise exception 'FAIL (v77): anon/authenticated hold % grant(s) on the intake tables', v_n;
  end if;
  raise notice '  ok  the intake tables are reachable only through their gated functions';
end $$;

-- Fixture cleanup: the harness shares one database, and an intake row dated
-- today would show up in any later test that counts them.
delete from public.intake_days where observed_on >= (now() at time zone 'utc')::date - 3;
delete from public.intake_items where recorded_by::text like '77000000%';
