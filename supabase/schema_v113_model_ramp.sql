-- schema_v113_model_ramp.sql
--
-- The monthly budget is a ceiling, not a target.
--
-- schema_v112 paces model spending to a share of the month. That keeps the
-- spend under the cap, and it would also spend the whole cap every month
-- whether or not anything was gained by it. This adds the other half: an
-- allowance that starts where the agents were before the hosted models,
-- and climbs a step at a time, only when the climb is earned.
--
-- WHERE IT STARTS. The baseline is the number of calls a day the agents made
-- on the self-hosted model over the fourteen days before the first hosted
-- call, and the share of those answers that passed every check. Stage 0
-- allows exactly that many calls a day. Each stage allows half as many again
-- (1.5x per stage).
--
-- WHEN IT CLIMBS. At most once a week, and only if all three hold over the
-- current stage:
--   demand   at least 10% of asks were refused for want of allowance, so the
--            agents wanted more than they were given;
--   quality  the share of answers that passed every check is at least what
--            the self-hosted model managed, so more calls means more of what
--            we publish, not more of what we throw away;
--   room     the next stage, at this stage's real cost per call, still fits
--            the monthly cap.
-- It steps DOWN if quality falls ten points below the baseline: paying more
-- for worse answers is the one outcome worth reversing at once.
--
-- llm_ramp_tick() is called by the orchestrator before each run with the
-- service key. It is the only writer. Every change is logged with the figures
-- that justified it, so "why is the allowance what it is" has an answer.

create table if not exists public.llm_ramp (
  id int primary key default 1 check (id = 1),
  stage int not null default 0 check (stage between 0 and 20),
  stage_started_at timestamptz not null default now(),
  baseline_calls_per_day numeric not null check (baseline_calls_per_day > 0),
  baseline_kept_rate numeric check (baseline_kept_rate between 0 and 1),
  updated_at timestamptz not null default now()
);

create table if not exists public.llm_ramp_log (
  id uuid primary key default gen_random_uuid(),
  from_stage int, to_stage int not null,
  reason text not null,
  metrics jsonb not null default '{}'::jsonb,
  -- clock_timestamp, not now(): several steps can be logged in one
  -- transaction, and now() would give them all the same time.
  created_at timestamptz not null default clock_timestamp()
);

alter table public.llm_ramp enable row level security;
alter table public.llm_ramp_log enable row level security;
revoke all on public.llm_ramp, public.llm_ramp_log from anon, authenticated;

create or replace function public.llm_ramp_tick(p_monthly_usd numeric default 6)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v public.llm_ramp%rowtype;
  v_first_hosted timestamptz;
  v_base_calls numeric; v_base_kept numeric;
  v_calls int; v_kept int; v_short int; v_cost numeric; v_priced int;
  v_rate numeric; v_short_share numeric; v_per_call numeric; v_next_month numeric;
  v_to int; v_reason text;
  v_day_start timestamptz := date_trunc('day', now() at time zone 'utc') at time zone 'utc';
  v_today int;
  v_cap int;
begin
  -- Service role (no auth.uid()) or an admin, and nobody else.
  if auth.uid() is not null
     and not coalesce((select is_admin from public.users where id = auth.uid()), false) then
    raise exception 'admin only';
  end if;

  select * into v from public.llm_ramp where id = 1 for update;
  if not found then
    -- Hosted model ids carry a provider prefix ("org/model"); the
    -- self-hosted one never did.
    select min(created_at) into v_first_hosted from public.model_calls where model like '%/%';
    select count(*)::numeric / 14,
           avg(case when accepted then 1.0 else 0.0 end)
      into v_base_calls, v_base_kept
      from public.model_calls
     where model not like '%/%'
       and coalesce(reject_reason, '') <> 'budget_exhausted'
       and created_at >= coalesce(v_first_hosted, now()) - interval '14 days'
       and created_at <  coalesce(v_first_hosted, now());
    -- A floor, so a quiet fortnight cannot start the ramp at nothing.
    v_base_calls := greatest(coalesce(v_base_calls, 0), 20);
    insert into public.llm_ramp (stage, baseline_calls_per_day, baseline_kept_rate)
      values (0, round(v_base_calls, 2), v_base_kept)
      returning * into v;
    insert into public.llm_ramp_log (from_stage, to_stage, reason, metrics)
      values (null, 0, 'started at the self-hosted baseline',
              jsonb_build_object('baseline_calls_per_day', v.baseline_calls_per_day,
                                 'baseline_kept_rate', v.baseline_kept_rate));
  end if;

  if now() >= v.stage_started_at + interval '7 days' then
    select count(*) filter (where coalesce(reject_reason, '') <> 'budget_exhausted'),
           count(*) filter (where accepted),
           count(*) filter (where reject_reason = 'budget_exhausted'),
           sum(cost_usd), count(cost_usd)
      into v_calls, v_kept, v_short, v_cost, v_priced
      from public.model_calls
     where model like '%/%' and created_at >= v.stage_started_at;

    v_rate := case when v_calls > 0 then v_kept::numeric / v_calls end;
    v_short_share := case when v_calls + v_short > 0 then v_short::numeric / (v_calls + v_short) else 0 end;
    v_per_call := case when v_priced > 0 then v_cost / v_priced end;
    v_next_month := v_per_call * v.baseline_calls_per_day * power(1.5, v.stage + 1) * 30;
    v_to := v.stage;

    if v_rate is not null and v.baseline_kept_rate is not null
       and v.stage > 0 and v_rate < v.baseline_kept_rate - 0.10 then
      v_to := v.stage - 1;
      v_reason := 'stepped down: answers passing every check fell well below the self-hosted baseline';
    elsif v_rate is null then
      v_reason := 'held: no hosted answers at this stage yet';
    elsif v_short_share < 0.10 then
      v_reason := 'held: the agents asked for no more than they were allowed';
    elsif v.baseline_kept_rate is not null and v_rate < v.baseline_kept_rate then
      v_reason := 'held: fewer answers pass every check than on the self-hosted model';
    elsif v_next_month is null or v_next_month > p_monthly_usd then
      v_reason := 'held: the next stage would not fit the monthly budget';
    else
      v_to := v.stage + 1;
      v_reason := 'climbed: the agents wanted more, and the answers were as good or better';
    end if;

    insert into public.llm_ramp_log (from_stage, to_stage, reason, metrics)
      values (v.stage, v_to, v_reason, jsonb_build_object(
        'calls', v_calls, 'kept_rate', v_rate, 'refused_share', v_short_share,
        'cost_usd', v_cost, 'cost_per_call', v_per_call, 'next_stage_month_usd', v_next_month));
    update public.llm_ramp set stage = v_to, stage_started_at = now(), updated_at = now()
     where id = 1 returning * into v;
  end if;

  v_cap := ceil(v.baseline_calls_per_day * power(1.5, v.stage))::int;
  select count(*) into v_today from public.model_calls
   where model like '%/%' and created_at >= v_day_start
     and coalesce(reject_reason, '') <> 'budget_exhausted';

  return jsonb_build_object(
    'stage', v.stage,
    'stage_started_at', v.stage_started_at,
    'baseline_calls_per_day', v.baseline_calls_per_day,
    'baseline_kept_rate', v.baseline_kept_rate,
    'daily_call_cap', v_cap,
    'calls_today', v_today,
    -- What this tick decided, else the most recent step on record.
    'last_reason', coalesce(v_reason, (select reason from public.llm_ramp_log order by created_at desc limit 1))
  );
end;
$$;

revoke all on function public.llm_ramp_tick(numeric) from public, anon;
grant execute on function public.llm_ramp_tick(numeric) to authenticated, service_role;

-- Read-only view of the same thing, for the admin page: the ladder so far.
create or replace function public.llm_ramp_history(p_limit int default 20)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if not coalesce((select is_admin from public.users where id = auth.uid()), false) then
    raise exception 'admin only';
  end if;
  return jsonb_build_object(
    'ramp', (select to_jsonb(r) from public.llm_ramp r where id = 1),
    'log', coalesce((select jsonb_agg(to_jsonb(l) order by l.created_at desc)
                       from (select * from public.llm_ramp_log order by created_at desc
                              limit greatest(1, least(coalesce(p_limit, 20), 100))) l), '[]'::jsonb));
end;
$$;
revoke all on function public.llm_ramp_history(int) from public, anon;
grant execute on function public.llm_ramp_history(int) to authenticated;

-- Is it smarter? Per model, the same questions asked of the self-hosted one:
-- how often an answer passes every check, why the rest fail, how long a call
-- takes, and what a published sentence costs. Admin only, like model_calls.
create or replace function public.model_scorecard(p_days int default 14)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if not coalesce((select is_admin from public.users where id = auth.uid()), false) then
    raise exception 'admin only';
  end if;
  return coalesce((
    select jsonb_agg(row_to_json(s) order by s.hosted, s.kept_rate desc nulls last)
      from (
        select model,
               model like '%/%' as hosted,
               count(*) as calls,
               round(avg(case when accepted then 1.0 else 0.0 end), 3) as kept_rate,
               round(avg(duration_ms))::int as avg_ms,
               sum(cost_usd) as cost_usd,
               case when count(*) filter (where accepted) > 0
                    then sum(cost_usd) / count(*) filter (where accepted) end as cost_per_kept,
               mode() within group (order by reject_reason) filter (where not accepted) as top_reject
          from public.model_calls
         where created_at >= now() - make_interval(days => greatest(1, least(coalesce(p_days, 14), 90)))
           and coalesce(reject_reason, '') <> 'budget_exhausted'
         group by model
      ) s), '[]'::jsonb);
end;
$$;
revoke all on function public.model_scorecard(int) from public, anon;
grant execute on function public.model_scorecard(int) to authenticated;

select public.record_migration('schema_v113_model_ramp.sql');
