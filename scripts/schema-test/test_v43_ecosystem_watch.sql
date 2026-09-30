-- Phase A of ecosystem watch: capture only, no synthesis.
\set ON_ERROR_STOP on
set client_min_messages = notice;

insert into auth.users (id, email, raw_user_meta_data) values
  ('e5c00000-0000-0000-0000-00000000000a', 'scout@foretell.local',  '{"username":"v43scout"}'),
  ('e5c00000-0000-0000-0000-00000000000b', 'nobody@foretell.local', '{"username":"v43nobody"}')
on conflict do nothing;

update public.users set can_watch_ecosystem = true
  where id = 'e5c00000-0000-0000-0000-00000000000a';

do $$
declare v_n int; v_e uuid;
begin
  select count(*) into v_n from public.watchlist_entities;
  if v_n < 11 then raise exception 'FAIL: expected the seeded watchlist, got % rows', v_n; end if;
  raise notice '  ok  v43: the watchlist is seeded (% entities)', v_n;

  -- Seeding twice must not duplicate: the agent list is re-run by hand.
  insert into public.watchlist_entities (name, kind) values ('kalshi', 'company')
    on conflict do nothing;
  select count(*) into v_n from public.watchlist_entities where lower(name) = 'kalshi';
  if v_n <> 1 then raise exception 'FAIL: case-insensitive dedup failed (% Kalshi rows)', v_n; end if;
  raise notice '  ok  v43: "kalshi" cannot duplicate "Kalshi"';

  -- F4 must not reopen in a new table.
  select id into v_e from public.watchlist_entities where name = 'Kalshi';
  begin
    update public.watchlist_entities set homepage_url = 'javascript:alert(1)' where id = v_e;
    raise exception 'FAIL: a javascript: URL was accepted on a watchlist entity';
  exception when others then
    if sqlerrm not like '%http(s) URL%' then raise; end if;
    raise notice '  ok  v43: watchlist URLs are validated, same as operators and meters';
  end;
end $$;

do $$
declare v_e uuid; v_o public.entity_observations%rowtype; v_n int;
begin
  select id into v_e from public.watchlist_entities where name = 'Kalshi';

  -- An account without the capability must be refused.
  perform set_config('request.jwt.claim.sub', 'e5c00000-0000-0000-0000-00000000000b', true);
  begin
    perform public.record_entity_observation(v_e, 'gdelt', 'https://example.com/a', 'funding', 'test');
    raise exception 'FAIL: an unauthorised account recorded an observation';
  exception when others then
    if sqlerrm not like '%not authorized to record ecosystem%' then raise; end if;
    raise notice '  ok  v43: an account without can_watch_ecosystem is refused';
  end;

  perform set_config('request.jwt.claim.sub', 'e5c00000-0000-0000-0000-00000000000a', true);
  v_o := public.record_entity_observation(v_e, 'gdelt', 'https://example.com/a', 'funding', 'raised a round');
  if v_o.id is null then raise exception 'FAIL: the scout could not record an observation'; end if;
  if v_o.recorded_by <> 'e5c00000-0000-0000-0000-00000000000a' then
    raise exception 'FAIL: recorded_by was not taken from auth.uid()';
  end if;
  raise notice '  ok  v43: an authorised scout records an observation, stamped with its own id';

  -- The same article next week is the normal case, not an error.
  v_o := public.record_entity_observation(v_e, 'gdelt', 'https://example.com/a', 'funding', 'raised a round');
  select count(*) into v_n from public.entity_observations
   where entity_id = v_e and source_url = 'https://example.com/a' and source = 'gdelt';
  if v_n <> 1 then raise exception 'FAIL: a repeat sighting duplicated the row (% rows)', v_n; end if;
  if v_o.id is null then raise exception 'FAIL: a repeat sighting returned nothing instead of the existing row'; end if;
  raise notice '  ok  v43: re-finding the same article is idempotent, not an error';

  -- ...but the OTHER scout finding the same article must still be kept,
  -- because the overlap is the comparison the two-scout design exists for.
  v_o := public.record_entity_observation(v_e, 'parallel', 'https://example.com/a', 'funding', 'raised a round');
  select count(*) into v_n from public.entity_observations
   where entity_id = v_e and source_url = 'https://example.com/a';
  if v_n <> 2 then raise exception 'FAIL: the second scout was deduped away (% rows)', v_n; end if;
  raise notice '  ok  v43: both scouts finding one article is kept as two observations';

  -- A non-http source_url must be refused here too.
  begin
    perform public.record_entity_observation(v_e, 'gdelt', 'javascript:alert(1)', 'other', 'x');
    raise exception 'FAIL: a javascript: source_url was accepted';
  exception when others then
    if sqlerrm not like '%http(s) URL%' then raise; end if;
    raise notice '  ok  v43: observation source_urls are validated';
  end;
end $$;

do $$
declare r record; v_found boolean := false;
begin
  for r in select * from public.ecosystem_watch(5) loop
    if r.name = 'Kalshi' then
      v_found := true;
      if r.observation_count <> 2 then
        raise exception 'FAIL: ecosystem_watch reported % observations, expected 2', r.observation_count;
      end if;
      if jsonb_array_length(r.observations) <> 2 then
        raise exception 'FAIL: ecosystem_watch did not inline the observations';
      end if;
    end if;
  end loop;
  if not v_found then raise exception 'FAIL: ecosystem_watch did not return the watched entity'; end if;
  raise notice '  ok  v43: ecosystem_watch returns entities with their observations inline';
end $$;

-- Phase A must carry no privileged action. This is the guardrail the
-- brief is most emphatic about, so it is asserted rather than assumed.
do $$
declare v_src text;
begin
  select prosrc into v_src from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname = 'record_entity_observation';
  if v_src ~* '(_settle_market|place_order|admin_|restrict_user|balance|resolve_)' then
    raise exception 'FAIL: the observation RPC reaches into privileged territory';
  end if;
  raise notice '  ok  v43: recording an observation touches nothing privileged';
end $$;

do $$ begin raise notice ''; raise notice 'ALL v43 ECOSYSTEM-WATCH TESTS PASSED'; end $$;
