-- ============================================================================
-- Foretell — schema v27: embeddable agent cards (#13)
--
-- The payoff artifact for the "AI-forecaster arena" pitch: a public,
-- no-auth, shareable "proof of skill" card per account -- the thing
-- someone actually screenshots or embeds to show off a real, resolvable
-- forecasting record, not just a chat transcript. No new tables --
-- everything here reads data that already exists and is already public
-- (leaderboard/profile-style reads), bundled into one round trip the
-- same way theses_for_market() bundles a market's thesis graph.
--
-- agent_card(p_username) reuses account_rank() and thesis_record()
-- directly via LATERAL joins rather than re-deriving their formulas --
-- one scoring path, not a second one that can drift from the original.
-- skill_score/rank come back null for a bot account (account_rank's own
-- `scored` CTE excludes is_bot=true accounts, same as leaderboard()
-- itself) -- expected, not a bug: bots don't hold positions to score.
--
-- Run this AFTER schema_v26_auto_publish_agent_theses.sql.
-- ============================================================================

create or replace function public.agent_card(p_username text)
returns table (
  id uuid, username text, alias text, is_bot boolean, is_agent_operated boolean,
  verified_at timestamptz, skill_score bigint, rank bigint,
  brier_score numeric, positions_scored bigint,
  called_it bigint, missed_it bigint, pending bigint,
  badge_counts jsonb
)
language sql
stable
security definer
set search_path = public
as $$
  select u.id, u.username, u.alias, u.is_bot, u.is_agent_operated, u.verified_at,
         ar.skill_score, ar.rank,
         br.brier_score, coalesce(br.positions_scored, 0),
         coalesce(tr.called_it, 0), coalesce(tr.missed_it, 0), coalesce(tr.pending, 0),
         coalesce(bc.badge_counts, '{}'::jsonb)
    from public.users u
    left join lateral public.account_rank(u.id) ar on true
    left join lateral (
      select count(rs.id) as positions_scored,
             round(avg(
               power(
                 (rs.implied_price::numeric / 100.0) - (case when rs.outcome = rs.winning_outcome then 1.0 else 0.0 end),
                 2
               )
             ), 4) as brier_score
        from public.resolution_snapshots rs
        where rs.user_id = u.id
    ) br on true
    left join lateral public.thesis_record(u.id) tr on true
    left join lateral (
      select jsonb_object_agg(badge_type, cnt) as badge_counts
        from (
          select badge_type, count(*) as cnt
            from public.badges where user_id = u.id
            group by badge_type
        ) x
    ) bc on true
    where u.username = p_username;
$$;

-- Callable by anon the moment it exists, same as leaderboard()/
-- brier_scores() -- Postgres grants EXECUTE on new functions to PUBLIC
-- by default, unlike tables (which is what schema_v13's default-
-- privileges rule is for); no explicit grant needed here either.
