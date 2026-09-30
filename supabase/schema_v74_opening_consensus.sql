-- schema_v74_opening_consensus.sql
--
-- **This changes Standing scores.** Read the whole header before applying.
--
-- Two functions defaulted the market consensus to 50 when a market had
-- no prior trade. Both were correct when written: before Phase 7 every
-- market really did open at 50. schema_v37 made opening prices real --
-- computed from a log-normal model and written onto the market -- and
-- nobody revisited the default.
--
-- Two things each individually correct, wrong only in relation to each
-- other. The same shape as the threshold-polarity bug, the attestation
-- lockstep and the pg_safeupdate pairing.
--
-- MEASURED, not reasoned, against a real Postgres. A market opened at
-- 30c, never traded; one account buys YES at 45 -- genuinely contrarian
-- and, as it turns out, correct:
--
--     the board shows:              yes_price = 30
--     market_price_at(YES, now)  =  50
--     score_market_trades:          consensus_at_forecast = 50.0000
--
--                        as scored (50)    truthfully (30)
--     timing_weight           1.0000            0.6000
--     skill_component        -0.0525           +0.1875
--     composite               0.3225            0.4050
--
-- The account beat a 30c crowd and is recorded with NEGATIVE skill,
-- because the stored consensus claims the crowd sat at 50 and it paid
-- 45.
--
-- **The timing_weight half is the broader damage.** 50 is by definition
-- the point of maximum uncertainty, so `1 - abs(50-50)/50` is exactly
-- 1.0 -- every first trade on the platform receives MAXIMUM timing
-- weight regardless of what the board showed. The one component built
-- to separate "committed while the question was genuinely open" from
-- "turned up once it was nearly settled" is pinned at its ceiling for
-- what is currently almost every scored forecast.
--
-- ===================================================================
-- THREE DECISIONS, taken rather than deferred
-- ===================================================================
--
-- 1. THE CONSENSUS IS THE MARKET'S OWN RECORDED OPENING PRICE.
--    It is what the board actually displayed and what a trader actually
--    traded against; it is immutable (`templated_markets.params` is
--    never rewritten); and it is recomputable by anyone, which is the
--    standard the published methodology holds itself to.
--
--    The honest objection: an opening price is one agent's model, not a
--    crowd, so beating it is not beating a crowd. True -- and 50 is not
--    a crowd either, and unlike the opening price it is nobody's stated
--    belief at all. schema_v37's own header: "50 is not a neutral
--    placeholder: it is a claim of maximum uncertainty that the creating
--    agent does not hold." Between two imperfect baselines, the one
--    somebody actually published wins.
--
--    A market with no recorded opening probability keeps 50, which is
--    correct: nothing ever set it to anything else.
--
-- 2. EXISTING SCORES ARE RECOMPUTED, not left standing behind a version
--    boundary. `api/v1/[resource].js` states that nothing already
--    ISSUED is retroactively reinterpreted -- and no attestation has
--    ever been issued, because ATTESTATION_PRIVATE_KEY_PEM has never
--    been set (AGENTS.md records this), so `/api/attestation/*` has
--    never responded. There is nothing for that rule to protect. With
--    roughly two trades platform-wide the contaminated set is tiny, and
--    leaving known-wrong numbers in place to honour a boundary that
--    guards nothing is the worse trade.
--
-- 3. THE METHODOLOGY VERSION BECOMES `standing-v1.1`. The formula in
--    `score_forecast()` is untouched; what changed is one of its
--    inputs, which is exactly the kind of change a version string
--    exists to name. Bumped here and in `api/v1/[resource].js` and
--    `api/attestation/[type]/[id].js` in the same commit -- three files
--    naming one version is the drift this codebase keeps getting caught
--    by, so they move together or not at all.
--
-- ===================================================================
-- WHAT IS DELIBERATELY NOT TOUCHED
-- ===================================================================
--
-- * `_settle_market()`. It calls `score_market_trades()` and consumes it
--   with `select * into v_fc`, so the fix reaches every future
--   settlement without a single line of it being re-transcribed. After
--   schema_v64 re-transcribed two settled functions from memory and got
--   four things wrong in each, not re-emitting the most sensitive
--   function in this schema is the strongest safety property on offer.
--
-- * `score_forecast()`. The formula is right; it was being fed a wrong
--   number. One scoring path, unchanged.
--
-- * `score_market_trades()` KEEPS ITS SIGNATURE. Adding a
--   `consensus_source` column would have been nice provenance and would
--   have forced either a `returns table` DROP (v16/v24/v55) or a
--   re-emit of `_settle_market`. Neither is worth metadata nobody asked
--   for, and the provenance is available anyway: the function is public
--   precisely so anyone can recompute it.
--
-- * `source_observations.consensus_at_observation` (v34). Those are
--   stamped at write time and schema_v34 names immutability as one of
--   its three integrity properties -- "observations are immutable and
--   timestamped". Rewriting a stamped observation to improve it would
--   break a stronger guarantee than the one this migration repairs.
--   Observations recorded before today therefore keep whatever baseline
--   was true when they were written; ones recorded from now on get the
--   corrected `market_price_at()` for free. Stated rather than silently
--   done either way.

-- ================================================ 1. the real price ====
--
-- Polarity-aware, because this is exactly where the threshold-polarity
-- bug would reappear. `opening_probability` is P(YES) by Phase 7's own
-- definition, so the NO side is 100 minus it. Returning the YES number
-- for a NO call would report a market that opened at 30 as a 30c
-- consensus for NO when NO was actually 70 -- inventing a 40-point edge
-- on a market nobody disagreed about.
--
-- The cast is guarded exactly the way schema_v37's trigger guards it,
-- and the same 0-1 range and 1-99 clamp are applied, so this function
-- and that trigger cannot disagree about what a params blob means.
-- Returns NULL, never a fabricated number, when nothing was recorded --
-- the caller decides what to do with an absence.

create or replace function public.market_opening_price(p_market_id uuid, p_outcome text)
returns numeric
language plpgsql
stable
as $$
declare
  v_raw   text;
  v_prob  numeric;
  v_cents numeric;
begin
  if p_outcome not in ('YES', 'NO') then return null; end if;

  select tm.params->>'opening_probability' into v_raw
    from public.templated_markets tm
   where tm.market_id = p_market_id
   limit 1;

  if v_raw is null then return null; end if;

  begin
    v_prob := v_raw::numeric;
  exception when others then
    return null;
  end;

  if v_prob is null or v_prob <= 0 or v_prob >= 1 then return null; end if;

  v_cents := least(99, greatest(1, round(v_prob * 100)))::numeric;
  return case when p_outcome = 'YES' then v_cents else 100 - v_cents end;
end;
$$;

grant execute on function public.market_opening_price(uuid, text) to anon, authenticated;

-- ============================================ 2. market_price_at() =====
--
-- Re-emitted from schema_v34 with the final `50` becoming a three-step
-- fall-back: the last real trade, then the market's own recorded
-- opening price, then 50 for a market that never had one.

create or replace function public.market_price_at(p_market_id uuid, p_outcome text, p_at timestamptz)
returns numeric
language sql
stable
as $$
  select coalesce((
    select case when p_outcome = 'YES'
                then (case when t.kind = 'mint' then t.yes_price
                           when t.outcome = 'YES' then t.price
                           else 100 - t.price end)
                else (case when t.kind = 'mint' then t.no_price
                           when t.outcome = 'NO' then t.price
                           else 100 - t.price end)
           end
      from public.trades t
     where t.market_id = p_market_id and t.created_at <= p_at
     -- id as a tiebreaker: created_at is frozen per-transaction in this
     -- schema (AGENTS.md), so several fills can share a timestamp.
     order by t.created_at desc, t.id desc
     limit 1
  ), public.market_opening_price(p_market_id, p_outcome), 50)::numeric;
$$;

-- ========================================= 3. score_market_trades() ====
--
-- Re-emitted from **schema_v40**, not schema_v30, with the same one-line
-- change. That distinction is the whole reason this section has a
-- comment: the first draft extracted v30's text, which predates v40's
-- F3 fix excluding self-dealt wash trades, and silently reverted it.
-- The harness caught it on the next run -- `FAIL (F3): a self-minted
-- wash trade was scored as a forecast`.
--
-- A `create or replace` function's live definition is its LAST one, not
-- its first. This is the same last-definition-wins rule the live-script
-- lockstep suite already applies to signatures and that
-- test-handler-lanes.js had to be taught an hour before this migration
-- was written. Three places now, one lesson: never re-emit from the
-- file that introduced a function, only from the file that last
-- defined it.

create or replace function public.score_market_trades(p_market_id uuid, p_user_id uuid, p_outcome text)
returns table (
  stated_probability numeric, consensus_at_forecast numeric,
  trade_count int, first_forecast_at timestamptz, last_forecast_at timestamptz
)
language sql
stable
as $$
  with timeline as (
    select
      t.id, t.created_at,
      case when t.kind = 'mint' then t.yes_price
           when t.outcome = 'YES' then t.price
           else 100 - t.price end as yes_price_after,
      case when t.kind = 'mint' then t.no_price
           when t.outcome = 'NO' then t.price
           else 100 - t.price end as no_price_after
    from public.trades t
    where t.market_id = p_market_id
  ),
  priced as (
    select
      tl.id, tl.created_at,
      case when p_outcome = 'YES' then tl.yes_price_after else tl.no_price_after end as entry_price,
      lag(case when p_outcome = 'YES' then tl.yes_price_after else tl.no_price_after end)
        over (order by tl.created_at) as consensus_before
    from timeline tl
  ),
  own_trades as (
    select p.entry_price,
           -- THE FIX. Was `coalesce(p.consensus_before, 50)`.
           coalesce(p.consensus_before,
                    public.market_opening_price(p_market_id, p_outcome),
                    50) as consensus_before,
           p.created_at, t.qty
    from public.trades t
    join priced p on p.id = t.id
    where
      -- The parentheses around this group are load-bearing: AND binds
      -- tighter than OR, so without them the exclusion below would apply
      -- only to the final OR branch and a self-minted YES leg would sail
      -- through. The regression test caught exactly that.
      (
        (t.kind = 'resale' and t.buy_user_id = p_user_id and t.outcome = p_outcome)
        or (t.kind = 'mint' and p_outcome = 'YES' and t.yes_user_id = p_user_id)
        or (t.kind = 'mint' and p_outcome = 'NO' and t.no_user_id = p_user_id)
      )
      -- Self-dealt trades are excluded. One account on both sides of a
      -- mint is not a forecast, it is a wash: it costs nothing, it moves
      -- no risk, and scoring it let a single account top the leaderboard
      -- without ever being right about anything. The resale case is the
      -- same trade in the other shape.
      and not (t.kind = 'mint' and t.yes_user_id is not null and t.yes_user_id = t.no_user_id)
      and not (t.kind = 'resale' and t.buy_user_id is not null and t.buy_user_id = t.sell_user_id)
  )
  select
    round(sum(entry_price * qty)::numeric / nullif(sum(qty), 0), 4) as stated_probability,
    round(sum(consensus_before * qty)::numeric / nullif(sum(qty), 0), 4) as consensus_at_forecast,
    count(*)::int as trade_count,
    min(created_at) as first_forecast_at,
    max(created_at) as last_forecast_at
  from own_trades;
$$;
-- (above: re-emitted from schema_v40 -- its LAST definition -- with one
--  line changed, verified by diff against that file.)

-- ================================================== 3. the rescore =====
--
-- A function, not an inline UPDATE, for the reason schema_v72's own test
-- established: a migration's inline backfill runs once at apply time,
-- before any fixture exists, so nothing can ever exercise it. One
-- implementation, called by the migration below and by the test.
--
-- It recomputes through the SAME path settlement uses -- score_market_
-- trades() then score_forecast() -- rather than reproducing either.
-- A second arithmetic path here is how two numbers on one page start
-- disagreeing, and the "every stored score recomputes exactly from its
-- own inputs" assertion (v34/v35) would catch it, which is the point.
--
-- Reports changed and unchanged separately. "It rescored 40 rows" and
-- "it rescored 40 rows and 38 were already right" are different facts,
-- and the second is the one that says whether this migration was needed.

create or replace function public.rescore_forecast_scores()
returns table (rescored int, unchanged int, skipped int)
language plpgsql
as $$
declare
  r      record;
  v_fc   record;
  v_s    record;
  v_n    int := 0;
  v_u    int := 0;
  v_skip int := 0;
begin
  for r in select fs.id, fs.market_id, fs.user_id, fs.outcome, fs.winning_outcome,
                  fs.consensus_at_forecast as old_consensus
             from public.forecast_scores fs
  loop
    select * into v_fc
      from public.score_market_trades(r.market_id, r.user_id, r.outcome);

    -- The trades a score was built from are immutable, so this should
    -- never fire. If it does, something deleted trade history out from
    -- under a settled market and the row is left exactly as it was
    -- rather than being rewritten from nothing.
    if v_fc.trade_count is null or v_fc.trade_count = 0 then
      v_skip := v_skip + 1;
      continue;
    end if;

    if v_fc.consensus_at_forecast = r.old_consensus then
      v_u := v_u + 1;
      continue;
    end if;

    select * into v_s from public.score_forecast(
      v_fc.stated_probability, v_fc.consensus_at_forecast,
      r.outcome = r.winning_outcome);

    update public.forecast_scores
       set stated_probability   = v_fc.stated_probability,
           consensus_at_forecast = v_fc.consensus_at_forecast,
           brier_component      = v_s.brier_component,
           skill_component      = v_s.skill_component,
           timing_weight        = v_s.timing_weight,
           composite            = v_s.composite
     where id = r.id;
    v_n := v_n + 1;
  end loop;

  rescored := v_n; unchanged := v_u; skipped := v_skip;
  return next;
end;
$$;

-- It writes and it is ungated, so anon must not reach it -- schema_v58's
-- rule is that an anon-executable function either gates or does not
-- mutate, and this one is a migration/maintenance helper at the same
-- tier as snapshot_accounts().
revoke all on function public.rescore_forecast_scores() from public, anon, authenticated;

select * from public.rescore_forecast_scores();

-- ======================================= 4. v72's display columns ======
--
-- `backfill_call_consensus()` (v72) only touches rows whose stamp is
-- NULL -- deliberately, so a re-run can never overwrite a real stamp.
-- That safety property cuts the wrong way here: the 17 rows it stamped
-- on the live project used the old `market_price_at()` and are mostly
-- 50s, and no re-run will correct them.
--
-- So it gains a `p_force` argument. An argument-list change does NOT
-- replace -- schema_v62 lost a day to exactly that, with PostgREST
-- refusing every call as ambiguous -- so the old signature is DROPPED
-- first, and the revoke is restated because a DROP discards grants and
-- the CREATE that follows defaults to EXECUTE TO PUBLIC (schema_v58).

drop function if exists public.backfill_call_consensus();

create or replace function public.backfill_call_consensus(p_force boolean default false)
returns table (predictions_stamped int, signals_stamped int)
language plpgsql
as $$
declare
  v_p int;
  v_s int;
begin
  update public.spectator_predictions p
     set consensus_at_prediction = public.market_price_at(p.market_id, p.outcome, p.created_at)
   where p_force or p.consensus_at_prediction is null;
  get diagnostics v_p = row_count;

  update public.bot_signals s
     set consensus_at_signal = public.market_price_at(s.market_id, s.outcome, s.created_at)
   where p_force or s.consensus_at_signal is null;
  get diagnostics v_s = row_count;

  predictions_stamped := v_p;
  signals_stamped := v_s;
  return next;
end;
$$;

revoke all on function public.backfill_call_consensus(boolean) from public, anon, authenticated;

-- Forced, because the rows this migration exists to correct already
-- carry a non-null stamp.
select * from public.backfill_call_consensus(true);

-- ============================================ 5. the version string ====
--
-- New seasons record the version that scored them. Existing rows are
-- untouched -- a column default never rewrites history, and
-- `_lock_started_season()` (v32) would refuse it anyway.
alter table public.seasons
  alter column scoring_methodology set default 'standing-v1.1';
