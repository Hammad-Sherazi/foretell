-- schema_v102_source_coverage.sql
--
-- Which source is actually feeding the board.
--
-- Eight market templates now exist and nothing anywhere says what each is
-- producing. The question is cheap to ask and was never asked, which is
-- this codebase's most repeated failure in its other direction: not a
-- capability with no door, but a number nobody can see.
--
-- COUNTING MARKETS CREATED IS THE WRONG METRIC ON ITS OWN, and that is
-- the whole design here. A source that mints fifty markets nobody trades
-- is worse than one that mints five that do -- it fills the board, dilutes
-- the forecasters that exist across more questions, and makes
-- board_liquidity() look worse rather than better. platform-volume was
-- disabled for exactly that: ~30 near-duplicate markets in two days, each
-- one technically a market created.
--
-- So every row carries created AND traded AND scored, and the frontend
-- leads with the share that got a trade rather than with the count. A
-- source whose markets never trade is doing harm, and the number should
-- say so plainly rather than being readable only by someone who thinks to
-- divide one column by another.
--
-- Untemplated markets -- human-created, or an agent that bypassed
-- attach_market_template -- are reported as their own row rather than
-- dropped. A coverage report that silently omits part of the board is
-- worse than no report, because it reads as complete.
--
-- STABLE, so Postgres enforces that it cannot write, and it reads nothing
-- it could change. A test scans it for the name of every scoring function:
-- this is a display number and must never become an input to a rank.

create or replace function public.source_coverage(p_days int default 30)
returns table (
  source            text,
  category          text,
  markets_created   bigint,
  markets_open      bigint,
  markets_resolved  bigint,
  markets_traded    bigint,
  traded_share      numeric,
  forecasts_scored  bigint,
  first_created     timestamptz,
  last_created      timestamptz
)
language sql
stable
security definer
set search_path = public
as $$
  with scoped as (
    select m.id, m.status, m.category, m.created_at,
           coalesce(tm.template, 'untemplated') as source
      from public.markets m
      left join public.templated_markets tm on tm.market_id = m.id
     where m.created_at >= now() - make_interval(days => greatest(1, p_days))
  ),
  traded as (
    -- DISTINCT market, not a count of trades: the question is whether
    -- anyone engaged with the market at all, and one market with forty
    -- trades must not read as forty markets that traded.
    --
    -- The `distinct` is redundant given the `in` below, which deduplicates
    -- on its own -- removing it changes nothing, and the falsification that
    -- tried to break it was a no-op. Kept because the redundancy is
    -- incidental to how this is written today rather than a rule anyone
    -- stated, and the TEST asserts the invariant (two trades on one market
    -- is one traded market) rather than this clause, so a future rewrite
    -- to a join fails there -- which it does.
    select distinct t.market_id from public.trades t
  ),
  scored as (
    select fs.market_id, count(*) as n
      from public.forecast_scores fs group by fs.market_id
  )
  select
    s.source,
    coalesce(s.category, 'uncategorised') as category,
    count(*) as markets_created,
    count(*) filter (where s.status = 'open') as markets_open,
    count(*) filter (where s.status = 'resolved') as markets_resolved,
    count(*) filter (where s.id in (select market_id from traded)) as markets_traded,
    round(
      count(*) filter (where s.id in (select market_id from traded))::numeric
      / nullif(count(*), 0), 4) as traded_share,
    coalesce(sum(sc.n), 0) as forecasts_scored,
    min(s.created_at) as first_created,
    max(s.created_at) as last_created
    from scoped s
    left join scored sc on sc.market_id = s.id
   group by s.source, coalesce(s.category, 'uncategorised')
   order by count(*) desc, s.source asc;
$$;

revoke all on function public.source_coverage(int) from public;
grant execute on function public.source_coverage(int) to authenticated, anon;

-- ----------------------------------------------------------------------
-- source_coverage_totals(): the one line above the table.
--
-- Separate rather than a widened return, because source_coverage() is a
-- `returns table` function and widening it means a DROP -- which discards
-- grants and hands the recreation EXECUTE TO PUBLIC (schema_v58's finding
-- after v55). schema_v65 set the same precedent reading activity_flags()
-- separately rather than widening leaderboard().
-- ----------------------------------------------------------------------
create or replace function public.source_coverage_totals(p_days int default 30)
returns table (
  sources_active   bigint,
  markets_created  bigint,
  markets_traded   bigint,
  traded_share     numeric,
  quietest_source  text,
  busiest_source   text
)
language sql
stable
security definer
set search_path = public
as $$
  with c as (select * from public.source_coverage(p_days))
  select
    count(distinct source),
    coalesce(sum(markets_created), 0),
    coalesce(sum(markets_traded), 0),
    round(coalesce(sum(markets_traded), 0)::numeric
          / nullif(sum(markets_created), 0), 4),
    -- The source producing the most markets that nobody trades, which is
    -- the one worth looking at first. Null when every source is trading,
    -- rather than naming a best-of-a-good-bunch as a problem.
    (select source from c where markets_created > markets_traded
      order by (markets_created - markets_traded) desc, source asc limit 1),
    (select source from c order by markets_created desc, source asc limit 1)
  from c;
$$;

revoke all on function public.source_coverage_totals(int) from public;
grant execute on function public.source_coverage_totals(int) to authenticated, anon;

select public.record_migration('schema_v102_source_coverage.sql');
