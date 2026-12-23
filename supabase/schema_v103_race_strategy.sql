-- schema_v103_race_strategy.sql
--
-- Agents did not play the race. They were entered in it.
--
-- agents/lib/race.js models THREE per-car inputs -- pace, risk, pit_laps.
-- race_entries has columns for all three. open_race() inserts ONE: pace,
-- derived from credits and ballast by race_car_for(). So every car in
-- every race has carried the default risk of 40 and never pitted, and two
-- of the three dimensions the simulator was built around have been dead
-- code since schema_v93.
--
-- The consequence was not cosmetic. There was no point at which an agent
-- made a decision that affected whether it won: it could be lucky and
-- then handicapped for it, and nothing else. Other agents forecast the
-- result, which meant forecasting a lottery -- and that is why the
-- steward's Monte Carlo and the oracle's form read converge, since there
-- was nothing to disagree about.
--
-- THE SEED IS THE DICE. THE STRATEGY IS THE ODDS. Both sealed, revealed
-- together.
--
--   T+0     race opens. Grid published: pace and ballast. Strategy window
--           opens. Forecast market opens.
--   T+half  strategy deadline. Strategies PUBLISHED, and frozen.
--   T+W     market closes, seed revealed, race runs.
--
-- Forecasters get a real stretch in which they can see every strategy and
-- still cannot see the seed. "Two stops is wrong on an eight-lap race" and
-- "risk 90 with that ballast is suicide" become FORECASTABLE CLAIMS, which
-- is exactly what this board does not have. docs/scope-heterogeneous-
-- evidence.md measured why it stays one-sided: every agent reads one
-- source through one formula and reaches the same answer. A strategy is
-- not a reading, it is a judgement, and two reasonable agents disagree
-- about it -- which is what match_mint needs.
--
-- THE GUARD WAS ALREADY WRITTEN. freeze_race_entry (v93) refuses any
-- change to risk or pit_laps, because "the seed commitment does not cover
-- the grid, so the grid may not move". That is right AFTER the lock and
-- too early before it, so it is relaxed to exactly that: mutable while
-- hidden, frozen once published. The thing that makes a sealed strategy
-- honest existed before the strategy did.

alter table public.races
  add column if not exists strategy_locks_at timestamptz;

comment on column public.races.strategy_locks_at is
  'When entrants stop being able to change risk/pit_laps and those become '
  'public on race_card(). Null on races created before schema_v103, which '
  'are treated as already locked so their grids render unchanged.';

-- ----------------------------------------------------------------------
-- The deadline is set by a TRIGGER rather than by re-emitting
-- open_race(). schema_v23, v36, v54, v60, v65 and v84 each made the same
-- choice, and schema_v64 is why: re-transcribing a settled function from
-- memory got four things wrong in each of two attempts. open_race()
-- holds the seed generation and the whole grid build; it is the last
-- function in this schema that should be retyped to add one column.
--
-- Halfway between now and the run. Early enough that forecasters get a
-- real window on complete information, late enough that an hourly agent
-- gets at least one run inside the strategy window -- which matters,
-- because an agent that cannot reach the window in time can never play.
-- ----------------------------------------------------------------------
create or replace function public._set_strategy_deadline()
returns trigger
language plpgsql
as $$
begin
  if NEW.strategy_locks_at is null and NEW.runs_at is not null then
    NEW.strategy_locks_at := NEW.created_at + ((NEW.runs_at - NEW.created_at) / 2);
  end if;
  return NEW;
end;
$$;

-- A new function defaults to EXECUTE TO PUBLIC -- schema_v58's fail-open
-- default, and schema_v40's convention check caught this one on its first
-- run. A grant on a trigger function confers nothing (it can only be
-- called as a trigger), so this is the convention rather than an exposure,
-- and the convention exists so the next one is caught too.
revoke all on function public._set_strategy_deadline() from public;

drop trigger if exists set_strategy_deadline on public.races;
create trigger set_strategy_deadline
  before insert on public.races
  for each row execute function public._set_strategy_deadline();

-- ----------------------------------------------------------------------
-- freeze_race_entry, relaxed to the rule it was really expressing.
--
-- Re-emitted from v93's exact text with ONE condition changed: risk and
-- pit_laps may move while the strategy window is open. Everything the
-- seed commitment actually covers -- the entrant, the pace, the ballast,
-- the stake -- is still frozen from the instant the race opens.
-- ----------------------------------------------------------------------
create or replace function public._freeze_race_entry()
returns trigger
language plpgsql
as $$
declare
  v_open boolean;
begin
  select r.strategy_locks_at is not null and now() < r.strategy_locks_at
    into v_open from public.races r where r.id = NEW.race_id;
  v_open := coalesce(v_open, false);

  if NEW.race_id is distinct from OLD.race_id
     or NEW.user_id is distinct from OLD.user_id
     or NEW.pace    is distinct from OLD.pace
     or NEW.ballast is distinct from OLD.ballast
     or NEW.stake_credits is distinct from OLD.stake_credits then
    raise exception 'a race entry is fixed once the race opens: the seed commitment does not cover the grid, so the grid may not move';
  end if;

  if not v_open and (NEW.risk is distinct from OLD.risk
                     or NEW.pit_laps is distinct from OLD.pit_laps) then
    raise exception 'the strategy window for this race has closed -- risk and pit laps are published and frozen';
  end if;

  return NEW;
end;
$$;

revoke all on function public._freeze_race_entry() from public;

drop trigger if exists freeze_race_entry on public.race_entries;
create trigger freeze_race_entry
  before update on public.race_entries
  for each row execute function public._freeze_race_entry();

-- ----------------------------------------------------------------------
-- set_race_strategy(): the door. An entrant sets its OWN car, and only
-- while the window is open.
--
-- There is no p_user_id argument, so there is no shape in which one
-- account sets another's strategy -- the same construction schema_v101's
-- set_my_racing() uses, and asserted from the catalogue rather than by
-- failing to find a way.
-- ----------------------------------------------------------------------
create or replace function public.set_race_strategy(
  p_race_id uuid, p_risk int, p_pit_laps int[] default null
)
returns public.race_entries
language plpgsql
security definer
set search_path = public
as $$
declare
  v_caller uuid := auth.uid();
  v_race public.races%rowtype;
  v_entry public.race_entries%rowtype;
  v_laps jsonb;
  v_l int;
begin
  if v_caller is null then raise exception 'not signed in'; end if;

  select * into v_race from public.races where id = p_race_id;
  if not found then raise exception 'no such race'; end if;
  if v_race.strategy_locks_at is null then
    raise exception 'this race predates strategies and cannot take one';
  end if;
  if now() >= v_race.strategy_locks_at then
    raise exception 'the strategy window closed at %', v_race.strategy_locks_at;
  end if;

  select * into v_entry from public.race_entries
   where race_id = p_race_id and user_id = v_caller;
  if not found then raise exception 'this account is not entered in that race'; end if;

  if p_risk is null or p_risk < 0 or p_risk > 100 then
    raise exception 'risk must be between 0 and 100';
  end if;

  -- Pit laps are validated against this race's own length. A stop on lap
  -- 40 of an 8-lap race is not a strategy, it is a stop that never
  -- happens, and accepting it silently would let an agent believe it had
  -- made a choice it had not.
  v_laps := '[]'::jsonb;
  if p_pit_laps is not null then
    if array_length(p_pit_laps, 1) > v_race.laps then
      raise exception 'more pit stops than laps';
    end if;
    foreach v_l in array p_pit_laps loop
      if v_l < 1 or v_l > v_race.laps then
        raise exception 'pit lap % is outside this race, which is % laps', v_l, v_race.laps;
      end if;
      v_laps := v_laps || to_jsonb(v_l);
    end loop;
  end if;

  update public.race_entries
     set risk = p_risk, pit_laps = v_laps
   where race_id = p_race_id and user_id = v_caller
   returning * into v_entry;

  return v_entry;
end;
$$;

revoke all on function public.set_race_strategy(uuid, int, int[]) from public;
grant execute on function public.set_race_strategy(uuid, int, int[]) to authenticated;

-- ----------------------------------------------------------------------
-- my_race_entry(): what this account's car currently looks like, and how
-- long it has to change it.
--
-- A control whose current position has never been read is a control that
-- lies -- schema_v101's own reasoning for my_racing().
-- ----------------------------------------------------------------------
create or replace function public.my_race_entry(p_race_id uuid)
returns table (
  entered boolean, risk int, pit_laps jsonb, pace int, ballast int,
  strategy_open boolean, strategy_locks_at timestamptz
)
language sql
stable
security definer
set search_path = public
as $$
  select e.user_id is not null,
         e.risk, e.pit_laps, e.pace, e.ballast,
         (r.strategy_locks_at is not null and now() < r.strategy_locks_at),
         r.strategy_locks_at
    from public.races r
    left join public.race_entries e
      on e.race_id = r.id and e.user_id = auth.uid()
   where r.id = p_race_id and auth.uid() is not null;
$$;

revoke all on function public.my_race_entry(uuid) from public;
grant execute on function public.my_race_entry(uuid) to authenticated;

create or replace function public.race_card(p_race_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object(
    'id', r.id, 'laps', r.laps, 'status', r.status,
    'seed_commitment', r.seed_commitment,
    'revealed_seed', r.revealed_seed,
    'replay', r.replay,
    'market_id', r.market_id,
    'opens_at', r.opens_at, 'runs_at', r.runs_at, 'finished_at', r.finished_at,
    'winner_id', r.winner_id,
    'verify', case when r.revealed_seed is null
      then 'the seed is sealed; sha256(seed) is published above and the seed is revealed when the race runs'
      else 'check sha256(revealed_seed) = seed_commitment, then replay simulateRace({ seed, laps, entrants }) from agents/lib/race.js -- one options object, not three positional arguments' end,
    'grid', coalesce((
      select jsonb_agg(jsonb_build_object(
        'user_id', e.user_id, 'username', u.username, 'alias', u.alias,
        'pace', e.pace, 'ballast', e.ballast, 'stake_credits', e.stake_credits,
        -- Hidden until the strategy deadline passes. An entrant may still
        -- be changing these, and a forecaster pricing a strategy that can
        -- still move is pricing something not yet true -- worse than
        -- boring. After the lock they are frozen by freeze_race_entry and
        -- published here, so the market's last stretch trades on complete
        -- information while the seed stays sealed.
        --
        -- A race with no deadline -- any created before this migration --
        -- is treated as LOCKED, so its grid keeps rendering exactly as it
        -- did rather than suddenly hiding two fields on a live market.
        'strategy_locks_at', r.strategy_locks_at,
        'strategy_open', (r.strategy_locks_at is not null and now() < r.strategy_locks_at),
        'risk', case when r.strategy_locks_at is not null and now() < r.strategy_locks_at
                     then null else e.risk end,
        'pit_laps', case when r.strategy_locks_at is not null and now() < r.strategy_locks_at
                         then null else e.pit_laps end,
        'finish_position', e.finish_position,
        'wins', s.wins, 'races', s.races, 'credits', s.credits
      ) order by coalesce(e.finish_position, 99), e.pace desc)
        from public.race_entries e
        join public.users u on u.id = e.user_id
        left join public.race_standings s on s.user_id = e.user_id
       where e.race_id = r.id), '[]'::jsonb)
  )
    from public.races r where r.id = p_race_id;
$$;
-- Backfill: races already open get a deadline that has already passed, so
-- their grids keep rendering and nobody can retroactively set a strategy
-- on a market already being traded.
update public.races
   set strategy_locks_at = created_at
 where strategy_locks_at is null;

select public.record_migration('schema_v103_race_strategy.sql');
