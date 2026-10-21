-- Foretell -- schema v86: announced is not in effect, and a programme is an interval
--
-- Three corrections and one new capability, all found by reading the FIRST
-- REAL traffic-management event this feed has ever handed us -- the BOS
-- ground delay programme captured on 2026-10-21 -- rather than by reading
-- the code that was written for it.
--
-- ---------------------------------------------------------------------------
-- 1. THE BUG: A FILED PROGRAMME IS NOT A DELAY
--
-- The observer's first live run recorded BOS with `ground_delay = true`
-- and `worst_delay_minutes = 279` at roughly 12:00Z. The programme it had
-- read was due to start at 17:00Z:
--
--   createdAt       2026-10-21T11:35:55Z
--   startTime       2026-10-21T17:00:00Z     <- five and a half hours later
--   endTime         2026-10-22T03:59:00Z
--
-- The feed carries programmes that have been FILED and have not started.
-- So presence means "this programme exists", not "this is happening now",
-- and a market asking "will BOS have a ground delay between 12:00 and
-- 14:00" would have resolved YES on an airport running normally.
--
-- This is the NOTAM lane split one level deeper. There, the presence of a
-- standing curfew was read as a closure. Here, the presence of a filed
-- programme is read as a delay. Both are the same mistake: treating
-- presence in a feed as the fact the market is about.
--
-- Fixed in agents/lib/faa.js (isInEffect), and the announced ones are
-- counted here rather than discarded -- a filed GDP is genuine
-- information about the hours ahead, it is simply not disruption yet.
--
-- ---------------------------------------------------------------------------
-- 2. THE IDENTITY: `id` IS A SURROGATE, NOT A HANDLE
--
-- Measured, not assumed. The SAME programme came back from the two hosts
-- in the same minute as:
--
--   nasstatus       id f308c058-8524-4a34-aef5-4fb5c9e83bd3
--   nasstatus-alpha id d7ba7245-4eae-46d2-82ee-85e05c05981f
--
-- while createdAt, sourceTimeStamp and updatedAt were byte-identical on
-- both. So `id` is a row key on the FAA's side. Keying programmes on it
-- would have minted a fresh row on every poll, no two sightings would
-- ever have been known to be the same programme, and the whole of part 3
-- below would have been working code that could never fire -- the silent
-- no-op this codebase keeps finding.
--
-- Identity is composed here, in SQL, in ONE place, from the stable half:
-- the programme's own stated start, falling back to the FAA's publication
-- time. A programme with neither is recorded and marked `anchored =
-- false`, and may never support a deduction about an unpolled moment.
--
-- ---------------------------------------------------------------------------
-- 3. THE CAPABILITY: OBSERVATIONS ARE SAMPLES, PROGRAMMES ARE INTERVALS
--
-- schema_v85 can only answer from the instants it happened to poll, and
-- GitHub's scheduler does not deliver an hourly run. Measured over eleven
-- consecutive passes against a `0 * * * *` cron: mean gap 4.9h, MINIMUM
-- 2.7h -- already past aviation_window_coverage()'s 150-minute tolerance.
-- Every window read uncovered and the resolver refused every market.
--
-- .github/workflows/aviation.yml raises the cadence. This raises what a
-- given cadence can prove, which is the more durable half:
--
--   one programme seen IN EFFECT at 17:05, and still in effect, same
--   programme, at 20:00, was in effect at 18:00
--
-- because these are continuous intervals rather than instantaneous
-- events. That deduction rests on two of our own sightings and needs no
-- trust at all in the feed's `endTime` -- which matters, because
-- agents/lib/faa.js's own confidence note names the time fields as its
-- least reliable part, and a ground stop can be cancelled before its
-- stated end. `gsCancelReceivedTs` is recorded for exactly that case.
--
-- THE ASYMMETRY IS THE WHOLE RULE, and it is deliberate:
--
--   YES  may be proved by a bracketing programme, with no coverage
--        requirement at all. It is positive evidence.
--   NO   still requires genuine polling coverage, exactly as in v85.
--        Absence of evidence is not evidence of absence, and resolving
--        NO on a hole is the threshold-polarity class of defect: a
--        silently wrong outcome paying real balances.
--
-- So sparse polling makes YES provable and leaves NO conservative, which
-- is the correct direction to be wrong in for a market about disruption.
--
-- ---------------------------------------------------------------------------
-- 4. THE COLUMNS: avg AND max ARE DIFFERENT MARKETS
--
-- v85 stored one `worst_delay_minutes`, the max over both stated figures.
-- The real programme stated avgDelay 55 and maxDelay 279. A market
-- settled on 279 is a question about one flight's tail; one settled on 55
-- is a question about the typical flight. Those are different questions
-- and a market must settle against a column rather than a jsonb dig, so
-- both are promoted, along with `impacting_condition` ("runway
-- construction") -- the feed's own stated cause, which is the single most
-- useful thing a market description can cite.
--
-- `worst_delay_minutes` is kept, unchanged, because rows already written
-- carry it. It is the v85 conflation and new markets should not use it.
--
-- ---------------------------------------------------------------------------
-- ON RE-EMITTING aviation_ground_stop_in_window()
--
-- This one is NOT a splice, and saying so matters. v85's own discipline
-- was "don't retype a settled function, derive it" -- right when a
-- function has unrelated behaviour to preserve, as resolve_templated_market()
-- did. Here the function is nine lines and its entire contract changes:
-- the order of the checks IS the asymmetry above. So it is rewritten, and
-- the behaviours it must keep are asserted in test_v86 rather than
-- assumed: an in-window observation still returns true, a thin window
-- with no evidence still returns null, and a covered window with nothing
-- in it still returns false.
-- ---------------------------------------------------------------------------

-- 1. Promoted columns ------------------------------------------------------

alter table public.aviation_observations
  add column if not exists avg_delay_minutes   numeric,
  add column if not exists max_delay_minutes   numeric,
  add column if not exists impacting_condition text,
  -- Filed, not yet started. Kept out of every field above, and out of
  -- program_count, because it is not disruption yet.
  add column if not exists announced_count     int not null default 0;

-- 2. The writer, re-emitted -------------------------------------------------
--
-- An ARGUMENT-LIST change does not replace: `create or replace` with extra
-- parameters leaves the old signature live beside the new one, both
-- satisfy a shorter call, and PostgREST then refuses every call as
-- ambiguous. That is schema_v62's bug, and schema_v58's no-overload rule
-- would fail the harness rather than production -- so this DROPs first.
--
-- And a DROP discards grants and hands the recreation EXECUTE TO PUBLIC,
-- which is schema_v58's own finding about v55. Both halves restated below.

drop function if exists public.record_aviation_observation(
  text, boolean, boolean, boolean, boolean, boolean, numeric, int, int, jsonb);

create or replace function public.record_aviation_observation(
  p_airport           text,
  p_ground_stop       boolean default false,
  p_ground_delay      boolean default false,
  p_arrival_delay     boolean default false,
  p_departure_delay   boolean default false,
  p_deicing           boolean default false,
  p_worst_delay_minutes numeric default null,
  p_program_count     int default 0,
  p_notice_count      int default 0,
  p_events            jsonb default '[]'::jsonb,
  p_avg_delay_minutes numeric default null,
  p_max_delay_minutes numeric default null,
  p_impacting_condition text default null,
  p_announced_count   int default 0
) returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_may boolean;
  v_airport text := upper(trim(coalesce(p_airport, '')));
  v_id uuid;
begin
  if v_uid is null then raise exception 'not authenticated'; end if;

  select can_observe_aviation into v_may from public.users where id = v_uid;
  if not coalesce(v_may, false) then
    raise exception 'this account is not authorized to record aviation observations';
  end if;

  if char_length(v_airport) not between 3 and 4 then
    raise exception 'airport must be a 3- or 4-letter code (got %)', p_airport;
  end if;

  -- observed_at is now(), never an argument. A caller who could name its
  -- own observation time could backdate a row to make a market resolve
  -- its way -- schema_v34's integrity property, in a new place.
  insert into public.aviation_observations (
    airport, observed_at,
    ground_stop, ground_delay, arrival_delay, departure_delay, deicing,
    worst_delay_minutes, program_count, notice_count, events,
    avg_delay_minutes, max_delay_minutes, impacting_condition, announced_count
  ) values (
    v_airport, now(),
    coalesce(p_ground_stop, false), coalesce(p_ground_delay, false),
    coalesce(p_arrival_delay, false), coalesce(p_departure_delay, false),
    coalesce(p_deicing, false),
    p_worst_delay_minutes, coalesce(p_program_count, 0), coalesce(p_notice_count, 0),
    coalesce(p_events, '[]'::jsonb),
    p_avg_delay_minutes, p_max_delay_minutes,
    nullif(btrim(coalesce(p_impacting_condition, '')), ''),
    coalesce(p_announced_count, 0)
  )
  on conflict (airport, observed_at) do nothing
  returning id into v_id;

  return v_id;
end;
$$;

-- 3. Programmes -------------------------------------------------------------

create table if not exists public.aviation_programs (
  id             uuid primary key default gen_random_uuid(),

  -- Composed identity, never the feed's own `id`. See the header.
  program_key    text not null unique,
  program_ref    text,
  -- False when the feed gave neither a start nor a publication time. Such
  -- a programme is recorded and may NEVER bracket: with no anchor, two
  -- sightings cannot be known to be the same programme rather than two
  -- consecutive ones, and bracketing on that would invent evidence for a
  -- gap nobody observed.
  anchored       boolean not null default false,

  airport        text not null check (char_length(airport) between 3 and 4),
  kind           text not null,

  -- The feed's own stated times. DISPLAY AND AUDIT ONLY -- nothing below
  -- settles on them.
  starts_at      timestamptz,
  ends_at        timestamptz,
  issued_at      timestamptz,

  -- Ours. These are what the bracketing deduction actually rests on.
  first_seen_at  timestamptz not null default now(),
  last_seen_at   timestamptz not null default now(),
  -- Sightings where the programme was IN EFFECT, not merely filed. The
  -- BOS programme sat in the feed for five and a half hours before it
  -- started, so bracketing on plain sightings would claim a delay across
  -- an afternoon the airport ran normally.
  first_in_effect_at timestamptz,
  last_in_effect_at  timestamptz,

  sightings           int not null default 1,
  in_effect_sightings int not null default 0,

  -- When the feed first reported this programme cancelled. The reason
  -- `endTime` is never evidence on its own.
  cancelled_at   timestamptz,

  avg_delay_minutes numeric,
  max_delay_minutes numeric,
  impacting_condition text,
  program_type   text,
  center         text,
  -- A real, public, citable FAA advisory. A market that settles on a
  -- programme can link the FAA's own notice rather than only our record.
  advisory_url   text,

  -- Every surrogate id ever seen for this programme. Recorded precisely
  -- because they differ per host and per response: this array is the
  -- evidence for the identity decision in the header.
  feed_ids       text[] not null default '{}',

  created_at     timestamptz not null default now()
);

create index if not exists aviation_programs_lookup_idx
  on public.aviation_programs (airport, kind, first_in_effect_at, last_in_effect_at);

alter table public.aviation_programs enable row level security;

drop policy if exists aviation_programs_public_read on public.aviation_programs;
create policy aviation_programs_public_read
  on public.aviation_programs for select using (true);

-- Null rather than an exception on an unparseable timestamp. The feed's
-- time fields are its least confident part, and one bad string must cost
-- that programme its anchor, not the whole run its observations.
create or replace function public.aviation_ts_or_null(p text)
returns timestamptz
language plpgsql
immutable
as $$
begin
  if p is null or btrim(p) = '' then return null; end if;
  return p::timestamptz;
exception when others then
  return null;
end;
$$;

create or replace function public.record_aviation_programs(p_programs jsonb)
returns int
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_may boolean;
  r jsonb;
  v_airport text;
  v_kind text;
  v_ref text;
  v_key text;
  v_in_effect boolean;
  v_cancel timestamptz;
  v_id text;
  v_n int := 0;
begin
  if v_uid is null then raise exception 'not authenticated'; end if;

  select can_observe_aviation into v_may from public.users where id = v_uid;
  if not coalesce(v_may, false) then
    raise exception 'this account is not authorized to record aviation observations';
  end if;

  for r in select * from jsonb_array_elements(coalesce(p_programs, '[]'::jsonb)) loop
    v_airport := upper(btrim(coalesce(r->>'airport', '')));
    v_kind := btrim(coalesce(r->>'kind', ''));
    continue when char_length(v_airport) not between 3 and 4 or v_kind = '';

    v_in_effect := coalesce((r->>'in_effect')::boolean, false);
    v_cancel := public.aviation_ts_or_null(r->>'cancelled_at_raw');
    -- Read before the key is composed, not after. The first draft assigned
    -- it below and a falsification that keyed on it therefore did nothing:
    -- v_id was still null at that point, so the break was a no-op and the
    -- check passed. The ordering was harmless in production and made the
    -- test vacuous, which is the worse failure of the two.
    v_id := nullif(btrim(coalesce(r->>'program_id', '')), '');

    -- The ONE definition of programme identity. Stated start first (it is
    -- the programme's own defining property and survives a revision of
    -- the delay numbers), then the FAA's publication time.
    v_ref := coalesce(nullif(btrim(coalesce(r->>'starts_at_raw', '')), ''),
                      nullif(btrim(coalesce(r->>'issued_at_raw', '')), ''));
    v_key := v_airport || ':' || v_kind || ':' || coalesce(v_ref, 'unanchored');


    insert into public.aviation_programs (
      program_key, program_ref, anchored, airport, kind,
      starts_at, ends_at, issued_at,
      first_seen_at, last_seen_at,
      first_in_effect_at, last_in_effect_at,
      sightings, in_effect_sightings, cancelled_at,
      avg_delay_minutes, max_delay_minutes, impacting_condition,
      program_type, center, advisory_url, feed_ids
    ) values (
      v_key, v_ref, v_ref is not null, v_airport, v_kind,
      public.aviation_ts_or_null(r->>'starts_at_raw'),
      public.aviation_ts_or_null(r->>'ends_at_raw'),
      public.aviation_ts_or_null(r->>'issued_at_raw'),
      now(), now(),
      case when v_in_effect then now() end,
      case when v_in_effect then now() end,
      1, case when v_in_effect then 1 else 0 end, v_cancel,
      (r->>'avg_delay_minutes')::numeric, (r->>'max_delay_minutes')::numeric,
      nullif(btrim(coalesce(r->>'impacting_condition', '')), ''),
      nullif(btrim(coalesce(r->>'program_type', '')), ''),
      nullif(btrim(coalesce(r->>'center', '')), ''),
      nullif(btrim(coalesce(r->>'advisory_url', '')), ''),
      case when v_id is null then '{}'::text[] else array[v_id] end
    )
    on conflict (program_key) do update set
      last_seen_at = now(),
      sightings = aviation_programs.sightings + 1,
      -- first_in_effect_at is set ONCE and never moved: it is the start
      -- of the interval we can vouch for.
      first_in_effect_at = case when v_in_effect
        then coalesce(aviation_programs.first_in_effect_at, now())
        else aviation_programs.first_in_effect_at end,
      last_in_effect_at = case when v_in_effect
        then now() else aviation_programs.last_in_effect_at end,
      in_effect_sightings = aviation_programs.in_effect_sightings
        + case when v_in_effect then 1 else 0 end,
      -- A cancellation, once seen, is never unseen.
      cancelled_at = coalesce(aviation_programs.cancelled_at, excluded.cancelled_at),
      -- Mutable figures track the latest sighting; the FAA revises a
      -- programme's delay numbers as it runs.
      avg_delay_minutes = coalesce(excluded.avg_delay_minutes, aviation_programs.avg_delay_minutes),
      max_delay_minutes = coalesce(excluded.max_delay_minutes, aviation_programs.max_delay_minutes),
      impacting_condition = coalesce(excluded.impacting_condition, aviation_programs.impacting_condition),
      program_type = coalesce(excluded.program_type, aviation_programs.program_type),
      center = coalesce(excluded.center, aviation_programs.center),
      advisory_url = coalesce(excluded.advisory_url, aviation_programs.advisory_url),
      ends_at = coalesce(excluded.ends_at, aviation_programs.ends_at),
      feed_ids = case
        when v_id is null or v_id = any(aviation_programs.feed_ids)
          then aviation_programs.feed_ids
        else aviation_programs.feed_ids || v_id end;

    v_n := v_n + 1;
  end loop;

  return v_n;
end;
$$;

-- 4. The bracketing deduction ----------------------------------------------

create or replace function public.aviation_program_bracketed(
  p_airport text,
  p_kind    text,
  p_from    timestamptz,
  p_to      timestamptz
) returns boolean
language sql
stable
set search_path = public
as $$
  select exists (
    select 1
      from public.aviation_programs
     where airport = upper(btrim(coalesce(p_airport, '')))
       and kind = p_kind
       -- No anchor, no deduction. See the table comment.
       and anchored
       -- Seen IN EFFECT on both sides of the window, so it was in effect
       -- throughout it. Filed-but-not-started sightings do not count.
       and first_in_effect_at is not null
       and last_in_effect_at is not null
       and first_in_effect_at <= p_from
       and last_in_effect_at >= p_to
       -- A programme observed cancelled before the window ended cannot
       -- vouch for the whole of it.
       and (cancelled_at is null or cancelled_at >= p_to)
  );
$$;

-- 5. The window read, rewritten --------------------------------------------
--
-- Positive evidence first, coverage last. See the header: YES is provable
-- from sparse polling, NO is not.

create or replace function public.aviation_ground_stop_in_window(
  p_airport text,
  p_from    timestamptz,
  p_to      timestamptz,
  p_max_gap_minutes int default 150
) returns boolean
language plpgsql
stable
set search_path = public
as $$
declare
  v_cov record;
  v_hit boolean;
begin
  -- (a) We looked, inside the window, and saw one. Unchanged from v85,
  -- and deliberately first: an observation needs no coverage argument.
  select exists (
    select 1 from public.aviation_observations
     where airport = upper(btrim(coalesce(p_airport, '')))
       and observed_at >= p_from and observed_at <= p_to
       and ground_stop
  ) into v_hit;

  if v_hit then return true; end if;

  -- (b) A single programme seen in effect on both sides of the window.
  -- This is the half that makes a 75-minute cadence usable: it proves
  -- something about an instant nobody polled, from two instants that
  -- were polled, with no appeal to the feed's own endTime.
  if public.aviation_program_bracketed(p_airport, 'ground_stop', p_from, p_to) then
    return true;
  end if;

  -- (c) Only now does absence mean anything, and only if we really were
  -- watching. Null is a third answer and must never collapse into false.
  select * into v_cov
    from public.aviation_window_coverage(p_airport, p_from, p_to, p_max_gap_minutes);

  if not v_cov.covered then
    return null;
  end if;

  return false;
end;
$$;

-- 6. Is this airport ready to carry a market? ------------------------------
--
-- The cadence question, asked once rather than by hand. A factory must be
-- able to check "have we been watching closely enough for a window of this
-- length to be resolvable" BEFORE it mints a market, not discover it at
-- resolution -- schema_v38's rule that a meter with no error bar refuses
-- to price rather than inventing odds.

create or replace function public.aviation_observer_health(
  p_hours int default 24,
  p_max_gap_minutes int default 150
) returns table (
  airport          text,
  observations     int,
  last_observed_at timestamptz,
  max_gap_minutes  numeric,
  covered          boolean,
  programs_tracked int
)
language sql
stable
set search_path = public
as $$
  with airports as (
    select distinct ao.airport
      from public.aviation_observations ao
     where ao.observed_at >= now() - (p_hours || ' hours')::interval
  )
  select a.airport,
         c.observations,
         (select max(o.observed_at) from public.aviation_observations o
           where o.airport = a.airport),
         c.max_gap_minutes,
         c.covered,
         (select count(*)::int from public.aviation_programs p
           where p.airport = a.airport
             and p.last_seen_at >= now() - (p_hours || ' hours')::interval)
    from airports a
    cross join lateral public.aviation_window_coverage(
      a.airport, now() - (p_hours || ' hours')::interval, now(), p_max_gap_minutes) c
   order by c.covered desc, a.airport;
$$;

-- 7. Grants -----------------------------------------------------------------
--
-- schema_v58's rule: a function anon can execute must either be gated or
-- not mutate. The two writers mutate, so anon loses them -- their own
-- auth.uid()/capability checks would refuse anyway, and the grant is the
-- second layer. Restated after the DROP above, which discards grants.

revoke all on function public.record_aviation_observation(
  text, boolean, boolean, boolean, boolean, boolean, numeric, int, int, jsonb,
  numeric, numeric, text, int) from public, anon;
grant execute on function public.record_aviation_observation(
  text, boolean, boolean, boolean, boolean, boolean, numeric, int, int, jsonb,
  numeric, numeric, text, int) to authenticated;

revoke all on function public.record_aviation_programs(jsonb) from public, anon;
grant execute on function public.record_aviation_programs(jsonb) to authenticated;

grant execute on function public.aviation_ts_or_null(text) to anon, authenticated;
grant execute on function public.aviation_program_bracketed(text, text, timestamptz, timestamptz)
  to anon, authenticated;
grant execute on function public.aviation_ground_stop_in_window(text, timestamptz, timestamptz, int)
  to anon, authenticated;
grant execute on function public.aviation_observer_health(int, int) to anon, authenticated;
