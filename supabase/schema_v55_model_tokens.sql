-- ============================================================================
-- Foretell — schema v55: record what a model call actually cost
--
-- Run this AFTER schema_v54_marketplace_fee.sql.
--
-- schema_v49 built model_calls BEFORE the first real model call, on the
-- reasoning that "data not captured in week one does not exist in week
-- two". It recorded duration_ms and got the principle right while
-- missing the measure: **no token counts**. So "how much of the model
-- are our agents using" can be answered in seconds-of-droplet and not
-- in tokens, which is the unit every comparison, budget and future
-- fine-tuning set is actually denominated in.
--
-- The numbers were never unavailable. agents/lib/llm.js calls Ollama's
-- OpenAI-compatible /v1/chat/completions, whose response carries a
-- `usage` object with prompt_tokens/completion_tokens -- llm.js read the
-- message content out of that response and dropped the rest on the
-- floor. So this migration adds two columns and llm.js stops discarding
-- what it is already being handed.
--
-- Nullable on purpose, and not backfilled with zero. Every row written
-- before this migration genuinely does not know its token count, and a
-- zero there would be a measurement rather than an absence -- it would
-- drag every average down and make the first week look free. `null`
-- says "not recorded", which is true.
-- ============================================================================

alter table public.model_calls add column if not exists prompt_tokens int;
alter table public.model_calls add column if not exists completion_tokens int;

comment on column public.model_calls.prompt_tokens is
  'Tokens in the prompt, from Ollama''s own usage block. Null for rows written before schema_v55, which is an absence rather than a zero.';

-- Widened to report tokens alongside calls. Same shape and same
-- is_admin gate as before; the two new columns sum the nullable inputs,
-- so an era with no token data contributes 0 to the sum while
-- `calls_with_tokens` says how much of the period is actually measured.
--
-- Both reads below need the DROP FUNCTION dance rather than a plain
-- create-or-replace: adding a column to a `returns table` signature is
-- a return-type change, which Postgres refuses to replace in place.
-- Same step schema_v16's column rename and schema_v24's verified_at
-- addition both needed.
drop function if exists public.model_call_stats(int);
create or replace function public.model_call_stats(p_days int default 7)
returns table (
  task text,
  calls bigint,
  accepted bigint,
  pass_rate numeric,
  calls_with_tokens bigint,
  prompt_tokens bigint,
  completion_tokens bigint,
  total_tokens bigint,
  avg_ms numeric
)
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if not coalesce((select is_admin from public.users where id = auth.uid()), false) then
    raise exception 'admin only';
  end if;

  return query
  select
    mc.task,
    count(*)::bigint,
    count(*) filter (where mc.accepted)::bigint,
    round(count(*) filter (where mc.accepted)::numeric / nullif(count(*), 0) * 100, 1),
    count(*) filter (where mc.prompt_tokens is not null)::bigint,
    coalesce(sum(mc.prompt_tokens), 0)::bigint,
    coalesce(sum(mc.completion_tokens), 0)::bigint,
    coalesce(sum(coalesce(mc.prompt_tokens, 0) + coalesce(mc.completion_tokens, 0)), 0)::bigint,
    round(avg(mc.duration_ms)::numeric, 0)
  from public.model_calls mc
  where mc.created_at > now() - make_interval(days => greatest(p_days, 1))
  group by mc.task
  order by count(*) desc;
end;
$$;

-- Same for the per-agent read (v50), so "which agent is using the model"
-- answers in tokens too.
drop function if exists public.model_usage_by_agent(int);
create or replace function public.model_usage_by_agent(p_days int default 7)
returns table (
  agent_slug text,
  calls bigint,
  accepted bigint,
  pass_rate numeric,
  total_ms bigint,
  total_tokens bigint,
  share_of_calls numeric
)
language plpgsql
stable
security definer
set search_path = public
as $$
declare v_total bigint;
begin
  if not coalesce((select is_admin from public.users where id = auth.uid()), false) then
    raise exception 'admin only';
  end if;

  select count(*) into v_total from public.model_calls
    where created_at > now() - make_interval(days => greatest(p_days, 1));

  return query
  select
    coalesce(mc.agent_slug, '(unattributed)'),
    count(*)::bigint,
    count(*) filter (where mc.accepted)::bigint,
    round(count(*) filter (where mc.accepted)::numeric / nullif(count(*), 0) * 100, 1),
    coalesce(sum(mc.duration_ms), 0)::bigint,
    coalesce(sum(coalesce(mc.prompt_tokens, 0) + coalesce(mc.completion_tokens, 0)), 0)::bigint,
    round(count(*)::numeric / nullif(v_total, 0) * 100, 1)
  from public.model_calls mc
  where mc.created_at > now() - make_interval(days => greatest(p_days, 1))
  group by coalesce(mc.agent_slug, '(unattributed)')
  order by count(*) desc;
end;
$$;
