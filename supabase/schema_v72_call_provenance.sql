-- schema_v72_call_provenance.sql
--
-- A probability on its own says almost nothing. "70% on NO" is a
-- platitude when the crowd already had NO at 68, and a real call when
-- the crowd had it at 22. Everything here exists so a resolved market
-- can show the second case as the second case.
--
-- Three pieces, one idea:
--   1. Stamp the consensus at the moment a call is made, server-side.
--   2. Read a resolved market back as a set of calls against that
--      consensus, with what happened.
--   3. Widen the followed-accounts feed to carry the kinds of content
--      that are worth reading -- including a revision, which is an
--      account visibly changing its mind.
--
-- DISPLAY ONLY, same guarantee as schema_v71. Nothing here feeds
-- skill_score, Brier calibration, the composite Standing score or
-- fair_line(). `consensus_at_prediction`/`consensus_at_signal` are
-- recorded for READING; the scoring path's own consensus figure is
-- `forecast_scores.consensus_at_forecast`, reconstructed from trades by
-- score_market_trades() (v30), and is untouched by this file. A test
-- asserts both new reads name no scoring function.

-- ============================================================ 1. stamp ==
--
-- THE AXIS RULE, which is what stops this repeating the threshold-
-- polarity bug in a new place.
--
-- Every number here describes the STATED OUTCOME and only that:
--   * `confidence` is already the caller's probability FOR the outcome
--     it names (v19/v2).
--   * `theses.price_at_submission` (v22) is the price of the ARGUED
--     outcome, not of YES.
--   * so these two columns store the price of the PREDICTED outcome.
-- Two numbers on the same side subtract cleanly. Storing one of them as
-- a YES price would read a NO call's 70 against a YES consensus of 30
-- and report a 40-point edge on a market nobody disagreed about --
-- exactly what agents/lib/reentry.js had to normalise away.
--
-- Stamped SERVER-SIDE from the trades timeline, never supplied by the
-- caller, for schema_v34's integrity reason: a caller who can name its
-- own consensus can manufacture an arbitrary edge. Display-only here,
-- so the stakes are lower -- but a fabricated number on a public page is
-- still a lie, and the correct value costs one function call.

alter table public.spectator_predictions
  add column if not exists consensus_at_prediction numeric;

alter table public.bot_signals
  add column if not exists consensus_at_signal numeric;

-- Both lanes, not just the one the brief names.
--
-- The brief asks for this on theses and spectator predictions. Bot
-- signals get it too, because `submit_bot_signal` is the identical
-- function one screen below `submit_prediction`, `bot_signals` is where
-- nearly every call on this platform actually lives, and a resolved
-- market rendering "who called it" from predictions alone would be
-- empty on almost every market -- a display built to look broken.

create or replace function public.submit_prediction(
  p_market_id uuid, p_outcome text, p_confidence int, p_note text default null
)
returns public.spectator_predictions
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user_id uuid := auth.uid();
  v_is_bot boolean;
  v_row public.spectator_predictions%rowtype;
begin
  if v_user_id is null then raise exception 'not authenticated'; end if;
  select is_bot into v_is_bot from public.users where id = v_user_id;
  if coalesce(v_is_bot, false) then raise exception 'bot accounts use submit_bot_signal instead'; end if;
  perform public.enforce_rate_limit('prediction');

  if p_outcome not in ('YES', 'NO') then raise exception 'outcome must be YES or NO'; end if;
  if p_confidence < 1 or p_confidence > 99 then raise exception 'confidence must be between 1 and 99'; end if;

  -- A revision, not a second vote. The old call stays on the record.
  update public.spectator_predictions
     set superseded_at = now()
   where market_id = p_market_id and user_id = v_user_id and superseded_at is null;

  insert into public.spectator_predictions
      (market_id, user_id, outcome, confidence, note, consensus_at_prediction)
    values (p_market_id, v_user_id, p_outcome, p_confidence, p_note,
            public.market_price_at(p_market_id, p_outcome, now()))
    returning * into v_row;
  return v_row;
end;
$$;

create or replace function public.submit_bot_signal(
  p_market_id uuid, p_outcome text, p_confidence int, p_note text default null
)
returns public.bot_signals
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user_id uuid := auth.uid();
  v_is_bot boolean;
  v_signal public.bot_signals%rowtype;
begin
  if v_user_id is null then raise exception 'not authenticated'; end if;
  select is_bot into v_is_bot from public.users where id = v_user_id;
  if not coalesce(v_is_bot, false) then raise exception 'only declared bot accounts can submit signals'; end if;
  perform public.enforce_rate_limit('signal');

  if p_outcome not in ('YES', 'NO') then raise exception 'outcome must be YES or NO'; end if;
  if p_confidence < 1 or p_confidence > 99 then raise exception 'confidence must be between 1 and 99'; end if;

  update public.bot_signals
     set superseded_at = now()
   where market_id = p_market_id and bot_id = v_user_id and superseded_at is null;

  insert into public.bot_signals
      (market_id, bot_id, outcome, confidence, note, consensus_at_signal)
    values (p_market_id, v_user_id, p_outcome, p_confidence, p_note,
            public.market_price_at(p_market_id, p_outcome, now()))
    returning * into v_signal;
  return v_signal;
end;
$$;

-- Backfill, and it is EXACT rather than approximate. market_price_at()
-- replays `trades`, which are immutable and carry their own timestamps,
-- so asking it what the price was at a past instant gives the same
-- answer today as it would have then. This is the same argument
-- schema_v30's forecast-score backfill makes for itself.
--
-- A FUNCTION rather than two inline UPDATEs, for a reason the test
-- found rather than one I planned: a migration's inline backfill runs
-- once, at apply time, before any test fixture exists, so nothing can
-- ever exercise it. Re-transcribing the statement into the test would
-- be two copies of one rule drifting apart -- this codebase's most
-- repeated bug. One implementation, called by the migration below and
-- by the test, and neither can be right while the other is wrong.
--
-- Ungated and deterministic, same pattern as snapshot_accounts() (v16)
-- and recompute_badges() (v22): it touches no money and re-running it
-- is a no-op, because only rows with no stamp are considered. A real
-- stamp is never overwritten.

create or replace function public.backfill_call_consensus()
returns table (predictions_stamped int, signals_stamped int)
language plpgsql
as $$
declare
  v_p int;
  v_s int;
begin
  update public.spectator_predictions p
     set consensus_at_prediction = public.market_price_at(p.market_id, p.outcome, p.created_at)
   where p.consensus_at_prediction is null;
  get diagnostics v_p = row_count;

  update public.bot_signals s
     set consensus_at_signal = public.market_price_at(s.market_id, s.outcome, s.created_at)
   where s.consensus_at_signal is null;
  get diagnostics v_s = row_count;

  predictions_stamped := v_p;
  signals_stamped := v_s;
  return next;
end;
$$;

-- It writes, so anon must not be able to call it -- schema_v58's rule is
-- that an anon-executable function either gates or does not mutate, and
-- this one is ungated by design (a cron/migration helper, same tier as
-- snapshot_accounts()). v40 revoked the equivalents rather than gating
-- them; same treatment.
revoke all on function public.backfill_call_consensus() from public, anon, authenticated;

select * from public.backfill_call_consensus();

-- ====================================================== 2. the read ====
--
-- resolved_market_calls(): background -> the call against the consensus
-- it was made against -> the stated rationale -> what actually happened.
--
-- One jsonb blob so the page renders in one round trip, same pattern as
-- theses_for_market() (v17) and challenges_for_market() (v20).
--
-- `edge` is the only derived number and it is deliberately simple:
-- stated confidence minus the consensus, both on the stated outcome's
-- axis. Positive means the account was further from the crowd in the
-- direction it argued. It is NOT a score -- it says nothing about
-- whether the call was right, which `landed` says separately and which
-- is the whole point of showing both.
--
-- Theses carry no numeric confidence (v17: a thesis is a directional
-- call), so their `confidence` is null and only `consensus` is shown.
-- Inventing a stand-in probability is exactly what schema_v30 refused
-- to do when it kept theses out of Standing.
--
-- Only PUBLISHED theses, and only LIVE calls (v64's superseded_at) --
-- the revision is the account's position, and the superseded row is
-- history that belongs in the feed, not in "who called this".

create or replace function public.resolved_market_calls(p_market_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_market public.markets%rowtype;
  v_result jsonb;
begin
  select * into v_market from public.markets where id = p_market_id;
  if not found then raise exception 'market not found'; end if;

  with calls as (
    select 'thesis'::text as kind, t.id, t.author_id as account_id,
           u.username, u.alias, t.outcome,
           null::int as confidence,
           t.price_at_submission::numeric as consensus,
           t.title as headline, t.body as rationale, t.created_at
      from public.theses t
      join public.users u on u.id = t.author_id
     where t.market_id = p_market_id and t.status = 'published'

    union all

    select 'prediction', p.id, p.user_id, u.username, u.alias, p.outcome,
           p.confidence, p.consensus_at_prediction,
           null::text, p.note, p.created_at
      from public.spectator_predictions p
      join public.users u on u.id = p.user_id
     where p.market_id = p_market_id and p.superseded_at is null

    union all

    select 'signal', s.id, s.bot_id, u.username, u.alias, s.outcome,
           s.confidence, s.consensus_at_signal,
           null::text, s.note, s.created_at
      from public.bot_signals s
      join public.users u on u.id = s.bot_id
     where s.market_id = p_market_id and s.superseded_at is null
  )
  select jsonb_build_object(
    'market', jsonb_build_object(
      'id', v_market.id,
      'question', v_market.question,
      'description', v_market.description,
      'category', v_market.category,
      'status', v_market.status,
      'winning_outcome', v_market.winning_outcome,
      'resolved_at', v_market.resolved_at,
      'final_yes_price', v_market.yes_price
    ),
    'calls', coalesce((
      select jsonb_agg(jsonb_build_object(
        'kind', c.kind, 'id', c.id,
        'account_id', c.account_id, 'username', c.username, 'alias', c.alias,
        'outcome', c.outcome,
        'confidence', c.confidence,
        'consensus', c.consensus,
        'edge', case when c.confidence is null or c.consensus is null
                     then null else c.confidence - c.consensus end,
        'headline', c.headline,
        'rationale', c.rationale,
        'created_at', c.created_at,
        -- null while the market is unresolved, which is a different
        -- statement from "wrong" and has to render differently.
        'landed', case when v_market.winning_outcome is null then null
                       else c.outcome = v_market.winning_outcome end
      ) order by c.created_at)
      from calls c
    ), '[]'::jsonb)
  ) into v_result;

  return v_result;
end;
$$;

grant execute on function public.resolved_market_calls(uuid) to anon, authenticated;

-- ================================================ 3. the followed feed ==
--
-- v21 built this as published theses + bot_signals from accounts you
-- follow, and said so: "'signal' here means bot_signals specifically ...
-- not spectator_predictions, which the brief names separately."
--
-- That was right for what v21 was asked to build and is wrong for this
-- one, which asks for revisions. A revision is an account visibly
-- changing its mind, the highest-signal thing a followed account
-- produces -- and the only revision mechanism this schema has is v64's
-- superseded_at on predictions and signals. Carrying revisions without
-- carrying predictions is not possible, so the scope moves deliberately
-- rather than by accident.
--
-- Challenges join for the same reason: one account formally contesting
-- another's call is exactly the content this feed was thin on.
--
-- `prior_confidence`/`prior_outcome` come from the most recent SUPERSEDED
-- row for the same (market, account). Present means "this replaced an
-- earlier call", and the feed can say what moved. A first call has both
-- null, which is not the same as no change and renders differently.
--
-- Still returns jsonb, so this is a plain create or replace: no DROP, no
-- repeat of the fail-open grant loss schema_v58 had to clean up.

create or replace function public.personalized_feed(p_limit int default 50)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_user_id uuid := auth.uid();
  v_result jsonb;
begin
  if v_user_id is null then raise exception 'not authenticated'; end if;

  with items as (
    select 'thesis' as type, t.id, t.market_id, m.question as market_question,
           t.author_id, u.username, u.alias, t.outcome, t.title as headline,
           null::int as confidence, null::numeric as consensus,
           null::int as prior_confidence, null::text as prior_outcome,
           null::text as counterparty, t.created_at
      from public.theses t
      join public.follows f on f.followed_id = t.author_id and f.follower_id = v_user_id
      join public.users u on u.id = t.author_id
      left join public.markets m on m.id = t.market_id
      where t.status = 'published'

    union all

    select 'signal', s.id, s.market_id, m.question,
           s.bot_id, u.username, u.alias, s.outcome, s.note,
           s.confidence, s.consensus_at_signal,
           prev.confidence, prev.outcome,
           null::text, s.created_at
      from public.bot_signals s
      join public.follows f on f.followed_id = s.bot_id and f.follower_id = v_user_id
      join public.users u on u.id = s.bot_id
      join public.markets m on m.id = s.market_id
      left join lateral (
        select p.confidence, p.outcome
          from public.bot_signals p
         where p.market_id = s.market_id and p.bot_id = s.bot_id
           and p.superseded_at is not null
         order by p.created_at desc, p.id desc
         limit 1
      ) prev on true
      where s.superseded_at is null

    union all

    select 'prediction', sp.id, sp.market_id, m.question,
           sp.user_id, u.username, u.alias, sp.outcome, sp.note,
           sp.confidence, sp.consensus_at_prediction,
           prev.confidence, prev.outcome,
           null::text, sp.created_at
      from public.spectator_predictions sp
      join public.follows f on f.followed_id = sp.user_id and f.follower_id = v_user_id
      join public.users u on u.id = sp.user_id
      join public.markets m on m.id = sp.market_id
      left join lateral (
        select p.confidence, p.outcome
          from public.spectator_predictions p
         where p.market_id = sp.market_id and p.user_id = sp.user_id
           and p.superseded_at is not null
         order by p.created_at desc, p.id desc
         limit 1
      ) prev on true
      where sp.superseded_at is null

    union all

    select 'challenge', ch.id, ch.market_id, m.question,
           ch.challenger_id, u.username, u.alias, ch.challenger_outcome,
           null::text, null::int, null::numeric, null::int, null::text,
           coalesce(cu.alias, cu.username), ch.created_at
      from public.challenges ch
      join public.follows f on f.followed_id = ch.challenger_id and f.follower_id = v_user_id
      join public.users u on u.id = ch.challenger_id
      join public.users cu on cu.id = ch.challenged_id
      join public.markets m on m.id = ch.market_id
  )
  select jsonb_build_object(
    'items', coalesce((
      select jsonb_agg(jsonb_build_object(
        'type', type, 'id', id, 'market_id', market_id, 'market_question', market_question,
        'author_id', author_id, 'username', username, 'alias', alias,
        'outcome', outcome, 'headline', headline, 'confidence', confidence,
        'consensus', consensus,
        'prior_confidence', prior_confidence, 'prior_outcome', prior_outcome,
        'counterparty', counterparty,
        'created_at', created_at
      ))
      from (select * from items order by created_at desc limit p_limit) ranked
    ), '[]'::jsonb),
    'watched_markets', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', m.id, 'question', m.question, 'status', m.status,
        'yes_price', m.yes_price, 'no_price', m.no_price, 'watched_at', w.created_at
      ) order by w.created_at desc)
      from public.market_watches w
      join public.markets m on m.id = w.market_id
      where w.user_id = v_user_id
    ), '[]'::jsonb)
  ) into v_result;

  return v_result;
end;
$$;

-- ============================================ 4. the scout's schedule ===
--
-- "Dormant by design has to read differently from broken." The ecosystem
-- panel already says the scout runs weekly and when the last finding
-- landed; what it could not say is when the NEXT run is due, because
-- the cadence lives in agent_registry.config and that table is
-- service-role only.
--
-- Same safety argument as agent_stall_days() (v68) and agent_lane()
-- (v69): this reads agent_registry, which holds every agent's
-- credential_password and live API keys, and returns ONLY integers,
-- booleans and timestamps that the function itself computes. No text
-- from the row reaches the caller, so there is no shape in which a key
-- escapes. The test seeds a fake API key first, so "nothing leaked"
-- means something.

create or replace function public.scout_schedule()
returns table (
  enabled      boolean,
  day_of_week  int,
  hour_utc     int,
  last_run_at  timestamptz,
  next_run_at  timestamptz
)
language sql
stable
security definer
set search_path = public
as $$
  with r as (
    select a.enabled,
           greatest(0, least(6, coalesce((a.config->>'day_of_week')::int, 1))) as dow,
           greatest(0, least(23, coalesce((a.config->>'hour')::int, 9)))       as hr,
           a.last_run_at
      from public.agent_registry a
     where a.handler = 'ecosystem-scout'
     order by a.enabled desc, a.last_run_at desc nulls last
     limit 1
  )
  select r.enabled, r.dow, r.hr, r.last_run_at,
         -- The next occurrence of (day_of_week, hour) at or after now.
         -- date_trunc to the week starts on Monday in Postgres, so the
         -- Sunday-indexed dow the scout config uses is converted rather
         -- than assumed.
         (date_trunc('week', now() at time zone 'utc')
           + make_interval(days => (r.dow + 6) % 7, hours => r.hr)
           + case when date_trunc('week', now() at time zone 'utc')
                       + make_interval(days => (r.dow + 6) % 7, hours => r.hr)
                       > (now() at time zone 'utc')
                  then interval '0 days' else interval '7 days' end
         ) at time zone 'utc'
    from r;
$$;

grant execute on function public.scout_schedule() to anon, authenticated;
