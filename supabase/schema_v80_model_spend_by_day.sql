-- schema_v80_model_spend_by_day.sql
--
-- What the model cost, per UTC day, on the page that is already organised by
-- UTC day.
--
-- `model_calls` (v49) has carried `prompt_tokens`/`completion_tokens` since
-- v55 and `created_at` since the start, so every figure here already exists;
-- what was missing was a read. `model_call_stats()` (v49/v55/v78) aggregates
-- over a whole window and cannot say which day a spend landed on, which is
-- exactly the question the intake page raises by being dated at all.
--
-- A SEPARATE FUNCTION rather than widening intake_calendar(). That one is
-- `returns table`, so adding a column means a DROP, which discards the grant
-- and hands the recreation EXECUTE TO PUBLIC (v58 found that after v55, and
-- v79 had to restate both halves for the same reason). schema_v65 already set
-- the precedent for avoiding it: `activity_flags()` is read separately and
-- joined client-side rather than widened into `leaderboard()`. One more read
-- on a page that already makes several is cheaper than a DROP on a live
-- function.
--
-- TOKENS ARE NOT THE BINDING CONSTRAINT ON THIS BOX, and the page says so.
-- Ollama on our own droplet bills nothing; what actually limits a run is
-- `runBudgetMs` against 51ms per generated token. So this number is not a
-- budget being consumed -- it is the unit that TRANSFERS. The moment the one
-- planning call per run goes to a hosted provider (which AGENTS.md names as
-- the realistic next step for quality), tokens become the invoice and
-- milliseconds stop mattering. Recording them now means the first hosted
-- month starts with a baseline rather than a surprise.
--
-- Deliberately NOT a second budget. `llm.js` already refuses a call when the
-- ms budget is spent and records `budget_exhausted`; a token cap competing
-- with it would give prose two independent ways to vanish behind one reason
-- string, and a reader could not tell which number to change. One cap, one
-- reason, and this read makes the other unit visible without arming it.
--
-- Same visibility tier as everything else that reads `model_calls`:
-- `is_admin` only. v50 states why -- operational telemetry is not part of the
-- public record, and publishing a prompt invites tuning against the prompt
-- rather than against reality. It returns no prompt text at all, only counts,
-- so the tier is about consistency rather than about a leak this one could
-- cause.

create or replace function public.model_spend_by_day(p_days int default 30)
returns table (
  spent_on          date,
  calls             bigint,
  accepted          bigint,
  prompt_tokens     bigint,
  completion_tokens bigint,
  total_tokens      bigint,
  -- Generation time only, which is the half the run budget actually meters.
  total_ms          bigint,
  -- The reason that cost the most prose that day. Same argument v49 makes for
  -- reject_reason being a column: "38% pass rate" is a complaint and
  -- "most failures were invented numbers" is an objective.
  top_reject_reason text
)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_days int := greatest(1, least(coalesce(p_days, 30), 365));
begin
  if not exists (
    select 1 from public.users u
     where u.id = auth.uid() and u.is_admin
  ) then
    -- Raise rather than return empty, the rule every intake read follows:
    -- an empty result would make "you cannot see this" and "the model was
    -- idle that day" the same answer, and the second is a real finding.
    raise exception 'model_spend_by_day: admin only';
  end if;

  return query
  with days as (
    select (mc.created_at at time zone 'utc')::date as d, mc.*
      from public.model_calls mc
     where mc.created_at >= (now() at time zone 'utc')::date - (v_days - 1)
  ),
  reasons as (
    -- The day's worst reason, excluding budget_exhausted for v78's reason:
    -- "the model misbehaved" and "a number we chose was too low" are opposite
    -- findings, and letting the second win this column would hide the first.
    select distinct on (d) d, reject_reason
      from days
     where reject_reason is not null
       and reject_reason <> 'budget_exhausted'
     group by d, reject_reason
     order by d, count(*) desc, reject_reason
  )
  select g.d,
         count(*)::bigint,
         count(*) filter (where g.accepted)::bigint,
         coalesce(sum(g.prompt_tokens), 0)::bigint,
         coalesce(sum(g.completion_tokens), 0)::bigint,
         coalesce(sum(coalesce(g.prompt_tokens, 0) + coalesce(g.completion_tokens, 0)), 0)::bigint,
         coalesce(sum(g.duration_ms), 0)::bigint,
         r.reject_reason
    from days g
    left join reasons r on r.d = g.d
   group by g.d, r.reject_reason
   order by g.d desc;
end;
$$;

comment on function public.model_spend_by_day(int) is
  'Admin only. Model calls and token spend per UTC day. Tokens are the unit that transfers to a hosted provider; milliseconds are what actually cap a run today.';

revoke all on function public.model_spend_by_day(int) from public;
grant execute on function public.model_spend_by_day(int) to authenticated;
