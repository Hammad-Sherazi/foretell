-- test_v87_migration_ledger.sql
--
-- Opens on the thing the ledger is for: this migration recorded itself.
-- Every numbered file from here on ends with the same line, and if that
-- convention lapses the ledger silently stops meaning anything.

do $$
declare
  v_admin  uuid := '87000000-0000-0000-0000-00000000000a';
  v_plain  uuid := '87000000-0000-0000-0000-00000000000b';
  v_t1 timestamptz;
  v_t2 timestamptz;
  v_n int;
begin
  -- ------------------------------------------------------------------
  -- 1. v87 recorded itself.
  -- ------------------------------------------------------------------
  if not exists (select 1 from public.schema_migrations
                  where filename = 'schema_v87_migration_ledger.sql') then
    raise exception 'TEST FAILED: schema_v87 did not record itself -- the convention is broken at its first use';
  end if;
  raise notice '  ok  the migration recorded itself';

  -- ------------------------------------------------------------------
  -- 2. Re-running a migration moves its timestamp, never duplicates it.
  -- ------------------------------------------------------------------
  -- Every migration in this schema is idempotent to re-run, so the ledger
  -- has to be too. A primary-key violation on a legitimate re-apply would
  -- make the ledger a reason not to re-run things, which is the opposite
  -- of what it is for.
  select applied_at into v_t1 from public.schema_migrations
   where filename = 'schema_v87_migration_ledger.sql';

  perform pg_sleep(0.01);
  perform public.record_migration('schema_v87_migration_ledger.sql');

  select count(*), max(applied_at) into v_n, v_t2 from public.schema_migrations
   where filename = 'schema_v87_migration_ledger.sql';

  if v_n <> 1 then
    raise exception 'TEST FAILED: re-recording produced % rows, not 1', v_n;
  end if;
  if v_t2 <= v_t1 then
    raise exception 'TEST FAILED: re-recording did not move applied_at (% -> %)', v_t1, v_t2;
  end if;
  raise notice '  ok  re-running a migration updates its row rather than duplicating or erroring';

  -- ------------------------------------------------------------------
  -- 3. An empty filename is refused.
  -- ------------------------------------------------------------------
  -- A blank row would be worse than no row: it reads as a recorded
  -- migration and names nothing.
  begin
    perform public.record_migration('   ');
    raise exception 'TEST FAILED: a blank filename was recorded';
  exception when others then
    if position('needs the migration filename' in sqlerrm) = 0 then raise; end if;
  end;
  raise notice '  ok  a blank filename is refused';

  -- ------------------------------------------------------------------
  -- 4. The read is admin-only.
  -- ------------------------------------------------------------------
  insert into auth.users (id, email, raw_user_meta_data) values
    (v_admin, 'v87admin@foretell.local', '{"username":"v87admin"}'),
    (v_plain, 'v87plain@foretell.local', '{"username":"v87plain"}')
  on conflict do nothing;
  update public.users set is_admin = true where id = v_admin;

  perform set_config('request.jwt.claim.sub', v_plain::text, true);
  begin
    perform * from public.migration_status();
    raise exception 'TEST FAILED: a non-admin read the migration ledger';
  exception when others then
    if position('admin only' in sqlerrm) = 0 then raise; end if;
  end;

  perform set_config('request.jwt.claim.sub', v_admin::text, true);
  select count(*) into v_n from public.migration_status();
  if v_n < 1 then
    raise exception 'TEST FAILED: an admin got no rows -- this check would be vacuous';
  end if;
  raise notice '  ok  migration_status is admin-only and returns real rows (%)', v_n;

  perform set_config('request.jwt.claim.sub', '', true);
end $$;

-- ------------------------------------------------------------------
-- 5. The grants, which schema_v13 would otherwise have handed out.
-- ------------------------------------------------------------------
do $$
begin
  -- v13's ALTER DEFAULT PRIVILEGES grants SELECT on every new table to
  -- anon/authenticated. schema_v56 found two private tables that had
  -- silently inherited it while their own headers claimed "zero grants".
  -- v87 revokes at creation; this asserts it rather than trusting it.
  if has_table_privilege('anon', 'public.schema_migrations', 'SELECT')
     or has_table_privilege('authenticated', 'public.schema_migrations', 'SELECT') then
    raise exception 'TEST FAILED: schema_migrations inherited v13''s SELECT grant -- the header''s claim is false';
  end if;
  raise notice '  ok  the table is not readable by anon or authenticated';

  -- The writer is called by a migration running as the owner, never by a
  -- session. Not granting it at all is what makes schema_v58's rule true
  -- by construction rather than by an in-body check.
  if has_function_privilege('anon', 'public.record_migration(text)', 'EXECUTE')
     or has_function_privilege('authenticated', 'public.record_migration(text)', 'EXECUTE') then
    raise exception 'TEST FAILED: record_migration is executable by a session role';
  end if;
  raise notice '  ok  the writer is callable only by the migration that runs it';

  if has_function_privilege('anon', 'public.migration_status()', 'EXECUTE') then
    raise exception 'TEST FAILED: anon can execute migration_status';
  end if;
  raise notice '  ok  anon cannot execute the read';
end $$;
