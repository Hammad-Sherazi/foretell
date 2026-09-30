-- schema_v78: put back the column that says WHY the model refused, and add
-- the one that says whether the run budget is the thing refusing.
--
-- =====================================================================
-- THE REGRESSION
--
-- schema_v49 built `model_calls` with `reject_reason` as a column rather than
-- a boolean, and its own header gives the reason:
--
--   "It turns '38% pass rate' into '31% of failures are invented numbers' --
--    a complaint into an objective."
--
-- `model_call_stats()` surfaced that as `top_reject_reason`. schema_v55 then
-- added the token columns, which changed the `returns table` signature and so
-- needed a DROP -- and the function that came back **no longer had
-- `top_reject_reason` in it.** Nothing failed. The pass rate still rendered.
-- The one column that made the pass rate actionable was simply gone, and had
-- been for twenty-three migrations.
--
-- This is the DROP-and-recreate hazard in its other form. schema_v58 found
-- that a DROP silently discards a function's GRANTS; this is a DROP silently
-- discarding one of its COLUMNS, because a re-emit is a retyping and a
-- retyping loses whatever the typist did not look at. Same lesson v64 learned
-- re-transcribing `declare_as_bot` from memory.
--
-- =====================================================================
-- AND THE COLUMN THAT DID NOT EXIST YET
--
-- `budget_exhausted` is a real `reject_reason`: llm.js stops asking once a run
-- has spent its allowance, and every later call returns its deterministic
-- fallback. That is correct behaviour and it is also **invisible** -- prose
-- quietly stops being written and nothing says so.
--
-- It matters more than the other reasons because it is the only one that is
-- a TUNING fact rather than a model fact. `ungrounded_number` means the model
-- misbehaved; `budget_exhausted` means we set a number too low. So it gets its
-- own column rather than being left to win or lose the `top_reject_reason`
-- race: a run where 3 of 40 calls were cut off is fine, and one where 30 were
-- is a number that needs changing, and `top_reject_reason` cannot tell those
-- apart.
--
-- `model_usage_by_agent()` (v50/v55) gets the same column, because "which
-- agent is losing its prose to the budget" is the question that actually
-- names what to fix -- and until the reservation in llm.js landed, the answer
-- was "whichever ones the registry happened to return last".

drop function if exists public.model_call_stats(int);
create or replace function public.model_call_stats(p_days int default 7)
returns table (
  task text,
  calls bigint,
  accepted bigint,
  pass_rate numeric,
  -- Restored. See the header.
  top_reject_reason text,
  -- New: its own column, not folded into the reason race above.
  budget_skipped bigint,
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
    -- The most common reason this task was refused, excluding the budget:
    -- the budget is not the model's fault and has its own column, so letting
    -- it win this race would hide the reason that is actually about quality.
    (select r.reject_reason
       from public.model_calls r
      where r.task = mc.task
        and not r.accepted
        and r.reject_reason <> 'budget_exhausted'
        and r.created_at > now() - make_interval(days => greatest(p_days, 1))
      group by r.reject_reason
      order by count(*) desc
      limit 1),
    count(*) filter (where mc.reject_reason = 'budget_exhausted')::bigint,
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

-- The DROP discarded the grant. schema_v58 is the whole reason this line is
-- restated rather than assumed: a DROP resets EXECUTE to PUBLIC, and v55's own
-- DROP of this same function is what made anon able to call it at all.
revoke all on function public.model_call_stats(int) from public, anon;
grant execute on function public.model_call_stats(int) to authenticated;

-- ---------------------------------------------------------------------
-- Per agent, so the budget question names who is losing prose.
drop function if exists public.model_usage_by_agent(int);
create or replace function public.model_usage_by_agent(p_days int default 7)
returns table (
  agent_slug text,
  calls bigint,
  accepted bigint,
  pass_rate numeric,
  budget_skipped bigint,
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
    count(*) filter (where mc.reject_reason = 'budget_exhausted')::bigint,
    coalesce(sum(mc.duration_ms), 0)::bigint,
    coalesce(sum(coalesce(mc.prompt_tokens, 0) + coalesce(mc.completion_tokens, 0)), 0)::bigint,
    round(count(*)::numeric / nullif(v_total, 0) * 100, 1)
  from public.model_calls mc
  where mc.created_at > now() - make_interval(days => greatest(p_days, 1))
  group by mc.agent_slug
  order by count(*) desc;
end;
$$;

revoke all on function public.model_usage_by_agent(int) from public, anon;
grant execute on function public.model_usage_by_agent(int) to authenticated;
