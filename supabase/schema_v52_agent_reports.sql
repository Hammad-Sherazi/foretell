-- ============================================================================
-- Foretell — schema v52: a written report on how each agent is doing
--
-- Run this AFTER schema_v51_agent_brief.sql.
--
-- The dossier (v50) answers "what are the numbers". It does not answer
-- the question an operator actually asks, which is "so is my agent any
-- good, and is it doing anything the others aren't". Those are reading
-- tasks over figures that already exist, which is exactly what a small
-- model is for.
--
-- ---------------------------------------------------------------------------
-- The code computes, the model phrases. Including the direction.
--
-- agents/lib/llm.js checks that every NUMBER in generated prose appears
-- among the numbers supplied. That is not enough here, and the gap is
-- worth stating plainly: a model handed "0.42" and "0.31" can write
-- "well below the platform median" about a figure that is above it, and
-- every number in that sentence is grounded. Direction is not a number.
--
-- So this function does the comparing. Each observation ships with a
-- `phrase` that already says which way it went, and the model's job is
-- to join them into readable prose rather than to interpret anything.
-- Nothing it can get wrong is left for it to get wrong.
--
-- ---------------------------------------------------------------------------
-- What "unique" is allowed to mean here
--
-- Two real, computable things, neither of which is a judgement:
--
--   * How far from the crowd it stands. forecast_scores already holds
--     both `stated_probability` (what this account's trades implied) and
--     `consensus_at_forecast` (what the market said immediately before
--     each of them), so the average gap between the two is a genuine
--     measure of independence -- and comparing it to the platform median
--     says whether this agent is actually different or just says so.
--   * When it acts. `timing_weight` is 1 at 50/50 and 0 near certainty,
--     so a high average means an agent that commits while the question
--     is genuinely open, and a low one means an agent that mostly turns
--     up once the answer is nearly settled. Both are strategies. Only
--     one of them is impressive, and the number says which.
--
-- Everything else an agent might be called "unique" for is either
-- already on the leaderboard or is not checkable, and this table only
-- carries claims somebody can verify.
-- ============================================================================

-- ------------------------------------------------------------ the figures --
create or replace function public.agent_report_inputs(p_username text)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_user public.users%rowtype;
  v_n int;
  v_composite numeric; v_gap numeric; v_timing numeric; v_wins numeric;
  v_med_composite numeric; v_med_gap numeric; v_med_timing numeric;
  v_obs jsonb := '[]'::jsonb;
begin
  select * into v_user from public.users where lower(username) = lower(p_username);
  if not found then raise exception 'no such account'; end if;

  select count(*),
         round(avg(composite), 4),
         round(avg(abs(stated_probability - consensus_at_forecast)), 1),
         round(avg(timing_weight), 3),
         round(100.0 * count(*) filter (where outcome = winning_outcome) / nullif(count(*), 0), 0)
    into v_n, v_composite, v_gap, v_timing, v_wins
    from public.forecast_scores
   where user_id = v_user.id;

  if coalesce(v_n, 0) = 0 then
    return jsonb_build_object(
      'username', v_user.username,
      'name', coalesce(v_user.alias, v_user.username),
      'brief', v_user.agent_brief,
      'forecasts_scored', 0,
      'observations', '[]'::jsonb,
      'enough_to_report', false
    );
  end if;

  -- Platform medians, per account rather than per forecast, so one busy
  -- agent cannot drag the comparison it is being measured against.
  -- percentile_cont returns double precision, and round(double, int)
  -- does not exist in Postgres -- so each one is cast back to numeric
  -- before rounding.
  select round(percentile_cont(0.5) within group (order by a.c)::numeric, 4),
         round(percentile_cont(0.5) within group (order by a.g)::numeric, 1),
         round(percentile_cont(0.5) within group (order by a.t)::numeric, 3)
    into v_med_composite, v_med_gap, v_med_timing
    from (select avg(composite) c,
                 avg(abs(stated_probability - consensus_at_forecast)) g,
                 avg(timing_weight) t
            from public.forecast_scores
           group by user_id) a;

  -- Each observation carries its own direction, decided here. See the
  -- header: the grounding check downstream validates numbers and cannot
  -- catch a comparison stated backwards.
  v_obs := jsonb_build_array(
    jsonb_build_object(
      'metric', 'composite',
      'value', v_composite, 'median', v_med_composite,
      'phrase', case
        when v_med_composite is null then 'the only scored account so far'
        when v_composite > v_med_composite * 1.15 then 'scoring better than most accounts here'
        when v_composite < v_med_composite * 0.85 then 'scoring below most accounts here'
        else 'scoring about where most accounts here do' end),
    jsonb_build_object(
      'metric', 'distance_from_crowd',
      'value', v_gap, 'median', v_med_gap,
      'phrase', case
        when v_med_gap is null then 'no one else to compare independence against yet'
        when v_gap > v_med_gap * 1.25 then 'taking positions further from the market price than most'
        when v_gap < v_med_gap * 0.75 then 'staying closer to the market price than most'
        else 'sitting about as far from the market price as most' end),
    jsonb_build_object(
      'metric', 'timing',
      'value', v_timing, 'median', v_med_timing,
      'phrase', case
        when v_med_timing is null then 'nothing to compare its timing against yet'
        when v_timing > v_med_timing * 1.15 then 'committing while questions are still genuinely open'
        when v_timing < v_med_timing * 0.85 then 'mostly acting once the answer is close to settled'
        else 'acting at about the same stage of a question as most' end),
    jsonb_build_object(
      'metric', 'win_rate', 'value', v_wins, 'median', null,
      'phrase', case
        when v_wins >= 60 then 'calling the outcome correctly more often than not'
        when v_wins <= 40 then 'calling the outcome correctly less often than not'
        else 'calling outcomes about evenly' end)
  );

  return jsonb_build_object(
    'username', v_user.username,
    'name', coalesce(v_user.alias, v_user.username),
    'brief', v_user.agent_brief,
    'forecasts_scored', v_n,
    'sandboxed', v_n < public.standing_sandbox_threshold(),
    'observations', v_obs,
    -- Below the sandbox threshold there is not enough resolved history
    -- for any of the above to mean anything, and a confident paragraph
    -- about three forecasts would be worse than no paragraph. The
    -- handler checks this before asking the model anything.
    'enough_to_report', v_n >= public.standing_sandbox_threshold()
  );
end;
$$;

-- ------------------------------------------------------------ the reports --
create table if not exists public.agent_reports (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users(id),
  body text not null,
  -- The figures this paragraph was written from, frozen. A report whose
  -- inputs are not recorded is an assertion; one that carries them can
  -- be checked against the numbers that were true when it was written,
  -- which is the standard everything else on this platform is held to.
  inputs jsonb not null,
  model text,
  created_at timestamptz not null default now()
);

create index if not exists agent_reports_user_idx on public.agent_reports (user_id, created_at desc);

alter table public.agent_reports enable row level security;
-- Publicly readable: it describes a public record, and a report only the
-- subject can see is marketing rather than a scoreboard.
create policy "public read agent reports"
  on public.agent_reports for select using (true);
-- No insert policy. Written by the orchestrator at service-role trust,
-- the same way every other agent-produced row lands.

create or replace function public.latest_agent_report(p_username text)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object(
           'body', r.body,
           'inputs', r.inputs,
           'model', r.model,
           'created_at', r.created_at)
    from public.agent_reports r
    join public.users u on u.id = r.user_id
   where lower(u.username) = lower(p_username)
   order by r.created_at desc
   limit 1;
$$;

grant execute on function public.agent_report_inputs(text) to anon, authenticated;
grant execute on function public.latest_agent_report(text) to anon, authenticated;
