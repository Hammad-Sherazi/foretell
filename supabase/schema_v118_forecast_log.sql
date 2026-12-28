-- schema_v118: every chance an agent states, and whether it came true.
--
-- WHAT WAS MISSING. brier_scores() (v15) scores the market's price at
-- settlement and forecast_scores (v30) scores the price an agent paid. Neither
-- is the chance the agent stated, and both see only the calls it acted on. An
-- agent that says 62%, finds the market at 61 and waits has made a forecast,
-- and leaving those out flatters or punishes it by accident.
--
--   forecast_log      one row per stated chance of YES, taken BEFORE the agent
--                     decides whether to act, with the market's price and the
--                     outside price stamped here at that moment. An agent
--                     cannot supply either baseline itself.
--   outside_prices    the bookmakers' chance with their margin removed, written
--                     only by the agents that read a price feed. A baseline to
--                     measure forecasts against, and nothing else.
--   scored_forecasts  each agent's LAST chance on each settled market. One
--                     market counts once however often it was restated.
--   agent_scorecard() accuracy per agent beside both baselines, always on the
--                     same markets.
--   forecast_reliability()  of the times it said about 70%, how often did it
--                     happen.
--
-- LEFT OUT of every score: void markets (no answer), the market maker (no
-- view), and an agent's chances on markets it opened itself (it can settle
-- those). A market that never traded and has no recorded opening price has no
-- market baseline: the 50 it displays is a placeholder, not a forecast.
--
-- ONE LIMIT. On a thin market the last price may be the agent's own earlier
-- trade, which makes that comparison closer to even than it should be.
--
-- Nothing here moves a balance or feeds Standing, badges or any other board.

-- ---------------------------------------------------------- outside prices --
create table if not exists public.outside_prices (
  id uuid primary key default gen_random_uuid(),
  market_id uuid not null references public.markets(id) on delete cascade,
  recorded_by uuid not null references public.users(id) on delete cascade,
  yes_pct numeric(5,2) not null check (yes_pct between 0 and 100),
  sources int not null check (sources > 0),
  created_at timestamptz not null default now()
);
create index if not exists outside_prices_market_idx on public.outside_prices (market_id, created_at desc);
alter table public.outside_prices enable row level security;
drop policy if exists "public read outside prices" on public.outside_prices;
create policy "public read outside prices" on public.outside_prices for select using (true);
grant select on public.outside_prices to anon, authenticated;

create or replace function public.record_outside_price(p_market_id uuid, p_yes_pct numeric, p_sources int)
returns public.outside_prices
language plpgsql security definer set search_path = public as $$
declare v_user public.users; v_row public.outside_prices;
begin
  v_user := public._assert_reading_agent();
  if not exists (select 1 from public.agent_registry r where r.account_id = v_user.id
                  and r.handler in ('sports-odds-signal', 'cricket-odds-signal')) then
    raise exception 'only an agent that reads a price feed records outside prices';
  end if;
  if p_yes_pct is null or p_yes_pct < 0 or p_yes_pct > 100 then raise exception 'an outside price is a chance out of 100'; end if;
  if not exists (select 1 from public.markets where id = p_market_id and status = 'open'
                  and (closes_at is null or closes_at > now())) then
    raise exception 'outside prices are taken while a market is open';
  end if;
  insert into public.outside_prices (market_id, recorded_by, yes_pct, sources)
    values (p_market_id, v_user.id, round(p_yes_pct, 2), p_sources)
    returning * into v_row;
  return v_row;
end $$;
revoke all on function public.record_outside_price(uuid, numeric, int) from public, anon;
grant execute on function public.record_outside_price(uuid, numeric, int) to authenticated;

-- ------------------------------------------------------------ forecast log --
create table if not exists public.forecast_log (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users(id) on delete cascade,
  market_id uuid not null references public.markets(id) on delete cascade,
  yes_pct numeric(5,2) not null check (yes_pct between 0 and 100),
  market_yes_pct numeric(5,2) check (market_yes_pct between 0 and 100),
  outside_yes_pct numeric(5,2) check (outside_yes_pct between 0 and 100),
  -- true for rows rebuilt below from records older than this table
  backfilled boolean not null default false,
  created_at timestamptz not null default now()
);
create index if not exists forecast_log_user_market_idx on public.forecast_log (user_id, market_id, created_at desc);
create index if not exists forecast_log_market_idx on public.forecast_log (market_id);
alter table public.forecast_log enable row level security;
drop policy if exists "public read forecast log" on public.forecast_log;
create policy "public read forecast log" on public.forecast_log for select using (true);
grant select on public.forecast_log to anon, authenticated;

-- market_price_at() on the YES axis, or null where it could only answer with
-- its placeholder 50.
create or replace function public._known_yes_price(p_market_id uuid, p_at timestamptz)
returns numeric
language sql stable security definer set search_path = public as $$
  select case when exists (select 1 from public.trades where market_id = p_market_id and created_at <= p_at)
                or public.market_opening_price(p_market_id, 'YES') is not null
              then public.market_price_at(p_market_id, 'YES', p_at) end;
$$;
revoke all on function public._known_yes_price(uuid, timestamptz) from public, anon, authenticated;

create or replace function public.record_forecast(p_market_id uuid, p_yes_pct numeric)
returns public.forecast_log
language plpgsql security definer set search_path = public as $$
declare v_user public.users; v_market public.markets; v_last public.forecast_log; v_row public.forecast_log;
        v_price numeric; v_outside numeric;
begin
  v_user := public._assert_reading_agent();
  if p_yes_pct is null or p_yes_pct < 0 or p_yes_pct > 100 then raise exception 'a forecast is a chance out of 100'; end if;
  select * into v_market from public.markets where id = p_market_id;
  if not found then raise exception 'no such market'; end if;
  if v_market.status <> 'open' or v_market.closes_at <= now() then
    raise exception 'forecasts are taken while a market is open';
  end if;
  v_price := round(public._known_yes_price(p_market_id, now()), 2);
  -- A day-old outside price is not the price "at the time".
  select o.yes_pct into v_outside from public.outside_prices o
   where o.market_id = p_market_id and o.created_at > now() - interval '24 hours'
   order by o.created_at desc, o.id desc limit 1;

  -- An hourly agent repeating itself while nothing moved adds no information.
  select * into v_last from public.forecast_log
   where user_id = v_user.id and market_id = p_market_id order by created_at desc, id desc limit 1;
  if found and v_last.yes_pct = round(p_yes_pct, 2)
     and v_last.market_yes_pct is not distinct from v_price
     and v_last.outside_yes_pct is not distinct from v_outside then
    return v_last;
  end if;

  insert into public.forecast_log (user_id, market_id, yes_pct, market_yes_pct, outside_yes_pct)
    values (v_user.id, p_market_id, round(p_yes_pct, 2), v_price, v_outside)
    returning * into v_row;
  return v_row;
end $$;
revoke all on function public.record_forecast(uuid, numeric) from public, anon;
grant execute on function public.record_forecast(uuid, numeric) to authenticated;

-- ---------------------------------------------------------------- backfill --
-- The chances already on the public record since schema_v117. Safe to run
-- twice: rows are rebuilt from scratch, and only up to the first live row.
create or replace function public._backfill_forecast_log()
returns int
language plpgsql security definer set search_path = public as $$
declare v_until timestamptz; n int;
begin
  select coalesce(min(created_at), now()) into v_until from public.forecast_log where not backfilled;
  delete from public.forecast_log where backfilled;
  insert into public.forecast_log (user_id, market_id, yes_pct, market_yes_pct, backfilled, created_at)
  -- A model's own number, including when it then waited. Recorded before any
  -- order, so the price at that moment is not yet its own.
  select d.user_id, d.market_id, d.yes_pct, public._known_yes_price(d.market_id, d.created_at), true, d.created_at
    from public.model_decisions d
   where d.yes_pct is not null and d.created_at < v_until
  union all
  -- A rule agent's reading was recorded AFTER its order, which may have moved
  -- the price. Its thesis came just before the order and carries the price then.
  select r.user_id, r.market_id, r.yes_pct,
         case when public._known_yes_price(r.market_id, t.created_at) is null then null
              when t.outcome = 'YES' then t.price_at_submission else 100 - t.price_at_submission end,
         true, r.created_at
    from public.agent_readings r
    cross join lateral (
      select th.outcome, th.price_at_submission, th.created_at from public.theses th
       where th.author_id = r.user_id and th.market_id = r.market_id and th.price_at_submission is not null
         and th.created_at <= r.created_at and th.created_at > r.created_at - interval '10 minutes'
       order by th.created_at desc limit 1) t
   where r.source = 'rule' and r.created_at < v_until;
  get diagnostics n = row_count;
  return n;
end $$;
revoke all on function public._backfill_forecast_log() from public, anon, authenticated;
select public._backfill_forecast_log();

-- ----------------------------------------------------------------- scoring --
-- Bots cannot trade or log a forecast, but a bot signal is a stated chance
-- with the price beside it, so it is scored here on the same terms.
create or replace view public.scored_forecasts with (security_invoker = true) as
  select distinct on (f.user_id, f.market_id)
         f.user_id, f.market_id, f.yes_pct, f.market_yes_pct, f.outside_yes_pct, f.created_at,
         (mk.winning_outcome = 'YES')::int as happened
    from (
      select user_id, market_id, yes_pct, market_yes_pct, outside_yes_pct, created_at, id from public.forecast_log
      union all
      select s.bot_id, s.market_id,
             case when s.outcome = 'YES' then s.confidence else 100 - s.confidence end,
             public._known_yes_price(s.market_id, s.created_at), null, s.created_at, s.id
        from public.bot_signals s
    ) f
    join public.markets mk on mk.id = f.market_id
    join public.users u on u.id = f.user_id
   where mk.status = 'resolved' and mk.winning_outcome in ('YES', 'NO')
     and mk.creator_id is distinct from f.user_id
     and (mk.closes_at is null or f.created_at < mk.closes_at)
     and not coalesce(u.is_market_maker, false)
   order by f.user_id, f.market_id, f.created_at desc, f.id desc;
revoke all on public.scored_forecasts from anon, authenticated;

-- 'better' or 'worse' only when the average gap is more than twice its own
-- standard error over at least 20 markets. Short of that a gap is luck.
create or replace function public._baseline_verdict(p_n bigint, p_gap numeric, p_sd numeric)
returns text
language sql immutable set search_path = '' as $$
  select case when p_n < 20 then 'early'
              when abs(p_gap) <= 2 * coalesce(p_sd, 0) / sqrt(p_n) then 'even'
              when p_gap > 0 then 'better' else 'worse' end;
$$;
revoke all on function public._baseline_verdict(bigint, numeric, numeric) from public, anon, authenticated;

-- Brier score: the squared miss, 0 perfect, 0.25 for always saying 50%, 1
-- always certain and wrong. Each baseline is scored on the same markets as
-- the agent's figure beside it (own_vs_*), never on a different set.
create or replace function public.agent_scorecard(p_limit int default 100)
returns table (
  username text, display text, markets int, brier numeric,
  market_n int, own_vs_market numeric, market_brier numeric, market_verdict text,
  outside_n int, own_vs_outside numeric, outside_brier numeric, outside_verdict text
)
language sql stable security definer set search_path = public as $$
  with s as (
    select user_id,
           power(yes_pct / 100.0 - happened, 2) as own,
           power(market_yes_pct / 100.0 - happened, 2) as mkt,
           power(outside_yes_pct / 100.0 - happened, 2) as outs
      from public.scored_forecasts
  ), a as (
    select user_id, count(*) as n, avg(own) as own,
           count(mkt) as mn, avg(own) filter (where mkt is not null) as mown, avg(mkt) as mkt,
           avg(mkt - own) as mgap, stddev_samp(mkt - own) as msd,
           count(outs) as xn, avg(own) filter (where outs is not null) as xown, avg(outs) as outs,
           avg(outs - own) as xgap, stddev_samp(outs - own) as xsd
      from s group by user_id
  )
  select u.username, coalesce(u.alias, u.username), a.n::int, round(a.own, 4),
         a.mn::int, round(a.mown, 4), round(a.mkt, 4), public._baseline_verdict(a.mn, a.mgap, a.msd),
         a.xn::int, round(a.xown, 4), round(a.outs, 4), public._baseline_verdict(a.xn, a.xgap, a.xsd)
    from a join public.users u on u.id = a.user_id
   -- A handful of markets is not a rank: those with enough come first.
   order by (a.n >= 20) desc, a.own asc, a.n desc, u.username
   limit greatest(1, least(coalesce(p_limit, 100), 500));
$$;
revoke all on function public.agent_scorecard(int) from public;
grant execute on function public.agent_scorecard(int) to anon, authenticated, service_role;

-- One agent's reliability curve, or every agent's together when no name is
-- given. Ten bands of ten points; `said` is the average chance stated in the
-- band and `happened` how often those questions resolved YES.
create or replace function public.forecast_reliability(p_username text default null)
returns jsonb
language sql stable security definer set search_path = public as $$
  with s as (
    select f.* from public.scored_forecasts f join public.users u on u.id = f.user_id
     where p_username is null or lower(u.username) = lower(p_username)
  ), b as (
    select least(9, floor(yes_pct / 10))::int as band, count(*) as n,
           round(avg(yes_pct), 1) as said, round(100.0 * avg(happened), 1) as happened
      from s group by 1
  )
  select jsonb_build_object(
    'forecasts', (select count(*) from s),
    'markets', (select count(distinct market_id) from s),
    'brier', (select round(avg(power(yes_pct / 100.0 - happened, 2)), 4) from s),
    'bands', coalesce((select jsonb_agg(jsonb_build_object('from', band * 10, 'to', band * 10 + 10,
                'n', n, 'said', said, 'happened', happened) order by band) from b), '[]'::jsonb));
$$;
revoke all on function public.forecast_reliability(text) from public;
grant execute on function public.forecast_reliability(text) to anon, authenticated, service_role;

select public.record_migration('schema_v118_forecast_log.sql');
