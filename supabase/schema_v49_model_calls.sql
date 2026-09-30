-- ============================================================================
-- Foretell — schema v49: a durable record of every model call
--
-- Run this AFTER schema_v48_agent_names.sql.
--
-- The model integration spec closes with a trial plan: "log every call,
-- per agent: prompt, raw response, whether validation passed. At the end
-- of the week, review the pass/fail rate per agent separately."
--
-- That plan is right and it had nowhere to write. agents/lib/llm.js keeps
-- in-memory counters that die with the process, and a GitHub Actions log
-- expires. So a week of running the model would have produced a week of
-- nothing to review.
--
-- This table is that plan's storage, and it is deliberately built BEFORE
-- the first agent is wired to the model rather than after. Data not
-- captured in week one does not exist in week two, and the first calls
-- are the most interesting ones -- they are the ones made before anybody
-- had tuned a prompt.
--
-- ---------------------------------------------------------------------------
-- It is also the training set, which is why reject_reason is a column
--
-- The obvious schema here is (prompt, output, accepted). The reason a
-- reject_reason is worth its own column is that it turns "38% pass rate"
-- into "31% of failures are invented numbers" -- a complaint into an
-- objective. A model that fails grounding needs different data than one
-- that fails length, and by the time you are reading a week of rows it is
-- far too late to go back and classify them.
--
-- ---------------------------------------------------------------------------
-- Locked down like cron_runs, for the same reason
--
-- RLS on, zero policies, zero grants: reachable only by service-role (the
-- orchestrator, which is what writes it) or through the is_admin read
-- below. This is operational telemetry, not part of the public record the
-- platform publishes. Nothing here feeds a score, a leaderboard or an
-- attestation, and a prompt is an implementation detail -- publishing one
-- would invite tuning against it rather than against reality.
--
-- ---------------------------------------------------------------------------
-- What must never land in here
--
-- Only the prompt the code composed and the completion that came back.
-- The prompts llm.js builds contain market figures and public question
-- text and nothing else; no credential, no key, no account password ever
-- reaches a prompt, and nothing on this table's write path touches
-- agent_registry. Worth stating because a log is exactly where a secret
-- ends up by accident, and this one is append-only and reviewed weeks
-- later by someone who will not be looking for it.
-- ============================================================================

create table if not exists public.model_calls (
  id uuid primary key default gen_random_uuid(),

  -- Which of the three non-decisional tasks this was. Constrained rather
  -- than free text: a fourth task is a deliberate decision (see the
  -- boundary in agents/lib/llm.js), so it should be a schema change
  -- somebody reviews, not a new string appearing in the data one day.
  task text not null check (task in ('explain_thesis', 'classify', 'extract_field')),

  -- Context, so a row can be joined back to what actually happened. Both
  -- nullable: a call made outside any market still belongs in the log.
  agent_slug text,
  market_id uuid references public.markets(id),

  prompt text not null,
  raw_output text,                      -- null when the model never answered

  accepted boolean not null,
  -- Why it was refused. Null exactly when accepted. The vocabulary
  -- matches llm.js's own rejection points one-for-one.
  reject_reason text check (reject_reason in (
    'unreachable', 'timed_out', 'budget_exhausted',
    'bad_json', 'not_in_options', 'not_in_source',
    'ungrounded_number', 'too_long', 'empty', 'contained_url', 'control_chars'
  )),

  model text not null,
  duration_ms int,
  created_at timestamptz not null default now(),

  -- accepted implies no reason, refused implies one. Same shape as v44's
  -- status/reviewer constraint: a log whose two halves can disagree is a
  -- log you cannot aggregate.
  constraint model_call_reason_matches_outcome check (
    (accepted and reject_reason is null) or (not accepted and reject_reason is not null)
  )
);

create index if not exists model_calls_task_idx on public.model_calls (task, created_at desc);
create index if not exists model_calls_accepted_idx on public.model_calls (accepted, created_at desc);

alter table public.model_calls enable row level security;
-- Deliberately no policies, no grants -- same treatment as cron_runs,
-- agent_registry and _app_secrets.

-- ------------------------------------------------------------------ reading --
-- The weekly review, as one query rather than a spreadsheet exercise.
-- Per task, because the spec is right that they will not perform equally
-- and the weak one is what to fine-tune first.
create or replace function public.model_call_stats(p_days int default 7)
returns table (
  task text,
  calls bigint,
  accepted bigint,
  pass_rate numeric,
  top_reject_reason text,
  avg_duration_ms numeric
)
language plpgsql
stable
security definer
set search_path = public
as $$
declare v_is_admin boolean;
begin
  select is_admin into v_is_admin from public.users where id = auth.uid();
  if not coalesce(v_is_admin, false) then raise exception 'admin only'; end if;

  return query
  select c.task,
         count(*) as calls,
         count(*) filter (where c.accepted) as accepted,
         round(100.0 * count(*) filter (where c.accepted) / nullif(count(*), 0), 1) as pass_rate,
         (select r.reject_reason
            from public.model_calls r
           where r.task = c.task
             and not r.accepted
             and r.created_at > now() - make_interval(days => greatest(p_days, 1))
           group by r.reject_reason
           order by count(*) desc
           limit 1) as top_reject_reason,
         round(avg(c.duration_ms), 0) as avg_duration_ms
    from public.model_calls c
   where c.created_at > now() - make_interval(days => greatest(p_days, 1))
   group by c.task
   order by count(*) desc;
end;
$$;

grant execute on function public.model_call_stats(int) to authenticated;
