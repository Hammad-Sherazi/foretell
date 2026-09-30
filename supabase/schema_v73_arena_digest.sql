-- schema_v73_arena_digest.sql
--
-- A weekly "State of the Arena": what moved, who disagreed and who was
-- right, the biggest move in Standing, and what is new in the proposal
-- queue.
--
-- THE PATTERN IS schema_v52's, NOT THE SCOUT'S. The brief says this
-- "reuses the synthesis pattern already built for the ecosystem-watch
-- scout". It cannot: `agents/ecosystem-scout.js`'s own header says it
-- "does not synthesise, recommend, or decide anything; that is Phase B",
-- and Phase B (schema_v44) is granted to no account and calls nothing.
-- There is no synthesis pattern there to reuse.
--
-- What there IS, and what this copies exactly, is
-- `agent_report_inputs()` (v52): SQL computes every figure **and the
-- direction word**, and the model's only job is to join them into
-- prose. That split exists because `agents/lib/llm.js`'s grounding
-- check validates NUMBERS and cannot catch a comparison stated
-- backwards -- a model handed 0.42 and 0.31 can write "well below the
-- median" about the higher one with every number grounded. Every
-- observation below therefore ships its own `phrase`, and a test
-- asserts no phrase contradicts the numbers beside it.
--
-- DISPLAY ONLY, same guarantee as v71/v72. Nothing here feeds
-- skill_score, Brier calibration or the composite; it reads
-- `forecast_scores` to REPORT the week's largest average composite, and
-- a test asserts it never writes one.

-- ==================================================== 1. the figures ====

create or replace function public.arena_digest_inputs(p_days int default 7)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_since timestamptz := now() - make_interval(days => greatest(1, least(90, p_days)));
  v_obs jsonb := '[]'::jsonb;
  v_resolved int; v_created int; v_trades int; v_proposals int;
  v_prev_resolved int; v_prev_trades int;
  v_mover record;
  v_duel record;
  v_top record;
begin
  -- ---- what moved -------------------------------------------------
  select count(*) into v_resolved from public.markets
   where status = 'resolved' and resolved_at >= v_since;
  select count(*) into v_created from public.markets where created_at >= v_since;
  select count(*) into v_trades  from public.trades  where created_at >= v_since;
  select count(*) into v_proposals from public.market_proposals where created_at >= v_since;

  -- The same window, one period earlier. A count with nothing to
  -- compare it against is a number, not news -- and "up from" is the
  -- direction word the model must not be left to infer.
  select count(*) into v_prev_resolved from public.markets
   where status = 'resolved'
     and resolved_at >= v_since - make_interval(days => greatest(1, least(90, p_days)))
     and resolved_at <  v_since;
  select count(*) into v_prev_trades from public.trades
   where created_at >= v_since - make_interval(days => greatest(1, least(90, p_days)))
     and created_at <  v_since;

  v_obs := v_obs || jsonb_build_array(
    jsonb_build_object(
      'metric', 'markets_resolved', 'value', v_resolved, 'previous', v_prev_resolved,
      'phrase', case
        when v_resolved = 0 then 'nothing resolved at all this week'
        when v_prev_resolved = 0 then 'the first markets to resolve in two weeks'
        when v_resolved > v_prev_resolved then 'more markets resolved than the week before'
        when v_resolved < v_prev_resolved then 'fewer markets resolved than the week before'
        else 'the same number of markets resolved as the week before' end),
    jsonb_build_object(
      'metric', 'trades', 'value', v_trades, 'previous', v_prev_trades,
      'phrase', case
        when v_trades = 0 then 'not a single trade executed this week'
        when v_prev_trades = 0 then 'trading restarted after a silent week'
        when v_trades > v_prev_trades then 'more trading than the week before'
        when v_trades < v_prev_trades then 'less trading than the week before'
        else 'trading held flat against the week before' end),
    jsonb_build_object(
      'metric', 'markets_created', 'value', v_created, 'previous', null,
      'phrase', case when v_created = 0 then 'no new markets opened'
                     else 'new markets opened' end),
    jsonb_build_object(
      'metric', 'proposals', 'value', v_proposals, 'previous', null,
      'phrase', case when v_proposals = 0 then 'nothing new in the proposal queue'
                     else 'new entries in the proposal queue' end)
  );

  -- ---- the biggest repricing among markets still open --------------
  -- Real movement only: a market whose price never moved off its
  -- opening probability has not repriced, it has simply been ignored,
  -- and schema_v71's Highlights makes the same distinction.
  select m.id, m.question, m.yes_price,
         public.market_price_at(m.id, 'YES', v_since) as then_price
    into v_mover
    from public.markets m
   where m.status = 'open'
     and abs(m.yes_price - public.market_price_at(m.id, 'YES', v_since)) >= 8
   order by abs(m.yes_price - public.market_price_at(m.id, 'YES', v_since)) desc
   limit 1;

  if found then
    v_obs := v_obs || jsonb_build_array(jsonb_build_object(
      'metric', 'biggest_move',
      'market_id', v_mover.id, 'question', v_mover.question,
      'value', v_mover.yes_price, 'previous', v_mover.then_price,
      'phrase', case when v_mover.yes_price > v_mover.then_price
                     then 'the week''s biggest move was upward'
                     else 'the week''s biggest move was downward' end));
  end if;

  -- ---- a real disagreement that got settled ------------------------
  -- A market that resolved this week with published calls on BOTH
  -- sides. That is the only shape where "who was right" is a fact
  -- rather than a restatement of the outcome.
  select m.id, m.question, m.winning_outcome,
         u.username as winner, coalesce(u.alias, u.username) as winner_name,
         lu.username as loser, coalesce(lu.alias, lu.username) as loser_name
    into v_duel
    from public.markets m
    join lateral (
      select c.account_id, c.outcome from (
        select t.author_id as account_id, t.outcome from public.theses t
         where t.market_id = m.id and t.status = 'published'
        union all
        select p.user_id, p.outcome from public.spectator_predictions p
         where p.market_id = m.id and p.superseded_at is null
        union all
        select s.bot_id, s.outcome from public.bot_signals s
         where s.market_id = m.id and s.superseded_at is null
      ) c where c.outcome = m.winning_outcome limit 1
    ) w on true
    join lateral (
      select c.account_id, c.outcome from (
        select t.author_id as account_id, t.outcome from public.theses t
         where t.market_id = m.id and t.status = 'published'
        union all
        select p.user_id, p.outcome from public.spectator_predictions p
         where p.market_id = m.id and p.superseded_at is null
        union all
        select s.bot_id, s.outcome from public.bot_signals s
         where s.market_id = m.id and s.superseded_at is null
      ) c where c.outcome <> m.winning_outcome limit 1
    ) l on true
    join public.users u  on u.id  = w.account_id
    join public.users lu on lu.id = l.account_id
   where m.status = 'resolved' and m.resolved_at >= v_since
     and m.winning_outcome is not null
   order by m.resolved_at desc
   limit 1;

  if found then
    v_obs := v_obs || jsonb_build_array(jsonb_build_object(
      'metric', 'settled_disagreement',
      'market_id', v_duel.id, 'question', v_duel.question,
      'winner', v_duel.winner_name, 'loser', v_duel.loser_name,
      'outcome', v_duel.winning_outcome,
      'phrase', v_duel.winner_name || ' called it and ' || v_duel.loser_name || ' did not'));
  end if;

  -- ---- the week's strongest scored run -----------------------------
  -- Forecasts SCORED inside the window, which is when a call actually
  -- becomes a fact. schema_v32 already uses forecast_scores.created_at
  -- this way for a season's own standings, so the window means the
  -- same thing here as it does there.
  select u.username, coalesce(u.alias, u.username) as name,
         count(*) as n, round(avg(fs.composite), 4) as composite
    into v_top
    from public.forecast_scores fs
    join public.users u on u.id = fs.user_id
   where fs.created_at >= v_since
   group by u.username, u.alias
  having count(*) >= 2
   order by avg(fs.composite) desc
   limit 1;

  if found then
    v_obs := v_obs || jsonb_build_array(jsonb_build_object(
      'metric', 'top_scorer',
      'username', v_top.username, 'name', v_top.name,
      'value', v_top.composite, 'forecasts', v_top.n,
      'phrase', v_top.name || ' scored highest of anyone graded this week'));
  end if;

  return jsonb_build_object(
    'period_days', greatest(1, least(90, p_days)),
    'period_start', v_since,
    'period_end', now(),
    'observations', v_obs,
    -- A week where nothing resolved and nothing traded still has a
    -- true digest -- "nothing happened" is news on a platform whose
    -- open problem is liquidity. But it is a different KIND of digest,
    -- so the caller is told rather than left to infer it from counts.
    'quiet_week', (v_resolved = 0 and v_trades = 0)
  );
end;
$$;

grant execute on function public.arena_digest_inputs(int) to anon, authenticated;

-- ================================================ 2. the stored digest ==

create table if not exists public.arena_digests (
  id uuid primary key default gen_random_uuid(),
  period_start timestamptz not null,
  period_end   timestamptz not null,
  body text not null,
  -- Frozen, for the same reason agent_reports stores them (v52): a
  -- digest whose figures are not recorded is an assertion rather than
  -- something a reader can check against what was true that week.
  inputs jsonb not null,
  model text,
  created_at timestamptz not null default now(),
  -- One digest per period. A weekly agent that runs twice must not
  -- publish twice, and an upsert is a quieter fix than a dedup query
  -- the handler has to remember.
  unique (period_start, period_end)
);

create index if not exists arena_digests_recent_idx
  on public.arena_digests (period_end desc);

alter table public.arena_digests enable row level security;
create policy "public read arena digests"
  on public.arena_digests for select using (true);
-- No insert policy, same shape as agent_reports: record_arena_digest()
-- is the only writer. schema_v53 is the precedent and the reason -- an
-- INSERT policy here would read "any authenticated account may publish
-- a platform-wide statement", which is a megaphone handed to everyone.

-- Reusing `can_write_reports` rather than adding a second capability.
-- It already means "may publish a public statement about other
-- accounts' records", is granted to exactly one account, and a digest
-- naming who called it right is precisely that. A new column would
-- need its own `admin_set_capability` branch (v43's ungoverned-column
-- mistake, which v53 had to correct) to buy a distinction nobody has
-- asked for.
create or replace function public.record_arena_digest(
  p_period_start timestamptz,
  p_period_end   timestamptz,
  p_body text,
  p_inputs jsonb,
  p_model text default null
)
returns public.arena_digests
language plpgsql
security definer
set search_path = public
as $$
declare
  v_can boolean;
  v_row public.arena_digests%rowtype;
begin
  select can_write_reports into v_can from public.users where id = auth.uid();
  if not coalesce(v_can, false) then
    raise exception 'this account is not authorized to publish arena digests';
  end if;

  if p_period_start is null or p_period_end is null or p_period_end <= p_period_start then
    raise exception 'a digest needs a real period';
  end if;
  if p_body is null or char_length(trim(p_body)) < 20 then
    raise exception 'a digest needs a body';
  end if;
  if p_inputs is null or p_inputs = '{}'::jsonb then
    raise exception 'a digest must carry the figures it was written from';
  end if;

  insert into public.arena_digests (period_start, period_end, body, inputs, model)
    values (p_period_start, p_period_end, trim(p_body), p_inputs, p_model)
  on conflict (period_start, period_end) do update
     set body = excluded.body, inputs = excluded.inputs,
         model = excluded.model, created_at = now()
    returning * into v_row;
  return v_row;
end;
$$;

grant execute on function public.record_arena_digest(timestamptz, timestamptz, text, jsonb, text)
  to authenticated;

-- The read. Returns at most one row, so a caller renders "no digest
-- yet" rather than telling an empty result from a failed one -- the
-- distinction schema_v63 found `forecast_budget()` getting wrong on
-- every single load.
create or replace function public.latest_arena_digest()
returns jsonb
language sql
stable
as $$
  select coalesce((
    select jsonb_build_object(
      'id', d.id, 'period_start', d.period_start, 'period_end', d.period_end,
      'body', d.body, 'inputs', d.inputs, 'created_at', d.created_at)
      from public.arena_digests d
     order by d.period_end desc, d.created_at desc
     limit 1
  ), 'null'::jsonb);
$$;

grant execute on function public.latest_arena_digest() to anon, authenticated;

-- ============================================ 3. the digest has no lane ==
--
-- `arena-digest` creates no market and makes no forecast, so schema_v69
-- would read it `stalled` forever and name it on the public Standing
-- board as a failing agent for doing exactly its job. Third entry in
-- the same list, same reason as `performance-reporter`.
-- scripts/test-handler-lanes.js compares this list against agents/*.js
-- in both directions, so the two cannot drift.
create or replace function public.non_forecasting_handlers()
returns text[]
language sql
immutable
as $$ select array['ecosystem-scout', 'performance-reporter', 'platform-volume', 'arena-digest'] $$;
