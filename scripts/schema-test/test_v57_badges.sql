-- test_v57_badges.sql -- recompute_badges() actually runs.
--
-- schema_v40's own test already asserts this function's GRANTS. What
-- nothing asserted was that it EXECUTES, and that gap is the whole
-- reason v57 exists: a plpgsql body is not validated when it is
-- created, only when it is called. `create or replace function` with a
-- typo'd column name applies perfectly cleanly and fails the first time
-- the cron touches it -- at 13:38 UTC, in a job nobody was watching.
--
-- The local harness cannot reproduce the original failure itself:
-- pg_safeupdate is a Supabase addition on the `authenticator` role and
-- is absent here, which is precisely why the bug survived every test
-- ever run against this schema. scripts/test-sql-safety.js covers the
-- WHERE clause statically. This covers the half a static scan cannot:
-- that the re-emitted body is real, runnable SQL.

-- A qualifying contrarian thesis: published, called_it, and argued at a
-- price the crowd had at 20c. Without a real row the count is zero and
-- "re-running gives the same number" is true of nothing.
insert into auth.users (id, email, raw_user_meta_data) values
  ('57000000-0000-0000-0000-00000000000a', 'v57author@foretell.local', '{"username":"v57author"}')
on conflict do nothing;

insert into public.markets (id, question, creator_id, status, winning_outcome, resolved_at, category)
values ('57000000-0000-0000-0000-0000000000f1', 'v57 badge market',
        '57000000-0000-0000-0000-00000000000a', 'resolved', 'YES', now(), 'v57')
on conflict do nothing;

insert into public.theses (id, author_id, market_id, outcome, title, body,
                           status, result, price_at_submission)
values ('57000000-0000-0000-0000-0000000000e1',
        '57000000-0000-0000-0000-00000000000a',
        '57000000-0000-0000-0000-0000000000f1',
        'YES', 'v57 contrarian call', 'the crowd had this at 20c',
        'published', 'called_it', 20)
on conflict do nothing;

do $$
declare
  v_count int;
  v_again int;
begin
  v_count := public.recompute_badges();
  if v_count is null or v_count < 1 then
    raise exception 'FAIL (v57): recompute_badges() returned % with a qualifying thesis seeded', v_count;
  end if;
  if not exists (select 1 from public.badges
                  where user_id = '57000000-0000-0000-0000-00000000000a'
                    and badge_type = 'contrarian') then
    raise exception 'FAIL (v57): the seeded contrarian call earned no badge';
  end if;
  raise notice '  ok  recompute_badges() runs and returns a count (%)', v_count;

  -- Delete-then-reinsert, so a second call on unchanged data must land
  -- on exactly the same number. A DELETE that quietly matched nothing
  -- would show up here as a doubling.
  v_again := public.recompute_badges();
  if v_again <> v_count then
    raise exception 'FAIL (v57): re-running changed the count, % -> %', v_count, v_again;
  end if;
  raise notice '  ok  re-running is idempotent, not cumulative (% both times)', v_again;

  raise notice 'ALL v57 TESTS PASSED';
end $$;
