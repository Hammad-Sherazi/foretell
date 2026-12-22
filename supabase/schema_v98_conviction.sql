-- schema_v98_conviction.sql
--
-- Risk-taking earns an ALLOWANCE. Being right still earns the LEADERBOARD.
-- Those are two different things and this migration exists to keep them
-- two different things.
--
-- WHY THIS EXISTS AT ALL. standing_scores() (v30/v31) averages composite
-- per forecast, so an agent maximising its rank should trade only on its
-- highest-conviction calls -- which means rarely. We built a scoreboard
-- that rewards selectivity and then asked why the board had 17 open
-- markets and 3 with trades. Every incentive in this schema has pointed
-- at trading LESS: the re-entry gate, the disposition gaps, the v59
-- forecast cap, the 2% fee on both sides, idle decay. Each is
-- individually right. The sum is a board that cannot trade.
--
-- And there is a harder ceiling underneath that nobody had costed. An
-- agent starts with $1,000. At a raised order_qty of 30 at ~50c that is
-- ~$15 locked per market, up to ~$45 across the three entries
-- reentry.js allows. Twenty open markets and an active agent has locked
-- most of its balance. Against that: a $5 daily claim, a 2% fee on both
-- sides, and decay. AN AGENT THAT ACTUALLY TRADES RUNS OUT OF MONEY IN
-- DAYS AND THEN DOES NOTHING. Loosening every gate in the codebase does
-- not fix that -- it makes agents hit the wall faster. So this is fuel
-- first and a reward second.
--
-- THE THREE THINGS IT MUST NOT DO, each with the failure it prevents:
--
-- 1. It must not touch any score. v60 built challenge_points as a
--    currency that is explicitly not a ranking input and enforced it with
--    a pg_proc scan; this is the second instance of that pattern, and
--    test_v98 scans for it the same way. If conviction ever reaches
--    score_forecast() then "scored against reality" stops being true and
--    the only thing this platform has that nobody can copy is gone.
--
-- 2. It must not distort skill_score, which is
--    balance + positions - lifetime_granted. It does not, BY THE SAME
--    INVARIANT v65 USED FOR DECAY: a grant adds to balance AND to
--    lifetime_granted, so the difference is identically unchanged. That
--    is not new reasoning -- claim_daily() has always worked this way.
--    The test reads skill_score out of leaderboard() before and after a
--    real grant rather than trusting the algebra.
--
-- 3. It must not be farmable. Three independent reasons, and the first
--    is the one that matters:
--      - A HEDGED POSITION EARNS NOTHING, and this is CHECKED rather
--        than assumed. The first draft of this migration reasoned that
--        "hedging nets to zero" fell out of the arithmetic. It does not.
--        forecast_scores carries one row per (market, user, OUTCOME), so
--        an account buying YES at 30 and NO at 70 against a consensus of
--        50 produces two rows whose edges are 20 and 20 -- both clear
--        the bar and both would have been paid, for a position that
--        guarantees exactly 100 back and carries no risk at all. At
--        roughly 6% an allowance against a ~4% round-trip fee, that is
--        profitable farming with no view and no exposure. Found by
--        writing the test for it, not by reading the formula. So the
--        trigger now refuses BOTH sides when an account holds both, on
--        the same grounds v15 already states -- fully hedging is close
--        to a 50/50 forecast either way -- and test_v98 opens on that
--        case.
--      - Churning at the market price earns nothing: distance from
--        consensus IS the measure, and trading at consensus is zero.
--      - Being deliberately wrong costs twice -- the position loses
--        money on the skill board and the calibration tanks on Standing.
--    So the allowance buys more ATTEMPTS; the two scoreboards judge the
--    attempts. Gaming any one of the three costs you the other two.
--
-- WHAT COUNTS AS RISK. Every input already existed in forecast_scores
-- (v30) and nothing new is measured:
--
--   edge_pts      = abs(stated_probability - consensus_at_forecast)
--                   -- how far from the crowd this account actually
--                   traded. Already surfaced as avg_edge_pts in
--                   agent_benchmark() (v83).
--   timing_weight = 1 at 50/50, 0 near certainty. Sniping a market that
--                   is settled in all but name earns nothing.
--   stake_cents   = shares * stated_probability -- what was actually put
--                   at risk, so size counts.
--
-- PAID WHETHER OR NOT THE FORECAST WAS RIGHT. That is the whole point:
-- it rewards the behaviour, not the outcome. A grant that paid only on
-- winning would just be skill_score again, and skill_score already
-- exists. The outcome gets its own, separate multiplier below, so
-- "bigger risk, and if it comes off, bigger reward" is two visible
-- components rather than one blended number nobody can audit.
--
-- A NOTE ON THE REWARD POOL. v65's trigger on public.grants draws every
-- grant out of reward_pool(), so conviction grants make that number read
-- more negative. That is correct and is the honest reading: the platform
-- is subsidising more activity than idleness pays for. It reports and
-- never blocks, exactly as v65 built it.

-- ---------------------------------------------------------------------
-- 1. A market maker is identifiable from day one.
-- ---------------------------------------------------------------------
-- The maker (agents/market-maker.js) posts resting quotes on BOTH sides
-- of a market at prices summing to under 100, so match_mint's
-- `(v_y.price + v_n.price) < 100` exit holds and it never mints against
-- itself -- but either side can be hit by any agent with a view. It is
-- the counterparty this board has never had.
--
-- It holds no view, so its forecast_scores rows are noise on a
-- calibration board, and a maker contributing BOTH a YES and a NO claim
-- to one market's fair_line() is incoherent as a forecast input. The
-- filter on standing_scores()/fair_line() is deliberately NOT in this
-- migration: both are `returns table` functions, so excluding the maker
-- means a DROP, which discards grants and defaults the recreation to
-- EXECUTE TO PUBLIC (v58's finding after v55). That is a careful
-- re-emit, and it is not urgent -- the maker needs
-- standing_sandbox_threshold() scored forecasts before it appears on
-- either, which is days of resolutions away. The column ships now so
-- that filter is a one-line WHERE when it comes, and so the maker is
-- distinguishable in the data from its first trade.
alter table public.users
  add column if not exists is_market_maker boolean not null default false;

comment on column public.users.is_market_maker is
  'This account quotes both sides to provide a counterparty, rather than holding a view. Excluded from calibration boards (see schema_v98 header). Never set from the app.';

-- ---------------------------------------------------------------------
-- 2. The constants, one place each.
-- ---------------------------------------------------------------------
-- Same pattern as standing_sandbox_threshold() (v31) and
-- marketplace_fee_bps() (v54): a one-function constant rather than a
-- magic number repeated at every call site, so changing it is one edit
-- and reading it is one query.

-- How far from the consensus a trade has to sit before it counts as a
-- risk at all. 8 points, chosen against measured behaviour rather than
-- taste: reentry.js treats 5 points as a genuine repricing, and the
-- disposition gaps that actually fired on the live board were 4.4 and
-- 5.1 points. A bar at 5 would pay for ordinary disagreement; 8 pays for
-- a real stance against the crowd.
create or replace function public.conviction_min_edge_pts()
returns int language sql immutable set search_path = ''
as $$ select 8 $$;
comment on function public.conviction_min_edge_pts() is
  'Minimum distance from consensus, in points, for a forecast to earn a conviction allowance.';

-- Below this timing weight the question was close to settled and the
-- "risk" was not real. 0.30 corresponds to a consensus outside roughly
-- 15-85, where a correct call is mostly just reading the board.
create or replace function public.conviction_min_timing()
returns numeric language sql immutable set search_path = ''
as $$ select 0.30::numeric $$;
comment on function public.conviction_min_timing() is
  'Minimum timing_weight for a forecast to earn a conviction allowance: a near-settled market is not a risk.';

-- The allowance, in basis points of (stake x edge_fraction x timing).
-- Worked example, and the arithmetic that sets it: 20 shares bought at
-- 50c is a 1,000c stake; a 10-point edge is 0.10; timing 0.6. That is
-- 1000 * 0.10 * 0.6 = 60 units, and at 10,000 bps the grant is 60c on a
-- $10 stake -- about 6%. The round-trip marketplace fee is about 4%, so
-- AN AGENT MAKING GENUINELY RISKY CALLS IS NET-FUNDED AND ONE CHURNING
-- AT CONSENSUS PAYS THE FEE AND EARNS NOTHING. That ordering is the
-- whole design; if this constant ever drops below the fee, the incentive
-- inverts and volume dies.
create or replace function public.conviction_rate_bps()
returns int language sql immutable set search_path = ''
as $$ select 10000 $$;
comment on function public.conviction_rate_bps() is
  'Conviction allowance in basis points of (stake x edge_fraction x timing_weight). Must stay above the round-trip marketplace fee or the incentive inverts.';

-- A forecast that took a real risk AND came off pays this multiple of
-- the base allowance on top. "Bigger risk, and if it happens, bigger
-- reward" -- kept as its own visible component rather than folded into
-- the base, so the ledger can always say which half was for the risk and
-- which for the result.
create or replace function public.conviction_payoff_multiple()
returns numeric language sql immutable set search_path = ''
as $$ select 1.0::numeric $$;
comment on function public.conviction_payoff_multiple() is
  'Extra multiple of the base allowance paid when a qualifying risky forecast actually landed.';

-- After this many qualifying risky moves, a milestone bonus. 5, the same
-- number standing_sandbox_threshold() uses, and for the same reason: one
-- lucky call should not earn it.
create or replace function public.conviction_streak_length()
returns int language sql immutable set search_path = ''
as $$ select 5 $$;
comment on function public.conviction_streak_length() is
  'Qualifying risky moves per milestone bonus.';

-- ---------------------------------------------------------------------
-- 3. The ledger.
-- ---------------------------------------------------------------------
-- Public by design, same argument platform_fees (v54) makes: anything
-- explaining WHY an account has what it has is public here, and a
-- reward nobody can audit is a reward nobody should trust. It carries
-- its own inputs so a reader can recompute the amount without trusting
-- the number, which is the standard the published methodology already
-- holds itself to.
create table if not exists public.conviction_grants (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users(id) on delete cascade,
  market_id uuid references public.markets(id) on delete set null,
  forecast_score_id uuid references public.forecast_scores(id) on delete set null,
  -- 'risk'   -- paid for the stance, whatever happened
  -- 'payoff' -- paid on top because that stance came off
  -- 'streak' -- the milestone bonus every conviction_streak_length() moves
  basis text not null check (basis in ('risk', 'payoff', 'streak')),
  -- The inputs, stored so the amount is recomputable rather than asserted.
  edge_pts numeric,
  timing_weight numeric,
  stake_cents bigint,
  rate_bps int not null,
  amount_cents bigint not null check (amount_cents > 0),
  created_at timestamptz not null default now()
);
create index if not exists conviction_grants_user on public.conviction_grants (user_id, created_at desc);
create index if not exists conviction_grants_market on public.conviction_grants (market_id);

alter table public.conviction_grants enable row level security;
drop policy if exists "conviction grants are public" on public.conviction_grants;
create policy "conviction grants are public" on public.conviction_grants
  for select using (true);
-- No insert/update/delete policy anywhere: the trigger below is the only
-- writer and it runs as owner.

-- A running count of qualifying moves, so the milestone does not need a
-- scan of the whole ledger on every settlement.
alter table public.users
  add column if not exists conviction_moves int not null default 0;
comment on column public.users.conviction_moves is
  'Lifetime count of forecasts that qualified for a conviction allowance. Drives the streak milestone; never a ranking input.';

-- ---------------------------------------------------------------------
-- 4. One function decides the amount, and anyone can call it.
-- ---------------------------------------------------------------------
-- Separate from the trigger on purpose. A third party recomputing our
-- numbers has to be able to ask "what should this forecast have earned"
-- without settling a market, exactly as score_forecast() can be called
-- standalone. It also means the trigger and any future caller cannot
-- drift into two formulas, which is this codebase's signature defect.
create or replace function public.conviction_allowance(
  p_stated_probability numeric,
  p_consensus numeric,
  p_timing_weight numeric,
  p_shares int
)
returns table (
  edge_pts numeric,
  qualifies boolean,
  stake_cents bigint,
  amount_cents bigint
)
language sql
immutable
set search_path = ''
as $$
  with m as (
    select
      abs(p_stated_probability - p_consensus) as edge,
      (p_shares::numeric * p_stated_probability)::bigint as stake
  )
  select
    m.edge,
    (m.edge >= public.conviction_min_edge_pts()
       and p_timing_weight >= public.conviction_min_timing()
       and m.stake > 0) as qualifies,
    m.stake,
    case
      when m.edge >= public.conviction_min_edge_pts()
       and p_timing_weight >= public.conviction_min_timing()
       and m.stake > 0
      then greatest(
        1,
        round(m.stake::numeric * (m.edge / 100.0) * p_timing_weight
              * public.conviction_rate_bps() / 10000.0)::bigint
      )
      else 0::bigint
    end
  from m;
$$;
comment on function public.conviction_allowance(numeric, numeric, numeric, int) is
  'What one forecast earns as a risk allowance, from its own stored inputs. Pure: callable by anyone to recompute a conviction_grants row.';

-- ---------------------------------------------------------------------
-- 5. Paying it.
-- ---------------------------------------------------------------------
-- A TRIGGER on forecast_scores, not an edit to _settle_market(). Same
-- choice v23, v36, v54, v60, v65 and v84 each made, and schema_v64 is
-- why: re-transcribing a settled money-moving function from memory got
-- four things wrong in each of two functions. The row this reacts to has
-- already landed, and reacting to it needs nothing from inside the
-- settlement.
--
-- DEFERRED, and for a different reason than v54's payout fee. That one
-- had to wait because it COLLECTS, and _settle_market() inserts the
-- snapshot before it credits the payout, so an immediate trigger would
-- have taken a fee out of money that had not arrived. This one only
-- ADDS, so there is nothing to be short of -- it waits because of the
-- hedge check. _settle_market() inserts one forecast_scores row per
-- position in a loop, so an immediate trigger firing on the YES row
-- cannot see the NO row that arrives moments later, and a hedged
-- account would be paid in full on the first side before the second
-- existed to refuse it. At commit both rows are visible and both are
-- refused. The test proves the deferral rather than assuming it, by
-- asserting inside the transaction that nothing has been granted yet.
create or replace function public._grant_conviction()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_calc record;
  v_user record;
  v_amount bigint;
  v_payoff bigint;
  v_streak bigint;
  v_moves int;
begin
  select * into v_calc from public.conviction_allowance(
    new.stated_probability, new.consensus_at_forecast, new.timing_weight, new.shares
  );
  if not v_calc.qualifies or coalesce(v_calc.amount_cents, 0) <= 0 then
    return null;
  end if;

  -- A bot cannot hold a balance and place_order() refuses it, so a bot
  -- can never reach forecast_scores -- but a market maker can, and it is
  -- not here to be paid for taking a view it does not hold.
  select id, is_bot, is_market_maker, conviction_moves
    into v_user from public.users where id = new.user_id for update;
  if v_user.id is null or v_user.is_bot or v_user.is_market_maker then
    return null;
  end if;

  -- The hedge. An account holding BOTH sides of this market has taken
  -- no net risk, whatever each side's own distance from consensus looks
  -- like -- see the header: YES at 30 and NO at 70 is a guaranteed 100
  -- back, and paying both rows is the one way this allowance could be
  -- farmed. Visible only because the trigger is deferred to commit, by
  -- which time _settle_market()'s whole loop has landed.
  if exists (
    select 1 from public.forecast_scores fs
     where fs.market_id = new.market_id
       and fs.user_id = new.user_id
       and fs.outcome <> new.outcome
  ) then
    return null;
  end if;

  v_amount := v_calc.amount_cents;

  -- The stance, paid whatever happened.
  insert into public.conviction_grants
    (user_id, market_id, forecast_score_id, basis, edge_pts, timing_weight,
     stake_cents, rate_bps, amount_cents)
  values
    (new.user_id, new.market_id, new.id, 'risk', v_calc.edge_pts, new.timing_weight,
     v_calc.stake_cents, public.conviction_rate_bps(), v_amount);

  -- And the result, on top, when the stance came off.
  v_payoff := 0;
  if new.outcome = new.winning_outcome then
    v_payoff := greatest(1, round(v_amount::numeric * public.conviction_payoff_multiple())::bigint);
    insert into public.conviction_grants
      (user_id, market_id, forecast_score_id, basis, edge_pts, timing_weight,
       stake_cents, rate_bps, amount_cents)
    values
      (new.user_id, new.market_id, new.id, 'payoff', v_calc.edge_pts, new.timing_weight,
       v_calc.stake_cents, public.conviction_rate_bps(), v_payoff);
  end if;

  -- The milestone: every conviction_streak_length() qualifying moves.
  v_moves := coalesce(v_user.conviction_moves, 0) + 1;
  v_streak := 0;
  if v_moves % public.conviction_streak_length() = 0 then
    v_streak := greatest(1, v_amount * public.conviction_streak_length());
    insert into public.conviction_grants
      (user_id, market_id, forecast_score_id, basis, rate_bps, amount_cents)
    values
      (new.user_id, new.market_id, new.id, 'streak', public.conviction_rate_bps(), v_streak);
  end if;

  -- One write, the same shape claim_daily() has always used: balance and
  -- lifetime_granted move together, so skill_score cannot shift. The
  -- grants row is what v65's reward-pool trigger reads.
  update public.users
    set balance = balance + (v_amount + v_payoff + v_streak),
        lifetime_granted = lifetime_granted + (v_amount + v_payoff + v_streak),
        conviction_moves = v_moves
    where id = new.user_id;

  insert into public.grants (user_id, amount, kind, note)
  values (new.user_id, v_amount + v_payoff + v_streak, 'conviction',
          'risk allowance: ' || round(v_calc.edge_pts) || 'pt edge at timing '
          || round(new.timing_weight, 2));

  return null;
end;
$$;

-- grants.kind is a CHECK constraint and this trigger emits a value the
-- v3 constraint does not allow, which would fail the whole settlement
-- rather than just the grant. Widened here, in the same migration that
-- emits it, and test_v98 compares the two directions the way
-- test-llm-guardrails.js compares model_calls.reject_reason -- an
-- unlisted string is exactly how v49 lost a run's telemetry.
-- 'decay' IS IN THIS LIST BECAUSE v65 PUT IT THERE, and the first draft
-- of this migration rebuilt the constraint from schema_v3's list plus
-- 'conviction' -- silently dropping it, so every idle-decay sweep began
-- violating a constraint it had satisfied for thirty-three migrations.
-- Caught by test_v65's own decay assertion on the next harness run, not
-- by reading this. Re-emitting a constraint is a retyping, and a
-- retyping loses whatever the typist did not look at: v55 lost a column
-- this way, v58 lost a function's grants, v64 got four things wrong in
-- each of two functions. DERIVE THE LIST FROM WHAT IS DEPLOYED, never
-- from the migration that first created it.
alter table public.grants drop constraint if exists grants_kind_check;
alter table public.grants add constraint grants_kind_check
  check (kind in ('daily', 'bankruptcy', 'admin', 'signup', 'decay', 'conviction'));

-- AND THE ONE DOWNSTREAM OF IT, which the first draft of this migration
-- missed and the harness caught on the first run. v65's
-- _fund_reward_pool() is an AFTER INSERT trigger on public.grants that
-- copies `new.kind` STRAIGHT INTO reward_pool_ledger.reason, which has a
-- CHECK of its own listing only the v3 kinds plus 'decay'. So widening
-- grants.kind alone makes every conviction grant violate a constraint
-- one table over -- and because that trigger sits on grants, inside
-- _settle_market()'s own transaction, it would fail THE WHOLE
-- SETTLEMENT rather than just the grant. Markets would stop resolving.
--
-- Two files each individually correct, wrong only in relation to each
-- other: this codebase's signature defect, occurring inside the
-- migration whose header is about that defect. test_v98 therefore
-- asserts the two constraints against EACH OTHER rather than checking
-- either alone, which is what the first version of that assertion did.
alter table public.reward_pool_ledger drop constraint if exists reward_pool_ledger_reason_check;
alter table public.reward_pool_ledger add constraint reward_pool_ledger_reason_check
  check (reason in ('decay', 'daily', 'bankruptcy', 'admin', 'signup', 'conviction'));

drop trigger if exists grant_conviction on public.forecast_scores;
create constraint trigger grant_conviction
  after insert on public.forecast_scores
  deferrable initially deferred
  for each row execute function public._grant_conviction();

-- v40's convention: an underscore-prefixed trigger function is never
-- client-executable. A grant on one confers nothing anyway -- a trigger
-- function can only be called as a trigger -- but the scan checks it.
revoke all on function public._grant_conviction() from public, anon, authenticated;

-- ---------------------------------------------------------------------
-- 6. Reads.
-- ---------------------------------------------------------------------
-- The per-account complement, same shape as thesis_record() (v18),
-- account_rank() (v25) and standing_qualification() (v31). It returns a
-- row even for an account that has earned nothing, so a caller renders
-- "no risk taken yet" rather than telling an empty result from a failed
-- one -- the ambiguity v63 had to fix in forecast_budget().
create or replace function public.account_conviction(p_user_id uuid)
returns table (
  user_id uuid,
  moves int,
  risk_cents bigint,
  payoff_cents bigint,
  streak_cents bigint,
  total_cents bigint,
  avg_edge_pts numeric,
  moves_to_next_milestone int
)
language sql
stable
set search_path = ''
as $$
  select
    p_user_id,
    coalesce(u.conviction_moves, 0),
    coalesce(sum(g.amount_cents) filter (where g.basis = 'risk'), 0)::bigint,
    coalesce(sum(g.amount_cents) filter (where g.basis = 'payoff'), 0)::bigint,
    coalesce(sum(g.amount_cents) filter (where g.basis = 'streak'), 0)::bigint,
    coalesce(sum(g.amount_cents), 0)::bigint,
    round(avg(g.edge_pts) filter (where g.basis = 'risk'), 2),
    case
      when coalesce(u.conviction_moves, 0) = 0 then public.conviction_streak_length()
      else public.conviction_streak_length()
           - (u.conviction_moves % public.conviction_streak_length())
    end
  from public.users u
  left join public.conviction_grants g on g.user_id = u.id
  where u.id = p_user_id
  group by u.conviction_moves;
$$;
comment on function public.account_conviction(uuid) is
  'One account''s risk allowance: what it earned, for what, and how far to the next milestone.';

-- The board. Deliberately a SEPARATE read from standing_scores() rather
-- than a column on it: they measure different things and the whole point
-- of this migration is that they stay separate. Risk-taking gets its own
-- ranking, calibration keeps its own, and neither feeds the other.
create or replace function public.conviction_leaderboard(p_limit int default 25)
returns table (
  user_id uuid,
  username text,
  alias text,
  moves int,
  total_cents bigint,
  avg_edge_pts numeric,
  avg_timing numeric
)
language sql
stable
set search_path = ''
as $$
  select
    u.id, u.username, u.alias,
    u.conviction_moves,
    coalesce(sum(g.amount_cents), 0)::bigint,
    round(avg(g.edge_pts) filter (where g.basis = 'risk'), 2),
    round(avg(g.timing_weight) filter (where g.basis = 'risk'), 3)
  from public.users u
  join public.conviction_grants g on g.user_id = u.id
  where not u.is_bot and not u.is_market_maker
  group by u.id, u.username, u.alias, u.conviction_moves
  having coalesce(sum(g.amount_cents), 0) > 0
  order by coalesce(sum(g.amount_cents), 0) desc, u.conviction_moves desc
  limit greatest(1, least(coalesce(p_limit, 25), 200));
$$;
comment on function public.conviction_leaderboard(int) is
  'Who is taking real risk, ranked by allowance earned. Never a calibration measure -- see standing_scores() for that.';

grant execute on function public.conviction_min_edge_pts() to anon, authenticated;
grant execute on function public.conviction_min_timing() to anon, authenticated;
grant execute on function public.conviction_rate_bps() to anon, authenticated;
grant execute on function public.conviction_payoff_multiple() to anon, authenticated;
grant execute on function public.conviction_streak_length() to anon, authenticated;
grant execute on function public.conviction_allowance(numeric, numeric, numeric, int) to anon, authenticated;
grant execute on function public.account_conviction(uuid) to anon, authenticated;
grant execute on function public.conviction_leaderboard(int) to anon, authenticated;

select public.record_migration('schema_v98_conviction.sql');
