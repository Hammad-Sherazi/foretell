-- ============================================================================
-- Foretell — schema v21: personalized feed (#10)
--
-- "Followed accounts' theses/signals plus watched markets, as an
-- authenticated home view. Standard feed mechanics."
--
-- Two independent pieces, both new:
--   - public.market_watches: a personal watchlist, mirroring public.follows
--     (v18) exactly in shape (user_id, market_id, watch_market()/
--     unwatch_market()). Unlike follows, this is PRIVATE to the viewer --
--     "who's watching this market" isn't a public social signal the way
--     "who follows this account" is, so RLS is scoped to user_id =
--     auth.uid() rather than select-true.
--   - personalized_feed(): one auth-gated read combining published theses
--     and bot_signals from accounts the caller follows (most recent
--     first, capped at p_limit) with the caller's watched markets
--     (current state, not an activity log -- an activity stream of
--     high-signal events is explicitly #12's job, not this one, so this
--     stays a plain watchlist to avoid duplicating that work).
--
-- Run this AFTER schema_v20_challenges.sql.
-- ============================================================================

create table if not exists public.market_watches (
  user_id uuid not null references public.users(id),
  market_id uuid not null references public.markets(id),
  created_at timestamptz not null default now(),
  primary key (user_id, market_id)
);
create index if not exists market_watches_market_idx on public.market_watches (market_id);

alter table public.market_watches enable row level security;
create policy "own market watches" on public.market_watches for select using (user_id = auth.uid());
-- No insert/delete policy -- watch_market()/unwatch_market() (SECURITY
-- DEFINER) are the only writers.

create or replace function public.watch_market(p_market_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user_id uuid := auth.uid();
begin
  if v_user_id is null then raise exception 'not authenticated'; end if;
  if not exists (select 1 from public.markets where id = p_market_id) then raise exception 'market not found'; end if;
  insert into public.market_watches (user_id, market_id) values (v_user_id, p_market_id)
    on conflict do nothing;
end;
$$;

create or replace function public.unwatch_market(p_market_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if auth.uid() is null then raise exception 'not authenticated'; end if;
  delete from public.market_watches where user_id = auth.uid() and market_id = p_market_id;
end;
$$;

-- 'signal' here means bot_signals specifically, the platform's own
-- established term for that table -- not spectator_predictions, which
-- the brief names separately in #7 and doesn't mention here.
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
           null::int as confidence, t.created_at
      from public.theses t
      join public.follows f on f.followed_id = t.author_id and f.follower_id = v_user_id
      join public.users u on u.id = t.author_id
      left join public.markets m on m.id = t.market_id
      where t.status = 'published'
    union all
    select 'signal' as type, s.id, s.market_id, m.question as market_question,
           s.bot_id as author_id, u.username, u.alias, s.outcome, s.note as headline,
           s.confidence, s.created_at
      from public.bot_signals s
      join public.follows f on f.followed_id = s.bot_id and f.follower_id = v_user_id
      join public.users u on u.id = s.bot_id
      join public.markets m on m.id = s.market_id
  )
  select jsonb_build_object(
    'items', coalesce((
      select jsonb_agg(jsonb_build_object(
        'type', type, 'id', id, 'market_id', market_id, 'market_question', market_question,
        'author_id', author_id, 'username', username, 'alias', alias,
        'outcome', outcome, 'headline', headline, 'confidence', confidence, 'created_at', created_at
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
