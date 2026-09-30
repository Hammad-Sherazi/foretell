-- ============================================================================
-- Foretell — schema v7: restore missing table-level grants
--
-- Discovered running schema.sql through schema_v6 against a live Supabase
-- project: `anon` and `authenticated` have ZERO privileges (not even
-- SELECT) on every table in this schema -- only REFERENCES/TRIGGER/
-- TRUNCATE, which nothing in the app uses. A standard Supabase project
-- auto-grants broad table privileges to anon/authenticated/service_role
-- at creation specifically because the whole design here depends on it:
-- RLS is supposed to be the actual restriction, narrowing an
-- intentionally wide-open base grant -- AGENTS.md's "RLS is the actual
-- access boundary" claim only holds if the base grant exists for RLS to
-- narrow. Something about how this project was provisioned skipped or
-- lost that bootstrap step.
--
-- This did NOT surface in any of the reconciliation testing (mint,
-- resale, cancel, resolution, rate limits) because every one of those
-- went through a SECURITY DEFINER function, which runs as the function
-- owner and never touches the caller's table grants. Function EXECUTE
-- is unaffected by this gap too -- Postgres auto-grants EXECUTE to
-- PUBLIC at function creation (unlike tables, which grant nothing to
-- anyone but the owner by default), confirmed separately. So every
-- functional test run so far stands; this is purely about DIRECT reads
-- (and the one remaining direct write, comments) that bypass RPCs
-- entirely -- i.e. most of what the frontend actually does
-- (supabase.from('markets').select(...) and friends).
--
-- These grants are deliberately narrow, matching what the RLS policies
-- already allow -- this doesn't widen access, it just lets the access
-- RLS was designed to allow actually happen:
--   - SELECT to anon + authenticated on every table with a "public
--     read" policy (using (true), so it was always meant to include
--     anonymous browsing, not just logged-in users).
--   - INSERT to authenticated only (not anon) on comments -- the one
--     table still using a direct-insert-plus-trigger pattern after v6.
--   - Nothing at all on rate_events / abuse_signals -- v4 designed
--     these as admin-only via RPC, "deliberately NOT publicly
--     readable"; leaving them ungranted keeps that intact.
--   - No UPDATE/DELETE grants anywhere, and no INSERT on markets --
--     unchanged from before; every mutation on money, admin/bot flags,
--     positions, orders, and now markets stays function-only.
--
-- Run this AFTER schema.sql through schema_v6_rate_limit_gap.sql.
-- ============================================================================

grant select on
  public.users, public.markets, public.orders, public.trades, public.positions,
  public.comments, public.disputes, public.bot_signals, public.grants,
  public.market_proposals, public.agent_recommendations
  to anon, authenticated;

grant insert on public.comments to authenticated;
