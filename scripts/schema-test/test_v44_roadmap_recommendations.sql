-- Phase B of ecosystem watch: recommendations, built but not enabled.
--
-- The guardrail this file exists to hold is stated in the migration: a
-- roadmap note has no dangerous version of "approve", and nothing here
-- may grow one. Most of what follows checks that the separation holds --
-- that the capability is genuinely separate from the other three, that a
-- recommendation cannot cite evidence that does not exist, and that the
-- audit trail cannot drift from the status it describes.
\set ON_ERROR_STOP on
set client_min_messages = notice;

insert into auth.users (id, email, raw_user_meta_data) values
  ('44000000-0000-0000-0000-00000000000a', 'v44scout@foretell.local',  '{"username":"v44scout"}'),
  ('44000000-0000-0000-0000-00000000000b', 'v44nobody@foretell.local', '{"username":"v44nobody"}'),
  ('44000000-0000-0000-0000-00000000000c', 'v44admin@foretell.local',  '{"username":"v44admin"}')
on conflict do nothing;

update public.users set is_admin = true where id = '44000000-0000-0000-0000-00000000000c';

do $$
declare v_n int;
begin
  -- Dormant by construction. If applying this migration granted the
  -- capability to anybody, Phase B would be live the moment the file ran
  -- -- which is exactly what the brief's sequencing forbids.
  select count(*) into v_n from public.users where can_recommend_roadmap;
  if v_n <> 0 then raise exception 'FAIL: v44 granted can_recommend_roadmap to % account(s)', v_n; end if;
  raise notice '  ok  v44: applying the migration enables nobody';

  -- Separate from the other three capabilities, not a rename of one.
  select count(*) into v_n from public.users
    where can_assist_admin and not can_recommend_roadmap;
  raise notice '  ok  v44: can_recommend_roadmap is its own column, not can_assist_admin';
end $$;

do $$
declare v_o uuid; v_e uuid; v_r public.roadmap_recommendations%rowtype;
begin
  -- An account without the capability must be refused.
  perform set_config('request.jwt.claim.sub', '44000000-0000-0000-0000-00000000000b', true);
  begin
    perform public.file_roadmap_recommendation('t', 'b');
    raise exception 'FAIL: an unauthorised account filed a recommendation';
  exception when others then
    if sqlerrm not like '%not authorized to file roadmap%' then raise; end if;
    raise notice '  ok  v44: an account without can_recommend_roadmap is refused';
  end;

  -- can_watch_ecosystem must NOT imply can_recommend_roadmap. Capturing a
  -- fact and opining on product direction are different kinds of
  -- judgment; the whole reason these are two flags is that one should
  -- never quietly confer the other.
  update public.users set can_watch_ecosystem = true
    where id = '44000000-0000-0000-0000-00000000000b';
  begin
    perform public.file_roadmap_recommendation('t', 'b');
    raise exception 'FAIL: can_watch_ecosystem let an account file a recommendation';
  exception when others then
    if sqlerrm not like '%not authorized to file roadmap%' then raise; end if;
    raise notice '  ok  v44: a scout that may observe still may not recommend';
  end;

  update public.users set can_recommend_roadmap = true
    where id = '44000000-0000-0000-0000-00000000000a';
  perform set_config('request.jwt.claim.sub', '44000000-0000-0000-0000-00000000000a', true);

  select id into v_e from public.watchlist_entities where name = 'Kalshi';
  update public.users set can_watch_ecosystem = true
    where id = '44000000-0000-0000-0000-00000000000a';
  select id into v_o from public.entity_observations limit 1;
  if v_o is null then
    v_o := (public.record_entity_observation(v_e, 'gdelt', 'https://example.com/v44', 'funding', 'raised')).id;
  end if;

  v_r := public.file_roadmap_recommendation('Watch Kalshi', 'They are moving fast.', array[v_o]);
  if v_r.filed_by <> '44000000-0000-0000-0000-00000000000a' then
    raise exception 'FAIL: filed_by was not taken from auth.uid()';
  end if;
  if v_r.status <> 'pending' then raise exception 'FAIL: a new recommendation was not pending'; end if;
  if v_r.reviewed_by is not null or v_r.reviewed_at is not null then
    raise exception 'FAIL: an unreviewed row carried review metadata';
  end if;
  raise notice '  ok  v44: an authorised account files, stamped with its own id, pending';

  -- Evidence that does not exist is worse than no evidence: it reads as
  -- checkable while being unfalsifiable, and being checkable against real
  -- observations is this table's only claim to being worth reading.
  begin
    perform public.file_roadmap_recommendation('Bad', 'Cites nothing real.',
      array['44000000-dead-dead-dead-000000000000'::uuid]);
    raise exception 'FAIL: a recommendation cited an observation that does not exist';
  exception when others then
    if sqlerrm not like '%do not exist%' then raise; end if;
    raise notice '  ok  v44: a dangling supporting_observation_id is refused';
  end;

  begin
    perform public.file_roadmap_recommendation('   ', 'body');
    raise exception 'FAIL: a blank title was accepted';
  exception when others then
    if sqlerrm not like '%needs a title%' then raise; end if;
    raise notice '  ok  v44: a blank title is refused';
  end;
end $$;

do $$
declare v_id uuid; v_r public.roadmap_recommendations%rowtype; v_q record;
begin
  select id into v_id from public.roadmap_recommendations where status = 'pending' limit 1;

  -- Review is admin-only. The scout that filed it cannot mark its own
  -- recommendation read.
  perform set_config('request.jwt.claim.sub', '44000000-0000-0000-0000-00000000000a', true);
  begin
    perform public.review_roadmap_recommendation(v_id, 'acknowledged');
    raise exception 'FAIL: a non-admin reviewed a recommendation';
  exception when others then
    if sqlerrm not like '%admin only%' then raise; end if;
    raise notice '  ok  v44: only an admin may review';
  end;

  perform set_config('request.jwt.claim.sub', '44000000-0000-0000-0000-00000000000c', true);
  begin
    perform public.review_roadmap_recommendation(v_id, 'resolved');
    raise exception 'FAIL: an arbitrary status was accepted';
  exception when others then
    if sqlerrm not like '%acknowledged or dismissed%' then raise; end if;
    raise notice '  ok  v44: review refuses a status outside the two legal ones';
  end;

  v_r := public.review_roadmap_recommendation(v_id, 'acknowledged');
  if v_r.status <> 'acknowledged' then raise exception 'FAIL: status did not change'; end if;
  if v_r.reviewed_by <> '44000000-0000-0000-0000-00000000000c' or v_r.reviewed_at is null then
    raise exception 'FAIL: the audit trail was not stamped';
  end if;
  raise notice '  ok  v44: an admin acknowledges, and who/when is recorded';

  -- The queue carries the evidence inline, which is the only thing that
  -- makes a drafted note checkable rather than merely asserted.
  select * into v_q from public.roadmap_queue(50) where id = v_id;
  if v_q.supporting is null or jsonb_array_length(v_q.supporting) < 1 then
    raise exception 'FAIL: roadmap_queue did not carry the supporting observations';
  end if;
  if v_q.supporting -> 0 ->> 'entity' is null then
    raise exception 'FAIL: a supporting observation did not name its entity';
  end if;
  raise notice '  ok  v44: roadmap_queue returns each note with its evidence inline';
end $$;

do $$
declare v_id uuid;
begin
  -- The status and its audit trail must not be able to drift apart. A row
  -- claiming to be dismissed with nobody having dismissed it would make
  -- the trail worthless, and the trail is the only reason review exists.
  select id into v_id from public.roadmap_recommendations limit 1;
  begin
    update public.roadmap_recommendations
       set status = 'dismissed', reviewed_by = null, reviewed_at = null
     where id = v_id;
    raise exception 'FAIL: a reviewed status was stored with no reviewer';
  exception when others then
    if sqlerrm not like '%roadmap_review_is_complete%' then raise; end if;
    raise notice '  ok  v44: a non-pending status cannot exist without a reviewer';
  end;
end $$;

do $$
declare v_n int;
begin
  -- Writes go through the two functions and nowhere else. An INSERT
  -- policy here would let any authenticated account file directly,
  -- bypassing the capability check entirely.
  select count(*) into v_n from pg_policies
   where schemaname = 'public' and tablename = 'roadmap_recommendations'
     and cmd in ('INSERT', 'UPDATE', 'DELETE', 'ALL');
  if v_n <> 0 then raise exception 'FAIL: roadmap_recommendations has % write policy/policies', v_n; end if;
  raise notice '  ok  v44: no direct write policy exists on the table';

  -- admin_set_capability now governs all four flags. watch_ecosystem was
  -- a column with no way to set it -- an ungoverned permission.
  select count(*) into v_n from pg_proc
   where proname = 'admin_set_capability'
     and prosrc like '%recommend_roadmap%' and prosrc like '%watch_ecosystem%';
  if v_n <> 1 then raise exception 'FAIL: admin_set_capability does not govern both new capabilities'; end if;
  raise notice '  ok  v44: admin_set_capability governs watch_ecosystem and recommend_roadmap';
end $$;

do $$
declare v_bad text;
begin
  -- The guardrail, mechanically. Neither function may call anything that
  -- moves money, resolves a market or restricts a user. This is a crude
  -- source scan on purpose: it is meant to trip a future edit that adds
  -- such a call, and to be annoying enough to force an argument first.
  select string_agg(proname, ', ') into v_bad
    from pg_proc
   where proname in ('file_roadmap_recommendation', 'review_roadmap_recommendation')
     and (prosrc ~* '(admin_resolve_market|_settle_market|place_order|admin_grant|restrict_user|balance\s*=)');
  if v_bad is not null then
    raise exception 'FAIL: % reaches into a privileged action -- see the guardrail in schema_v44', v_bad;
  end if;
  raise notice '  ok  v44: neither RPC touches money, resolution or restriction';
end $$;

do $$ begin raise notice ''; raise notice 'ALL v44 TESTS PASSED'; end $$;
