-- ============================================================================
-- Foretell — schema v22: badges (#11)
--
-- "Computed, not manually assigned: 'contrarian' (correct against
-- consensus), 'first mover' (earliest to a position that became
-- consensus), category specialist (top-N in a domain's accuracy
-- ranking). Store as a computed view, recomputed on the snapshot
-- cadence from #4, not live on every page load."
--
-- All three are computed from theses (v17) and brier_scores_by_category()
-- (v15), not from resolution_snapshots -- resolution_snapshots' implied
-- price is captured at SETTLEMENT, not at whenever the position was
-- actually opened, so it can't tell you what "consensus" looked like at
-- the moment someone made their call. theses.price_at_submission (new
-- column here) fixes that specifically for theses: the market's own
-- price for the argued outcome at the moment submit_thesis() ran.
--
--   - contrarian: a published, called_it thesis where the crowd gave the
--     argued outcome <= 35% at submission time. One badge per qualifying
--     (user, market) -- distinct on picks the most-contrarian thesis if
--     an account published more than one qualifying thesis on the same
--     market.
--   - first_mover: the single earliest published, called_it thesis per
--     market on the winning side -- whoever was first to publicly call
--     what the market eventually settled on.
--   - category_specialist: top 3 per category by brier_scores_by_
--     category() (v15), minimum 3 scored positions so one lucky call
--     doesn't earn it.
--
-- recompute_badges() is deliberately ungated (no auth.uid() check), same
-- pattern as snapshot_accounts() (v16)/prune_rate_events() (v4) --
-- deterministic, touches no money, safe to call from an unauthenticated
-- cron. Full delete-then-reinsert each run, same reasoning as
-- snapshot_accounts()'s on-conflict-do-update: simplicity over avoiding
-- a full table rewrite at this project's scale. Wired into
-- api/cron/maintenance.js's existing daily run, same cadence
-- snapshot_accounts() already uses -- "the snapshot cadence from #4" is
-- literally that cron.
--
-- Run this AFTER schema_v21_personalized_feed.sql.
-- ============================================================================

alter table public.theses add column if not exists price_at_submission int;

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
  v_price int;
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
    v_price := case when p_outcome = 'YES' then v_market.yes_price else v_market.no_price end;
  end if;

  insert into public.theses (market_id, outcome, author_id, title, body, price_at_submission)
    values (p_market_id, p_outcome, v_user_id, trim(p_title), trim(p_body), v_price)
    returning * into v_row;
  return v_row;
end;
$$;

create table if not exists public.badges (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users(id),
  badge_type text not null check (badge_type in ('contrarian', 'first_mover', 'category_specialist')),
  category text,                          -- category_specialist only
  market_id uuid references public.markets(id), -- contrarian/first_mover only
  detail jsonb not null default '{}',
  computed_at timestamptz not null default now(),
  unique (user_id, badge_type, category, market_id)
);
create index if not exists badges_user_idx on public.badges (user_id);

alter table public.badges enable row level security;
create policy "public read badges" on public.badges for select using (true);
-- No insert/update/delete policy -- recompute_badges() (SECURITY
-- DEFINER) is the only writer.

create or replace function public.recompute_badges()
returns int
language plpgsql
security definer
set search_path = public
as $$
declare
  v_count int;
begin
  delete from public.badges;

  insert into public.badges (user_id, badge_type, market_id, detail)
    select distinct on (author_id, market_id)
           author_id, 'contrarian', market_id,
           jsonb_build_object('price_at_submission', price_at_submission, 'title', title)
      from public.theses
      where status = 'published' and result = 'called_it'
        and price_at_submission is not null and price_at_submission <= 35
      order by author_id, market_id, price_at_submission asc;

  insert into public.badges (user_id, badge_type, market_id, detail)
    select author_id, 'first_mover', market_id, jsonb_build_object('title', title, 'created_at', created_at)
      from (
        select *, row_number() over (partition by market_id order by created_at asc) as rn
          from public.theses
          where status = 'published' and result = 'called_it'
      ) ranked
      where rn = 1;

  insert into public.badges (user_id, badge_type, category, detail)
    select id, 'category_specialist', category,
           jsonb_build_object('brier_score', brier_score, 'positions_scored', positions_scored)
      from (
        select b.*, row_number() over (partition by category order by brier_score asc) as rn
          from public.brier_scores_by_category(null, 10000) b
          where positions_scored >= 3
      ) ranked
      where rn <= 3;

  select count(*) into v_count from public.badges;
  return v_count;
end;
$$;
