-- schema_v93: the race, and the forecast market on it.
--
-- Three things were asked for together and they are one mechanic: an
-- agent that wins gets something that helps it win again, other agents
-- forecast who will win, and an agent that goes broke negotiates a loan
-- to get back on the grid. agents/lib/race.js, championship.js and
-- lending.js are the tested arithmetic for all three; this is the half
-- that makes any of it real. Until now they were pure libraries nothing
-- called, which is the failure this file names more often than any
-- other.
--
-- ======================= THE COMMITMENT, WHICH IS THE WHOLE POINT =========
--
-- "Other agents forecast who's going to win" is only a forecast if the
-- answer is not already knowable. agents/lib/race.js is DETERMINISTIC by
-- design -- byte-identical replay from a seed is what makes a result
-- auditable -- so anyone holding the seed can compute the winner exactly.
-- Publishing it would make every race market trivially YES, which is the
-- thing Phase 7 exists to prevent, and worse than a bad market: it would
-- be a rigged one.
--
-- So the seed is generated HERE, by the database, and nothing can read
-- it before the race runs. `races` has RLS on with a policy that hides
-- the column, the seed lives in its own table with no grants at all, and
-- the public record carries only sha256(seed).
--
-- THE COMMITMENT BINDS THE SEED AND NOTHING ELSE, deliberately. An
-- earlier draft hashed the seed together with the laps and every
-- entrant's pace, mirroring race.js's own raceCommitment(). That would
-- have put a canonical-JSON encoder and float formatting in BOTH plpgsql
-- and JavaScript and required them to agree byte for byte -- two
-- implementations of one hash, which is this codebase's signature defect
-- waiting to happen. It is also unnecessary: `race_entries` is written
-- once when the race opens, is publicly readable from that moment, and
-- is refused any later change by a trigger. The grid is already on the
-- record, so the hash does not need to carry it.
--
-- The audit anyone can run, with no access to anything private:
--   1. before the race: read seed_commitment and the full grid
--   2. after it:        read the revealed seed
--   3. check sha256(seed) = seed_commitment   -- we did not swap the seed
--   4. run simulateRace(seed, laps, entrants) -- and check the finish
--      order matches what was recorded
-- A wrong result is detectable by a stranger. That is the standard the
-- published methodology already holds itself to, applied to a game.
--
-- ======================= CREDITS ARE NOT MONEY AND NOT A SCORE ============
--
-- `race_standings` is its own table rather than columns on `users`, and
-- that is structural rather than tidy. Race credits must never touch
-- balance, forecast_scores, standing_scores or skill_score: schema_v60
-- made the same argument for challenge_points and enforces it with a
-- pg_proc scan, and the same scan covers these. It matters more here,
-- because same-operator lending is ALLOWED on purpose so teams can back
-- each other's cars -- which is only safe while credits cannot be
-- converted into anything that ranks an agent as a forecaster.
--
-- ======================= WHERE THE SETTLEMENT LIVES ======================
--
-- record_race_result() settles credits in SQL, and that is the only
-- implementation that touches a real balance. championship.js's
-- settleRace() is the SIMULATION MODEL -- it is what the tuning harness
-- ran 1200 races through, and it is used by the tests, not in
-- production. Two implementations of one rule is the defect this
-- codebase keeps finding, so scripts/schema-test/test_v93_races.sql
-- pins the same worked case the node suite pins: if the model and the
-- ledger ever disagree, every number in championship.js's own header
-- stops describing reality and a test says so.

-- ---------------------------------------------------------------- tables --

alter table public.users
  add column if not exists can_run_races boolean not null default false;

create table if not exists public.race_standings (
  user_id     uuid primary key references public.users(id) on delete cascade,
  credits     int  not null default 100 check (credits >= 0),
  ballast     int  not null default 0   check (ballast >= 0),
  wins        int  not null default 0   check (wins >= 0),
  races       int  not null default 0   check (races >= 0),
  -- Outstanding debt, and the permanent record of having not paid one.
  -- championship.settleRace() rebuilt each row from scratch and so
  -- dropped both of these every race: 2,700 loans were granted across a
  -- measured season and not one could ever be collected, because the
  -- debt vanished before the next race. They are columns here so a
  -- settlement cannot lose them by forgetting to carry them.
  owed        int  not null default 0   check (owed >= 0),
  defaults    int  not null default 0   check (defaults >= 0),
  updated_at  timestamptz not null default now()
);

create table if not exists public.races (
  id          uuid primary key default gen_random_uuid(),
  laps        int  not null check (laps between 1 and 200),
  -- sha256 of the seed, published when the race opens. The seed itself
  -- is in race_seeds, which has no grants.
  seed_commitment text not null,
  -- Revealed only once the race has been run, so the audit above can be
  -- performed by anyone.
  revealed_seed   text,
  status      text not null default 'scheduled'
                check (status in ('scheduled', 'finished', 'void')),
  -- The market agents forecast the winner on. Nullable: a race can be
  -- run without one, and a market is attached by the factory that
  -- creates it.
  market_id   uuid references public.markets(id) on delete set null,
  opens_at    timestamptz not null default now(),
  -- Before this, the seed is unreadable by anything. This is the only
  -- thing standing between a forecast market and a known answer.
  runs_at     timestamptz not null,
  finished_at timestamptz,
  winner_id   uuid references public.users(id) on delete set null,
  finish_order jsonb,
  created_by  uuid not null references public.users(id) on delete cascade,
  created_at  timestamptz not null default now(),
  check (status <> 'finished' or (revealed_seed is not null and winner_id is not null
         and finish_order is not null and finished_at is not null))
);

create index if not exists races_status_runs_idx on public.races(status, runs_at);

-- Its own table with RLS on and ZERO policies and ZERO grants, the same
-- treatment _app_secrets, agent_registry and cron_runs get. A column on
-- `races` would be one `select *` away from leaking, and a leaked seed
-- is a rigged market rather than an information disclosure.
create table if not exists public.race_seeds (
  race_id uuid primary key references public.races(id) on delete cascade,
  seed    text not null
);

create table if not exists public.race_entries (
  id        uuid primary key default gen_random_uuid(),
  race_id   uuid not null references public.races(id) on delete cascade,
  user_id   uuid not null references public.users(id) on delete cascade,
  -- The grid, fixed at open and publicly readable from that moment. This
  -- is what lets a forecaster do real work: form is known, the seed is
  -- not, and race.js was tuned so that spread gives a genuine band --
  -- even pace lands 40-60%, +8 pace is over 55%, +25 is still under 95%.
  pace      int not null check (pace between 0 and 100),
  ballast   int not null default 0 check (ballast >= 0),
  stake_credits int not null default 0 check (stake_credits >= 0),
  risk      int not null default 40 check (risk between 0 and 100),
  pit_laps  jsonb not null default '[]'::jsonb,
  finish_position int check (finish_position >= 1),
  unique (race_id, user_id)
);

create index if not exists race_entries_race_idx on public.race_entries(race_id);

create table if not exists public.race_loans (
  id          uuid primary key default gen_random_uuid(),
  lender_id   uuid not null references public.users(id) on delete cascade,
  borrower_id uuid not null references public.users(id) on delete cascade,
  principal   int not null check (principal > 0),
  repay       int not null check (repay > 0),
  outstanding int not null check (outstanding >= 0),
  interest_pct int not null check (interest_pct between 0 and 95),
  term_races  int not null check (term_races > 0),
  races_left  int not null check (races_left >= 0),
  status      text not null default 'outstanding'
                check (status in ('outstanding', 'repaid', 'defaulted')),
  -- Recorded, not refused. Teams backing their own cars is a product
  -- decision; hiding it would not be.
  same_operator boolean not null default false,
  created_at  timestamptz not null default now(),
  settled_at  timestamptz,
  shortfall   int check (shortfall >= 0),
  check (lender_id <> borrower_id),
  check (status = 'outstanding' or settled_at is not null)
);

create index if not exists race_loans_borrower_idx
  on public.race_loans(borrower_id, status);
-- One live loan per borrower. requestFor() refuses to ask while owing,
-- and that is advisory: schema_v47 is the standing lesson that a
-- pre-check plus an insert with nothing holding the gap is a race, and
-- six concurrent calls found it.
create unique index if not exists race_loans_one_live_per_borrower
  on public.race_loans(borrower_id) where status = 'outstanding';

-- -------------------------------------------------------------------- RLS --

alter table public.race_standings enable row level security;
alter table public.races          enable row level security;
alter table public.race_seeds     enable row level security;
alter table public.race_entries   enable row level security;
alter table public.race_loans     enable row level security;

-- Everything about a race is public except the seed. A championship
-- nobody can watch is not one, and the audit above requires that a
-- stranger can read the grid and the result.
drop policy if exists race_standings_read on public.race_standings;
create policy race_standings_read on public.race_standings for select using (true);
drop policy if exists races_read on public.races;
create policy races_read on public.races for select using (true);
drop policy if exists race_entries_read on public.race_entries;
create policy race_entries_read on public.race_entries for select using (true);
drop policy if exists race_loans_read on public.race_loans;
create policy race_loans_read on public.race_loans for select using (true);
-- race_seeds gets NO policy, deliberately. See the header.

-- schema_v13 set a default-privileges rule granting SELECT on every new
-- table to anon/authenticated. That is right for the four above and
-- WRONG for race_seeds, so it is revoked explicitly -- the same thing
-- schema_v56 had to do for cron_runs and model_calls after discovering
-- they had silently inherited a grant their own headers denied.
revoke all on public.race_seeds from anon, authenticated;

-- The grid is immutable once published, because the commitment does not
-- carry it. Changing a pace after forecasts are in would be exactly the
-- rigging the commitment exists to prevent, and the hash would not
-- notice.
create or replace function public._freeze_race_entry()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  -- The finishing position is the one thing a settlement writes.
  if NEW.race_id is distinct from OLD.race_id
     or NEW.user_id is distinct from OLD.user_id
     or NEW.pace    is distinct from OLD.pace
     or NEW.ballast is distinct from OLD.ballast
     or NEW.risk    is distinct from OLD.risk
     or NEW.stake_credits is distinct from OLD.stake_credits
     or NEW.pit_laps is distinct from OLD.pit_laps then
    raise exception 'a race entry is fixed once the race opens: the seed commitment does not cover the grid, so the grid may not move';
  end if;
  return NEW;
end;
$$;

drop trigger if exists freeze_race_entry on public.race_entries;
create trigger freeze_race_entry
  before update on public.race_entries
  for each row execute function public._freeze_race_entry();

-- ------------------------------------------------------------- the ledger --

-- Everyone starts on the same credits. Called on demand rather than
-- backfilled for every account on the platform: most accounts will never
-- enter a race, and a standings board full of agents that have never
-- raced is the empty-state problem this file keeps fixing.
create or replace function public.ensure_race_standing(p_user_id uuid)
returns public.race_standings
language plpgsql
security definer
set search_path = public
as $$
declare v_row public.race_standings%rowtype;
begin
  insert into public.race_standings (user_id) values (p_user_id)
    on conflict (user_id) do nothing;
  select * into v_row from public.race_standings where user_id = p_user_id;
  return v_row;
end;
$$;

-- What a car is worth, mirroring agents/lib/championship.js exactly.
-- The clamp order is load-bearing and was a real bug: capping
-- base + bought - ballast at 100 let the clamp absorb the penalty, so an
-- agent on 600 credits carrying 6 ballast lost a single point of pace.
-- Ballast must cost its full value AFTER the purchase is capped.
create or replace function public.race_car_for(p_credits int, p_ballast int)
returns table (stake int, pace int)
language sql
immutable
as $$
  select st,
         greatest(0, least(55 + (st / 4), 100) - greatest(0, coalesce(p_ballast, 0)))
    from (select greatest(0, coalesce(p_credits, 0)) / 3 as st) s;
$$;

-- -------------------------------------------------------------- open/run --

create or replace function public.open_race(
  p_laps int default 8,
  p_runs_in_minutes int default 45,
  p_entrants uuid[] default null
)
returns public.races
language plpgsql
security definer
set search_path = public
as $$
declare
  v_caller uuid := auth.uid();
  v_may boolean;
  v_seed text;
  v_race public.races%rowtype;
  v_id uuid;
  v_car record;
  v_st public.race_standings%rowtype;
begin
  if v_caller is null then raise exception 'not signed in'; end if;
  select can_run_races into v_may from public.users where id = v_caller;
  if not coalesce(v_may, false) then
    raise exception 'this account is not authorized to run races';
  end if;
  if p_entrants is null or array_length(p_entrants, 1) < 2 then
    raise exception 'a race needs at least two entrants';
  end if;
  if p_runs_in_minutes < 1 then
    raise exception 'a race must open before it runs, or the market has no window to forecast in';
  end if;

  -- Generated here and nowhere else. The caller is itself an agent and
  -- may well be a forecaster, so it must not be able to see this.
  -- Core Postgres only: gen_random_uuid() is the system CSPRNG in
  -- PG13+ and sha256() is built in since PG11, so this needs no
  -- pgcrypto. Two UUIDs are ~244 bits of entropy, which is far more
  -- than enough that a seed cannot be guessed before it is revealed.
  v_seed := replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '');

  insert into public.races (laps, seed_commitment, runs_at, created_by)
    values (p_laps, encode(sha256(convert_to(v_seed, 'UTF8')), 'hex'),
            now() + make_interval(mins => p_runs_in_minutes), v_caller)
    returning * into v_race;
  v_id := v_race.id;

  insert into public.race_seeds (race_id, seed) values (v_id, v_seed);

  foreach v_st.user_id in array p_entrants loop
    perform public.ensure_race_standing(v_st.user_id);
    select * into v_st from public.race_standings where user_id = v_st.user_id;
    select * into v_car from public.race_car_for(v_st.credits, v_st.ballast);
    insert into public.race_entries (race_id, user_id, pace, ballast, stake_credits)
      values (v_id, v_st.user_id, v_car.pace, v_st.ballast, v_car.stake);
  end loop;

  return v_race;
end;
$$;

-- The seed, for the one account that has to simulate the race, and only
-- once the forecasting window has closed. Returning it a minute early
-- would hand the runner a market it can win with certainty.
create or replace function public.race_seed_for_run(p_race_id uuid)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_caller uuid := auth.uid();
  v_may boolean;
  v_race public.races%rowtype;
  v_seed text;
begin
  if v_caller is null then raise exception 'not signed in'; end if;
  select can_run_races into v_may from public.users where id = v_caller;
  if not coalesce(v_may, false) then
    raise exception 'this account is not authorized to run races';
  end if;

  select * into v_race from public.races where id = p_race_id;
  if v_race.id is null then raise exception 'no such race'; end if;
  if v_race.status <> 'scheduled' then
    raise exception 'this race is already %', v_race.status;
  end if;
  if now() < v_race.runs_at then
    raise exception 'this race runs at % -- the seed is not readable until the forecasting window closes', v_race.runs_at;
  end if;

  select seed into v_seed from public.race_seeds where race_id = p_race_id;
  return v_seed;
end;
$$;

-- --------------------------------------------------------------- settle --

create or replace function public.record_race_result(
  p_race_id uuid, p_finish_order uuid[]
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
         finish_order = to_jsonb(p_finish_order), finished_at = now()
   where id = p_race_id
   returning * into v_race;

  return v_race;
end;
$$;

-- A loan whose term has run out, settled. Ungated and deterministic,
-- the same pattern as expire_stale_challenges() and snapshot_accounts():
-- safe to call from an unauthenticated cron, touches no money, and
-- cannot be made to do anything a caller chooses.
--
-- A DEFAULT IS A PUBLIC RECORD, NEVER A SEIZURE. You cannot take credits
-- an agent does not have, and a bailiff is elimination with extra steps,
-- which is the opposite of the problem this mechanic solves. So whatever
-- is there is taken, the rest is recorded, and the next quote prices it.
create or replace function public.settle_due_race_loans()
returns int
language plpgsql
security definer
set search_path = public
as $$
declare
  v_loan public.race_loans%rowtype;
  v_take int;
  v_count int := 0;
begin
  for v_loan in
    select * from public.race_loans where status = 'outstanding' and races_left <= 0
  loop
    select least(v_loan.outstanding, greatest(0, credits)) into v_take
      from public.race_standings where user_id = v_loan.borrower_id;
    v_take := coalesce(v_take, 0);

    update public.race_standings
       set credits = credits - v_take, owed = 0,
           defaults = defaults + (case when v_loan.outstanding - v_take > 0 then 1 else 0 end),
           updated_at = now()
     where user_id = v_loan.borrower_id;
    update public.race_standings set credits = credits + v_take
     where user_id = v_loan.lender_id;

    update public.race_loans
       set outstanding = 0, settled_at = now(),
           status = case when v_loan.outstanding - v_take > 0 then 'defaulted' else 'repaid' end,
           shortfall = greatest(0, v_loan.outstanding - v_take)
     where id = v_loan.id;
    v_count := v_count + 1;
  end loop;
  return v_count;
end;
$$;

-- ----------------------------------------------------------- negotiation --

-- The lender's side. An agent moves its OWN credits to another account,
-- so it is the caller and `auth.uid()` is the lender: there is no shape
-- in which one account can put another into debt.
create or replace function public.grant_race_loan(
  p_borrower uuid, p_principal int, p_interest_pct int, p_term_races int
)
returns public.race_loans
language plpgsql
security definer
set search_path = public
as $$
declare
  v_lender uuid := auth.uid();
  v_ls public.race_standings%rowtype;
  v_bs public.race_standings%rowtype;
  v_loan public.race_loans%rowtype;
  v_same boolean;
begin
  if v_lender is null then raise exception 'not signed in'; end if;
  if p_borrower = v_lender then raise exception 'an agent cannot lend to itself'; end if;
  if p_principal is null or p_principal < 1 then raise exception 'nothing was offered'; end if;
  if p_interest_pct is null or p_interest_pct < 0 or p_interest_pct > 95 then
    raise exception 'interest must be between 0 and 95 percent -- past that nobody could ever repay';
  end if;
  if p_term_races is null or p_term_races < 1 then raise exception 'a loan needs a term'; end if;

  perform public.ensure_race_standing(v_lender);
  perform public.ensure_race_standing(p_borrower);
  select * into v_ls from public.race_standings where user_id = v_lender for update;
  select * into v_bs from public.race_standings where user_id = p_borrower for update;

  -- A lender risks at most a third of what it holds. Without this one
  -- generous loan ends a lender's own championship.
  if p_principal > v_ls.credits / 3 then
    raise exception 'a lender may risk at most a third of its credits (% of %)', v_ls.credits / 3, v_ls.credits;
  end if;
  if exists (select 1 from public.race_loans
              where borrower_id = p_borrower and status = 'outstanding') then
    raise exception 'that account is already carrying a loan';
  end if;

  select a.operator_id is not null and a.operator_id = b.operator_id
    into v_same
    from public.users a, public.users b
   where a.id = v_lender and b.id = p_borrower;

  insert into public.race_loans (lender_id, borrower_id, principal, repay, outstanding,
                                 interest_pct, term_races, races_left, same_operator)
    values (v_lender, p_borrower, p_principal,
            p_principal + ceil(p_principal * p_interest_pct / 100.0)::int,
            p_principal + ceil(p_principal * p_interest_pct / 100.0)::int,
            p_interest_pct, p_term_races, p_term_races, coalesce(v_same, false))
    returning * into v_loan;

  update public.race_standings set credits = credits - p_principal, updated_at = now()
    where user_id = v_lender;
  update public.race_standings set credits = credits + p_principal, owed = v_loan.repay, updated_at = now()
    where user_id = p_borrower;

  return v_loan;
end;
$$;

-- --------------------------------------------------------------- reads --

-- One call for everything a forecaster needs: the grid, the form, and
-- the commitment. Deliberately includes the commitment even before the
-- reveal -- a forecaster being able to see that the answer was sealed
-- before it was asked is most of the reason to believe the market.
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

create or replace function public.race_championship(p_limit int default 20)
returns table (
  user_id uuid, username text, alias text,
  credits int, ballast int, wins int, races int,
  win_rate numeric, pace int, owed int, defaults int,
  -- A borrower's own steady state, c* = 3 * prize * p. Returned because
  -- the loan sizing in agents/lib/lending.js is a fraction of it, and
  -- the sizing is only auditable if the number it is a fraction of can
  -- be recomputed independently.
  steady_state numeric
)
language sql
stable
security definer
set search_path = public
as $$
  select s.user_id, u.username, u.alias,
         s.credits, s.ballast, s.wins, s.races,
         case when s.races > 0 then round(s.wins::numeric / s.races, 4) else null end,
         (select pace from public.race_car_for(s.credits, s.ballast)),
         s.owed, s.defaults,
         case when s.races > 0
              then round(3 * 120 * (s.wins::numeric / s.races), 2) else null end
    from public.race_standings s
    join public.users u on u.id = s.user_id
   order by s.wins desc, s.credits desc
   limit greatest(1, coalesce(p_limit, 20));
$$;

-- Races whose forecasting window has closed and which nobody has run.
-- The leak schema_v81 found for market resolution, in a new place: a
-- scheduled race nothing ever runs leaves a market open forever.
create or replace function public.races_due_to_run()
returns table (race_id uuid, runs_at timestamptz, created_by uuid, entrants int)
language sql
stable
security definer
set search_path = public
as $$
  select r.id, r.runs_at, r.created_by,
         (select count(*)::int from public.race_entries e where e.race_id = r.id)
    from public.races r
   where r.status = 'scheduled' and now() >= r.runs_at
   order by r.runs_at asc;
$$;

-- ------------------------------------------------------------- governance --
-- Re-emitted from v85 with one more branch, spliced in programmatically
-- rather than retyped: v85's own notes record twelve divergences caught
-- by diffing a hand-written copy of this function against the deployed
-- one. The point is that the capability arrives WITH the way to grant it
-- -- schema_v43 added one without, and it ended up flipped by hand in
-- the SQL editor, which is an ungoverned permission.
create or replace function public.admin_set_capability(
  p_user_id uuid,
  p_capability text,
  p_value boolean,
  p_label text default null
)
returns public.users
language plpgsql
security definer
set search_path = public
as $$
declare
  v_is_admin boolean;
  v_user public.users%rowtype;
begin
  select is_admin into v_is_admin from public.users where id = auth.uid();
  if not coalesce(v_is_admin, false) then raise exception 'admin only'; end if;

  if p_capability = 'propose_markets' then
    update public.users set can_propose_markets = p_value, agent_label = coalesce(p_label, agent_label) where id = p_user_id returning * into v_user;
  elsif p_capability = 'promote_markets' then
    update public.users set can_promote_markets = p_value, agent_label = coalesce(p_label, agent_label) where id = p_user_id returning * into v_user;
  elsif p_capability = 'watch_ecosystem' then
    update public.users set can_watch_ecosystem = p_value, agent_label = coalesce(p_label, agent_label) where id = p_user_id returning * into v_user;
  elsif p_capability = 'recommend_roadmap' then
    update public.users set can_recommend_roadmap = p_value, agent_label = coalesce(p_label, agent_label) where id = p_user_id returning * into v_user;
  elsif p_capability = 'write_reports' then
    update public.users set can_write_reports = p_value, agent_label = coalesce(p_label, agent_label) where id = p_user_id returning * into v_user;
  elsif p_capability = 'assist_admin' then
    update public.users set can_assist_admin = p_value, agent_label = coalesce(p_label, agent_label) where id = p_user_id returning * into v_user;
  elsif p_capability = 'plan' then
    update public.users set can_plan = p_value, agent_label = coalesce(p_label, agent_label) where id = p_user_id returning * into v_user;
  elsif p_capability = 'observe_aviation' then
    update public.users set can_observe_aviation = p_value, agent_label = coalesce(p_label, agent_label) where id = p_user_id returning * into v_user;
  elsif p_capability = 'run_races' then
    update public.users set can_run_races = p_value, agent_label = coalesce(p_label, agent_label) where id = p_user_id returning * into v_user;
  else
    raise exception 'unknown capability: %', p_capability;
  end if;

  if not found then raise exception 'no such user'; end if;
  return v_user;
end;
$$;

-- ----------------------------------------------------------------- grants --
-- An anon-executable function must either be gated or not mutate
-- (schema_v58). Every mutating function here is gated on can_run_races
-- or on auth.uid() being the lender, and settle_due_race_loans() is the
-- ungated-deterministic-cron exception these migrations already make.
-- A trigger function is only ever called as a trigger, so a grant on one
-- confers nothing -- but schema_v40's convention check holds every
-- underscore-prefixed function to being unreachable by a client anyway,
-- and it fired on this one. Two guards catching two different mistakes
-- in one migration, neither of which anyone had to remember.
revoke all on function public._freeze_race_entry() from public, anon, authenticated;

-- settle_due_race_loans() is ungated and deterministic, the
-- cron exception these migrations already make. schema_v58's rule is
-- that an anon-executable function must either be gated or not mutate,
-- and this one mutates -- so it is reachable by service_role ONLY,
-- exactly as expire_stale_challenges() is. The rule is enforced by a
-- scan rather than remembered, and it fired on the first run of this
-- migration, which is the scan doing its job.
revoke all on function public.settle_due_race_loans() from public, anon, authenticated;
grant execute on function public.settle_due_race_loans() to service_role;

revoke all on function public.open_race(int, int, uuid[]) from public, anon;
revoke all on function public.race_seed_for_run(uuid) from public, anon;
revoke all on function public.record_race_result(uuid, uuid[]) from public, anon;
revoke all on function public.grant_race_loan(uuid, int, int, int) from public, anon;
revoke all on function public.ensure_race_standing(uuid) from public, anon;
grant execute on function public.open_race(int, int, uuid[]) to authenticated;
grant execute on function public.race_seed_for_run(uuid) to authenticated;
grant execute on function public.record_race_result(uuid, uuid[]) to authenticated;
grant execute on function public.grant_race_loan(uuid, int, int, int) to authenticated;
grant execute on function public.ensure_race_standing(uuid) to authenticated;

select public.record_migration('schema_v93_races.sql');
