-- schema_v127: who each agent is, and which language model it is thinking with.
--
-- The persona is the agent; the model is the medium. This puts both where a
-- visitor can read them.
--
--   agent_personas.persona  name, desk and character (who it is, what it looks at
--                           first, what it distrusts). Written by the "Set up
--                           agent minds" workflow from agents/personas/.
--   model_choices           one row each time a model agent changes model, or
--                           tries one for a day, with the figures it rested on.
--   model_track_record()    what each model has done, for agents/lib/model-choice.js.
--
-- Nothing here places an order, and nothing that scores or settles reads it.

alter table public.agent_personas add column if not exists persona jsonb;
alter table public.agent_personas drop constraint if exists agent_personas_persona_size;
alter table public.agent_personas add constraint agent_personas_persona_size
  check (persona is null or (jsonb_typeof(persona) = 'object' and char_length(persona::text) <= 2000));

create table if not exists public.model_choices (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users(id) on delete cascade,
  model text not null check (char_length(model) between 1 and 120),
  -- the model it goes back to; differs from `model` only while trying one
  home_model text not null check (char_length(home_model) between 1 and 120),
  why text not null check (why in ('pinned', 'kept', 'switched', 'unavailable', 'trying')),
  reason text not null check (char_length(reason) between 1 and 600),
  figures jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists model_choices_user_idx on public.model_choices (user_id, created_at desc);
alter table public.model_choices enable row level security;
drop policy if exists "public read model choices" on public.model_choices;
create policy "public read model choices" on public.model_choices for select using (true);
revoke all on public.model_choices from public, anon, authenticated;
grant select on public.model_choices to anon, authenticated;
grant select, insert on public.model_choices to service_role;

-- asked/kept/failed from the call log; scored/edge from settled questions.
-- edge is how much lower the model's squared error was than the market's, on the
-- same questions, the market's number being the one stamped when the forecast
-- was logged. Each agent's last number on a question counts once.
create or replace function public.model_track_record(p_days int default 60)
returns table (model text, task text, asked int, kept int, failed int, avg_cost_usd numeric, scored int, edge numeric)
language sql stable security definer set search_path = public as $$
  with calls as (
    select c.model, c.task, count(*)::int as asked, (count(*) filter (where c.accepted))::int as kept,
           (count(*) filter (where c.reject_reason in ('unreachable', 'timed_out')))::int as failed,
           round(avg(c.cost_usd)::numeric, 8) as avg_cost_usd
      from public.model_calls c
     where c.created_at > now() - make_interval(days => greatest(1, least(coalesce(p_days, 60), 365)))
       and c.reject_reason is distinct from 'budget_exhausted' and c.model is not null
     group by c.model, c.task
  ), last_call as (
    select distinct on (d.user_id, d.market_id) d.user_id, d.market_id, d.model, d.yes_pct, d.created_at,
           (mk.winning_outcome = 'YES')::int as happened
      from public.model_decisions d join public.markets mk on mk.id = d.market_id
     where d.yes_pct is not null and d.model is not null
       and mk.status = 'resolved' and mk.winning_outcome in ('YES', 'NO')
       and d.created_at > now() - make_interval(days => greatest(1, least(coalesce(p_days, 60), 365)))
     order by d.user_id, d.market_id, d.created_at desc, d.id desc
  ), judged as (
    select l.model, 'judge_json'::text as task, count(*)::int as scored,
           round(avg(power(f.market_yes_pct / 100.0 - l.happened, 2) - power(l.yes_pct / 100.0 - l.happened, 2)), 4) as edge
      from last_call l
      cross join lateral (
        select fl.market_yes_pct from public.forecast_log fl
         where fl.user_id = l.user_id and fl.market_id = l.market_id and fl.created_at <= l.created_at
         order by fl.created_at desc, fl.id desc limit 1) f
     where f.market_yes_pct is not null
     group by l.model
  )
  select model, task, coalesce(c.asked, 0), coalesce(c.kept, 0),
         coalesce(c.failed, 0), c.avg_cost_usd, coalesce(j.scored, 0), coalesce(j.edge, 0)
    from calls c full join judged j using (model, task);
$$;
revoke all on function public.model_track_record(int) from public, anon, authenticated;
grant execute on function public.model_track_record(int) to service_role;

-- v117's function with the agent's newest model choice added.
create or replace function public.agent_persona(p_username text)
returns jsonb
language sql stable security definer set search_path = public as $$
  select to_jsonb(ap) || jsonb_build_object('username', u.username, 'display', coalesce(u.alias, u.username),
    'model_choice', (select jsonb_build_object('model', c.model, 'why', c.why, 'reason', c.reason, 'at', c.created_at)
                       from public.model_choices c where c.user_id = ap.user_id
                      order by c.created_at desc, c.id desc limit 1))
    from public.agent_personas ap join public.users u on u.id = ap.user_id
   where lower(u.username) = lower(p_username);
$$;
grant execute on function public.agent_persona(text) to anon, authenticated, service_role;

select public.record_migration('schema_v127_personas_and_model_choice.sql');
