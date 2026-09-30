-- ============================================================================
-- Foretell — schema v28: cron observability
--
-- api/cron/maintenance.js's failures have twice now gone unnoticed for a
-- real stretch of live time -- the service_role table-grants gap
-- (schema_v11) and the leaderboard v24/v25 non-deploy (schema_v26's own
-- notes) were both only caught because someone happened to go looking,
-- not because anything surfaced the failure. There was nowhere to look
-- besides raw Vercel function logs, which nobody watches nightly. This
-- gives the cron a dedicated, queryable record instead.
--
-- public.cron_runs is locked down the same way agent_registry/_app_secrets
-- are (schema_v9/v8): RLS on, zero policies, zero grants -- only reachable
-- via the service-role key (api/cron/maintenance.js already writes at that
-- trust level, the same as it always has) or through a SECURITY DEFINER
-- function. cron_health() is that function, same is_admin gate and same
-- shape as pending_theses()/admin_abuse_queue() (schema_v17/v4) -- it
-- bypasses cron_runs' own RLS because it runs as owner, so no read policy
-- is needed or wanted.
--
-- Run this AFTER schema_v27_agent_cards.sql.
-- ============================================================================

create table if not exists public.cron_runs (
  id bigint generated always as identity primary key,
  job text not null,
  started_at timestamptz not null,
  finished_at timestamptz not null default now(),
  ok boolean not null,
  result jsonb,
  error text
);

alter table public.cron_runs enable row level security;

create index if not exists cron_runs_job_finished_idx
  on public.cron_runs (job, finished_at desc);

create or replace function public.cron_health(p_limit int default 20)
returns setof public.cron_runs
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_is_admin boolean;
begin
  select is_admin into v_is_admin from public.users where id = auth.uid();
  if not coalesce(v_is_admin, false) then raise exception 'admin only'; end if;

  return query
    select * from public.cron_runs
    order by finished_at desc
    limit p_limit;
end;
$$;
