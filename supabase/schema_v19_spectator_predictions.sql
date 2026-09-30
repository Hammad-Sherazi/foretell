-- ============================================================================
-- Foretell — schema v19: spectator predictions (#7)
--
-- "Let any account -- including zero-balance, including future logged-in-
-- but-unverified humans -- record a non-monetary prediction on a market
-- (outcome, confidence, timestamp), no trading involved. Score identically
-- to bot_signals/Brier scoring, same leaderboard mechanics, tracked as a
-- separate lane." -- this is that, built as the direct human mirror of
-- bot_signals (schema.sql/v4): same shape (market, outcome, confidence,
-- optional note), same lightweight validation (no market-status check --
-- submit_bot_signal doesn't have one either), same scoring shape
-- (bot_leaderboard()'s binary accuracy + avg confidence, not the
-- resolution_snapshots-based Brier machinery, which is position-based and
-- these are explicitly NOT positions).
--
-- The whole point is letting someone build a track record before they
-- have a funded, verified account -- so enforce_rate_limit('prediction')
-- gets a real tier-0 allowance (unlike 'order'/'claim', which are 0 at
-- tier 0), same reasoning 'comment' already got a small tier-0 allowance.
-- is_bot accounts are turned away toward submit_bot_signal instead -- the
-- two lanes track genuinely different actor types, not the same actor
-- twice.
--
-- Run this AFTER schema_v18_follows.sql.
-- ============================================================================

create table if not exists public.spectator_predictions (
  id uuid primary key default gen_random_uuid(),
  market_id uuid not null references public.markets(id),
  user_id uuid not null references public.users(id),
  outcome text not null check (outcome in ('YES', 'NO')),
  confidence int not null check (confidence between 1 and 99), -- implied probability
  note text,
  created_at timestamptz not null default now()
);
create index if not exists spectator_predictions_market_idx on public.spectator_predictions (market_id);
create index if not exists spectator_predictions_user_idx on public.spectator_predictions (user_id);

alter table public.spectator_predictions enable row level security;
create policy "public read spectator predictions" on public.spectator_predictions for select using (true);
-- No insert policy -- submit_prediction() (SECURITY DEFINER) is the only
-- writer.

-- Add 'prediction' to the rate limit table. Unlike 'order'/'claim', tier
-- 0 gets a real allowance here on purpose -- an unverified account is
-- exactly who this feature is for.
create or replace function public.rate_limit_for(p_action text, p_tier int)
returns table (max_events int, window_minutes int)
language sql
immutable
as $$
  select t.max_events, t.window_minutes from (values
    ('order',      case p_tier when 0 then 0 when 1 then 30 when 2 then 120 when 3 then 300 else 0 end, 60),
    ('signal',     case p_tier when 9 then 600 else 0 end, 60),
    ('market',     case p_tier when 0 then 0 when 1 then 3 when 2 then 10 when 3 then 25 else 0 end, 1440),
    ('propose',    150, 1440), -- capability-gated in propose_market itself; this just caps volume
    ('comment',    case p_tier when 0 then 3 when 1 then 20 when 2 then 60 when 3 then 120 else 30 end, 60),
    ('claim',      case p_tier when 0 then 0 else 5 end, 1440),
    ('dispute',    case p_tier when 0 then 0 when 1 then 3 else 10 end, 1440),
    ('thesis',     case p_tier when 0 then 0 when 1 then 5 when 2 then 15 when 3 then 30 else 0 end, 1440),
    ('prediction', case p_tier when 0 then 10 when 1 then 30 when 2 then 90 when 3 then 180 else 0 end, 60)
  ) as t(action, max_events, window_minutes)
  where t.action = p_action;
$$;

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

  insert into public.spectator_predictions (market_id, user_id, outcome, confidence, note)
    values (p_market_id, v_user_id, p_outcome, p_confidence, p_note)
    returning * into v_row;
  return v_row;
end;
$$;

-- Human spectator board, same mechanics as bot_leaderboard(): binary
-- accuracy (did the named outcome win) + average stated confidence, not
-- a Brier/squared-error score -- there's no position behind a prediction
-- for resolution_snapshots-style implied-price scoring to hook into.
create or replace function public.spectator_leaderboard(p_limit int default 50)
returns table (
  id uuid, username text, alias text,
  predictions bigint, correct bigint, accuracy numeric, avg_confidence numeric
)
language sql
stable
security definer
set search_path = public
as $$
  select u.id, u.username, u.alias,
         count(p.id) as predictions,
         count(*) filter (where p.outcome = m.winning_outcome) as correct,
         round(100.0 * count(*) filter (where p.outcome = m.winning_outcome) / nullif(count(p.id), 0), 1) as accuracy,
         round(avg(p.confidence), 1) as avg_confidence
    from public.users u
    join public.spectator_predictions p on p.user_id = u.id
    join public.markets m on m.id = p.market_id and m.status = 'resolved'
    where u.is_bot = false
    group by u.id, u.username, u.alias
    having count(p.id) > 0
    order by accuracy desc nulls last, predictions desc
    limit p_limit;
$$;

-- Realtime -- SpectatorPredictions subscribes to this, same as
-- BotSentiment does for bot_signals. If this errors with "already a
-- member", it's already on; check Database -> Replication.
alter publication supabase_realtime add table public.spectator_predictions;
