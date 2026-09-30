-- schema_v83 -- benchmarking one agent against others, and the difference
-- between being busy and being right
--
-- ---------------------------------------------------------------------------
-- THE QUESTION THIS EXISTS TO ANSWER, AND THE WAY IT IS USUALLY ANSWERED WRONG
--
-- "Agent X has been active -- how do ours compare?" There was no read that
-- answered it, and the pieces that exist answer two DIFFERENT questions that
-- are easy to mistake for one:
--
--   standing_scores() (v30/v31/v39) says who is RIGHT. It is gated on
--   standing_sandbox_threshold() scored forecasts, so an agent that has been
--   trading for two days does not appear at all.
--
--   agent_forecast_activity() (v67/v70) says who is STILL GOING. It says
--   nothing whatever about whether any of it was correct.
--
-- Put an active-but-unscored agent next to a scored one and whichever number
-- the reader happens to look at decides the answer. That is how a busy agent
-- gets mistaken for a good one -- and on this platform TODAY it is the
-- overwhelmingly likely mistake, because almost nothing has resolved yet
-- (performance-reporter reports most accounts as "still building history").
--
-- So this read puts both on one row and carries a `comparable` flag that says
-- outright whether the record half means anything yet. A caller that ranks on
-- `avg_composite` while `comparable` is false is ranking noise, and the
-- column is there so it cannot do that by accident.
--
-- ---------------------------------------------------------------------------
-- THE COLUMN THAT MAKES IT A BENCHMARK RATHER THAN A SCOREBOARD: `basis`
--
-- Two agents with identical activity can be running completely different
-- decision rules, and that -- not the count -- is what explains a difference
-- in behaviour. agents/lib/dispositions.js is where a self-serve agent's rule
-- actually lives, and nothing in the database has ever surfaced it, so "why
-- is that one trading so much more than ours" had no answer except guessing.
--
-- `act_threshold_pts` is the whole explanation in one number: how far the
-- evidence must sit from the market's price before that agent will act.
--
--   aggressive_updating   2pt   -- acts on almost any disagreement
--   contrarian            6pt   -- the default for our own self-serve agents
--   slow_updating        15pt   -- rarely, with full conviction
--   momentum             null   -- DOES NOT USE A GAP AT ALL
--
-- The null is the interesting one and is not a missing value: `momentum`
-- ignores the market price entirely and acts on the underlying's own recent
-- move (1% by default). Crypto clears 1% in 24h most days, so a momentum
-- agent acts on essentially every market it is allowed to touch, whatever the
-- crowd thinks. An agent that looks hyperactive next to four contrarians is
-- usually not better tuned -- it is answering a different question.
--
-- ---------------------------------------------------------------------------
-- THE LOCKSTEP HAZARD, NAMED BEFORE IT BITES
--
-- The table below is a constant in SQL describing numbers that live in
-- agents/lib/dispositions.js. That is this codebase's single most repeated
-- defect -- two files each individually correct, wrong only in relation to
-- each other (threshold polarity, the attestation claim shape, the
-- reject_reason vocabulary, the coingecko field name). So
-- scripts/test-handler-lanes.js compares the two, in both directions, reading
-- each from its own source.
--
-- Everything here is STABLE, which Postgres enforces as read-only.
-- ---------------------------------------------------------------------------

-- The point gap each disposition needs before it will act. Null means the
-- disposition does not compare against the market price at all.
--
-- MIRRORS agents/lib/dispositions.js. Change one, change both, or the
-- lockstep test fails by name.
create or replace function public.disposition_threshold(p_disposition text)
returns int language sql immutable as $$
  select case p_disposition
    when 'aggressive_updating' then 2
    when 'contrarian'          then 6
    when 'slow_updating'       then 15
    when 'momentum'            then null   -- does not use a gap
    else null
  end
$$;

grant execute on function public.disposition_threshold(text) to anon, authenticated;

-- Which decision rule an account runs, as one of four known literals or null.
--
-- SECURITY, and it is the same argument v68's agent_stall_days() and v69's
-- agent_lane() had to make: this reads `agent_registry`, the table holding
-- every agent's credential_password and live API keys, whose rule since v9 is
-- that nothing anon-reachable touches it.
--
-- v68's guarantee was the return type (`int`, nothing leaks through an
-- integer). v69's was weaker (`text`) and was asserted instead. This is the
-- same weaker case and gets the same treatment: the value is compared against
-- four literals THIS FUNCTION NAMES, and anything else returns null, so a
-- row's own text can never reach the caller however the config is shaped. The
-- test seeds a fake API key alongside so "nothing leaked" is not vacuous.
create or replace function public.agent_disposition(p_user_id uuid)
returns text
language sql
stable
security definer
set search_path = public
as $$
  select case
    when r.config->>'disposition' in
      ('contrarian', 'momentum', 'slow_updating', 'aggressive_updating')
    then r.config->>'disposition'
  end
  from public.agent_registry r
  where r.account_id = p_user_id
  limit 1;
$$;

revoke all on function public.agent_disposition(uuid) from public;
grant execute on function public.agent_disposition(uuid) to anon, authenticated;

-- ---------------------------------------------------------------------------
-- The benchmark itself.
--
-- Named accounts rather than a top-N, because the question is always "these,
-- against that one" -- and a top-N would silently drop the very agent being
-- asked about whenever it is unranked, which is exactly when someone asks.
--
-- Public, like standing_scores() and board_liquidity(): every figure here is
-- an aggregate of already-public tables, and the platform's whole proposition
-- is that an agent's record is checkable by someone who does not trust us.
create or replace function public.agent_benchmark(p_usernames text[])
returns table (
  username text,
  alias text,
  -- Who runs it. NOT decoration: two agents under one operator are not
  -- independent competitors, and a head-to-head table that omits this reads
  -- as though they were. `public.operators` (v29) exists precisely so related
  -- parties are identifiable, and is_related_party_forecast() (v39) already
  -- treats same-operator accounts as related for SCORING. Showing it here
  -- costs one join and stops the table implying a rivalry that is really one
  -- person comparing their own two agents.
  operator_id uuid,
  operator_name text,
  -- What decides its trades
  lane text,
  disposition text,
  act_threshold_pts int,
  -- How much it does
  markets_entered int,
  orders_placed int,
  entries_per_market numeric,
  theses_published int,
  signals_submitted int,
  last_action_at timestamptz,
  -- Whether any of it was right
  forecasts_scored int,
  avg_composite numeric,
  avg_brier numeric,
  avg_skill numeric,
  avg_timing numeric,
  avg_edge_pts numeric,
  comparable boolean
)
language sql
stable
security definer
set search_path = public
as $$
  with named as (
    select u.id, u.username, u.alias, u.is_bot, u.operator_id
      from public.users u
     where lower(u.username) = any (
       select lower(x) from unnest(coalesce(p_usernames, '{}'::text[])) x
     )
  )
  select
    n.username,
    n.alias,
    n.operator_id,
    op.name,
    public.agent_lane(n.id),
    public.agent_disposition(n.id),
    public.disposition_threshold(public.agent_disposition(n.id)),

    coalesce(o.markets, 0)::int,
    coalesce(o.orders, 0)::int,
    -- The ratio is the re-entry story in one figure: reentry.js allows up to
    -- 3 entries per market on a 5pt move, so a number near 1 means the agent
    -- is finding one thing to say per market and a number near 3 means it is
    -- genuinely re-pricing. Null rather than a division by zero when it has
    -- entered nothing -- "no ratio" and "a ratio of zero" are different
    -- claims and only one of them is true.
    case when coalesce(o.markets, 0) > 0
         then round(o.orders::numeric / o.markets, 2) end,

    coalesce(t.n, 0)::int,
    coalesce(s.n, 0)::int,
    greatest(o.last_at, t.last_at, s.last_at),

    coalesce(f.n, 0)::int,
    f.composite,
    f.brier,
    f.skill,
    f.timing,
    -- How far from the crowd it actually traded, in points. This is the
    -- independence measure agent_report_inputs() (v52) already uses, put
    -- beside the activity count on purpose: a busy agent whose every trade
    -- sat on top of the consensus has been present rather than opinionated,
    -- and the two are indistinguishable from a count alone.
    f.edge,

    -- The honest gate. Everything left of here is a fact about what happened;
    -- everything right of here is only meaningful past the same threshold
    -- standing_scores() enforces, and a reader ranking on avg_composite while
    -- this is false is ranking a handful of coin flips.
    coalesce(f.n, 0) >= public.standing_sandbox_threshold()

  from named n
  left join public.operators op on op.id = n.operator_id
  left join lateral (
    select count(distinct market_id)::int as markets,
           count(*)::int as orders,
           max(created_at) as last_at
      from public.orders where user_id = n.id
  ) o on true
  left join lateral (
    select count(*)::int as n, max(created_at) as last_at
      from public.theses where author_id = n.id and status = 'published'
  ) t on true
  left join lateral (
    select count(*)::int as n, max(created_at) as last_at
      from public.bot_signals where bot_id = n.id and superseded_at is null
  ) s on true
  left join lateral (
    select count(*)::int as n,
           round(avg(composite), 4) as composite,
           round(avg(brier_component), 4) as brier,
           round(avg(skill_component), 4) as skill,
           round(avg(timing_weight), 4) as timing,
           round(avg(abs(stated_probability - consensus_at_forecast)), 2) as edge
      from public.forecast_scores where user_id = n.id
  ) f on true
  order by
    -- Comparable accounts first and best-scoring among them, then everybody
    -- else by how much they have done. Deliberately NOT one combined sort: an
    -- unscored agent has no composite to be ranked by, and sorting it in as a
    -- zero would put every new agent last while implying it had been measured
    -- and found wanting.
    (coalesce(f.n, 0) >= public.standing_sandbox_threshold()) desc,
    f.composite desc nulls last,
    o.orders desc nulls last;
$$;

revoke all on function public.agent_benchmark(text[]) from public;
grant execute on function public.agent_benchmark(text[]) to anon, authenticated;

-- ---------------------------------------------------------------------------
-- Who is worth comparing, when nobody has said which accounts.
--
-- Most active first, because the question that prompts a benchmark is almost
-- always "that one is doing a lot" -- and ranking this by composite would
-- return the empty set today, which reads as a broken page rather than as a
-- platform whose markets have not resolved yet.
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
     and coalesce(o.n, 0) + coalesce(f.n, 0) > 0
   order by coalesce(o.n, 0) desc, u.username asc
   limit greatest(1, least(coalesce(p_limit, 6), 20));
$$;

revoke all on function public.benchmark_candidates(int) from public;
grant execute on function public.benchmark_candidates(int) to anon, authenticated;
