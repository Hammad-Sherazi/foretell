-- schema_v112_model_spend.sql
--
-- What the model costs in money, now that it does.
--
-- The model ran on our own droplet, where a call cost time and nothing else,
-- so model_calls recorded milliseconds and tokens and never a price. It now
-- runs through a hosted router billed per token, against a fixed monthly
-- budget, and a budget nobody can read is a budget nobody keeps.
--
-- cost_usd is what the provider reported for the call, or, when it reports
-- nothing, the call's tokens at the catalogue price for that model. Null when
-- neither is known; never a guessed zero, because a zero would let unpriced
-- calls through a cap that is meant to hold.
--
-- llm_budget_status() is the one read the orchestrator paces itself by and
-- the admin page shows. Same figures for both, so what an operator sees is
-- what the agents were held to.

alter table public.model_calls add column if not exists cost_usd numeric(12, 6)
  check (cost_usd is null or cost_usd >= 0);

create index if not exists model_calls_created_idx on public.model_calls (created_at);

create or replace function public.llm_budget_status(p_monthly_usd numeric default 6)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_month_start timestamptz := date_trunc('month', now() at time zone 'utc') at time zone 'utc';
  v_day_start timestamptz := date_trunc('day', now() at time zone 'utc') at time zone 'utc';
  v_days_left int;
begin
  -- A signed-in account must be an admin. The orchestrator calls this with
  -- the service-role key, where there is no auth.uid() at all; anon cannot
  -- execute it (see the grants below).
  if auth.uid() is not null
     and not coalesce((select is_admin from public.users where id = auth.uid()), false) then
    raise exception 'admin only';
  end if;

  -- Days left in the month, today included.
  v_days_left := extract(day from (date_trunc('month', now() at time zone 'utc') + interval '1 month')
                 - date_trunc('day', now() at time zone 'utc'))::int;

  return jsonb_build_object(
    'monthly_usd', p_monthly_usd,
    'month_usd', coalesce((select sum(cost_usd) from public.model_calls where created_at >= v_month_start), 0),
    'today_usd', coalesce((select sum(cost_usd) from public.model_calls where created_at >= v_day_start), 0),
    'unpriced_calls', (select count(*) from public.model_calls
                        where created_at >= v_month_start and cost_usd is null and raw_output is not null),
    'days_left', v_days_left,
    'by_model', coalesce((
      select jsonb_agg(jsonb_build_object('model', model, 'calls', calls, 'kept', kept, 'cost_usd', cost)
                       order by cost desc nulls last)
        from (select model, count(*) as calls, count(*) filter (where accepted) as kept,
                     sum(cost_usd) as cost
                from public.model_calls where created_at >= v_month_start
               group by model) m), '[]'::jsonb),
    'by_agent', coalesce((
      select jsonb_agg(jsonb_build_object('agent_slug', agent_slug, 'calls', calls, 'cost_usd', cost)
                       order by cost desc nulls last)
        from (select agent_slug, count(*) as calls, sum(cost_usd) as cost
                from public.model_calls where created_at >= v_month_start
               group by agent_slug) a), '[]'::jsonb)
  );
end;
$$;

revoke all on function public.llm_budget_status(numeric) from public, anon;
grant execute on function public.llm_budget_status(numeric) to authenticated, service_role;

select public.record_migration('schema_v112_model_spend.sql');
