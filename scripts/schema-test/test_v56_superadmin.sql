-- v56: the superadmin tier, and the invariant it moves rather than deletes.
--
-- The assertion that matters most in this file is the last one: that NO
-- function in the schema sets is_superadmin. Everything else here is a
-- permission check; that one is the reason allowing admins to be granted
-- from the app is defensible at all. If it ever fails, the ladder has
-- become climbable from inside the product and the rule AGENTS.md states
-- for is_admin has been deleted rather than moved up a rung.
\set ON_ERROR_STOP on
set client_min_messages = notice;

insert into auth.users (id, email, raw_user_meta_data) values
  ('56000000-0000-0000-0000-00000000000a', 'v56super@foretell.local',  '{"username":"v56super"}'),
  ('56000000-0000-0000-0000-00000000000b', 'v56admin@foretell.local',  '{"username":"v56admin"}'),
  ('56000000-0000-0000-0000-00000000000c', 'v56plain@foretell.local',  '{"username":"v56plain"}'),
  ('56000000-0000-0000-0000-00000000000d', 'v56super2@foretell.local', '{"username":"v56super2"}')
on conflict do nothing;

-- Both flags together, which is the documented way a superadmin is made:
-- v56 deliberately does not rewrite a dozen settled is_admin gates to
-- also accept a superadmin.
update public.users set is_superadmin = true, is_admin = true
  where id in ('56000000-0000-0000-0000-00000000000a', '56000000-0000-0000-0000-00000000000d');
update public.users set is_admin = true where id = '56000000-0000-0000-0000-00000000000b';

do $$
declare v_row public.users%rowtype; v_n int; v_json jsonb;
begin
  -- ------------------------------------------------------------------
  -- An ordinary account reaches none of it.
  -- ------------------------------------------------------------------
  perform set_config('request.jwt.claim.sub', '56000000-0000-0000-0000-00000000000c', true);
  begin
    perform public.superadmin_set_admin('56000000-0000-0000-0000-00000000000c', true);
    raise exception 'a plain account granted itself admin';
  exception when others then
    if sqlerrm not like '%superadmin only%' then raise; end if;
  end;
  raise notice '  ok  v56: a plain account cannot appoint admins';

  -- ------------------------------------------------------------------
  -- AN ADMIN REACHES NONE OF IT EITHER. This is the whole tier: an
  -- admin who could appoint admins would make the distinction
  -- decorative, and taking one admin account would be taking all of
  -- them.
  -- ------------------------------------------------------------------
  perform set_config('request.jwt.claim.sub', '56000000-0000-0000-0000-00000000000b', true);
  begin
    perform public.superadmin_set_admin('56000000-0000-0000-0000-00000000000c', true);
    raise exception 'an admin appointed another admin';
  exception when others then
    if sqlerrm not like '%superadmin only%' then raise; end if;
  end;
  begin
    perform public.platform_overview();
    raise exception 'an admin read the superadmin dashboard';
  exception when others then
    if sqlerrm not like '%superadmin only%' then raise; end if;
  end;
  begin
    perform public.admin_roster();
    raise exception 'an admin read the roster';
  exception when others then
    if sqlerrm not like '%superadmin only%' then raise; end if;
  end;
  raise notice '  ok  v56: an admin cannot appoint admins or read the superadmin surface';

  -- ------------------------------------------------------------------
  -- A superadmin can, and it is recorded.
  -- ------------------------------------------------------------------
  perform set_config('request.jwt.claim.sub', '56000000-0000-0000-0000-00000000000a', true);
  v_row := public.superadmin_set_admin('56000000-0000-0000-0000-00000000000c', true, 'covering the weekend');
  if not v_row.is_admin then raise exception 'the grant did not land'; end if;
  raise notice '  ok  v56: a superadmin appoints an admin';

  select count(*) into v_n from public.admin_audit
    where target_id = '56000000-0000-0000-0000-00000000000c' and action = 'grant_admin'
      and actor_id = '56000000-0000-0000-0000-00000000000a' and reason = 'covering the weekend';
  if v_n <> 1 then raise exception 'the grant was not audited (% rows)', v_n; end if;
  raise notice '  ok  v56: every appointment records who did it and why';

  -- ------------------------------------------------------------------
  -- Idempotent, without inventing a second change that never happened.
  -- ------------------------------------------------------------------
  perform public.superadmin_set_admin('56000000-0000-0000-0000-00000000000c', true, 'again');
  select count(*) into v_n from public.admin_audit
    where target_id = '56000000-0000-0000-0000-00000000000c';
  if v_n <> 1 then raise exception 're-granting wrote a second audit row for a change that did not happen'; end if;
  raise notice '  ok  v56: re-granting is a no-op, not a second audited change';

  -- ------------------------------------------------------------------
  -- Revocation is the same door, recorded the same way.
  -- ------------------------------------------------------------------
  v_row := public.superadmin_set_admin('56000000-0000-0000-0000-00000000000c', false, 'weekend over');
  if v_row.is_admin then raise exception 'the revoke did not land'; end if;
  select count(*) into v_n from public.admin_audit
    where target_id = '56000000-0000-0000-0000-00000000000c' and action = 'revoke_admin';
  if v_n <> 1 then raise exception 'the revoke was not audited'; end if;
  raise notice '  ok  v56: revocation lands and is audited too';

  -- ------------------------------------------------------------------
  -- A superadmin is not demotable from the app, even by a peer.
  -- ------------------------------------------------------------------
  begin
    perform public.superadmin_set_admin('56000000-0000-0000-0000-00000000000d', false);
    raise exception 'a superadmin demoted a peer superadmin from the app';
  exception when others then
    if sqlerrm not like '%managed in SQL%' then raise; end if;
  end;
  raise notice '  ok  v56: a superadmin''s own access is not reachable from the app';

  -- ------------------------------------------------------------------
  -- The dashboard composes rather than re-deriving, and answers.
  -- ------------------------------------------------------------------
  v_json := public.platform_overview(7);
  if v_json->'revenue' is null or v_json->'model' is null or v_json->'accounts' is null then
    raise exception 'platform_overview is missing a section: %', v_json;
  end if;
  if (v_json->'accounts'->>'superadmins')::int < 2 then
    raise exception 'the overview miscounts superadmins';
  end if;
  raise notice '  ok  v56: the dashboard read answers, with every section present';

  select count(*) into v_n from public.admin_roster();
  if v_n < 3 then raise exception 'the roster missed an admin (% rows)', v_n; end if;
  raise notice '  ok  v56: the roster lists every admin and superadmin';
end $$;

-- ---------------------------------------------------------------------
-- The structural guarantee, enforced rather than asserted.
-- ---------------------------------------------------------------------
do $$
declare v_bad text;
begin
  -- Any function that assigns is_superadmin would make the tier
  -- climbable from inside the product. Crude on purpose, like v44's
  -- money-touching scan: it exists to trip a future edit and force an
  -- argument before such a function lands.
  select string_agg(p.proname, ', ') into v_bad
  from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace
  where n.nspname = 'public'
    and p.prosrc ~* 'is_superadmin\s*=\s*(true|false|\$|p_)';

  if v_bad is not null then
    raise exception 'FAIL (v56): these functions set is_superadmin, making the tier app-grantable: %', v_bad;
  end if;
  raise notice '  ok  v56: no function anywhere sets is_superadmin -- the ladder stays unclimbable from the app';
end $$;

do $$
declare v_n int;
begin
  -- An audit trail the audited can write is not one.
  select count(*) into v_n from pg_policies
    where schemaname = 'public' and tablename = 'admin_audit';
  if v_n <> 0 then raise exception 'admin_audit has % policies -- it should be unreachable directly', v_n; end if;

  select count(*) into v_n from information_schema.role_table_grants
    where table_schema = 'public' and table_name = 'admin_audit'
      and grantee in ('anon', 'authenticated');
  if v_n <> 0 then raise exception 'admin_audit is granted to anon/authenticated'; end if;
  raise notice '  ok  v56: the audit trail is unreachable except through the gated read';
  raise notice '';
  raise notice 'ALL v56 TESTS PASSED';
end $$;
