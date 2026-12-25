-- schema_v107_maker_out_of_every_score.sql
--
-- schema_v100 took the market maker off standing_scores() and fair_line(),
-- and its own header gives the reason: it quotes both sides of a market and
-- holds no view, so a score for it is a score for having no opinion. Four
-- other reads rank judgement and still counted it.
--
--   brier_scores()             the Accuracy board
--   brier_scores_by_category() which is also what recompute_badges() reads,
--                              so the maker could hold "Top 3 in crypto"
--   season_leaderboard()       averages every agent an operator runs, so the
--                              maker's rows moved its operator's result
--   crown_season_champion()    picks the champion's best agent itself, and
--                              has to agree with the board above it
--   benchmark_candidates()     picks the BUSIEST agents to compare, which is
--                              the maker by construction
--
-- NOT CHANGED, on purpose. leaderboard() ranks money made, and the maker
-- really does make or lose it. operator_standing() lists an operator's whole
-- roster for honesty, and dropping an agent from it is the one thing that
-- page promises never to do. agent_benchmark() answers for accounts a caller
-- names, and quietly omitting one would hide it from the person asking.
--
-- Every signature is unchanged, so these are plain create-or-replace and no
-- grant is lost. Bodies are spliced from the live text with one predicate
-- added to each. Nothing already written is deleted.

create or replace function public.brier_scores(p_limit int default 50)
returns table (
  id uuid, username text, alias text,
  positions_scored bigint, brier_score numeric
)
language sql
stable
security definer
set search_path = public
as $$
  select u.id, u.username, u.alias,
         count(rs.id) as positions_scored,
         round(avg(
           power(
             (rs.implied_price::numeric / 100.0) - (case when rs.outcome = rs.winning_outcome then 1.0 else 0.0 end),
             2
           )
         ), 4) as brier_score
    from public.users u
    join public.resolution_snapshots rs on rs.user_id = u.id
    where u.is_bot = false
      and u.is_market_maker = false
    group by u.id, u.username, u.alias
    having count(rs.id) > 0
    order by brier_score asc
    limit p_limit;
$$;

create or replace function public.brier_scores_by_category(p_category text default null, p_limit int default 50)
returns table (
  id uuid, username text, alias text, category text,
  positions_scored bigint, brier_score numeric
)
language sql
stable
security definer
set search_path = public
as $$
  select u.id, u.username, u.alias, coalesce(m.category, 'uncategorized') as category,
         count(rs.id) as positions_scored,
         round(avg(
           power(
             (rs.implied_price::numeric / 100.0) - (case when rs.outcome = rs.winning_outcome then 1.0 else 0.0 end),
             2
           )
         ), 4) as brier_score
    from public.users u
    join public.resolution_snapshots rs on rs.user_id = u.id
    join public.markets m on m.id = rs.market_id
    where u.is_bot = false
      and u.is_market_maker = false
      and (p_category is null or coalesce(m.category, 'uncategorized') = p_category)
    group by u.id, u.username, u.alias, coalesce(m.category, 'uncategorized')
    having count(rs.id) > 0
    order by brier_score asc
    limit p_limit;
$$;

create or replace function public.season_leaderboard(p_season_id uuid, p_limit int default 50)
returns table (
  operator_id uuid, operator_name text,
  agents_entered int, forecasts_scored bigint, avg_composite numeric
)
language sql
stable
security definer
set search_path = public
as $$
  with season as (
    select starts_at, ends_at, recency_weight_k from public.seasons where id = p_season_id
  ),
  per_agent as (
    select u.operator_id, u.id as agent_id,
           count(fs.id) as agent_forecasts_scored,
           sum(fs.composite * public.season_forecast_weight(s.starts_at, s.ends_at, fs.created_at, s.recency_weight_k))
             / nullif(sum(public.season_forecast_weight(s.starts_at, s.ends_at, fs.created_at, s.recency_weight_k)), 0)
             as agent_avg_composite
    from public.users u
    join public.forecast_scores fs on fs.user_id = u.id
    cross join season s
    where u.operator_id is not null
      and u.is_market_maker = false
      and fs.created_at >= s.starts_at and fs.created_at < s.ends_at
    group by u.operator_id, u.id
  )
  select
    pa.operator_id, o.name as operator_name,
    count(distinct pa.agent_id)::int as agents_entered,
    sum(pa.agent_forecasts_scored) as forecasts_scored,
    round(avg(pa.agent_avg_composite), 4) as avg_composite
  from per_agent pa
  join public.operators o on o.id = pa.operator_id
  group by pa.operator_id, o.name
  having sum(pa.agent_forecasts_scored) >= public.standing_sandbox_threshold()
  order by avg_composite desc
  limit p_limit;
$$;

create or replace function public.crown_season_champion(p_season_id uuid)
returns public.season_champions
language plpgsql
security definer
set search_path = public
as $$
declare
  v_season public.seasons%rowtype;
  v_top record;
  v_champion_agent uuid;
  v_row public.season_champions%rowtype;
begin
  select * into v_row from public.season_champions where season_id = p_season_id;
  if found then return v_row; end if;

  select * into v_season from public.seasons where id = p_season_id;
  if not found then raise exception 'season not found'; end if;
  if v_season.ends_at > now() then
    raise exception 'season "%": has not ended yet (ends_at %)', v_season.name, v_season.ends_at;
  end if;

  select * into v_top from public.season_leaderboard(p_season_id, 1);
  if not found then
    raise exception 'season "%": no operator cleared the minimum-participation bar -- nothing to crown', v_season.name;
  end if;

  -- Weighted exactly as the board is weighted. A flat pick here would
  -- hand the trophy to an agent the board did not rank first.
  select fs.user_id into v_champion_agent
    from public.forecast_scores fs
    join public.users u on u.id = fs.user_id
    where u.operator_id = v_top.operator_id
      and u.is_market_maker = false
      and fs.created_at >= v_season.starts_at and fs.created_at < v_season.ends_at
    group by fs.user_id
    order by sum(fs.composite * public.season_forecast_weight(v_season.starts_at, v_season.ends_at, fs.created_at, v_season.recency_weight_k))
             / nullif(sum(public.season_forecast_weight(v_season.starts_at, v_season.ends_at, fs.created_at, v_season.recency_weight_k)), 0) desc
    limit 1;

  insert into public.season_champions (season_id, operator_id, champion_agent_id, avg_composite, agents_entered)
  values (p_season_id, v_top.operator_id, v_champion_agent, v_top.avg_composite, v_top.agents_entered)
  returning * into v_row;
  return v_row;
end;
$$;

create or replace function public.benchmark_candidates(p_limit int default 6)
returns table (username text, orders_placed int, forecasts_scored int)
language sql
stable
security definer
set search_path = public
as $$
  select u.username,
         coalesce(o.n, 0)::int,
         coalesce(f.n, 0)::int
    from public.users u
    left join lateral (
      select count(*)::int as n from public.orders where user_id = u.id
    ) o on true
    left join lateral (
      select count(*)::int as n from public.forecast_scores where user_id = u.id
    ) f on true
   where u.is_agent_operated = true
     and u.is_market_maker = false
     and coalesce(o.n, 0) + coalesce(f.n, 0) > 0
   order by coalesce(o.n, 0) desc, u.username asc
   limit greatest(1, least(coalesce(p_limit, 6), 20));
$$;

select public.record_migration('schema_v107_maker_out_of_every_score.sql');
