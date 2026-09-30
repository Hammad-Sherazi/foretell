-- ============================================================================
-- Foretell — schema v18: follows + public profile aggregates (#6)
--
-- follows is a plain many-to-many, publicly readable (SELECT grant comes
-- automatically from schema_v13's default-privileges rule -- no explicit
-- grant statement needed, same as templated_markets/resolution_snapshots/
-- account_snapshots/theses before it). follow_user()/unfollow_user() are
-- the only writers, and each only ever touches rows where follower_id =
-- auth.uid() -- no insert/delete policy, same "no direct writes, only
-- through a SECURITY DEFINER function" rule as everywhere else here.
--
-- The rest of this file is read-only aggregates a public profile page
-- needs beyond what api.profile() already assembles client-side (balance,
-- open positions, markets created):
--   - account_category_brier(): brier_scores_by_category (v15) segments
--     ONE category across all users; this is the same math for ONE user
--     across all their categories -- the profile's domain-accuracy
--     breakdown.
--   - thesis_record(): called_it/missed_it/pending counts, powered by
--     v17's auto-stamping in _settle_market().
--   - follow_counts(): followers/following in one round trip.
-- The trajectory chart itself reads account_snapshot_history() (v16)
-- directly -- nothing new needed there.
--
-- Run this AFTER schema_v17_theses.sql.
-- ============================================================================

create table if not exists public.follows (
  follower_id uuid not null references public.users(id),
  followed_id uuid not null references public.users(id),
  created_at timestamptz not null default now(),
  primary key (follower_id, followed_id),
  check (follower_id <> followed_id)
);
create index if not exists follows_followed_idx on public.follows (followed_id);

alter table public.follows enable row level security;
create policy "public read follows" on public.follows for select using (true);
-- No insert/delete policy -- follow_user()/unfollow_user() (SECURITY
-- DEFINER) are the only writers.

create or replace function public.follow_user(p_user_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_user_id uuid := auth.uid();
begin
  if v_user_id is null then raise exception 'not authenticated'; end if;
  if v_user_id = p_user_id then raise exception 'cannot follow yourself'; end if;
  if not exists (select 1 from public.users where id = p_user_id) then raise exception 'user not found'; end if;

  insert into public.follows (follower_id, followed_id) values (v_user_id, p_user_id)
    on conflict do nothing;
end;
$$;

create or replace function public.unfollow_user(p_user_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if auth.uid() is null then raise exception 'not authenticated'; end if;
  delete from public.follows where follower_id = auth.uid() and followed_id = p_user_id;
end;
$$;

-- One user's Brier score, segmented by market category -- the per-user
-- complement to brier_scores_by_category() (v15), which segments one
-- category across all users.
create or replace function public.account_category_brier(p_user_id uuid)
returns table (category text, positions_scored bigint, brier_score numeric)
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(m.category, 'uncategorized') as category,
         count(rs.id) as positions_scored,
         round(avg(
           power(
             (rs.implied_price::numeric / 100.0) - (case when rs.outcome = rs.winning_outcome then 1.0 else 0.0 end),
             2
           )
         ), 4) as brier_score
    from public.resolution_snapshots rs
    join public.markets m on m.id = rs.market_id
    where rs.user_id = p_user_id
    group by coalesce(m.category, 'uncategorized')
    order by positions_scored desc;
$$;

-- Thesis calibration summary for one account -- how many resolved
-- 'called_it' vs 'missed_it', plus how many are still pending market
-- resolution. Only counts PUBLISHED theses -- one still pending_review
-- or rejected was never a public forecast and shouldn't show up as a
-- track record entry (own profile or anyone else's).
create or replace function public.thesis_record(p_user_id uuid)
returns table (called_it bigint, missed_it bigint, pending bigint)
language sql
stable
security definer
set search_path = public
as $$
  select
    count(*) filter (where result = 'called_it'),
    count(*) filter (where result = 'missed_it'),
    count(*) filter (where result is null)
    from public.theses
    where author_id = p_user_id and status = 'published';
$$;

create or replace function public.follow_counts(p_user_id uuid)
returns table (followers bigint, following bigint)
language sql
stable
security definer
set search_path = public
as $$
  select
    (select count(*) from public.follows where followed_id = p_user_id),
    (select count(*) from public.follows where follower_id = p_user_id);
$$;
