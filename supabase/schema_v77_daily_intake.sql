-- schema_v77: what came in today, and what we made of it.
--
-- =====================================================================
-- WHAT THIS IS, AND WHAT IT IS DELIBERATELY NOT
--
-- The planner (schema_v76) reads real inputs every hour -- headlines,
-- price moves, the board's own state -- decides which few are worth a
-- market, and throws the rest away. Nothing recorded what it saw. So
-- "why did nothing happen today" had no answer, and neither did the more
-- useful question: is the model being too picky, or not picky enough?
--
-- This is the intake log. One row per real input observed, dated by UTC
-- day, categorised by beat and by what kind of input it was.
--
-- **It is not a news source and must never read like one.** A row does not
-- reproduce a headline as its content: `reading` is OUR one-line
-- interpretation of what the input means for this platform, and the
-- original text and figures sit in `evidence` with a URL so the reading is
-- checkable against what it came from. A page that republished headlines
-- would be competing with the wire services badly; a page that says "here
-- is what we noticed on Tuesday, and here is what we did about it" is
-- something nobody else can write.
--
-- **It chooses nothing.** Which markets exist stays with the factories and
-- the code, exactly as before. Every read here is STABLE (Postgres
-- enforces read-only) and a test scans them for the name of every scoring
-- function, the same guarantee v71 and v72 carry. This is a record of
-- attention, downstream of every decision rather than upstream of any.
--
-- =====================================================================
-- THE HALF THAT MAKES IT WORTH READING
--
-- `selected` is false on most rows, and that is the point. A log of only
-- the inputs that became markets would flatter the planner; a log that
-- shows twelve headlines considered and two taken says something real
-- about the filter. Same argument `agent_directives` makes by showing the
-- directives nothing ever claimed, and `fair_line()` makes by listing
-- contributors it discounted rather than dropping them.
--
-- =====================================================================
-- WHY ADMIN-GATED
--
-- This codebase publishes anything that explains WHY a market exists
-- (`templated_markets.params`, `discovered_topics`, `agent_directives`)
-- and keeps operational telemetry private (`cron_runs`, `model_calls`).
-- Raw intake is the second kind: it includes things we looked at and
-- declined, and publishing that reads as an editorial position on
-- subjects we deliberately took no position on. Gated the same way
-- `cron_health()` is, and it can be opened later as a deliberate decision
-- rather than by default.
--
-- =====================================================================
-- DATED BY UTC DAY, NOT BY A WINDOW
--
-- `observed_on` is a real `date`, so grouping is an index lookup and a day
-- once complete never changes. The alternative -- "the last 24 hours" --
-- gives a different answer every time it is asked and cannot be linked to.
-- Every other date convention in this schema is UTC (the weather markets'
-- target_date, the season windows), so this matches rather than inventing
-- a local-midnight rule nothing else follows.

-- ---------------------------------------------------------------------
-- 1. The log.
create table if not exists public.intake_items (
  id uuid primary key default gen_random_uuid(),

  -- The day this was seen, UTC. A complete day is frozen by construction.
  observed_on date not null default (now() at time zone 'utc')::date,
  observed_at timestamptz not null default now(),

  -- The beat. Matches markets.category where there is one, plus 'markets'
  -- for inputs about the board itself rather than about the world.
  category text not null check (char_length(category) between 2 and 40),

  -- What sort of input. A fixed list, because the page groups by it and a
  -- free-text kind would fragment into near-duplicates nobody can filter.
  -- Adding one is a schema change somebody reviews, same reasoning
  -- schema_v76 gives for its template list.
  kind text not null check (kind in (
    'headline',           -- a real story, from GDELT
    'article_volume',     -- how much is being written about a subject
    'price_move',         -- an asset that moved
    'model_spread',       -- how far the weather models disagree
    'bill_action',        -- something happened to a bill
    'fixture',            -- a scheduled match
    'untraded_market',    -- open on our own board, nobody has forecast it
    'repriced_market',    -- our own board moved
    'resolution'          -- one of ours settled
  )),

  -- OUR reading, in one line. Never the source's own words: a headline
  -- reproduced here would make this a worse newspaper instead of a record
  -- of attention. The original goes in `evidence`.
  reading text not null check (char_length(btrim(reading)) between 4 and 400),

  -- Where it came from, and the figures behind the reading, so a reader can
  -- check the interpretation against the thing interpreted -- the same
  -- reason `templated_markets.params` is public and `agent_reports.inputs`
  -- is stored.
  source text not null check (char_length(source) between 2 and 40),
  source_url text,
  evidence jsonb not null default '{}'::jsonb,

  -- Did it lead anywhere. False on most rows, deliberately.
  selected boolean not null default false,
  selected_reason text,

  directive_id uuid references public.agent_directives(id) on delete set null,
  market_id uuid references public.markets(id) on delete set null,

  recorded_by uuid not null references public.users(id) on delete cascade,
  created_at timestamptz not null default now()
);

create index if not exists intake_items_day_idx
  on public.intake_items (observed_on desc, category, kind);

-- One row per (day, category, kind, reading). The planner runs hourly and
-- will see the same story several times; without this a quiet day of one
-- recurring headline would read as twenty separate observations. Re-seeing
-- it refreshes the evidence rather than stacking a row.
create unique index if not exists intake_items_one_per_day
  on public.intake_items (observed_on, category, kind, lower(btrim(reading)));

alter table public.intake_items enable row level security;
-- No policies at all. Reads go through the is_admin-gated functions below,
-- writes through the SECURITY DEFINER writer -- same treatment cron_runs
-- and model_calls get, and for the same reason.

-- schema_v13's default-privileges rule grants SELECT on every new table to
-- anon/authenticated automatically. Correct for a publicly-readable table
-- and wrong here, so it is revoked -- exactly the cleanup schema_v56 had to
-- do for cron_runs and model_calls after discovering the same thing. RLS
-- with no policy already reads nothing; this makes the second layer real
-- rather than claimed.
revoke all on public.intake_items from anon, authenticated;

-- ---------------------------------------------------------------------
-- 2. The written overview, one per completed day.
create table if not exists public.intake_days (
  observed_on date primary key,
  body text not null,
  item_count int not null default 0,
  selected_count int not null default 0,
  model_written boolean not null default false,
  stats jsonb not null default '{}'::jsonb,
  recorded_by uuid references public.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.intake_days enable row level security;
revoke all on public.intake_days from anon, authenticated;

-- ---------------------------------------------------------------------
-- 3. Writing.
--
-- Gated on can_plan (schema_v76) rather than a new capability. That flag
-- already means "may decide what this platform pays attention to", and an
-- intake row is the record of exactly that act -- a second capability
-- would be a distinction nobody asked for, and schema_v43's lesson is that
-- an ungoverned one is worse than none.
create or replace function public.record_intake_item(
  p_category text,
  p_kind text,
  p_reading text,
  p_source text,
  p_source_url text default null,
  p_evidence jsonb default '{}'::jsonb,
  p_selected boolean default false,
  p_selected_reason text default null,
  p_directive_id uuid default null,
  p_market_id uuid default null
)
returns public.intake_items
language plpgsql
security definer
set search_path = public
as $$
declare
  v_can boolean;
  v_row public.intake_items;
begin
  if auth.uid() is null then raise exception 'not authenticated'; end if;
  select can_plan into v_can from public.users where id = auth.uid();
  if not coalesce(v_can, false) then
    raise exception 'this account is not authorized to record intake (needs can_plan)';
  end if;

  insert into public.intake_items (
    category, kind, reading, source, source_url, evidence,
    selected, selected_reason, directive_id, market_id, recorded_by
  ) values (
    p_category, p_kind, btrim(p_reading), p_source, p_source_url,
    coalesce(p_evidence, '{}'::jsonb),
    coalesce(p_selected, false), p_selected_reason, p_directive_id, p_market_id,
    auth.uid()
  )
  on conflict (observed_on, category, kind, lower(btrim(reading)))
  do update set
    evidence = excluded.evidence,
    observed_at = now(),
    -- Selection is sticky in the true direction only. Seeing the same
    -- story again after acting on it must not un-record that we acted.
    selected = public.intake_items.selected or excluded.selected,
    selected_reason = coalesce(excluded.selected_reason, public.intake_items.selected_reason),
    directive_id = coalesce(excluded.directive_id, public.intake_items.directive_id),
    market_id = coalesce(excluded.market_id, public.intake_items.market_id)
  returning * into v_row;

  return v_row;
end;
$$;

-- The figures a day's overview is written from. Computed here, in SQL, for
-- the reason schema_v52 and v73 both give: agents/lib/llm.js grounds
-- NUMBERS and cannot catch a comparison stated backwards, so every
-- direction word a model is allowed to use has to be computed rather than
-- inferred. Nothing here is a judgement.
create or replace function public.intake_day_inputs(p_date date)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  -- Gated on can_plan OR is_admin, and the gate is inside the query rather
  -- than beside it because this is a scalar read. The planner (can_plan)
  -- needs it to write a day's prose; an admin needs it to read the page.
  -- Without a gate this would hand any authenticated account aggregate
  -- counts off a table it holds no grant on -- a SECURITY DEFINER function
  -- over a private table is only as private as its own check.
  with allowed as (
    select 1 from public.users
     where id = auth.uid() and (coalesce(can_plan, false) or coalesce(is_admin, false))
  ),
  mine as (
    select * from public.intake_items
     where observed_on = p_date and exists (select 1 from allowed)
  ),
  prev as (
    select count(*) as n from public.intake_items
     where observed_on = p_date - 1 and exists (select 1 from allowed)
  ),
  by_cat as (
    select category,
           count(*) as items,
           count(*) filter (where selected) as taken
      from mine group by category order by count(*) desc
  ),
  by_kind as (
    select kind, count(*) as items from mine group by kind order by count(*) desc
  )
  select jsonb_build_object(
    'date', p_date,
    'items', (select count(*) from mine),
    'taken', (select count(*) from mine where selected),
    'previous_items', (select n from prev),
    -- The direction word, computed. A model handed 12 and 9 can write
    -- "fewer than yesterday" about the 12 with every number grounded.
    'volume_phrase', case
      when (select count(*) from mine) = 0 then 'nothing came in'
      when (select n from prev) = 0 then 'the first day with anything in it'
      when (select count(*) from mine) > (select n from prev) then 'more than the day before'
      when (select count(*) from mine) < (select n from prev) then 'less than the day before'
      else 'about the same as the day before'
    end,
    'busiest_category', (select category from by_cat limit 1),
    'by_category', coalesce((select jsonb_agg(jsonb_build_object(
        'category', category, 'items', items, 'taken', taken)) from by_cat), '[]'::jsonb),
    'by_kind', coalesce((select jsonb_agg(jsonb_build_object(
        'kind', kind, 'items', items)) from by_kind), '[]'::jsonb),
    'markets_opened', (select count(distinct market_id) from mine where market_id is not null),
    'quiet_day', (select count(*) from mine) = 0
  );
$$;

create or replace function public.record_intake_day(
  p_date date,
  p_body text,
  p_model_written boolean default false
)
returns public.intake_days
language plpgsql
security definer
set search_path = public
as $$
declare
  v_can boolean;
  v_stats jsonb;
  v_row public.intake_days;
begin
  if auth.uid() is null then raise exception 'not authenticated'; end if;
  select can_plan into v_can from public.users where id = auth.uid();
  if not coalesce(v_can, false) then
    raise exception 'this account is not authorized to record intake (needs can_plan)';
  end if;
  if coalesce(btrim(p_body), '') = '' then
    raise exception 'a day overview needs a body';
  end if;

  -- The stats are recomputed here rather than accepted from the caller, so
  -- the counts printed beside the prose are the database's own and cannot
  -- disagree with it.
  v_stats := public.intake_day_inputs(p_date);

  insert into public.intake_days (
    observed_on, body, item_count, selected_count, model_written, stats, recorded_by
  ) values (
    p_date, btrim(p_body),
    (v_stats->>'items')::int, (v_stats->>'taken')::int,
    coalesce(p_model_written, false), v_stats, auth.uid()
  )
  on conflict (observed_on) do update set
    body = excluded.body,
    item_count = excluded.item_count,
    selected_count = excluded.selected_count,
    model_written = excluded.model_written,
    stats = excluded.stats,
    updated_at = now()
  returning * into v_row;

  return v_row;
end;
$$;

-- ---------------------------------------------------------------------
-- 4. Reads. All is_admin-gated, all STABLE.

-- The day list, which is what stops the page being one blob. Counts per
-- day so a reader picks a day worth opening rather than scrolling.
create or replace function public.intake_calendar(p_limit int default 30)
returns table (
  observed_on date,
  items bigint,
  taken bigint,
  categories bigint,
  has_overview boolean
)
language plpgsql
stable
security definer
set search_path = public
as $$
declare v_admin boolean;
begin
  -- plpgsql so a non-admin gets an ERROR rather than an empty list. Filtering
  -- in a WHERE clause would make "you are not allowed to see this" and
  -- "there is no intake yet" the same answer, which is exactly the
  -- ambiguity every empty state in this codebase has had to be fixed for.
  select coalesce(is_admin, false) into v_admin from public.users where id = auth.uid();
  if not coalesce(v_admin, false) then raise exception 'admin only'; end if;

  return query
  select i.observed_on,
         count(*),
         count(*) filter (where i.selected),
         count(distinct i.category),
         exists (select 1 from public.intake_days d where d.observed_on = i.observed_on)
    from public.intake_items i
   group by i.observed_on
   order by i.observed_on desc
   limit greatest(coalesce(p_limit, 30), 1);
end;
$$;

-- One day, grouped. Returns the overview and the items in one call so the
-- page renders a day in a single round trip, same pattern as
-- theses_for_market()/challenges_for_market().
create or replace function public.intake_for_day(p_date date default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_admin boolean;
  v_date date;
begin
  select coalesce(is_admin, false) into v_admin from public.users where id = auth.uid();
  if not coalesce(v_admin, false) then raise exception 'admin only'; end if;

  -- Default to the most recent day that has anything, not to today: asking
  -- for "the latest" and getting an empty page because it is 00:30 UTC
  -- reads as broken rather than as early.
  v_date := coalesce(p_date, (select max(observed_on) from public.intake_items));
  if v_date is null then
    return jsonb_build_object('date', null, 'overview', null, 'categories', '[]'::jsonb, 'stats', '{}'::jsonb);
  end if;

  return jsonb_build_object(
    'date', v_date,
    'overview', (
      select jsonb_build_object('body', d.body, 'model_written', d.model_written,
                                'created_at', d.created_at)
        from public.intake_days d where d.observed_on = v_date
    ),
    'stats', public.intake_day_inputs(v_date),
    'categories', coalesce((
      select jsonb_agg(c order by c->>'category')
        from (
          select jsonb_build_object(
                   'category', i.category,
                   'items', count(*),
                   'taken', count(*) filter (where i.selected),
                   'entries', jsonb_agg(jsonb_build_object(
                     'id', i.id,
                     'kind', i.kind,
                     'reading', i.reading,
                     'source', i.source,
                     'source_url', i.source_url,
                     'evidence', i.evidence,
                     'selected', i.selected,
                     'selected_reason', i.selected_reason,
                     'market_id', i.market_id,
                     'observed_at', i.observed_at
                   ) order by i.selected desc, i.observed_at desc)
                 ) as c
            from public.intake_items i
           where i.observed_on = v_date
           group by i.category
        ) s
    ), '[]'::jsonb)
  );
end;
$$;

-- Which days are complete and still unwritten. The planner asks this to
-- decide whether it owes an overview, rather than each handler carrying its
-- own idea of what "yesterday" means.
create or replace function public.intake_days_awaiting_overview(p_max int default 3)
returns table (observed_on date, items bigint)
language sql
stable
security definer
set search_path = public
as $$
  select i.observed_on, count(*)
    from public.intake_items i
   where i.observed_on < (now() at time zone 'utc')::date
     and not exists (select 1 from public.intake_days d where d.observed_on = i.observed_on)
   group by i.observed_on
   order by i.observed_on desc
   limit greatest(coalesce(p_max, 3), 1);
$$;

-- ---------------------------------------------------------------------
-- 5. Housekeeping. Ungated and deterministic, same pattern as
-- prune_expired_directives()/expire_stale_challenges().
create or replace function public.prune_intake_items(p_keep_days int default 120)
returns int
language plpgsql
security definer
set search_path = public
as $$
declare v_n int;
begin
  delete from public.intake_items
   where observed_on < (now() at time zone 'utc')::date - greatest(coalesce(p_keep_days, 120), 7);
  get diagnostics v_n = row_count;
  return v_n;
end;
$$;

-- ---------------------------------------------------------------------
-- 6. Grants. schema_v58's rule: a function anon can execute must either be
-- gated or not mutate. The writers gate on auth.uid() plus a capability and
-- are granted to authenticated only; the reads gate on is_admin and are
-- likewise authenticated-only, since anon has no uid and would only ever
-- get an exception. The pruner is cron-only.
revoke all on function public.record_intake_item(text, text, text, text, text, jsonb, boolean, text, uuid, uuid) from public, anon;
revoke all on function public.record_intake_day(date, text, boolean) from public, anon;
revoke all on function public.intake_calendar(int) from public, anon;
revoke all on function public.intake_for_day(date) from public, anon;
revoke all on function public.intake_day_inputs(date) from public, anon;
revoke all on function public.intake_days_awaiting_overview(int) from public, anon;
revoke all on function public.prune_intake_items(int) from public, anon, authenticated;

grant execute on function public.record_intake_item(text, text, text, text, text, jsonb, boolean, text, uuid, uuid) to authenticated;
grant execute on function public.record_intake_day(date, text, boolean) to authenticated;
grant execute on function public.intake_calendar(int) to authenticated;
grant execute on function public.intake_for_day(date) to authenticated;
grant execute on function public.intake_day_inputs(date) to authenticated;
grant execute on function public.intake_days_awaiting_overview(int) to authenticated;
