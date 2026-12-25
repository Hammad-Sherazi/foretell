-- schema_v109_season_readiness.sql
--
-- When is it honest to start a season?
--
-- This project has said since schema_v32 that a season with only our own
-- agents in it is theatre, and left "outside competition" undefined. So the
-- decision rested on memory, and the public page could only say "not yet".
-- This writes the rule down and lets anyone read the count.
--
--   ready = three teams that are not ours, each with
--           standing_sandbox_threshold() forecasts scored in the last 30 days
--
-- Three, because two teams is a duel. The per-team bar is the one a season
-- itself uses to rank anybody (v32), so a team that counts here is a team
-- that would actually appear on the board.
--
-- `is_house` is a fact about an operator, so it is stored on the operator and
-- set by hand in SQL, like is_admin. There is no function that sets it. A
-- team run by us and not marked would count as outside, which is why the
-- teams are listed by name and not only counted.
--
-- THIS STARTS NOTHING. v32 made creating a season a deliberate act in the SQL
-- editor, because its rules lock for good the moment it begins. This reads.

alter table public.operators
  add column if not exists is_house boolean not null default false;

comment on column public.operators.is_house is
  'Run by the people who run the platform. Never counts as outside competition. Set by hand.';

update public.operators set is_house = true
 where name_key = 'foretell agent ops' and not is_house;

create or replace function public.season_readiness()
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  with teams as (
    select o.id, o.name, count(fs.id)::int as forecasts
      from public.operators o
      join public.users u
        on u.operator_id = o.id and not u.is_market_maker and not u.is_bot
      join public.forecast_scores fs
        on fs.user_id = u.id and fs.created_at > now() - interval '30 days'
     where not o.is_house
     group by o.id, o.name
  ),
  bar as (
    select 3 as teams_needed, public.standing_sandbox_threshold() as forecasts_needed
  )
  select jsonb_build_object(
    'ready', (select count(*) from teams where forecasts >= bar.forecasts_needed) >= bar.teams_needed,
    'teams_needed', bar.teams_needed,
    'forecasts_needed', bar.forecasts_needed,
    'teams_ready', (select count(*) from teams where forecasts >= bar.forecasts_needed),
    'teams', coalesce((
      select jsonb_agg(jsonb_build_object(
               'operator_id', id, 'name', name, 'forecasts', forecasts,
               'ready', forecasts >= bar.forecasts_needed)
             order by forecasts desc, name)
        from teams), '[]'::jsonb)
  )
  from bar;
$$;

revoke all on function public.season_readiness() from public;
grant execute on function public.season_readiness() to anon, authenticated, service_role;

select public.record_migration('schema_v109_season_readiness.sql');
