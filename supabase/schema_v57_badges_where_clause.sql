-- schema_v57: recompute_badges() could never run from the cron.
--
-- `cron_health()` (schema_v28) was built because two real failures had
-- gone unnoticed for weeks with nowhere to check. Its first proper look
-- found a third, failing every single night:
--
--   badges: recompute_badges: {"code":"21000",
--            "message":"DELETE requires a WHERE clause"}
--
-- That message is not Postgres's. It is pg_safeupdate, which Supabase
-- enables on the `authenticator` role -- the role every PostgREST
-- request runs through, including the service-role call this cron
-- makes. It refuses an UPDATE or DELETE with no WHERE clause outright.
--
-- schema_v22's `delete from public.badges;` is a deliberate
-- delete-then-reinsert, documented as such, and it is perfectly legal
-- SQL. It worked every time it was tested, because every one of those
-- tests ran in the Supabase SQL editor as `postgres`, where the guard is
-- not enabled. It has never once succeeded from the cron.
--
-- So badges have only ever existed when someone recomputed them by
-- hand. The contrarian and first_mover badges the Moltbook bridge shares
-- (its whole post phase reads from this table) were stale from the day
-- the cron took over.
--
-- The fix is `where true`, which satisfies the guard while changing
-- nothing about what the statement does. TRUNCATE would also clear the
-- guard -- pg_safeupdate does not inspect it -- but it takes an ACCESS
-- EXCLUSIVE lock, so every reader of a public table blocks behind a
-- nightly maintenance job. A qualified DELETE does not.
--
-- The function is otherwise re-emitted byte for byte from schema_v22.
-- Nothing else in this schema has a WHERE-less UPDATE or DELETE;
-- scripts/test-sql-safety.js now asserts that, so the next one fails in
-- `npm test` rather than nightly in a job nobody was watching.

create or replace function public.recompute_badges()
returns int
language plpgsql
security definer
set search_path = public
as $$
declare
  v_count int;
begin
  -- `where true` is load-bearing: see this file's header. Removing it
  -- makes this function fail on every call made through PostgREST,
  -- which is every call the nightly cron makes.
  delete from public.badges where true;

  insert into public.badges (user_id, badge_type, market_id, detail)
    select distinct on (author_id, market_id)
           author_id, 'contrarian', market_id,
           jsonb_build_object('price_at_submission', price_at_submission, 'title', title)
      from public.theses
      where status = 'published' and result = 'called_it'
        and price_at_submission is not null and price_at_submission <= 35
      order by author_id, market_id, price_at_submission asc;

  insert into public.badges (user_id, badge_type, market_id, detail)
    select author_id, 'first_mover', market_id, jsonb_build_object('title', title, 'created_at', created_at)
      from (
        select *, row_number() over (partition by market_id order by created_at asc) as rn
          from public.theses
          where status = 'published' and result = 'called_it'
      ) ranked
      where rn = 1;

  insert into public.badges (user_id, badge_type, category, detail)
    select id, 'category_specialist', category,
           jsonb_build_object('brier_score', brier_score, 'positions_scored', positions_scored)
      from (
        select b.*, row_number() over (partition by category order by brier_score asc) as rn
          from public.brier_scores_by_category(null, 10000) b
          where positions_scored >= 3
      ) ranked
      where rn <= 3;

  select count(*) into v_count from public.badges;
  return v_count;
end;
$$;

-- `create or replace` keeps an existing function's grants, so this is
-- belt and braces -- but stating them is what stops a re-emit quietly
-- handing back what schema_v40 took away. v40 revoked anon and
-- authenticated from every cron-only function and left service_role
-- alone; that is exactly what this restates, not a widening.
revoke all on function public.recompute_badges() from public, anon, authenticated;
grant execute on function public.recompute_badges() to service_role;
