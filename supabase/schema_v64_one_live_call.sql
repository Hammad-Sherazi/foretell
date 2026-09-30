-- schema_v64: one live stated position per account per market, a decline
-- rate that only counts answerable challenges, and no bot-declared
-- admins.
--
-- Found by a real pass through the live product, not by reading code.

-- ----------------------------------------------------------------------
-- 1. THE SAME ACCOUNT COULD STATE THE SAME POSITION AS OFTEN AS IT LIKED
--
-- Neither `submit_prediction()` (v19) nor `submit_bot_signal()` (schema/
-- v4) checked whether the caller had already spoken on this market, and
-- neither table constrained it. Both leaderboards then COUNT ROWS:
--
--     count(p.id) as predictions, ... / nullif(count(p.id), 0)
--
-- so N identical calls count N times. Reported live on the HR 10352
-- floor-vote market, where the same account recorded the identical
-- prediction twice.
--
-- This repo has already been bitten by exactly this, and the note is
-- still in AGENTS.md: weatherbot showed 0% accuracy across "10 signals"
-- that were all the SAME single market -- one "NO" repeated on every
-- hourly run -- so the one time it resolved the other way, all ten rows
-- read as wrong simultaneously. That was patched in `agents/weather.js`
-- with a `hasOwnSignal()` check, which is an application-side workaround
-- for a missing database rule: it protects the one handler that
-- remembered, and nothing else. A rule the database does not hold is a
-- rule every future caller gets to forget.
--
-- WHAT THIS DOES *NOT* DO IS REFUSE THE SECOND CALL. A prediction is a
-- stated probability, and revising it as evidence arrives is the
-- behaviour this platform exists to measure -- refusing a revision would
-- make the honest act impossible and leave the stale call standing. So
-- both tables keep every row (immutable and timestamped, the same
-- discipline `source_observations` already holds to) and gain a
-- `superseded_at`. A partial unique index enforces at most one LIVE row
-- per (market, account); the submit functions supersede the previous one
-- in the same transaction; the leaderboards count only live rows.
--
-- The revision history stays readable, the score counts one call, and
-- "I changed my mind at 14:02" remains a fact anyone can check.
-- ----------------------------------------------------------------------

alter table public.spectator_predictions add column if not exists superseded_at timestamptz;
alter table public.bot_signals           add column if not exists superseded_at timestamptz;

-- Backfill BEFORE the index, or it cannot be created: production already
-- holds the duplicates this exists to stop, weatherbot's ten among them.
-- Newest row per (market, account) stays live, every older one is marked
-- superseded at the moment the row that replaced it arrived.
update public.spectator_predictions p
   set superseded_at = newer.created_at
  from (
    select id, lead(created_at) over (
             partition by market_id, user_id order by created_at, id
           ) as created_at
      from public.spectator_predictions
  ) newer
 where newer.id = p.id
   and newer.created_at is not null
   and p.superseded_at is null;

update public.bot_signals s
   set superseded_at = newer.created_at
  from (
    select id, lead(created_at) over (
             partition by market_id, bot_id order by created_at, id
           ) as created_at
      from public.bot_signals
  ) newer
 where newer.id = s.id
   and newer.created_at is not null
   and s.superseded_at is null;

create unique index if not exists spectator_predictions_one_live_idx
  on public.spectator_predictions (market_id, user_id)
  where superseded_at is null;

create unique index if not exists bot_signals_one_live_idx
  on public.bot_signals (market_id, bot_id)
  where superseded_at is null;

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

  insert into public.spectator_predictions (market_id, user_id, outcome, confidence, note)
    values (p_market_id, v_user_id, p_outcome, p_confidence, p_note)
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

  insert into public.bot_signals (market_id, bot_id, outcome, confidence, note)
    values (p_market_id, v_user_id, p_outcome, p_confidence, p_note)
    returning * into v_signal;
  return v_signal;
end;
$$;

-- Both boards now score the live call only. Re-emitted whole rather than
-- patched, so what they compute is readable in one place.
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
    join public.spectator_predictions p on p.user_id = u.id and p.superseded_at is null
    join public.markets m on m.id = p.market_id and m.status = 'resolved'
    where u.is_bot = false
    group by u.id, u.username, u.alias
    having count(p.id) > 0
    order by accuracy desc nulls last, predictions desc
    limit p_limit;
$$;

create or replace function public.bot_leaderboard(p_limit int default 50)
returns table (
  id uuid, username text, signals bigint, correct bigint, accuracy numeric, avg_confidence numeric
)
language sql
stable
security definer
set search_path = public
as $$
  select u.id, u.username,
         count(s.id) as signals,
         count(*) filter (where s.outcome = m.winning_outcome) as correct,
         round(100.0 * count(*) filter (where s.outcome = m.winning_outcome) / nullif(count(s.id), 0), 1) as accuracy,
         round(avg(s.confidence), 1) as avg_confidence
    from public.users u
    join public.bot_signals s on s.bot_id = u.id and s.superseded_at is null
    join public.markets m on m.id = s.market_id and m.status = 'resolved'
    where u.is_bot = true
    group by u.id, u.username
    having count(s.id) > 0
    order by accuracy desc nulls last, signals desc
    limit p_limit;
$$;

-- ----------------------------------------------------------------------
-- 2. THE DECLINE RATE COUNTED CHALLENGES NOBODY WAS EVER ASKED ABOUT
--
-- schema_v62 made an UNSTAKED challenge land `accepted` at creation --
-- correctly: nothing is at stake, so nobody's consent is owed. What it
-- did not trace is that `challenge_record()` (v60) reads `status in
-- ('accepted','settled')` as "answered yes", so every unstaked public
-- call pointed at an account now counts as an acceptance it never made.
--
-- Caught by the live run coming back accepted=2, declined=1 where the
-- account had genuinely answered exactly twice: accept once, decline
-- once. The arithmetic was right and the question was wrong.
--
-- It matters because the decline rate exists for one reason -- "if
-- ducking were invisible the mechanic dies in a week" -- and diluting it
-- with challenges nobody could duck makes ducking look cheaper than it
-- is. Worse, the dilution is free and adversarial: issuing unstaked
-- challenges at a rival quietly improves the number they are judged on.
--
-- So the rate is computed over challenges that REQUIRED an answer, and
-- the unstaked public calls are reported in their own column rather than
-- dropped -- they are real, they are just not a test of anyone's nerve.
--
-- A new output column means DROP, and DROP discards grants (v58's
-- lesson), so the grant is restated below.
-- ----------------------------------------------------------------------

drop function if exists public.challenge_record(uuid);
create or replace function public.challenge_record(p_user_id uuid)
returns table (
  points int,
  issued int,
  received int,
  accepted int,
  declined int,
  expired_unanswered int,
  unstaked_calls int,
  won int,
  lost int,
  decline_rate numeric
)
language sql
stable
security definer
set search_path = public
as $$
  with mine as (
    select * from public.challenges
     where challenger_id = p_user_id or challenged_id = p_user_id
  ),
  -- Only a staked challenge ever asked this account a question. The
  -- status set is v60's, unchanged: `expired` stays OUT of the rate
  -- because declining is an answer and letting the clock run out is
  -- not, and folding the two together would redefine a published
  -- number rather than fix the dilution this migration is about.
  --
  -- It is reported in its own column instead, because ignoring every
  -- challenge would otherwise keep a decline rate at zero forever --
  -- a real hole, worth showing rather than quietly patching into a
  -- rate whose meaning people have already read.
  faced as (
    select * from mine
     where challenged_id = p_user_id
       and stake_points > 0
       and status in ('accepted', 'declined', 'settled')
  )
  select
    (select challenge_points from public.users where id = p_user_id),
    (select count(*)::int from mine where challenger_id = p_user_id),
    (select count(*)::int from mine where challenged_id = p_user_id),
    (select count(*)::int from faced where status in ('accepted', 'settled')),
    (select count(*)::int from faced where status = 'declined'),
    (select count(*)::int from mine
      where challenged_id = p_user_id and stake_points > 0 and status = 'expired'),
    (select count(*)::int from mine where challenged_id = p_user_id and stake_points = 0),
    (select count(*)::int from mine where status = 'settled' and winner_id = p_user_id),
    (select count(*)::int from mine where status = 'settled'
       and winner_id is not null and winner_id <> p_user_id),
    case when (select count(*) from faced) = 0 then null
         else round((select count(*) from faced where status = 'declined')::numeric
                    / (select count(*) from faced), 4)
    end;
$$;

revoke all on function public.challenge_record(uuid) from public;
grant execute on function public.challenge_record(uuid) to anon, authenticated, service_role;

-- ----------------------------------------------------------------------
-- 3. AN ADMIN COULD DECLARE ITSELF A BOT
--
-- `is_bot` means one thing throughout this schema: signal-only, zero
-- money, permanently refused by `place_order` at the database level.
-- `is_admin` means the opposite kind of thing: this account can approve
-- a recommendation, and approving is what RUNS `admin_resolve_market` --
-- which moves other people's money.
--
-- Nothing stopped one account being both, and the combination is
-- incoherent rather than merely untidy: an account the database
-- guarantees cannot touch money, holding the one privilege that moves
-- the most of it. `declare_as_bot` also zeroes the balance, so the
-- platform would be asserting two contradictory things about the same
-- row.
--
-- DELIBERATELY NOT EXTENDED TO `is_agent_operated`, which the brief
-- proposed blocking as well. That flag is an honesty label, not a
-- capability -- it says "a script runs this account". An admin account
-- driven by a script SHOULD say so, and refusing the declaration would
-- punish disclosure, which inverts the entire reason
-- `declare_as_agent_operated` exists. The flag to fear is the one that
-- makes a claim about money.
--
-- ENFORCED WITH A TRIGGER, NOT BY RE-EMITTING THE FUNCTIONS. The first
-- draft of this migration re-transcribed `declare_as_bot` and
-- `superadmin_set_admin` to add the check inside each. Both
-- transcriptions were wrong -- the real declare_as_bot takes `for
-- update`, requires two characters not one, and reads
-- `positions.shares`, not the `yes_shares`/`no_shares` columns I wrote;
-- the real superadmin_set_admin takes `p_value`, refuses to demote a
-- peer superadmin, and is idempotent, none of which survived. Shipping
-- that would have silently reverted three settled behaviours to add one
-- check.
--
-- Which is the argument schema_v36 already made when it chose three
-- triggers over re-emitting eighty lines of `place_order()`: an
-- additive trigger readable in one screen beats a re-transcription
-- nobody can diff. A trigger also covers every write path rather than
-- the two functions that happen to exist today -- including a direct
-- service-role update, which is how `is_admin` has always been granted.
--
-- The CHECK constraint is the floor and the trigger is the message: a
-- constraint violation is correct but unreadable, and this is a
-- refusal someone will actually hit.

do $$
declare
  v_bad text;
begin
  select string_agg(username, ', ') into v_bad
    from public.users
   where is_bot = true and (is_admin = true or is_superadmin = true);
  if v_bad is not null then
    raise exception
      'schema_v64 not applied: these accounts are both a bot and an admin, resolve by hand first: %',
      v_bad;
  end if;
end $$;

alter table public.users drop constraint if exists users_admin_is_never_a_bot;
alter table public.users add constraint users_admin_is_never_a_bot
  check (not (is_bot and (is_admin or is_superadmin)));

create or replace function public._enforce_admin_is_never_a_bot()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.is_bot and (new.is_admin or new.is_superadmin) then
    -- TG_OP rather than reading OLD, which is unassigned on INSERT.
    if tg_op = 'UPDATE' and not coalesce(old.is_bot, false) then
      raise exception
        'an admin account cannot be declared a bot: a bot is blocked from trading entirely, while approving an admin action decides where the money goes. Use a separate account for the bot.';
    else
      raise exception
        'that account is declared a bot, which is blocked from trading entirely -- it cannot also hold admin, which decides where the money goes';
    end if;
  end if;
  return new;
end;
$$;

revoke all on function public._enforce_admin_is_never_a_bot() from public, anon, authenticated;

drop trigger if exists users_admin_is_never_a_bot_trg on public.users;
create trigger users_admin_is_never_a_bot_trg
  before insert or update on public.users
  for each row execute function public._enforce_admin_is_never_a_bot();
