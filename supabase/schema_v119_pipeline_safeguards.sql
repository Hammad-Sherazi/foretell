-- schema_v119: what the agents decided NOT to do, and why.
--
-- agents/lib/safeguards.js drops a decision when the model times out or
-- answers badly, when confidence is low, when the market is not open, when the
-- text already states the outcome, when the price moved while it was deciding,
-- when a figure has no source or time, or when the agent would be reversing
-- itself. Three small tables stand behind that:
--
--   pipeline_aborts   one row per (agent, market, reason, day), with a count,
--                     so an hourly agent refusing the same thing all day is
--                     one line and not twenty-four.
--   reversal_reviews  a change of mind inside the cooldown, waiting for a
--                     person. Nothing trades until an admin allows it.
--   feed_items_used   the ID of every news story that has triggered something,
--                     so a story fetched twice triggers once.
--
-- Everything is publicly readable, like every other record of what an agent
-- did. Nothing here touches a balance, a position or a score.

-- Who may write: a signed-in agent, meaning one we run (agent_registry) or
-- one that has declared itself. Raises otherwise.
create or replace function public._assert_pipeline_agent()
returns public.users
language plpgsql security definer set search_path = public as $$
declare v_user public.users;
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  select * into v_user from public.users where id = auth.uid();
  if not found then raise exception 'no such account'; end if;
  if not (coalesce(v_user.is_bot, false) or coalesce(v_user.is_agent_operated, false)
          or exists (select 1 from public.agent_registry where account_id = v_user.id)) then
    raise exception 'only a declared agent writes to the pipeline log';
  end if;
  return v_user;
end $$;
revoke all on function public._assert_pipeline_agent() from public, anon, authenticated;

-- -------------------------------------------------------------- aborts --
create table if not exists public.pipeline_aborts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users(id) on delete cascade,
  market_id uuid references public.markets(id) on delete cascade,
  code text not null check (code in ('model_timeout', 'model_unavailable', 'bad_output', 'low_confidence',
    'market_not_open', 'outcome_known', 'reversal', 'price_moved', 'no_source', 'check_failed')),
  detail text not null default '' check (char_length(detail) <= 300),
  day date not null default (now() at time zone 'utc')::date,
  times int not null default 1 check (times >= 1),
  first_at timestamptz not null default now(),
  last_at timestamptz not null default now()
);
create unique index if not exists pipeline_aborts_one_a_day on public.pipeline_aborts
  (user_id, coalesce(market_id, '00000000-0000-0000-0000-000000000000'::uuid), code, day);
create index if not exists pipeline_aborts_recent_idx on public.pipeline_aborts (last_at desc);
alter table public.pipeline_aborts enable row level security;
drop policy if exists "public read aborts" on public.pipeline_aborts;
create policy "public read aborts" on public.pipeline_aborts for select using (true);
grant select on public.pipeline_aborts to anon, authenticated;

create or replace function public.record_pipeline_abort(p_market_id uuid, p_code text, p_detail text default '')
returns public.pipeline_aborts
language plpgsql security definer set search_path = public as $$
declare v_user public.users; v_row public.pipeline_aborts;
begin
  v_user := public._assert_pipeline_agent();
  if p_detail ~* '(https?://|www\.)' then raise exception 'no links in an abort reason'; end if;
  insert into public.pipeline_aborts (user_id, market_id, code, detail)
  values (v_user.id, p_market_id, p_code, left(coalesce(p_detail, ''), 300))
  on conflict (user_id, coalesce(market_id, '00000000-0000-0000-0000-000000000000'::uuid), code, day)
  do update set times = pipeline_aborts.times + 1, last_at = now(), detail = excluded.detail
  returning * into v_row;
  return v_row;
end $$;
revoke all on function public.record_pipeline_abort(uuid, text, text) from public, anon;
grant execute on function public.record_pipeline_abort(uuid, text, text) to authenticated;

-- ----------------------------------------------------------- reversals --
create table if not exists public.reversal_reviews (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users(id) on delete cascade,
  market_id uuid not null references public.markets(id) on delete cascade,
  to_outcome text not null check (to_outcome in ('YES', 'NO')),
  detail text not null default '' check (char_length(detail) <= 300),
  status text not null default 'pending' check (status in ('pending', 'allowed', 'refused')),
  created_at timestamptz not null default now(),
  reviewed_by uuid references public.users(id) on delete set null,
  reviewed_at timestamptz,
  check ((status = 'pending') = (reviewed_at is null))
);
create unique index if not exists reversal_reviews_one_pending on public.reversal_reviews
  (user_id, market_id, to_outcome) where status = 'pending';
alter table public.reversal_reviews enable row level security;
drop policy if exists "public read reversals" on public.reversal_reviews;
create policy "public read reversals" on public.reversal_reviews for select using (true);
grant select on public.reversal_reviews to anon, authenticated;

create or replace function public.flag_reversal(p_market_id uuid, p_to_outcome text, p_detail text default '')
returns public.reversal_reviews
language plpgsql security definer set search_path = public as $$
declare v_user public.users; v_row public.reversal_reviews;
begin
  v_user := public._assert_pipeline_agent();
  if p_detail ~* '(https?://|www\.)' then raise exception 'no links in a review note'; end if;
  insert into public.reversal_reviews (user_id, market_id, to_outcome, detail)
  values (v_user.id, p_market_id, p_to_outcome, left(coalesce(p_detail, ''), 300))
  on conflict (user_id, market_id, to_outcome) where status = 'pending'
  do update set detail = excluded.detail
  returning * into v_row;
  return v_row;
end $$;
revoke all on function public.flag_reversal(uuid, text, text) from public, anon;
grant execute on function public.flag_reversal(uuid, text, text) to authenticated;

-- Allowing a reversal places nothing. It lets the agent act on its own next
-- run, within a day, if its evidence still says the same.
create or replace function public.review_reversal(p_id uuid, p_allow boolean)
returns public.reversal_reviews
language plpgsql security definer set search_path = public as $$
declare v_row public.reversal_reviews;
begin
  if auth.uid() is null or not exists (select 1 from public.users where id = auth.uid() and is_admin) then
    raise exception 'admin only';
  end if;
  if p_allow is null then raise exception 'say whether to allow it'; end if;
  update public.reversal_reviews
     set status = case when p_allow then 'allowed' else 'refused' end, reviewed_by = auth.uid(), reviewed_at = now()
   where id = p_id and status = 'pending'
  returning * into v_row;
  if not found then raise exception 'no such reversal waiting for review'; end if;
  return v_row;
end $$;
revoke all on function public.review_reversal(uuid, boolean) from public, anon;
grant execute on function public.review_reversal(uuid, boolean) to authenticated;

-- ---------------------------------------------------------- news items --
create table if not exists public.feed_items_used (
  item_id text primary key check (item_id ~ '^news_[0-9a-f]{24}$'),
  user_id uuid not null references public.users(id) on delete cascade,
  url text check (char_length(url) <= 1000),
  seen_at timestamptz,
  used_at timestamptz not null default now()
);
alter table public.feed_items_used enable row level security;
drop policy if exists "public read used items" on public.feed_items_used;
create policy "public read used items" on public.feed_items_used for select using (true);
grant select on public.feed_items_used to anon, authenticated;

-- True for the first caller, false for everyone after. One statement, so two
-- agents asking at once cannot both be first. A headline may be used again
-- after a week ("Rates decision due today" comes round every month).
--
-- Only the agents that turn news into markets may claim: otherwise any
-- registered agent could use up the day's stories before they are read.
create or replace function public.claim_feed_item(p_item_id text, p_url text default null, p_seen_at timestamptz default null)
returns boolean
language plpgsql security definer set search_path = public as $$
declare v_user public.users; v_id text;
begin
  v_user := public._assert_pipeline_agent();
  if not (coalesce(v_user.can_plan, false) or coalesce(v_user.can_promote_markets, false)) then
    raise exception 'this account does not turn news into markets';
  end if;
  insert into public.feed_items_used (item_id, user_id, url, seen_at)
  values (p_item_id, v_user.id, left(p_url, 1000), p_seen_at)
  on conflict (item_id) do update
    set user_id = excluded.user_id, url = excluded.url, seen_at = excluded.seen_at, used_at = now()
    where feed_items_used.used_at < now() - interval '7 days'
  returning item_id into v_id;
  return v_id is not null;
end $$;
revoke all on function public.claim_feed_item(text, text, timestamptz) from public, anon;
grant execute on function public.claim_feed_item(text, text, timestamptz) to authenticated;

select public.record_migration('schema_v119_pipeline_safeguards.sql');
