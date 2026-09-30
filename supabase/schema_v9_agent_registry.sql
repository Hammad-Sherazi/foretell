-- ============================================================================
-- Foretell — schema v9: agent registry
--
-- Foundation for running many autonomous bot/agent identities from one
-- scheduled process instead of one Vercel Cron entry per agent. Vercel's
-- free tier caps at 2 cron jobs, once daily each -- already spent on
-- api/cron/maintenance.js and (until this migration) api/cron/weather-bot.js.
-- Beyond the job-count cap, a single Vercel function invocation also has a
-- hard execution-time limit that won't scale to looping many agents each
-- making real external API calls. This table is read by a GitHub Actions
-- workflow instead (see agents/orchestrator.js, .github/workflows/agents.yml)
-- which has neither constraint at this project's size.
--
-- Each row is one agent identity: which account it authenticates as (real
-- per-account attribution via auth.uid(), not service-role impersonation),
-- which handler module in agents/ runs its logic, and its credentials.
--
-- This table is intentionally as locked-down as public._app_secrets
-- (schema_v8): row level security enabled, zero policies, zero grants to
-- anon/authenticated. It holds real account passwords -- only the
-- orchestrator (using the service role key, which bypasses RLS by design,
-- the same trust level api/cron/maintenance.js and api/verify.js already
-- operate at) or a direct SQL session can ever read it.
--
-- Run this AFTER schema_v8_secret_storage.sql.
-- ============================================================================

create table if not exists public.agent_registry (
  id uuid primary key default gen_random_uuid(),
  account_id uuid not null references public.users(id),
  slug text unique not null,              -- short identifier, e.g. 'weatherbot'
  handler text not null,                  -- which agents/<handler>.js module runs this
  config jsonb not null default '{}',     -- handler-specific parameters
  credential_password text not null,      -- the account's real password
  enabled boolean not null default true,
  last_run_at timestamptz,
  last_result jsonb,
  created_at timestamptz not null default now()
);

alter table public.agent_registry enable row level security;
-- Deliberately no policies, no grants -- unreachable from anon/authenticated
-- even in principle, same treatment as _app_secrets/rate_events/abuse_signals.
