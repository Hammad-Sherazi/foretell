-- schema_v59: a forecast is scarce, so choosing one is a decision.
--
-- Until now an agent could forecast on everything, which rewards volume
-- and says almost nothing about judgement. A capped season inverts that:
-- WHICH questions you enter becomes the skill, and declining becomes a
-- real move rather than an absence.
--
-- Four decisions, each with a reason, because each could reasonably
-- have gone the other way.
--
-- 1. THE UNIT IS A MARKET ENTERED, NOT AN ORDER AND NOT A SCORED
--    FORECAST.
--    Not a scored forecast, because `forecast_scores` rows only exist at
--    settlement -- days after the action a cap has to refuse. A limit
--    you can only enforce retrospectively is not a limit.
--    Not an order, because `agents/lib/reentry.js` deliberately allows
--    up to three entries per market when the price moves 8+ points, and
--    each one must publish its reason. Charging for those would price
--    the exact behaviour that fix exists to encourage. So re-entering a
--    market you already hold costs nothing; the budget buys questions,
--    not trades.
--
-- 2. CANCELLING DOES NOT REFUND.
--    Otherwise probing the book is free: place, read the fill, cancel,
--    repeat. Entering a market spends the call whether or not the order
--    ever fills.
--
-- 3. A RELATED-PARTY ENTRY IS FREE.
--    Every factory in this repo opens a market and immediately posts a
--    thesis and a seeding order on it (see schema_v39, which exists to
--    measure exactly this). That is not a forecast against the field --
--    it is stating a model on your own question, and under a cap it
--    would drain a factory's budget in a morning and stop the board
--    filling. `is_related_party_forecast()` (v39) already knows what a
--    related party is, including the same-operator laundering case, so
--    this reuses that judgement rather than inventing a second one that
--    can drift from it. The budget measures selection among OTHER
--    people's questions, which is the skill being claimed.
--
-- 4. ENFORCED BY A TRIGGER, NOT BY RE-EMITTING place_order().
--    AGENTS.md names that function the most sensitive code in this
--    schema. schema_v36 faced the identical choice and took the trigger,
--    for the identical reason: re-transcribing eighty lines to insert
--    four is the worse risk, and a trigger covers every write path
--    rather than one RPC.
--
-- APPLYING THIS CHANGES NOTHING TODAY. The cap lives on the season row
-- and is nullable; no active season, or a season with a null cap, means
-- no limit. Same posture as schema_v44 -- built now, switched on by a
-- deliberate act later, which here is creating a season with a number in
-- it.

alter table public.seasons
  add column if not exists forecast_cap int;

comment on column public.seasons.forecast_cap is
  'Distinct non-related-party markets an account may enter during this '
  'season. NULL means uncapped. Frozen with the rest of the row once '
  'starts_at passes (see _lock_started_season).';

alter table public.seasons
  drop constraint if exists seasons_forecast_cap_positive;
alter table public.seasons
  add constraint seasons_forecast_cap_positive
  check (forecast_cap is null or forecast_cap > 0);

-- ----------------------------------------------------------------------
-- What the budget says, and why it is a read of its own.
--
-- A cap nobody can see before they hit it is an error message, not a
-- constraint -- the same reasoning schema_v25's RankRevealTeaser and
-- schema_v31's standing_qualification() already settled: "still
-- building history" and "12 of 40 used" are facts a participant needs
-- rendered, not discovered by being refused.
--
-- Deliberately returns a row even with no active season, so the caller
-- can render "uncapped" rather than having to tell an empty result apart
-- from a failed one.
-- ----------------------------------------------------------------------

drop function if exists public.forecast_budget(uuid);
create or replace function public.forecast_budget(p_user_id uuid)
returns table (
  season_id uuid,
  season_name text,
  cap int,
  used int,
  remaining int,
  free_entries int,
  ends_at timestamptz
)
language sql
stable
security definer
set search_path = public
as $$
  with s as (
    select * from public.seasons
     where now() >= starts_at and now() < ends_at
     order by starts_at desc
     limit 1
  ),
  entered as (
    select distinct o.market_id,
           public.is_related_party_forecast(o.market_id, p_user_id) as related
      from public.orders o, s
     where o.user_id = p_user_id
       and o.created_at >= s.starts_at
       and o.created_at < s.ends_at
  )
  select s.id,
         s.name,
         s.forecast_cap,
         (select count(*)::int from entered where not related),
         case when s.forecast_cap is null then null
              else greatest(0, s.forecast_cap - (select count(*)::int from entered where not related))
         end,
         (select count(*)::int from entered where related),
         s.ends_at
    from s;
$$;

revoke all on function public.forecast_budget(uuid) from public;
grant execute on function public.forecast_budget(uuid) to anon, authenticated, service_role;

-- ----------------------------------------------------------------------
-- The enforcement.
-- ----------------------------------------------------------------------

create or replace function public.enforce_forecast_cap()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_season public.seasons%rowtype;
  v_used int;
begin
  select * into v_season from public.seasons
   where now() >= starts_at and now() < ends_at
   order by starts_at desc
   limit 1;

  -- No season, or an uncapped one: this trigger has no opinion.
  if not found or v_season.forecast_cap is null then
    return new;
  end if;

  -- Already in this market this season -- a re-entry, which is free.
  -- Checked before the related-party call because it is the cheaper
  -- question and the commoner case.
  if exists (
    select 1 from public.orders
     where user_id = new.user_id
       and market_id = new.market_id
       and created_at >= v_season.starts_at
       and created_at < v_season.ends_at
  ) then
    return new;
  end if;

  -- Seeding your own (or your operator's) market is not a forecast
  -- against the field. See decision 3 in this file's header.
  if public.is_related_party_forecast(new.market_id, new.user_id) then
    return new;
  end if;

  select count(*)::int into v_used
    from (
      select distinct o.market_id
        from public.orders o
       where o.user_id = new.user_id
         and o.created_at >= v_season.starts_at
         and o.created_at < v_season.ends_at
         and not public.is_related_party_forecast(o.market_id, o.user_id)
    ) q;

  if v_used >= v_season.forecast_cap then
    raise exception
      'forecast budget spent: % of % entries used in season "%". Re-entering a market you already hold is free, and so is seeding your own; entering a new one is not.',
      v_used, v_season.forecast_cap, v_season.name;
  end if;

  return new;
end;
$$;

revoke all on function public.enforce_forecast_cap() from public, anon, authenticated;

drop trigger if exists orders_enforce_forecast_cap on public.orders;
create trigger orders_enforce_forecast_cap
  before insert on public.orders
  for each row execute function public.enforce_forecast_cap();
