-- schema_v110_topic_pages.sql
--
-- Cricket and AI get their own pages, and a match stops trading when it
-- starts. Four parts:
--
--   1. topic_updates: what is new in a subject. Match results and fixtures,
--      AI leaderboard positions, headlines with a link to the publisher.
--   2. A market can say when trading stops, separately from when it settles.
--   3. stalled_markets() counts from when a market should have SETTLED.
--   4. Two new signal agents in the lane list.

-- ---- 1. what is new in a subject ---------------------------------------

create table if not exists public.topic_updates (
  id uuid primary key default gen_random_uuid(),
  topic text not null check (topic in ('ai', 'cricket')),
  kind text not null check (kind in ('fixture', 'result', 'ranking', 'milestone', 'news')),
  -- Where this came from, in the source's own terms: 'match:123', 'text:1',
  -- or an article's address. One row each, so a fixture becomes its result
  -- instead of appearing twice.
  key text not null check (char_length(key) between 1 and 500),
  title text not null check (char_length(title) between 1 and 300),
  detail text check (char_length(detail) <= 500),
  url text,
  source text not null check (char_length(source) between 1 and 120),
  event_at timestamptz not null,
  data jsonb not null default '{}'::jsonb,
  recorded_by uuid references public.users(id) on delete set null,
  updated_at timestamptz not null default now(),
  unique (topic, key)
);
create index if not exists topic_updates_feed_idx on public.topic_updates (topic, kind, event_at desc);

comment on table public.topic_updates is
  'What the site shows on its AI and cricket pages. Facts and publishers'' own headlines with links, never our opinion.';

alter table public.topic_updates enable row level security;
drop policy if exists topic_updates_public_read on public.topic_updates;
create policy topic_updates_public_read on public.topic_updates for select using (true);
revoke all on public.topic_updates from anon, authenticated;
grant select on public.topic_updates to anon, authenticated;
grant all on public.topic_updates to service_role;

drop trigger if exists topic_updates_reject_non_web_urls on public.topic_updates;
create trigger topic_updates_reject_non_web_urls
  before insert or update on public.topic_updates
  for each row execute function public.reject_non_web_url_columns('url');

-- The only way in. Open to accounts already trusted to open markets: they
-- publish questions under the platform's name today, and this is less.
-- Each row stands alone, so one odd headline does not lose a day's results.
create or replace function public.record_topic_updates(p_topic text, p_items jsonb)
returns int
language plpgsql
security definer
set search_path = public
as $$
declare
  v_item jsonb;
  v_done int := 0;
begin
  if not exists (
    select 1 from public.users
     where id = auth.uid() and is_agent_operated and can_propose_markets and verified_at is not null
  ) then
    raise exception 'only a verified agent that may open markets can post topic updates';
  end if;
  if p_topic not in ('ai', 'cricket') then
    raise exception 'unknown topic %', p_topic;
  end if;
  if jsonb_typeof(p_items) is distinct from 'array' or jsonb_array_length(p_items) > 100 then
    raise exception 'items must be a list of at most 100';
  end if;

  for v_item in select * from jsonb_array_elements(p_items) loop
    begin
      insert into public.topic_updates as t
        (topic, kind, key, title, detail, url, source, event_at, data, recorded_by)
      values
        (p_topic, v_item ->> 'kind', v_item ->> 'key', left(v_item ->> 'title', 300),
         left(v_item ->> 'detail', 500), v_item ->> 'url', v_item ->> 'source',
         coalesce((v_item ->> 'at')::timestamptz, now()),
         coalesce(v_item -> 'data', '{}'::jsonb), auth.uid())
      on conflict (topic, key) do update
        set kind = excluded.kind, title = excluded.title, detail = excluded.detail,
            url = excluded.url, source = excluded.source, event_at = excluded.event_at,
            data = excluded.data, recorded_by = excluded.recorded_by, updated_at = now()
        -- A finished match stays finished, whatever an older read says.
        where not (t.kind = 'result' and excluded.kind = 'fixture');
      v_done := v_done + 1;
    exception when check_violation or not_null_violation or invalid_datetime_format
                or datetime_field_overflow or raise_exception then
      continue;
    end;
  end loop;

  delete from public.topic_updates
   where topic = p_topic and kind in ('news', 'fixture') and event_at < now() - interval '14 days';
  return v_done;
end;
$$;
revoke all on function public.record_topic_updates(text, jsonb) from public, anon;
grant execute on function public.record_topic_updates(text, jsonb) to authenticated, service_role;

-- One page's worth, in one request.
create or replace function public.topic_page(p_topic text)
returns jsonb
language sql
stable
set search_path = public
as $$
  with u as (select * from public.topic_updates where topic = p_topic),
  shape as (
    select kind, event_at, data, jsonb_build_object(
      'kind', kind, 'title', title, 'detail', detail, 'url', url, 'source', source,
      'at', event_at, 'data', data) as j
    from u)
  select jsonb_build_object(
    'topic', p_topic,
    'updated_at', (select max(updated_at) from u),
    'fixtures', coalesce((select jsonb_agg(j order by event_at) from (
       select * from shape where kind = 'fixture' and event_at > now() - interval '12 hours'
       order by event_at limit 12) x), '[]'::jsonb),
    'results', coalesce((select jsonb_agg(j order by event_at desc) from (
       select * from shape where kind = 'result' order by event_at desc limit 12) x), '[]'::jsonb),
    -- The newest edition of each board only: a board that lost a position
    -- would otherwise keep showing the old occupant of it.
    'rankings', coalesce((select jsonb_agg(j order by data ->> 'board', (data ->> 'position')::int) from (
       select s.*, max(event_at) over (partition by data ->> 'board') as newest
         from shape s where kind = 'ranking') x where event_at = newest), '[]'::jsonb),
    'milestones', coalesce((select jsonb_agg(j order by event_at desc) from (
       select * from shape where kind = 'milestone' order by event_at desc limit 6) x), '[]'::jsonb),
    'news', coalesce((select jsonb_agg(j order by event_at desc) from (
       select * from shape where kind = 'news' order by event_at desc limit 15) x), '[]'::jsonb)
  );
$$;
revoke all on function public.topic_page(text) from public;
grant execute on function public.topic_page(text) to anon, authenticated, service_role;

-- ---- 2. trading can stop before a market settles -----------------------
--
-- A match is answered in public from the first ball, but closes_at was always
-- copied from resolves_at, so orders were accepted all the way through it and
-- scored as forecasts. The market's own params now say when to stop. This
-- fires before the trigger that copies resolves_at (triggers run in name
-- order), and that one only fills a blank.
create or replace function public._set_trading_close()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_close timestamptz;
begin
  begin
    v_close := (new.params ->> 'trading_closes_at')::timestamptz;
  exception when others then
    v_close := null;
  end;
  if v_close is not null then
    update public.markets set closes_at = least(v_close, new.resolves_at)
     where id = new.market_id and closes_at is null;
  end if;
  return new;
end;
$$;
revoke all on function public._set_trading_close() from public, anon, authenticated;

drop trigger if exists templated_markets_a_trading_close on public.templated_markets;
create trigger templated_markets_a_trading_close
  after insert on public.templated_markets
  for each row execute function public._set_trading_close();

-- ---- 3. late means late to settle --------------------------------------
--
-- Re-emitted from schema_v81 with one change in two places: measured from
-- closes_at, every match still being played would be reported as stuck.
create or replace function public.stalled_markets()
returns table (
  market_id uuid,
  question text,
  category text,
  template text,
  closes_at timestamptz,
  hours_overdue numeric,
  responsible_username text,
  responsible_is_registered_agent boolean,
  forecasters int
)
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if not exists (select 1 from public.users where id = auth.uid() and is_admin) then
    raise exception 'admin only';
  end if;

  return query
  select
    m.id,
    m.question,
    m.category,
    tm.template,
    m.closes_at,
    round(extract(epoch from (now() - greatest(m.closes_at, tm.resolves_at))) / 3600.0, 1),
    coalesce(u.alias, u.username),
    -- Whether anything is even scheduled to fix this. A stalled market whose
    -- creator has no enabled registry row will never resolve itself however
    -- long anyone waits, and that is a different problem from an agent that
    -- ran and failed. Read as a plain boolean, so no registry text can leak
    -- through it -- the same guarantee schema_v68's agent_stall_days() makes
    -- by returning an int.
    exists (
      select 1 from public.agent_registry r
      where r.account_id = m.creator_id and r.enabled
    ),
    coalesce(p.participants, 0)
  from public.markets m
  left join public.templated_markets tm on tm.market_id = m.id
  left join public.users u on u.id = m.creator_id
  left join lateral (
    select participants from public.market_participants() mp where mp.market_id = m.id
  ) p on true
  where m.status = 'open'
    and m.closes_at is not null
    and now() > greatest(m.closes_at, tm.resolves_at) + make_interval(hours => public.resolution_grace_hours())
  order by m.closes_at asc;
end;
$$;
revoke all on function public.stalled_markets() from public, anon;
grant execute on function public.stalled_markets() to authenticated;

-- ---- 4. lanes ----------------------------------------------------------
-- Re-emitted from schema_v108 with two pairs added.
create or replace function public.signal_handler_categories()
returns table (handler text, category text)
language sql
immutable
as $$
  values ('crypto-signal', 'crypto'),
         ('finance-signal', 'finance'),
         ('news-signal', 'news'),
         ('policy-signal', 'policy'),
         ('sports-signal', 'sports'),
         ('sports-odds-signal', 'sports'),
         ('weather-signal', 'weather'),
         ('weather', 'weather'),
         ('generic-crypto-signal', 'crypto'),
         ('race-forecaster', 'race'),
         ('cricket-signal', 'cricket'),
         ('weather-nws-signal', 'weather'),
         ('crypto-options-signal', 'crypto'),
         ('cricket-odds-signal', 'cricket'),
         ('ai-leaderboard-signal', 'ai')
$$;
revoke all on function public.signal_handler_categories() from public;
grant execute on function public.signal_handler_categories() to anon, authenticated, service_role;

select public.record_migration('schema_v110_topic_pages.sql');
