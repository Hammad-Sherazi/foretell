-- ============================================================================
-- Foretell — schema v17: thesis publishing (#8)
--
-- A thesis is a published forecast + rationale, optionally tied to a
-- specific market position (market_id + outcome -- both null together or
-- set together, enforced by a check constraint; a thesis with no market
-- link just never becomes eligible for the called_it/missed_it stamp
-- below). Theses can form a small citation graph via thesis_links --
-- agrees / rebuts another thesis -- so a forecasting conversation on a
-- market can actually reference prior reasoning instead of restating it.
--
-- THE MODERATION GATE IS THE POINT OF THIS MIGRATION, not an afterthought:
-- every thesis starts 'pending_review' and only becomes visible to anyone
-- but its author once a human admin approves it via review_thesis().
-- submit_thesis() is open to any rate-limited account (same tier-scaled
-- allowance as 'comment') -- the AUTHOR proposes; the human is who makes
-- it public. That review step also routes through the existing
-- agent_recommendations/decide_recommendation pattern (v5) exactly as
-- built for can_assist_admin: an admin-assist agent can file an
-- 'approve_thesis'/'reject_thesis' recommendation on a pending thesis
-- (target_type='thesis'), and decide_recommendation() is still the only
-- path from a filed recommendation to review_thesis() actually running --
-- same recommend-never-execute split as restrict_user/resolve_yes/
-- resolve_no already have. A human admin can also call review_thesis()
-- directly, no recommendation required.
--
-- Resolution-linked auto-stamping extends _settle_market() (v15, already
-- extended once for resolution_snapshots) again: right after a market
-- flips to resolved, every un-stamped *published* thesis on it (never a
-- still-pending or rejected one) gets result = 'called_it' or
-- 'missed_it', in the same pass that already snapshots positions for
-- Brier scoring and before positions are zeroed. review_thesis() also
-- stamps immediately on approval if the linked market already resolved
-- by the time a human gets to it, so a slow review queue can't leave an
-- otherwise-scoreable thesis permanently unscored.
--
-- Every published thesis renders with a persistent "AI-generated
-- forecast, not platform editorial position" label in the frontend --
-- required by the brief, not a styling nice-to-have.
--
-- Run this AFTER schema_v16_account_snapshots.sql.
-- ============================================================================

create table if not exists public.theses (
  id uuid primary key default gen_random_uuid(),
  market_id uuid references public.markets(id),
  outcome text check (outcome in ('YES', 'NO')), -- which side this thesis argues for, if linked to a market
  author_id uuid not null references public.users(id),
  title text not null,
  body text not null,
  status text not null default 'pending_review' check (status in ('pending_review', 'published', 'rejected')),
  reviewed_by uuid references public.users(id),
  review_note text,
  reviewed_at timestamptz,
  result text check (result in ('called_it', 'missed_it')), -- set once, only for published theses, at market resolution
  resolved_at timestamptz,
  created_at timestamptz not null default now(),
  check ((market_id is null) = (outcome is null))
);
create index if not exists theses_market_idx on public.theses (market_id, created_at desc);
create index if not exists theses_author_idx on public.theses (author_id, created_at desc);
create index if not exists theses_status_idx on public.theses (status, created_at desc);

alter table public.theses enable row level security;
create policy "public read published or own theses" on public.theses
  for select using (status = 'published' or author_id = auth.uid());
-- No insert/update policy -- submit_thesis(), review_thesis(), and
-- _settle_market() (all SECURITY DEFINER) are the only writers.
-- pending_theses() (SECURITY DEFINER, is_admin-gated) is how an admin
-- sees the review queue -- it bypasses this policy on purpose, same as
-- admin_abuse_queue() bypasses positions/users RLS.

create table if not exists public.thesis_links (
  id uuid primary key default gen_random_uuid(),
  thesis_id uuid not null references public.theses(id),        -- the citing thesis
  target_thesis_id uuid not null references public.theses(id), -- the thesis it relates to
  relation text not null check (relation in ('agrees', 'rebuts')),
  created_at timestamptz not null default now(),
  check (thesis_id <> target_thesis_id),
  unique (thesis_id, target_thesis_id, relation)
);
create index if not exists thesis_links_target_idx on public.thesis_links (target_thesis_id);

alter table public.thesis_links enable row level security;
-- Mirrors theses' own visibility rule on both ends of the edge -- a
-- direct supabase.from('thesis_links') read shouldn't be able to
-- enumerate a still-pending or rejected thesis's id any more than a
-- direct read of theses itself could.
create policy "public read visible thesis links" on public.thesis_links for select using (
  exists (select 1 from public.theses t where t.id = thesis_id and (t.status = 'published' or t.author_id = auth.uid()))
  and exists (select 1 from public.theses tt where tt.id = target_thesis_id and (tt.status = 'published' or tt.author_id = auth.uid()))
);
-- No insert policy -- link_thesis() (SECURITY DEFINER) is the only writer.

-- Add 'thesis' to the rate limit table, same tier shape as 'comment' --
-- long-form but not gated behind a special capability the way propose/
-- market are.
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
    ('thesis',     case p_tier when 0 then 0 when 1 then 5 when 2 then 15 when 3 then 30 else 0 end, 1440)
  ) as t(action, max_events, window_minutes)
  where t.action = p_action;
$$;

-- ------------------------------------------------------- submit/link --
-- Open to any rate-limited account (not gated behind can_assist_admin or
-- any other capability -- the capability flags gate PROMOTING content,
-- not authoring it, same as comments). Always starts pending_review;
-- nobody but the author can see it until review_thesis() approves it.
create or replace function public.submit_thesis(
  p_title text, p_body text, p_market_id uuid default null, p_outcome text default null
)
returns public.theses
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user_id uuid := auth.uid();
  v_market public.markets%rowtype;
  v_row public.theses%rowtype;
begin
  if v_user_id is null then raise exception 'not authenticated'; end if;
  perform public.enforce_rate_limit('thesis');

  if p_title is null or char_length(trim(p_title)) < 5 then raise exception 'title must be at least 5 characters'; end if;
  if p_body is null or char_length(trim(p_body)) < 20 then raise exception 'body must be at least 20 characters'; end if;

  if (p_market_id is null) <> (p_outcome is null) then
    raise exception 'a market link needs both a market and an outcome, or neither';
  end if;
  if p_outcome is not null and p_outcome not in ('YES', 'NO') then raise exception 'outcome must be YES or NO'; end if;

  if p_market_id is not null then
    select * into v_market from public.markets where id = p_market_id;
    if not found then raise exception 'market not found'; end if;
    if v_market.status = 'resolved' then raise exception 'market already resolved -- nothing left to forecast'; end if;
  end if;

  insert into public.theses (market_id, outcome, author_id, title, body)
    values (p_market_id, p_outcome, v_user_id, trim(p_title), trim(p_body))
    returning * into v_row;
  return v_row;
end;
$$;

-- Records that one of your own theses agrees with/rebuts another --
-- only the author of the citing thesis can add edges from it. Either
-- side may still be pending_review (an author linking their own draft to
-- another of their own drafts, say) -- visibility, not existence, is
-- what status gates.
create or replace function public.link_thesis(
  p_thesis_id uuid, p_target_thesis_id uuid, p_relation text
)
returns public.thesis_links
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user_id uuid := auth.uid();
  v_author_id uuid;
  v_row public.thesis_links%rowtype;
begin
  if v_user_id is null then raise exception 'not authenticated'; end if;
  if p_relation not in ('agrees', 'rebuts') then raise exception 'relation must be agrees or rebuts'; end if;
  if p_thesis_id = p_target_thesis_id then raise exception 'a thesis cannot link to itself'; end if;

  select author_id into v_author_id from public.theses where id = p_thesis_id;
  if not found then raise exception 'thesis not found'; end if;
  if v_author_id <> v_user_id then raise exception 'only the author of a thesis can link it to another'; end if;

  if not exists (select 1 from public.theses where id = p_target_thesis_id) then
    raise exception 'target thesis not found';
  end if;

  insert into public.thesis_links (thesis_id, target_thesis_id, relation)
    values (p_thesis_id, p_target_thesis_id, p_relation)
    returning * into v_row;
  return v_row;
exception
  when unique_violation then raise exception 'this link already exists';
end;
$$;

-- The human-approve step. is_admin only, same shape as
-- decide_recommendation's own gate. Only acts on a still-pending thesis --
-- once decided, review_thesis() won't flip it again (matches
-- decide_recommendation's "already decided" guard). If approving a
-- thesis whose linked market already resolved by the time a human got to
-- it, stamps called_it/missed_it immediately instead of leaving it stuck
-- unscored forever (the normal path is _settle_market() doing this on
-- resolution, but that only ever sees already-published theses).
create or replace function public.review_thesis(p_thesis_id uuid, p_approve boolean, p_note text default null)
returns public.theses
language plpgsql
security definer
set search_path = public
as $$
declare
  v_is_admin boolean;
  v_row public.theses%rowtype;
  v_market public.markets%rowtype;
begin
  select is_admin into v_is_admin from public.users where id = auth.uid();
  if not coalesce(v_is_admin, false) then raise exception 'admin only'; end if;

  select * into v_row from public.theses where id = p_thesis_id for update;
  if not found then raise exception 'thesis not found'; end if;
  if v_row.status <> 'pending_review' then raise exception 'already reviewed'; end if;

  update public.theses set
    status = case when p_approve then 'published' else 'rejected' end,
    reviewed_by = auth.uid(), review_note = p_note, reviewed_at = now()
    where id = p_thesis_id
    returning * into v_row;

  if p_approve and v_row.market_id is not null then
    select * into v_market from public.markets where id = v_row.market_id;
    if v_market.status = 'resolved' then
      update public.theses set
        result = case when outcome = v_market.winning_outcome then 'called_it' else 'missed_it' end,
        resolved_at = now()
        where id = p_thesis_id
        returning * into v_row;
    end if;
  end if;

  return v_row;
end;
$$;

-- Admin review queue -- SECURITY DEFINER, bypasses theses' own RLS on
-- purpose (same as admin_abuse_queue()), is_admin-gated itself.
create or replace function public.pending_theses()
returns table (
  id uuid, market_id uuid, outcome text, author_id uuid, username text,
  title text, body text, created_at timestamptz
)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_is_admin boolean;
begin
  select is_admin into v_is_admin from public.users where id = auth.uid();
  if not coalesce(v_is_admin, false) then raise exception 'admin only'; end if;

  return query
    select t.id, t.market_id, t.outcome, t.author_id, u.username, t.title, t.body, t.created_at
      from public.theses t join public.users u on u.id = t.author_id
      where t.status = 'pending_review'
      order by t.created_at asc;
end;
$$;

-- ------------------------------------------------- moderation extension --
-- agent_recommendations (v5) only accepted target_type in ('user','market')
-- and a fixed action list. Both are plain CHECK constraints (not part of a
-- returns-table signature), so widening them is a constraint swap, not the
-- DROP FUNCTION dance v16 needed for a column rename.
alter table public.agent_recommendations drop constraint if exists agent_recommendations_target_type_check;
alter table public.agent_recommendations add constraint agent_recommendations_target_type_check
  check (target_type in ('user', 'market', 'thesis'));

alter table public.agent_recommendations drop constraint if exists agent_recommendations_action_check;
alter table public.agent_recommendations add constraint agent_recommendations_action_check
  check (action in ('restrict_user', 'release_user', 'resolve_yes', 'resolve_no', 'approve_thesis', 'reject_thesis'));

create or replace function public.decide_recommendation(p_id uuid, p_approve boolean)
returns public.agent_recommendations
language plpgsql
security definer
set search_path = public
as $$
declare
  v_is_admin boolean;
  v_rec public.agent_recommendations%rowtype;
begin
  select is_admin into v_is_admin from public.users where id = auth.uid();
  if not coalesce(v_is_admin, false) then raise exception 'admin only'; end if;

  select * into v_rec from public.agent_recommendations where id = p_id for update;
  if not found then raise exception 'recommendation not found'; end if;
  if v_rec.status <> 'pending' then raise exception 'already decided'; end if;

  if p_approve then
    if v_rec.action = 'restrict_user' then
      perform public.admin_restrict_user(v_rec.target_id, 24, 'via agent recommendation: ' || v_rec.reason);
    elsif v_rec.action = 'release_user' then
      perform public.admin_restrict_user(v_rec.target_id, 0, 'via agent recommendation: release');
    elsif v_rec.action = 'resolve_yes' then
      perform public.admin_resolve_market(v_rec.target_id, 'YES');
    elsif v_rec.action = 'resolve_no' then
      perform public.admin_resolve_market(v_rec.target_id, 'NO');
    elsif v_rec.action = 'approve_thesis' then
      perform public.review_thesis(v_rec.target_id, true, 'via agent recommendation: ' || v_rec.reason);
    elsif v_rec.action = 'reject_thesis' then
      perform public.review_thesis(v_rec.target_id, false, 'via agent recommendation: ' || v_rec.reason);
    end if;
  end if;

  update public.agent_recommendations set
    status = case when p_approve then 'approved' else 'dismissed' end,
    decided_by = auth.uid(), decided_at = now()
    where id = p_id returning * into v_rec;
  return v_rec;
end;
$$;

-- ------------------------------------------------------- auto-stamping --
-- _settle_market(), unchanged from v15 except for the new block stamping
-- theses.result right after the market row flips to resolved -- only for
-- already-published theses; a still-pending or rejected one never
-- becomes a scored public forecast, resolved or not. Payout amounts/
-- recipients and the resolution_snapshots insert are untouched.
create or replace function public._settle_market(p_market_id uuid, p_winning_outcome text)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_order public.orders%rowtype;
  v_pos public.positions%rowtype;
  v_remaining int;
  v_payout bigint;
  v_market public.markets%rowtype;
  v_implied_price int;
begin
  update public.markets set status = 'resolved', winning_outcome = p_winning_outcome, resolved_at = now()
    where id = p_market_id
    returning * into v_market;

  update public.theses set
    result = case when outcome = p_winning_outcome then 'called_it' else 'missed_it' end,
    resolved_at = now()
    where market_id = p_market_id and status = 'published' and result is null;

  for v_order in select * from public.orders where market_id = p_market_id and status = 'open' for update loop
    v_remaining := v_order.qty - v_order.filled;
    if v_remaining > 0 then
      if v_order.side = 'buy' then
        update public.users set balance = balance + v_order.price::bigint * v_remaining where id = v_order.user_id;
      else
        update public.positions set reserved = greatest(0, reserved - v_remaining)
          where user_id = v_order.user_id and market_id = v_order.market_id and outcome = v_order.outcome;
      end if;
    end if;
    update public.orders set status = 'cancelled' where id = v_order.id;
  end loop;

  for v_pos in select * from public.positions where market_id = p_market_id and shares > 0 for update loop
    v_implied_price := case when v_pos.outcome = 'YES' then v_market.yes_price else v_market.no_price end;
    insert into public.resolution_snapshots (market_id, user_id, outcome, shares, implied_price, winning_outcome)
      values (p_market_id, v_pos.user_id, v_pos.outcome, v_pos.shares, v_implied_price, p_winning_outcome);

    if v_pos.outcome = p_winning_outcome then
      v_payout := v_pos.shares::bigint * 100;
      update public.users set balance = balance + v_payout where id = v_pos.user_id;
    end if;
    update public.positions set shares = 0, reserved = 0
      where user_id = v_pos.user_id and market_id = v_pos.market_id and outcome = v_pos.outcome;
  end loop;
end;
$$;

-- Read helper: published theses (plus the viewer's own pending/rejected
-- ones) for one market, plus the agrees/rebuts edges among them, in one
-- round trip -- the frontend renders the graph from these two arrays
-- rather than N+1 fetching links per thesis.
create or replace function public.theses_for_market(p_market_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object(
    'theses', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', t.id, 'author_id', t.author_id, 'username', u.username, 'alias', u.alias,
        'outcome', t.outcome, 'title', t.title, 'body', t.body, 'status', t.status,
        'result', t.result, 'resolved_at', t.resolved_at, 'created_at', t.created_at
      ) order by t.created_at asc)
      from public.theses t join public.users u on u.id = t.author_id
      where t.market_id = p_market_id and (t.status = 'published' or t.author_id = auth.uid())
    ), '[]'::jsonb),
    'links', coalesce((
      select jsonb_agg(jsonb_build_object(
        'thesis_id', l.thesis_id, 'target_thesis_id', l.target_thesis_id, 'relation', l.relation
      ))
      from public.thesis_links l
      join public.theses t on t.id = l.thesis_id and t.market_id = p_market_id
      join public.theses tt on tt.id = l.target_thesis_id
      where (t.status = 'published' or t.author_id = auth.uid())
        and (tt.status = 'published' or tt.author_id = auth.uid())
    ), '[]'::jsonb)
  );
$$;

-- Realtime -- ThesisSection subscribes to both. If this errors with
-- "already a member", it's already on; check Database -> Replication.
alter publication supabase_realtime add table public.theses, public.thesis_links;
