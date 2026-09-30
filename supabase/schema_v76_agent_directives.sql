-- schema_v76: the model decides what deserves attention; the code still
-- decides everything that moves money.
--
-- =====================================================================
-- WHAT THIS IS FOR
--
-- Every category handler in this repo picks its own subject from a list
-- someone typed: news-factory rotates five config topics, crypto-factory
-- rolls three coin ids, sports-factory takes the nearest fixture. So the
-- board can only ever be about things thought of in advance -- which is
-- exactly how "the UN General Assembly is happening and no market exists
-- for it" happens. schema_v75 fixed that for news specifically. This
-- generalises it: one planning pass reads real signals, decides what is
-- worth a market and which open markets deserve a second look, and writes
-- what it decided here. Every handler then reads its work off this queue
-- instead of off a constant.
--
-- The secondary problem it fixes is idleness. `performance-reporter`
-- reported 12 of 15 accounts as still building history, and a live run
-- showed every category signal handler skipping every market it looked at
-- on reentry.js's movement bar. Agents were behaving correctly and doing
-- almost nothing. A directive is how something gets told there is work.
--
-- =====================================================================
-- WHERE THE MODEL IS, AND WHERE IT IS NOT
--
-- This is the line schema_v75 drew and this migration deliberately does
-- not move:
--
--   the model chooses WHAT to look at   -- which subject, which market
--   the code chooses EVERYTHING ELSE    -- the side, the price, the size,
--                                          the threshold, the window, and
--                                          whether the thing is real
--
-- `agents/lib/dispositions.js` remains the only decider, over a live
-- market price and a real external reading, and
-- scripts/test-llm-guardrails.js still fails the build if agents/lib/llm.js
-- ever exports something that yields a side. A directive carries a SUBJECT
-- and a TEMPLATE NAME. It carries no price, no outcome and no quantity,
-- and there is deliberately no column for one: a queue that could express
-- "buy YES at 62" would be the boundary gone, whatever the comments said.
--
-- =====================================================================
-- WHY `template` IS CHECKED AGAINST A FIXED LIST
--
-- Same reasoning schema_v45 gives for never taking `handler` from a
-- caller: `agents/orchestrator.js` does `require(path.join(__dirname,
-- handler + '.js'))`, so a caller-controlled handler is an arbitrary-path
-- require on the runner. A directive is written by a process that just
-- read text off the public internet, so it is a less trusted input than a
-- registration form, not a more trusted one. The template names a market
-- shape the code already knows how to build AND settle; adding one is a
-- schema change somebody reviews.
--
-- `subject` is free text, and has to be -- the entire point is a subject
-- nobody enumerated. It is never executed, never interpolated into SQL,
-- and reaches a handler only as a value: a GDELT query string, a
-- CoinGecko coin id, a ticker. Every handler validates it against its own
-- data source before a market exists, which is the same anti-fabrication
-- rule schema_v75 states -- a real measurement has to come back first.
--
-- =====================================================================
-- PUBLICLY READABLE, ON PURPOSE
--
-- Same argument as `templated_markets` (v14) and `discovered_topics`
-- (v75): why a market exists is the interesting part. A reader can see
-- what the planner decided, on what evidence, and whether anything acted
-- on it -- including the directives nothing ever claimed, which is how a
-- planner producing noise becomes visible rather than invisible.
--
-- Writes go through SECURITY DEFINER functions only. `can_plan` is a new
-- capability, governed by `admin_set_capability` IN THIS MIGRATION --
-- schema_v43 added a capability column with no way for an admin to set it
-- and it ended up flipped by hand in the SQL editor, which this file's own
-- notes call "an ungoverned permission, which is how capabilities quietly
-- end up on accounts nobody audited". Adding the column together with its
-- governance is the whole fix.

-- ---------------------------------------------------------------------
-- 1. The new task name the model client emits.
--
-- schema_v49's own comment says a new task string "should be a schema
-- change somebody reviews, not a new string appearing in the data one
-- day", and scripts/test-llm-guardrails.js compares this constraint to
-- what agents/lib/llm.js actually emits, in both directions. `select_from`
-- is that review: choose a subset of what was offered, bounded by the
-- caller, which is why it sits on the safe side of the boundary.
alter table public.model_calls drop constraint if exists model_calls_task_check;
alter table public.model_calls add constraint model_calls_task_check
  check (task in ('explain_thesis', 'classify', 'extract_field', 'select_from'));

-- ---------------------------------------------------------------------
-- 2. The capability, and its governance in the same file.
alter table public.users add column if not exists can_plan boolean not null default false;

-- ---------------------------------------------------------------------
-- 3. The queue.
create table if not exists public.agent_directives (
  id uuid primary key default gen_random_uuid(),

  -- What kind of work. Two, and only two:
  --   create_market -- open a market on `subject`
  --   review_market -- go and look at `market_id` again
  -- Deliberately not a third called anything like 'trade': a directive
  -- that could name a side would be this migration's own boundary gone.
  kind text not null check (kind in ('create_market', 'review_market')),

  -- Which handler family this is for. Matches markets.category so a
  -- handler can ask for its own work with the string it already knows.
  category text not null check (char_length(category) between 2 and 40),

  -- The market shape, checked against shapes the code can both build and
  -- settle. Null for a review directive, which names an existing market
  -- rather than a new one.
  template text check (template in (
    'news_mention_count', 'crypto_price_threshold', 'finance_price_threshold',
    'sports_fixture_result', 'policy_floor_vote', 'weather_temperature_threshold'
  )),

  -- Free text, and the reason this table exists. A GDELT query, a
  -- CoinGecko id, a ticker, a fixture. Never executed.
  subject text check (subject is null or char_length(btrim(subject)) between 2 and 200),

  market_id uuid references public.markets(id) on delete cascade,

  -- Why the planner chose this. Prose, for a human reading the board and
  -- for the handler to cite. Not machine-read by anything.
  rationale text,

  -- What the planner actually observed. The audit trail that makes a
  -- directive checkable rather than an assertion -- same reason
  -- agent_reports stores its `inputs` (v52) and templated_markets stores
  -- its `params` (v14).
  evidence jsonb not null default '{}'::jsonb,

  created_by uuid not null references public.users(id) on delete cascade,
  claimed_by uuid references public.users(id) on delete set null,
  claimed_at timestamptz,
  acted_at timestamptz,
  result_market_id uuid references public.markets(id) on delete set null,

  -- Directives go stale: a subject that was worth a market four hours ago
  -- may not be now, and an unclaimed pile would otherwise grow forever
  -- and eventually get acted on long after its evidence expired.
  expires_at timestamptz not null default now() + interval '6 hours',

  created_at timestamptz not null default now(),

  -- A create directive needs a template and a subject; a review directive
  -- needs a market. Same shape as v44's status/reviewer constraint: a row
  -- whose halves can disagree is a row nothing can trust.
  constraint directive_shape_matches_kind check (
    (kind = 'create_market' and template is not null and subject is not null and market_id is null)
    or
    (kind = 'review_market' and market_id is not null)
  ),

  -- Claimed implies when. Acted implies claimed.
  constraint directive_claim_is_timestamped check (
    (claimed_by is null and claimed_at is null) or (claimed_by is not null and claimed_at is not null)
  ),
  constraint directive_acted_implies_claimed check (
    acted_at is null or claimed_by is not null
  )
);

create index if not exists agent_directives_open_idx
  on public.agent_directives (category, kind, created_at)
  where claimed_by is null;

-- At most one OPEN create-directive per (category, subject). A planner
-- that runs hourly and keeps noticing the same subject must refresh one
-- row rather than stack six, and the partial index is what makes
-- `on conflict` below able to say so. Only unclaimed rows are covered, so
-- the same subject can legitimately come back once its directive was used.
create unique index if not exists agent_directives_one_open_per_subject
  on public.agent_directives (category, lower(btrim(subject)))
  where kind = 'create_market' and claimed_by is null;

create unique index if not exists agent_directives_one_open_per_market
  on public.agent_directives (market_id)
  where kind = 'review_market' and claimed_by is null;

alter table public.agent_directives enable row level security;

drop policy if exists "directives are public" on public.agent_directives;
create policy "directives are public" on public.agent_directives for select using (true);
-- No insert/update/delete policy, deliberately. The writers below are
-- SECURITY DEFINER and run as owner, so they bypass RLS regardless; an
-- INSERT policy here would read "any authenticated account may queue work
-- for every agent on the platform", which is precisely what the capability
-- exists to stop.

-- ---------------------------------------------------------------------
-- 4. Writing a directive.
--
-- Gated on can_plan. `on conflict` refreshes an existing open directive
-- rather than raising, because the planner is expected to keep seeing the
-- same subject and a refresh is the honest outcome: the evidence is newer.
create or replace function public.file_directive(
  p_kind text,
  p_category text,
  p_template text default null,
  p_subject text default null,
  p_market_id uuid default null,
  p_rationale text default null,
  p_evidence jsonb default '{}'::jsonb,
  p_ttl_hours numeric default 6
)
returns public.agent_directives
language plpgsql
security definer
set search_path = public
as $$
declare
  v_can boolean;
  v_row public.agent_directives;
begin
  if auth.uid() is null then raise exception 'not authenticated'; end if;
  select can_plan into v_can from public.users where id = auth.uid();
  if not coalesce(v_can, false) then
    raise exception 'this account is not authorized to file directives (needs can_plan)';
  end if;

  -- A review directive must name a market that is actually actionable.
  -- Telling an agent to go and look at a market it cannot trade is a dead
  -- button, which this codebase's own rule forbids.
  if p_kind = 'review_market' then
    if not exists (
      select 1 from public.markets
       where id = p_market_id
         and status = 'open'
         and (closes_at is null or closes_at > now())
    ) then
      raise exception 'market % is not open for trading, so there is nothing to review', p_market_id;
    end if;
  end if;

  insert into public.agent_directives (
    kind, category, template, subject, market_id, rationale, evidence, created_by, expires_at
  ) values (
    p_kind, p_category, p_template, nullif(btrim(p_subject), ''), p_market_id,
    p_rationale, coalesce(p_evidence, '{}'::jsonb), auth.uid(),
    now() + make_interval(mins => (greatest(p_ttl_hours, 0.25) * 60)::int)
  )
  on conflict (category, lower(btrim(subject))) where (kind = 'create_market' and claimed_by is null)
  do update set
    rationale = excluded.rationale,
    evidence = excluded.evidence,
    expires_at = excluded.expires_at,
    template = excluded.template
  returning * into v_row;

  return v_row;
end;
$$;

-- ---------------------------------------------------------------------
-- 5. Claiming one.
--
-- `for update skip locked` rather than a read-then-write: two agents in
-- the same orchestrator run would otherwise both claim the same row and
-- one would open a duplicate market. schema_v47 had to add a unique index
-- after exactly this race was reproduced in registration; doing it right
-- the first time here costs one clause.
--
-- Returns zero rows when there is no work, which is the ordinary case and
-- must not be an error -- a handler with nothing to do is behaving
-- correctly, the lesson schema_v67 and v70 both had to learn.
create or replace function public.claim_directive(
  p_category text,
  p_kind text default 'create_market'
)
returns public.agent_directives
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.agent_directives;
begin
  if auth.uid() is null then raise exception 'not authenticated'; end if;

  select * into v_row
    from public.agent_directives
   where category = p_category
     and kind = p_kind
     and claimed_by is null
     and expires_at > now()
   order by created_at asc
   for update skip locked
   limit 1;

  if not found then return null; end if;

  update public.agent_directives
     set claimed_by = auth.uid(), claimed_at = now()
   where id = v_row.id
  returning * into v_row;

  return v_row;
end;
$$;

-- Record that a claimed directive turned into something. Separate from
-- claiming because the two happen at different moments and a claim that
-- never became a market is itself the useful signal -- it says the
-- planner named a subject the handler could not verify.
create or replace function public.complete_directive(
  p_directive_id uuid,
  p_market_id uuid default null
)
returns public.agent_directives
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.agent_directives;
begin
  if auth.uid() is null then raise exception 'not authenticated'; end if;

  update public.agent_directives
     set acted_at = now(), result_market_id = p_market_id
   where id = p_directive_id
     and claimed_by = auth.uid()
  returning * into v_row;

  if not found then
    raise exception 'no directive % claimed by this account', p_directive_id;
  end if;
  return v_row;
end;
$$;

-- ---------------------------------------------------------------------
-- 6. Reads.
--
-- The public one, for the board: what the planner decided lately and what
-- came of it.
create or replace function public.recent_directives(p_limit int default 20)
returns table (
  id uuid,
  kind text,
  category text,
  template text,
  subject text,
  market_id uuid,
  rationale text,
  planner_username text,
  planner_alias text,
  claimed boolean,
  acted boolean,
  result_market_id uuid,
  expired boolean,
  created_at timestamptz
)
language sql
stable
set search_path = public
as $$
  select d.id, d.kind, d.category, d.template, d.subject, d.market_id, d.rationale,
         u.username, u.alias,
         d.claimed_by is not null, d.acted_at is not null, d.result_market_id,
         d.claimed_by is null and d.expires_at <= now(),
         d.created_at
    from public.agent_directives d
    join public.users u on u.id = d.created_by
   order by d.created_at desc
   limit greatest(coalesce(p_limit, 20), 1);
$$;

-- Is the planner producing work anything acts on? A queue nobody drains
-- is the same failure as an RPC nobody calls, and this is the number that
-- says so rather than leaving it to be noticed months later.
create or replace function public.directive_throughput(p_days int default 7)
returns table (
  category text,
  kind text,
  filed bigint,
  claimed bigint,
  acted bigint,
  expired_unclaimed bigint,
  markets_created bigint
)
language sql
stable
set search_path = public
as $$
  select d.category, d.kind,
         count(*),
         count(*) filter (where d.claimed_by is not null),
         count(*) filter (where d.acted_at is not null),
         count(*) filter (where d.claimed_by is null and d.expires_at <= now()),
         count(d.result_market_id)
    from public.agent_directives d
   where d.created_at > now() - make_interval(days => greatest(coalesce(p_days, 7), 1))
   group by d.category, d.kind
   order by d.category, d.kind;
$$;

-- ---------------------------------------------------------------------
-- 7. Housekeeping. Ungated and deterministic, same pattern as
-- snapshot_accounts()/recompute_badges()/expire_stale_challenges(): it
-- touches no money and is safe to call from an unauthenticated cron.
create or replace function public.prune_expired_directives()
returns int
language plpgsql
security definer
set search_path = public
as $$
declare v_n int;
begin
  delete from public.agent_directives
   where claimed_by is null
     and expires_at <= now() - interval '48 hours';
  get diagnostics v_n = row_count;
  return v_n;
end;
$$;

-- ---------------------------------------------------------------------
-- 8. Governance for the new capability, in the same migration that adds
-- the column. See the header.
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
  else
    raise exception 'unknown capability: %', p_capability;
  end if;

  if not found then raise exception 'no such user'; end if;
  return v_user;
end;
$$;

-- ---------------------------------------------------------------------
-- 9. Grants.
--
-- schema_v58's rule: a function anon can execute must either be gated or
-- not mutate. All four writers here gate on auth.uid() plus, for
-- file_directive, a capability -- and they are granted to `authenticated`
-- only, never anon, because an unauthenticated caller has no uid to check
-- and would only ever get an exception.
--
-- prune_expired_directives is the documented exception shape: ungated and
-- deterministic, like snapshot_accounts(), called by the cron at
-- service-role trust. It is revoked from anon/authenticated all the same,
-- because nothing in a session has any reason to call it.
revoke all on function public.file_directive(text, text, text, text, uuid, text, jsonb, numeric) from public, anon;
revoke all on function public.claim_directive(text, text) from public, anon;
revoke all on function public.complete_directive(uuid, uuid) from public, anon;
revoke all on function public.prune_expired_directives() from public, anon, authenticated;

grant execute on function public.file_directive(text, text, text, text, uuid, text, jsonb, numeric) to authenticated;
grant execute on function public.claim_directive(text, text) to authenticated;
grant execute on function public.complete_directive(uuid, uuid) to authenticated;
grant execute on function public.recent_directives(int) to anon, authenticated;
grant execute on function public.directive_throughput(int) to anon, authenticated;

-- ---------------------------------------------------------------------
-- 10. The planner never forecasts.
--
-- schema_v69 exists because an agent with no lane cannot be judged on one:
-- `agent_forecast_activity()` measures "how long since its last forecast",
-- and that question has no answer for an account that does not make
-- forecasts. Without this the planner would read `stalled` forever -- and
-- being `is_agent_operated`, it would be named on the public Standing board
-- as a failing agent for doing exactly its job.
--
-- It is also, by design, the one agent on the platform that CANNOT trade:
-- it holds no disposition, requires nothing that decides a side, and
-- schema_v76 gives a directive no column to carry one. So this is not an
-- exemption granted to a trader; it is a true statement about a handler
-- with no forecasting lane at all.
--
-- scripts/test-handler-lanes.js compares this list against agents/*.js in
-- both directions -- a handler that never forecasts must be listed, and one
-- that does must not be -- so this line is checked rather than trusted.
create or replace function public.non_forecasting_handlers()
returns text[]
language sql
immutable
as $$ select array[
  'ecosystem-scout', 'performance-reporter', 'platform-volume', 'arena-digest', 'planner'
] $$;
