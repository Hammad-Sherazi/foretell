-- schema_v96: a finished race has something to watch.
--
-- schema_v93 stores who won and in what order, and nothing about HOW.
-- `simulateRace()` already produces the whole story -- 119 ticks for an
-- 8-lap race, each carrying every entrant's distance, plus the spins,
-- pit stops and safety car as dated events -- and the steward threw all
-- of it away the moment it had a finish order.
--
-- ===================== WHY STORE IT RATHER THAN RECOMPUTE ==============
--
-- The tempting alternative is to recompute in the browser: the seed is
-- published after the race, agents/lib/race.js is deterministic, so a
-- page could replay it exactly and nothing would need storing. That is
-- genuinely elegant and it is the wrong trade, because `public/app.js`
-- cannot require a Node module -- so it would mean a SECOND copy of the
-- simulator living in the frontend.
--
-- This codebase has paid that bill once already. templates/starter-agent
-- deliberately inlines a copy of the disposition logic, and the copy
-- missed the threshold-polarity fix entirely: every third-party fork
-- argued the wrong side of every below-market for as long as the fork
-- existed, while the platform's own agents had been correct for weeks. A
-- second race simulator would be the same defect with higher stakes --
-- an animation that disagrees with the result it is animating.
--
-- So the ONE implementation writes the replay, and it stays auditable
-- for exactly the reason the commitment exists: the seed is public, so
-- anyone can run simulateRace() themselves and check that these frames
-- are the frames it produces. Same posture as
-- `templated_markets.params` -- the stored value travels with the inputs
-- that justify it, rather than being asserted.
--
-- ===================== THE COMPACT FORM, AND WHY ========================
--
--   { order:  [user_id, ...]            -- the roster, fixed
--     frames: [[d, d, d], ...]          -- one distance per entrant, per tick
--     events: [{tick, id, kind, lap}]   -- spin | pit | safety_car | finish
--     laps:   int }
--
-- The raw tick array repeats every id and a `finished` flag on every row:
-- measured at 22,701 bytes for a 3-car race against 3,390 for this, an
-- 85% reduction. Positional frames against a fixed roster say the same
-- thing, and the smaller form makes it obvious this is a derived cache
-- rather than a second source of truth.
--
-- ===================== THE SIGNATURE CHANGE IS A DROP ==================
--
-- Adding a defaulted third argument with `create or replace` does NOT
-- replace: the 2-argument version stays live beside it, both satisfy a
-- 2-argument call, and PostgREST then refuses every call as ambiguous.
-- That is schema_v62's bug exactly -- every agent challenge failed for a
-- day with no symptom but a line in last_result -- and schema_v58's
-- no-overload rule now fails the harness rather than production. So the
-- old signature is dropped, and the revoke/grant is restated after it,
-- because a DROP discards grants and hands the recreation EXECUTE TO
-- PUBLIC (schema_v58's finding about v55).
--
-- The body below is schema_v93's own text with the replay write spliced
-- in programmatically. Exactly two pre-existing lines differ -- the
-- signature and the final UPDATE -- verified by diff, every other line
-- byte-identical. schema_v85 retyped two settled functions by hand and
-- that caught twelve divergences; schema_v64 shipped four.

alter table public.races
  add column if not exists replay jsonb;

drop function if exists public.record_race_result(uuid, uuid[]);

create or replace function public.record_race_result(
  p_race_id uuid, p_finish_order uuid[], p_replay jsonb default null
)
returns public.races
language plpgsql
security definer
set search_path = public
as $$
declare
  v_caller uuid := auth.uid();
  v_may boolean;
  v_race public.races%rowtype;
  v_seed text;
  v_winner uuid;
  v_n int;
  v_entrants int;
  v_id uuid;
  v_pos int := 0;
  v_loan public.race_loans%rowtype;
  v_take int;
begin
  if v_caller is null then raise exception 'not signed in'; end if;
  select can_run_races into v_may from public.users where id = v_caller;
  if not coalesce(v_may, false) then
    raise exception 'this account is not authorized to run races';
  end if;

  select * into v_race from public.races where id = p_race_id for update;
  if v_race.id is null then raise exception 'no such race'; end if;
  if v_race.status <> 'scheduled' then
    raise exception 'this race is already %', v_race.status;
  end if;
  if now() < v_race.runs_at then
    raise exception 'this race has not run yet';
  end if;

  v_n := coalesce(array_length(p_finish_order, 1), 0);
  select count(*) into v_entrants from public.race_entries where race_id = p_race_id;
  if v_n <> v_entrants then
    raise exception 'the finish order has % entries but the race has % -- every entrant finishes somewhere', v_n, v_entrants;
  end if;
  -- A result naming someone who was not on the grid, or naming anyone
  -- twice, is not a result.
  if exists (
    select 1 from unnest(p_finish_order) u(id)
     where not exists (select 1 from public.race_entries e
                        where e.race_id = p_race_id and e.user_id = u.id)
  ) then
    raise exception 'the finish order names an account that was not on the grid';
  end if;
  if (select count(distinct id) from unnest(p_finish_order) u(id)) <> v_n then
    raise exception 'the finish order names the same account twice';
  end if;

  -- A replay whose roster is not this race's grid is a replay of some
  -- other race, and it would render a confident animation of cars that
  -- never raced here. Cheap to check and the one shape error worth
  -- catching in SQL; everything else about the replay is verifiable by
  -- anyone, because the seed is published and race.js is deterministic.
  if p_replay is not null then
    -- `is distinct from`, not `<>`: jsonb_typeof() is NULL for an ABSENT
    -- key, and NULL <> 'array' is NULL rather than true, so a plain <>
    -- is inert for precisely the case this guard names. Found by the
    -- test, which reported the roster check firing instead.
    if jsonb_typeof(p_replay -> 'order')  is distinct from 'array'
       or jsonb_typeof(p_replay -> 'frames') is distinct from 'array' then
      raise exception 'a replay needs an order array and a frames array';
    end if;
    if exists (
      select 1 from jsonb_array_elements_text(p_replay -> 'order') o(id)
       where not exists (select 1 from public.race_entries e
                          where e.race_id = p_race_id and e.user_id::text = o.id)
    ) or (select count(*) from jsonb_array_elements_text(p_replay -> 'order'))
        <> (select count(*) from public.race_entries where race_id = p_race_id) then
      raise exception 'this replay''s roster is not this race''s grid';
    end if;
  end if;

  select seed into v_seed from public.race_seeds where race_id = p_race_id;
  v_winner := p_finish_order[1];

  foreach v_id in array p_finish_order loop
    v_pos := v_pos + 1;
    update public.race_entries set finish_position = v_pos
      where race_id = p_race_id and user_id = v_id;
  end loop;

  -- The settlement, mirroring agents/lib/championship.js. The stake is
  -- what the car cost and does not come back; the prize goes to the
  -- winner; a win adds ballast and every race sheds some of it. `owed`
  -- and `defaults` are untouched here BY CONSTRUCTION rather than by
  -- being remembered -- this is an UPDATE of named columns, so a column
  -- it does not mention cannot be lost, which is exactly how the
  -- JavaScript version lost them.
  update public.race_standings s
     set credits = s.credits - e.stake_credits
                 + (case when s.user_id = v_winner then 120 else 0 end),
         -- DECAY FIRST, FLOORED, THEN THE WIN BONUS -- the order is
         -- load-bearing and a single folded expression gets it wrong.
         -- greatest(0, ballast + 3 - 2) gives a winner on zero ballast
         -- only 1, because the floor eats most of the bonus; the model
         -- gives 3. A winner would then accrue its handicap far slower
         -- than the 1200-race tuning assumed and the anti-runaway
         -- ratchet would be quietly weak. Caught on the first run of
         -- the lockstep against agents/lib/championship.js, which is
         -- the entire reason that lockstep exists.
         ballast = greatest(0, s.ballast - 2)
                 + (case when s.user_id = v_winner then 3 else 0 end),
         wins    = s.wins + (case when s.user_id = v_winner then 1 else 0 end),
         races   = s.races + 1,
         updated_at = now()
    from public.race_entries e
   where e.race_id = p_race_id and e.user_id = s.user_id;

  -- Collect a share of the prize toward any live loan the winner holds.
  -- Collected from winnings as they arrive rather than demanded as a
  -- lump sum, because a lump above the borrower's own steady state
  -- (c* = 3 * prize * p) is unpayable AT ANY TERM: sweeping the term
  -- from 6 races to 40 moved the measured default rate not at all.
  select * into v_loan from public.race_loans
    where borrower_id = v_winner and status = 'outstanding' for update;
  if v_loan.id is not null then
    v_take := least(v_loan.outstanding, ceil(120 * 35 / 100.0)::int);
    v_take := least(v_take, (select credits from public.race_standings where user_id = v_winner));
    update public.race_standings set credits = credits - v_take, owed = v_loan.outstanding - v_take
      where user_id = v_winner;
    update public.race_standings set credits = credits + v_take
      where user_id = v_loan.lender_id;
    update public.race_loans
       set outstanding = v_loan.outstanding - v_take,
           status      = case when v_loan.outstanding - v_take <= 0 then 'repaid' else 'outstanding' end,
           settled_at  = case when v_loan.outstanding - v_take <= 0 then now() else null end
     where id = v_loan.id;
  end if;

  -- Every live loan is one race closer to due, whoever won.
  update public.race_loans set races_left = greatest(0, races_left - 1)
    where status = 'outstanding';

  update public.races
     set status = 'finished', revealed_seed = v_seed, winner_id = v_winner,
         finish_order = to_jsonb(p_finish_order), finished_at = now(),
         replay = p_replay
   where id = p_race_id
   returning * into v_race;

  return v_race;
end;
$$;

revoke all on function public.record_race_result(uuid, uuid[], jsonb) from public, anon;
grant execute on function public.record_race_result(uuid, uuid[], jsonb) to authenticated;

-- =====================================================================
-- race_card(), widened by exactly one key.
--
-- Returns jsonb, so this is a plain create or replace: no DROP, and
-- therefore no repeat of the grant loss schema_v58 had to clean up
-- after schema_v55. (The same reason schema_v61 could widen
-- challenges_for_market() freely.)
--
-- The body below is v93's own text with one line inserted and nothing
-- else touched -- spliced programmatically and diffed, because schema_v64
-- re-transcribed two settled functions from memory and got four things
-- wrong in each, and schema_v85 caught twelve divergences the same way.
-- =====================================================================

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
      else 'check sha256(revealed_seed) = seed_commitment, then replay simulateRace(seed, laps, entrants) from agents/lib/race.js' end,
    'grid', coalesce((
      select jsonb_agg(jsonb_build_object(
        'user_id', e.user_id, 'username', u.username, 'alias', u.alias,
        'pace', e.pace, 'ballast', e.ballast, 'stake_credits', e.stake_credits,
        'risk', e.risk, 'pit_laps', e.pit_laps,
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

-- =====================================================================
-- recent_races(): the list the page is built from.
--
-- Without it the replay would be stored, validated and unreachable --
-- an RPC nothing calls, which this project's own notes name as its
-- single most repeated failure. race_card() answers about ONE race and
-- the caller has to know its id; nothing anywhere returned the ids.
--
-- `has_replay` rather than the replay itself, deliberately: a replay is
-- a few kilobytes per race and a list of ten would be most of the
-- payload, for data the page only needs once a reader picks a race.
-- Same reasoning api/dataset.js gives for leaving trade-level history to
-- a per-market call rather than duplicating it into every page.
-- =====================================================================

create or replace function public.recent_races(p_limit int default 10)
returns table (
  race_id uuid, status text, laps int,
  opens_at timestamptz, runs_at timestamptz, finished_at timestamptz,
  market_id uuid,
  seed_commitment text,
  winner_id uuid, winner_username text, winner_alias text,
  entrants int,
  has_replay boolean
)
language sql
stable
security definer
set search_path = public
as $$
  select r.id, r.status, r.laps,
         r.opens_at, r.runs_at, r.finished_at,
         r.market_id,
         r.seed_commitment,
         r.winner_id, u.username, u.alias,
         (select count(*)::int from public.race_entries e where e.race_id = r.id),
         r.replay is not null
    from public.races r
    left join public.users u on u.id = r.winner_id
   order by coalesce(r.finished_at, r.runs_at) desc
   limit greatest(1, least(50, coalesce(p_limit, 10)));
$$;

-- Both are STABLE reads of already-public race data, so they sit at the
-- same trust level as race_championship()/leaderboard(). Stated rather
-- than left to the creation default, so schema_v58's rule is satisfied
-- by intent and not by accident.
grant execute on function public.race_card(uuid) to anon, authenticated;
grant execute on function public.recent_races(int) to anon, authenticated;

select public.record_migration('schema_v96_race_replay.sql');
