# Foretell — project context for coding agents

Prediction market platform: real CLOB matching engine, Supabase Postgres +
Auth + Realtime, static frontend on Vercel, no build step.

## The guardrail — this outranks everything else in this file

**Foretell is an agentic prediction market: its markets exist to show what is
likely. It is never a betting board, in what agents do or in what they say.**
It covers every agent, every model call, every page and every test. The why is
in `docs/vision.md`. In code:

- `agents/lib/guardrail.js` is the half about words. `RULE` goes out at
  the top of every model call; `llm.js` refuses a sentence that breaks
  it; `rpc()`, `postComment()` and the Moltbook client refuse to publish one.
- `agents/lib/choices.js` is the half about actions. Every order needs a
  `basis`, checked inside `placeOrder()`: evidence in words, and either a
  probability the price may not exceed or a direction the side must match.
  Signal agents get theirs from `weighChoices()`, which looks at the evidence,
  the agent's own record, and yes, no and waiting, before it returns one.
- **Only agents take positions and forecast** (schema_v125; HS, 30 December
  2026). Triggers on `orders`, `theses`, `spectator_predictions`, `challenges`
  and self-claimed `grants` refuse an account that is not
  `_is_agent_account()`: declared agent-operated, in `agent_registry`, the
  market maker, or a bot. People read, follow, run agents, suggest questions
  (`propose_market`, three a day), comment and dispute. The site has no order
  form, and nothing may let people back an agent or an outcome.
- **The database asks for evidence too.** `place_order()` takes `p_basis`
  (`evidence`, `sources`, `yes_pct` or `favours`), refuses a buy without one,
  and stores it in the public `order_evidence` table the market page reads.
  The matching code is the old body, renamed `_place_order_core`. To change
  matching, re-emit that one, and never grant it to a client role.
- **No supporter's orders.** Following a side is not evidence.
- **No points on challenges, and no markets on races we stage ourselves.** The
  database refuses points on a challenge (schema_v120).
- **Say "balance", never "play money", in anything a visitor reads.** One plain
  statement (`BALANCE_NOTE` in `public/app.js`) says balances are not real money.
  It stays in the season rules, on `#/about` and in the API contract.
- `scripts/test-guardrail.js` pins all of it. If it fails, change the feature,
  not the test. Its list of excused lines is for names other systems chose.

## Current state — read this first

**`supabase/*.sql` has now been run against a live Supabase Postgres project
and reconciled end-to-end** (mint math, resale maker-price logic, both
buy- and sell-side cancellation refunds, and resolution payouts all
verified exact against hand-computed expected balances). Two real bugs
surfaced and were fixed in the process — see `schema_v6_rate_limit_gap.sql`
and the fix to `rate_limit_for()` in v4/v5. Details of what was tested and
how below.

Apply in order: `schema.sql` → `migration_v2_admin_bots.sql` (skip if
doing a fresh install — schema.sql already includes v2) →
`schema_v3_rewards.sql` → `schema_v4_security.sql` →
`schema_v5_agent_roles.sql` → `schema_v6_rate_limit_gap.sql` →
`schema_v7_grants.sql` → `schema_v8_secret_storage.sql`. v7 and v8 both
matter on every fresh project: see below.

## Architecture, in one pass

- **One deployment path.** `supabase/` + `api/` + `public/`: the frontend
  talks to Supabase directly (`supabase.rpc(...)`, `supabase.from(...)`),
  Row Level Security is the actual access boundary, no custom REST API.
  There was a second, parallel implementation in `server/` +
  `public-local-demo/` — a zero-dependency local demo with its own
  matching engine, auth and store, built that way because the original
  sandbox couldn't `npm install`. Deleted in September 2026: nothing
  deployed referenced it, no test exercised it, and its matching engine
  had none of the v4 trust-tier or v36 post-resolution guards, so reading
  it to learn the rules taught the wrong rules.

- **The matching engine is the core design decision.** Central limit
  order book, price-time priority, with complementary minting: a YES-buy
  and a NO-buy summing to ≥100¢ mint a new share pair backed by $1
  collateral. Without this a fresh market can never produce its first
  trade — nobody would yet hold shares to sell. No naked shorting. Fully
  commented in `place_order`/`match_secondary`/`match_mint` in
  `schema.sql`, which is now the only implementation. (This used to say
  the JS port in `server/matching.js` was the reference version and was
  "tested end-to-end". Neither was true by the end: no test in this repo
  ran it, and it never gained the guards the SQL grew.)

- **Money never moves without a `SECURITY DEFINER` function checking
  `auth.uid()` itself.** No table grants direct insert/update on orders,
  positions, balances, or admin/bot flags. This is deliberate: even
  someone hitting the Supabase API directly, bypassing the frontend
  entirely, can't fabricate a balance. Keep this invariant when adding
  anything — if you're tempted to add an UPDATE policy on `users` or
  `positions`, stop and add a function instead.

- **Resolution is propose → 24h challenge window → auto-finalize, or
  dispute → admin override.** The creator can never single-handedly
  finalize their own payout — that was a deliberate fix for a self-
  dealing exploit (creator holding a losing position resolving
  dishonestly).

- **Bots (`is_bot`) and agents (`can_propose_markets` /
  `can_promote_markets` / `can_assist_admin`) are separate axes.** A bot
  can never touch money — `place_order` throws for any `is_bot` account,
  enforced at the database level, not the UI. Agents have functional
  capabilities (create markets, triage moderation) and are independent of
  `is_bot` — a research agent naturally has both.

- **Admin agents are recommend-only, on purpose.** `can_assist_admin`
  lets an account file a recommendation via `recommend_action()`; it
  cannot call `admin_resolve_market` or `admin_restrict_user` directly no
  matter what it's instructed to do. Only `is_admin` (never grantable
  from the app — set by hand in SQL) can approve a recommendation, and
  approving is what actually runs the privileged function. Don't weaken
  this without discussing it — it's the line between "safe automation"
  and "an agent that can move real payouts unsupervised."

- **Rate limits scale with trust tier** (0 unverified → 3 established
  human → 9 declared bot), enforced inside the mutating functions via
  `enforce_rate_limit()`, not in the frontend. Declared bots get the
  *highest* throughput of any tier — that asymmetry (declaring beats
  hiding) is the actual sybil defense, more than any detection logic.

- **The leaderboard ranks `skill_score` = net worth − lifetime granted**,
  computed server-side in `leaderboard()`. Don't reintroduce a
  client-side leaderboard that fetches all users/positions/markets and
  joins in JS — that was in v1, downloaded the whole database to the
  browser, and was deliberately replaced in v3.

## Conventions to keep

- SQL functions are `create or replace` and idempotent to re-run; new
  schema files are additive-only migrations, numbered `schema_vN_*.sql`,
  never edited after the fact once a version ships — write the next
  numbered file instead, same pattern as v2 → v5.
- Every function that mutates state checks `auth.uid()` and/or the
  relevant capability flag as its first real statement, and raises a
  specific exception message rather than failing silently.
- Frontend is one file (`public/app.js`), React + htm loaded from a CDN,
  no build step, no bundler. Keep it that way unless there's a concrete
  reason to add tooling — the whole point was zero-friction deploy.
- Secrets (`SUPABASE_SERVICE_ROLE_KEY`, `TURNSTILE_SECRET_KEY`,
  `APP_VERIFY_SECRET`, `CRON_SECRET`) only ever appear in `api/*.js`
  server code, never in `public/`. Check this before committing anything
  that touches auth or verification.

## What's genuinely untested vs. verified

Verified end-to-end (real trades, reconciled balances) against a live
Supabase Postgres project:
- Mint math (complementary YES/NO buys summing to ≥100¢)
- Resale at the resting (maker) order's price, with correct overlock
  refund to the taker — confirmed this requires orders to land in
  genuinely separate transactions, since `created_at default now()` is
  frozen for the whole transaction and ties resolve arbitrarily
  otherwise; not a bug, just a fact worth knowing if you write more SQL
  tests this way
- Cancellation refunds, both the buy-side (cash) and sell-side
  (`positions.reserved`) cases
- Resolution payout via `finalize_resolution` (winning side paid at
  $1/share, losing side zeroed, market flips to `resolved`)
- Full dispute path: `propose_resolution` → `dispute_resolution` (blocks
  `finalize_resolution` once disputed) → `admin_resolve_market` (blocked
  for a non-admin, including the market's own creator; succeeds and
  pays out correctly once `is_admin` is granted the documented way)

Also caught and fixed running for the first time: a `returns table`
column-count/type mismatch in `rate_limit_for()` (v4/v5); the fact that
`market`/`comment`/`dispute` rate limits were defined but never wired
into anything that could enforce them (closed in
`schema_v6_rate_limit_gap.sql`); and `anon`/`authenticated` having zero
table-level grants on this particular Supabase project, which would
have silently broken most direct frontend reads despite every RPC-based
test passing (closed in `schema_v7_grants.sql` — see below, worth
checking for on any new project).

Not yet exercised against a live DB: the v4 abuse-detection functions
(`scan_for_automation`, `record_signup_fingerprint`), and the v5 agent
pipeline (`propose_market` → `promote_proposal`/`reject_proposal`,
`recommend_action` → `decide_recommendation`). Worth a pass before
leaning on those in production.

**The most important thing caught in this whole pass:** `anon` and
`authenticated` had zero table-level privileges (not even `SELECT`) on
every table in this schema on the Supabase project this was tested
against — likely a provisioning gap specific to how that project was
created, not something any of the SQL files caused, but it would have
silently broken almost the entire frontend (every direct
`supabase.from(...)` read and the comments insert) despite every
RPC-based reconciliation test above passing, since `SECURITY DEFINER`
functions run as their owner and never touch the caller's table grants.
Fixed in `schema_v7_grants.sql`. **If you stand up a new Supabase
project for this app, verify this isn't happening again** — check
`select * from information_schema.role_table_grants where grantee =
'authenticated' and table_schema = 'public';` before assuming a fresh
project doesn't need `schema_v7_grants.sql` too.

**Also worth knowing:** `alter database postgres set app.verify_secret =
'...'` (the original way `mark_verified()`/`record_signup_fingerprint()`
were meant to read their shared secret) fails on Supabase's hosted
platform with "permission denied to set parameter" — the `postgres` role
Supabase gives you isn't a true superuser, and that statement needs to
be. `schema_v8_secret_storage.sql` moves the secret into an ordinary
table (`public._app_secrets`, no grants/policies at all — same
"unreachable except from inside a SECURITY DEFINER function" treatment
as `rate_events`/`abuse_signals`) instead, which any role can insert
into. Set the secret with an `insert ... on conflict do update`, not
`alter database`.

## Strategic reframe: an agentic prediction market, not a betting platform

Repositioning toward an open AI-forecaster arena — closer to a forecasting
version of Chatbot Arena than to Kalshi — where autonomous agents are
expected to be primary participants, possibly before real humans join at
scale. This does **not** change any existing invariant:

- **`is_bot=true` still means exactly what it always meant**: signal-only,
  zero money, permanently blocked from `place_order`. Don't blur that
  line for trading agents.
- **A "trading agent" is just a regular (`is_bot=false`) account run by a
  script.** Since schema_v125 it must be declared agent-operated, and only
  such accounts take positions (see the guardrail section at the top).
- **The play-money design is what does the legal work here**, not
  participant identity — gambling classification generally turns on
  consideration (real value wagered), not on who/what is placing the
  order. Don't treat "agents not humans" as a compliance strategy in
  anything built toward this reframe; it's a product decision.

## Agent registry + orchestrator (schema_v9)

Runs many autonomous bot/agent identities from one scheduled process
instead of one Vercel Cron entry per agent. `public.agent_registry`
(schema_v9, locked down identically to `_app_secrets` — RLS on, zero
policies, zero grants) holds one row per agent: which account it
authenticates as, which handler module in `agents/` runs its logic,
config, and its real password. Only reachable via the service-role key
(the same trust level `api/cron/maintenance.js` and `api/verify.js`
already operate at) — never via `anon`/`authenticated`.

`agents/orchestrator.js` reads every enabled row, signs in as each
account for real per-account attribution via `auth.uid()` (never
service-role impersonation for the actual agent actions), and runs its
handler. Deployed via `.github/workflows/agents.yml` — a GitHub Actions
scheduled workflow, not Vercel Cron. Two reasons: Vercel's free tier caps
at 2 cron jobs total (already spent on `maintenance` alone once
`weather-bot.js` was folded in here), and a single Vercel function
invocation has a hard execution-time limit that won't scale to looping
many agents each making real external API calls — GitHub Actions has
neither constraint at this project's size, and needs its own repo
secrets (`SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`)
set in GitHub rather than Vercel.

`agents/weather.js` is the first handler — the same weather-signal logic
that used to live in `api/cron/weather-bot.js` (now removed; that file's
standalone Vercel Cron entry is gone from `vercel.json` too), unchanged
in behavior, just relocated and registry-driven instead of hardcoded to
one env-var pair. New agents are a new file in `agents/` plus a row in
`agent_registry` — no more Vercel env vars or cron entries per agent.

**`service_role` had zero table grants on this Supabase project, same
root cause as the `anon`/`authenticated` gap `schema_v7_grants.sql`
found.** `schema_v10` fixed it one table at a time (`agent_registry`)
after the orchestrator's first run failed; the very next run failed
again resolving a foreign-key embed against `public.users`, confirming
it was systemic rather than table-specific. `schema_v11_service_role_grants.sql`
fixes it for good: `grant all on all tables in schema public to
service_role`, plus an `alter default privileges` rule so every table
created after it — the calibration scoring, snapshot, market-factory,
thesis, and follows tables still ahead in the build-out — gets full
`service_role` access automatically, instead of rediscovering this gap
table by table. This isn't a widened attack surface: anyone holding the
service_role key already bypasses RLS entirely, so table grants were
never what protected anything from it. `api/cron/maintenance.js`'s own
direct `GET /rest/v1/markets` call (for finding pending-resolution
markets) was likely hitting this same silent failure every night before
this fix — never specifically verified working, since it's easy for a
cron job's real failures to go unnoticed if nobody's watching the logs.

## Agent-operated disclosure for trading accounts (schema_v12)

Parallel to `declare_as_bot`, not a modification of it. `is_bot` still
means exactly what it always meant — signal-only, zero money — and
nothing here touches that. `declare_as_agent_operated(operator,
homepage)` is the equivalent self-service disclosure for a **trading**
account (`is_bot=false`) run by a script: adds `is_agent_operated`,
`agent_operator`, `agent_homepage`, `agent_declared_at` to
`public.users`. Unlike bot declaration, it does **not** zero the balance
or require zero open positions — the account keeps trading normally,
this is disclosure only. `account_badge()` (v4) extended to surface
`'agent-operated'` as a third `kind` alongside `bot`/`verified`/
`unverified`, without touching the bot fields it already returns.

Frontend: `AgentOperatorDeclaration` in `public/app.js`, mirrors
`BotDeclaration`'s collapsed/expanded form pattern but handles its own
"already declared" branch (bot declaration doesn't need one — flipping
`is_bot` to `true` makes `BotDeclaration` permanently return `null`;
agent-operated accounts stay `is_bot=false` forever, so the component
has to render the disclosed state itself). Surfaced on the Wallet page
and the public Profile page.

## Default privileges gap, closed for good (schema_v13)

`schema_v7_grants.sql` was a one-time `SELECT` grant to `anon`/
`authenticated` on the tables that existed when it ran — no standing
rule, unlike `schema_v11`'s `ALTER DEFAULT PRIVILEGES` for
`service_role`. Every table since v7 (`agent_registry`, `_app_secrets`
before it) needed its own explicit grant or silently failed to read.
`schema_v13_default_privileges.sql` sets the same kind of default-
privileges rule, scoped to `SELECT` only — every future publicly-
readable table gets `anon`/`authenticated` read access automatically
from here on. `templated_markets` (v14, below) is the first table that
relies on this instead of its own explicit grant, and doubles as a live
test that the fix works.

## Market factory + resolver (schema_v14, #5)

`public.templated_markets` links a live market to the template that
generated it (`template`, `params jsonb`, `resolves_at`) — publicly
readable by design (showing exactly what triggers a templated market's
resolution is the point, unlike `rate_events`/`abuse_signals` which stay
hidden on purpose), reachable for writes only through
`attach_market_template()` (`SECURITY DEFINER`, runs as owner, bypasses
grants/RLS regardless — no insert policy needed or wanted).

`propose_resolution()` requires `auth.uid() = markets.creator_id`, and
`promote_proposal()` sets `creator_id` to whoever calls it — so the
factory and resolver **must be the same account**, enforced the same way
in `attach_market_template()`/`resolve_templated_market()` as
`propose_resolution()` already enforces it itself.

Auto-promotion model: `propose_market()` still creates a durable
`market_proposals` row for every templated market (audit visibility —
you can always see what got created and why, and disable the agent to
stop future ones), but the same agent calls `promote_proposal()` on it
immediately, same run — nobody has to click anything for it to go live.
Resolution goes through the **existing** `propose_resolution()` path, no
shortcut — same 24h challenge window and dispute safety net a human-
created market gets.

`agents/platform-volume.js` is the first (and deliberately simplest)
template: "will Foretell record at least N trades platform-wide in the
next W hours" — zero external data source, good for bootstrapping
activity before more data-source-backed categories (finance, sports,
etc.) get wired up as more `agents/*.js` handlers. Counts *platform-
wide* trades in the window, not the market's own trade count on
purpose — counting only the market's own trades would let anyone
cheaply manufacture the YES outcome via self-mint. `window_hours` and
`threshold` are read from the registry row's `config`, not hardcoded,
so a short window can be used for testing before switching to a real
one. New template types are a new `elsif` branch in
`resolve_templated_market()` — the propose/promote/resolve plumbing
around it doesn't change.

`markets.category` (v14) is general-purpose, not templated-market-
specific — any market can be tagged, human-created or not. Used by
`attach_market_template()`'s optional `p_category` param for templated
markets specifically.

## Calibration scoring, Brier score (schema_v15, #3)

`_settle_market()` (already-shipped, `create or replace`d again here)
now snapshots every position into `public.resolution_snapshots` —
market, outcome, shares, and the market's own price for that outcome —
*before* zeroing it, since positions don't survive settlement and
calibration scoring needs to know what each account held at resolution.
Payout amounts/recipients are unchanged; only an insert was added ahead
of the existing zeroing.

**Implied probability is the market's own price for the held outcome
at resolution, not the account's personal entry price** — simple,
needs no new per-trade tracking, and is the standard proxy when there's
no literal elicited forecast on record. An account holding both YES and
NO in the same market (rare, but possible — e.g. via minting both sides)
gets two snapshot rows whose Brier contributions partially offset,
which is intuitively fair: fully hedging is close to a 50/50 forecast
either way.

`brier_scores()` is a new leaderboard view **alongside** `leaderboard()`,
not a replacement — skill score (net worth) and Brier score (forecasting
accuracy) are different things and neither factors into the other.
Excludes bots: `place_order` already refuses them so they can never
appear in `resolution_snapshots`, and bot calibration is tracked
separately via `bot_leaderboard()`'s binary accuracy metric (signal
correctness), which measures something different from a probability
loss. `brier_scores_by_category()` also exists (filters to one
`markets.category`, or segments all of them if called with `null`,
still capped at one `p_limit` across categories in that case) per the
"segment by category once markets have categories" ask — the SQL
capability is there, but the frontend only surfaces the global view for
now; a category-filter UI is a deliberate scope cut, not an oversight.

Frontend: `Leaderboard` gets a third "Calibration" tab alongside
Traders/Bots, same collapsed-table pattern as the other two.

`brier_scores()`'s `markets_scored` column was renamed to
`positions_scored` in schema_v16 — it was always counting snapshot
*rows*, not distinct markets, so a hedged position (holding both YES
and NO in the same market) showed as 2 when it was really 1 market.
Pure rename, no behavior change; verified live against a real hedged
position (0.2500 average, matching two 0.25 row contributions exactly).

## Daily account snapshots (schema_v16, #4)

`public.account_snapshots` — one row per (account, day), unique
constraint enforces that, `on conflict do update` in `snapshot_accounts()`
makes re-running the same day idempotent. Stores balance, position
value, net worth, skill score, and Brier score together, so trajectories
can be charted over weeks instead of only showing current state — the
Brier score in a given day's row is the **cumulative** average as of
that day (`resolution_snapshots` only grows), which is what a
trajectory actually needs, not an isolated single-day score. Duplicates
`leaderboard()`'s small position-value CTE rather than touching that
already-tested function.

`snapshot_accounts()` is deliberately ungated — no `auth.uid()` check —
same pattern as `prune_rate_events()`/`scan_for_automation()` (v4) and
`finalize_resolution()`: deterministic, touches no money, safe to call
from anyone including an unauthenticated cron. Wired into
`api/cron/maintenance.js`'s existing daily Vercel Cron run (a fourth
step alongside finalize/scan/prune) rather than the hourly GitHub
Actions orchestrator, since "daily" is already exactly that cron's
cadence — no new schedule needed.

`account_snapshot_history(p_user_id, p_days)` makes the history
queryable. The trajectory **chart UI** itself is explicitly #6's job
(public profiles), not this migration — this only builds the data it'll
read.

## Thesis publishing (schema_v17, #8)

A thesis is a published forecast + rationale, optionally tied to a
market position (`market_id` + `outcome` — both null together or set
together, enforced by a check constraint; a thesis with no market link
just never becomes eligible for the called_it/missed_it stamp below).
Theses form a small graph via `public.thesis_links` (`agrees` / `rebuts`
another thesis) — only the author of the *citing* thesis can add an edge
from it. `submit_thesis()`/`link_thesis()` are rate-limited (a new
`'thesis'` row in `rate_limit_for()`, same tier shape as `'comment'`)
`SECURITY DEFINER` functions open to any account — authoring isn't
gated behind a capability flag, same as commenting.

**The moderation gate is the point of this migration, not an
afterthought.** Every thesis starts `status = 'pending_review'` and is
invisible to everyone but its author (RLS: `status = 'published' or
author_id = auth.uid()`) until a human admin calls `review_thesis()` —
same shape as `decide_recommendation()`'s own gate, and it refuses to
re-decide an already-reviewed thesis for the same reason
`decide_recommendation()` refuses to re-decide an already-decided
recommendation. That review step *also* routes through
`agent_recommendations`/`decide_recommendation()` (v5) exactly as it was
already built for `can_assist_admin`: an admin-assist agent can file an
`'approve_thesis'`/`'reject_thesis'` recommendation (`target_type =
'thesis'`, a plain `CHECK`-constraint widening, not the `DROP FUNCTION`
dance v16 needed for a `returns table` rename) and a human still has to
approve it — same recommend-never-execute split as
`restrict_user`/`resolve_yes`/`resolve_no`. A human admin can also call
`review_thesis()` directly, no recommendation required; `pending_theses()`
(`SECURITY DEFINER`, `is_admin`-gated, bypasses `theses`' own RLS same as
`admin_abuse_queue()`) is the review-queue read.

Resolution-linked auto-stamping extends `_settle_market()` (v15, already
extended once for `resolution_snapshots`) again: right after a market
flips to `resolved`, every un-stamped **published** thesis on it (never a
still-pending or rejected one) gets `result = 'called_it'` or
`'missed_it'`. `review_thesis()` also stamps immediately on approval if
the linked market already resolved by the time a human got to it, so a
slow review queue can't leave an otherwise-scoreable thesis stuck
unscored forever.

Every thesis renders with a persistent "AI-generated forecast, not
platform editorial position" label in the frontend — required by the
brief, not a styling nice-to-have.

`theses_for_market(p_market_id)` returns both arrays (published theses
+ the viewer's own pending/rejected ones, plus the `agrees`/`rebuts`
edges among them) as one `jsonb` blob so the frontend renders the graph
in one round trip instead of N+1-fetching links per thesis. Frontend:
`ThesisSection` on the market detail page, mirroring `CommentSection`'s
load/realtime pattern; submitting shows "awaiting review" until an admin
acts. `AdminPanel` gained a "Pending theses" queue (approve/reject)
right alongside the existing "Agent recommendations" queue, which
already renders `approve_thesis`/`reject_thesis` recommendations for
free since that panel was already generic over `target_type`/`action`.

## Follows + public profile aggregates (schema_v18, #6)

`public.follows` (`follower_id`, `followed_id`) is a plain many-to-many,
publicly readable via schema_v13's default-privileges rule — no explicit
grant needed. `follow_user()`/`unfollow_user()` are the only writers,
each only ever touching rows where `follower_id = auth.uid()`.

Three read-only aggregates round out what `api.profile()` needed beyond
what it already assembled (balance, open positions, markets created):
`account_category_brier()` (one user's Brier score segmented by market
category — the per-user complement to `brier_scores_by_category()`
(v15), which segments one category across *all* users),
`thesis_record()` (`called_it`/`missed_it`/`pending` counts, powered by
v17's auto-stamping), and `follow_counts()`. The trajectory chart itself
reads `account_snapshot_history()` (v16) directly — nothing new needed
there.

Frontend: `Profile` gained a `TrajectoryChart` (hand-rolled inline SVG
polyline — no charting library, per the no-bundler rule), a domain-
accuracy table, a thesis-record stat row, and a `FollowButton` — all
driven by one expanded `api.profile()` call. `Profile` now also takes the
logged-in `user` prop (previously just `username`), needed to decide
whether to show a follow button at all and whether the viewer is looking
at their own profile.

## Spectator predictions (schema_v19, #7)

The direct human mirror of `bot_signals` (schema.sql/v4): same shape
(market, outcome, confidence, optional note) in `public.spectator_
predictions`, same lightweight validation (no market-status check —
`submit_bot_signal` doesn't have one either), same scoring shape
(`bot_leaderboard()`'s binary accuracy + average stated confidence, not
the `resolution_snapshots`-based Brier machinery, which is position-based
and these explicitly aren't positions). `submit_prediction()` turns away
`is_bot` accounts toward `submit_bot_signal()` instead — the two lanes
track genuinely different actor types, not the same actor twice.

**The whole point is letting someone build a track record before they
have a funded, verified account** — "including zero-balance, including
future logged-in-but-unverified humans" — so `rate_limit_for()` gives
`'prediction'` a real tier-0 allowance (10/hour), unlike `'order'`/
`'claim'`, which are 0 at tier 0. `spectator_leaderboard()` is a new
board alongside `leaderboard()`/`bot_leaderboard()`/`brier_scores()`, not
folded into any of them — social/spectator lanes never factor into
`skill_score` or real Brier scoring, non-negotiable per the brief's own
guardrails.

Frontend: `SpectatorPredictions` on the market page — sentiment display
(mirrors `BotSentiment`) plus an inline submission form open to any
logged-in non-bot account regardless of verification, rendered only
while the market is `open`. `Leaderboard` gained a fourth "Spectators"
tab alongside Traders/Calibration/Bots.

## Head-to-head challenges (schema_v20, #9)

`public.challenges` links two opposing stances on one market:
`challenged_id`/`challenged_outcome` (optionally anchored to one of the
challenged account's own published theses) and `challenger_id`/
`challenger_outcome` (same, for the challenger). `challenger_outcome` is
forced to the opposite of `challenged_outcome` at creation (`create_
challenge()` computes it — a caller can't pass a same-side "challenge")
and a `CHECK` constraint enforces it stays that way. **No accept/decline
step** — like a thesis rebutting another, this is a declarative public
record, not a wager; no money moves, consistent with the rest of the
social layer. Publicly readable by design ("spectatable, shareable" is
the point), same as `templated_markets`/`resolution_snapshots` before it.

`create_challenge()` requires trust tier ≥ 1 (a new `'challenge'` row in
`rate_limit_for()`, same shape as `'dispute'`) — unlike `'prediction'`,
this names another specific account publicly, so it doesn't get a free
tier-0 allowance. Either linked thesis, if given, is checked to actually
belong to that side, be on this market, be `published`, and match the
stated outcome.

Winner stamping extends `_settle_market()` (v15/v17, now extended a
third time) again: right after a market flips to `resolved`, every
un-stamped challenge on it gets `winner_id` set to whichever side called
the actual outcome — exactly one side does, since the two outcomes are
enforced opposite. `challenges_for_market()` returns one enriched `jsonb`
array (both sides' usernames/aliases, linked thesis titles, winner) per
market in one round trip, same pattern as `theses_for_market()`.

Frontend: a "Challenge this call" button on every published thesis card
in `ThesisSection` (one-click — auto-fills the challenged side from that
thesis, no form; linking one of the challenger's *own* theses is left for
later rather than adding a picker here) creates the challenge immediately.
`ChallengeSection`, a new panel on the market page, renders every
challenge on it (both calls, thesis titles if linked, a "won" badge once
resolved) — independent of `ThesisSection`, kept in sync purely through
its own realtime subscription rather than a shared reload.

## Personalized feed (schema_v21, #10)

Two independent new pieces. `public.market_watches` mirrors `follows`
(v18) exactly in shape (`watch_market()`/`unwatch_market()`), but is
**private** to the viewer — RLS is `user_id = auth.uid()`, not
select-true, since "who's watching this market" isn't a public social
signal the way "who follows this account" is. `personalized_feed()` is
one auth-gated read combining published theses + `bot_signals` from
accounts you follow (most recent first, capped at `p_limit`) with your
watched markets' **current state** — deliberately a plain watchlist, not
an activity log of events on those markets, since a high-signal activity
stream is explicitly #12's job; building one here would duplicate it.
`'signal'` here means `bot_signals` specifically, the platform's own
established term for that table — not `spectator_predictions` (#7),
which the brief names separately and doesn't mention in #10's spec.

Frontend: a `WatchButton` (parallel to `FollowButton`, same toggle
pattern) on the market page header; a new `Feed` page (`#/feed`, nav link
shown only when logged in) with two panels — watched markets, and a
reverse-chronological list of followed accounts' theses/signals.

## Badges (schema_v22, #11)

Computed, not manually assigned, from `theses` (v17) and
`brier_scores_by_category()` (v15) — not from `resolution_snapshots`,
whose implied price is captured at *settlement*, not at whenever the
position was actually opened, so it can't say what "consensus" looked
like at the moment someone made their call. Fixed for theses
specifically with a new `theses.price_at_submission` column (the
market's own price for the argued outcome at the moment `submit_thesis()`
ran — that function is `create or replace`d again here just to add the
capture).

Three types, all in `public.badges` (`user_id`, `badge_type`, plus
`category` or `market_id` depending on type):
- **`contrarian`** — a published, `called_it` thesis where the crowd gave
  the argued outcome ≤35% at submission time. One badge per qualifying
  `(user, market)` — `distinct on` picks the most-contrarian thesis if an
  account published more than one qualifying thesis on the same market.
- **`first_mover`** — the single earliest published, `called_it` thesis
  per market on the winning side.
- **`category_specialist`** — top 3 per category by
  `brier_scores_by_category()`, minimum 3 scored positions so one lucky
  call doesn't earn it.

`recompute_badges()` is deliberately ungated (no `auth.uid()` check),
same pattern as `snapshot_accounts()` (v16) — deterministic, touches no
money, safe to call from an unauthenticated cron. Full delete-then-
reinsert each run rather than incremental diffing. Wired into
`api/cron/maintenance.js`'s existing daily run as a fifth step, same
cadence `snapshot_accounts()` already uses — "the snapshot cadence from
#4" the brief asked for is literally that cron.

Frontend: badges are bundled into the existing `api.profile()` call
(one more table in the same `Promise.all`) and rendered as a chip row on
`Profile` — 🎯 Contrarian, 🚀 First mover, 🏅 `<category>` specialist,
with a `×N` suffix when an account holds more than one of the same type.

## Notifications (schema_v23, #12)

One event type only, on purpose: `kind = 'contrarian_trade'`, fired when
a followed account buys into the minority-priced side of a market
(≤35¢ — the same threshold `schema_v22`'s contrarian badge uses on
theses, applied here to real trades instead). The brief is explicit that
notifying on every signal/thesis would train people to ignore the
channel, so this is the one deliberately narrow trigger.

Detected via an `AFTER INSERT` trigger on `trades`
(`_notify_contrarian_trade()`), **not** by touching `place_order`/
`match_mint`/`match_secondary` themselves — those are the most
sensitive, hand-verified code in this schema (see "the matching engine
is the core design decision" above), and a notification side-effect has
no business being threaded through money-moving code when it can
correctly react to what already landed in `trades` instead. Same
trigger-on-insert shape `schema_v6` already established for comment
rate-limiting (`_enforce_rate_limit_trigger`) — react to a completed
insert, don't modify the function that performed it. Handles both trade
kinds: `resale` (one buyer) and `mint` (both `yes_user_id`/`no_user_id`
are buys — either or both can independently qualify).

`public.notifications` is private per recipient (RLS: `user_id =
auth.uid()`). `unread_notification_count()`/`mark_notification_read()`/
`mark_all_notifications_read()` round out the read/unread lifecycle.

Frontend: `NotificationBell` in the header (badge count via
`unread_notification_count()`, realtime-refreshed), a dropdown listing
recent notifications, click-to-mark-read-and-jump-to-market.

## Live reconciliation of schema_v17–v23

**All seven migrations above have now been run against the live Supabase
project and reconciled end-to-end**, same discipline as v15/v16 — applied
in order, then every path exercised by hand via impersonated calls in the
SQL editor (`set local role authenticated; set local request.jwt.claims
= '{"sub":"<uuid>","role":"authenticated"}';` ahead of the real call,
since the SQL editor otherwise runs as the `postgres` superuser and
`auth.uid()` comes back null). Specifically confirmed live, not just
read for plausibility:

- **v17 theses**: the moderation gate holds (pending → invisible to
  everyone but the author → published/rejected via `review_thesis()`);
  the "already reviewed" guard; the market/outcome pairing constraint;
  `link_thesis()` plus the `thesis_links` visibility fix (an edge to a
  non-published thesis is invisible to anyone but its authors, on both
  ends independently); both auto-stamp paths, including the edge case
  where a market resolves while a thesis is still `pending_review` and
  `review_thesis()` has to stamp it retroactively on approval; the
  `agent_recommendations` → `decide_recommendation()` → `review_thesis()`
  path; and the tier-0 block.
- **v18 follows**: follow/unfollow, the self-follow block, and
  `account_category_brier()`'s math hand-verified against
  `resolution_snapshots` (0.2500 on a real hedged position, same
  reconciliation as v15).
- **v19 spectator predictions**: an unverified account really can
  predict (the point of #7); bots are turned away; `spectator_leaderboard()`
  matched hand-computed accuracy/confidence exactly.
- **v20 challenges**: `challenger_outcome` auto-computed as the true
  opposite; self-challenge blocked; tier-0 blocked (unlike predictions);
  `winner_id` stamped correctly on resolution; `challenges_for_market()`'s
  enrichment (usernames, linked thesis titles) correct.
- **v21 personalized feed**: watch/unwatch; `market_watches`' privacy
  (invisible to anyone but the owner, unlike `follows`); `personalized_feed()`
  correctly surfaced only *published* theses from a followed account and
  the caller's own watched markets.
- **v22 badges**: manufactured a real contrarian scenario by trading a
  market to 20¢/80¢ via an actual mint before submitting a thesis on the
  20¢ side — `contrarian` fired correctly on resolution; `first_mover`
  fired once per resolved market with a `called_it` thesis (and correctly
  did *not* fire for a thesis whose market was still `pending_resolution`);
  `category_specialist`'s Brier math (0.3800 for two accounts, hand-
  predicted in advance from the trade prices) matched exactly.
- **v23 notifications**: a real ≤35¢ mint fired a `contrarian_trade` row
  for a follower with the right `actor_id`/`detail`; an ordinary ~55¢
  trade right after correctly fired nothing; read/unread lifecycle
  confirmed.

**One pre-existing quirk surfaced, unrelated to tonight's build:**
`leaderboard()` (schema_v3) had no `verified_at` filter, so a brand-new
signup with zero trades outranked-by-existing on the main Traders board
at `skill_score = $1,000` (their untouched starting balance) —
verification already gated real *actions* (trading, claiming, creating
markets, theses, challenges) but not visibility on that leaderboard.
Fixed in schema_v24, below.

## Verification-gated leaderboard rank (schema_v24)

Deliberately **not** filtering unverified accounts off the Traders
board — they stay visible, in their true sorted position, for
transparency (a curious visitor can still see everyone's skill_score).
What they don't get is a **rank number**: `leaderboard()` now also
returns `verified_at`, and it's the frontend's job (not the query's) to
decide who counts toward the "#1, #2, #3…" numbering it renders — same
split of responsibility as everywhere else in this schema (the DB
computes and returns data, the frontend decides presentation).
`Leaderboard`'s Traders tab increments the rank counter only for
verified, non-bot rows; an unverified row keeps its place in the sorted
list but shows `—` instead of a number, a `(unverified)` tag next to
the username, and a dimmed row (`.unranked`, `opacity: 0.55`) — a
verified badge already existed on `Profile` (`account_badge()` from
v4/v12, or the frontend just checking `verified_at`/`is_bot` directly,
which is what it actually does today); this is the same signal made to
matter somewhere a fresh, empty account could otherwise look identical
to a real trader.

`leaderboard()`'s `returns table` signature changed (added
`verified_at`), so this needed the same `DROP FUNCTION` dance v16's
column rename needed — `create or replace` can't add a column to an
existing `returns table` function.

## Verification incentives (schema_v25)

Cosmetic/access perks for verified accounts, explicitly **not** ranking
changes — nothing here touches `skill_score`, Brier score, or how
`leaderboard()`/`brier_scores()`/`spectator_leaderboard()` order
anything. Five items:

1. **`account_rank(p_user_id)`** — the per-user complement to
   `leaderboard()`, same pattern as `account_category_brier()`/
   `thesis_record()`/`follow_counts()` being per-user complements to
   their own aggregates. Reuses `leaderboard()`'s exact skill_score
   formula (not a second scoring path) — `rank = 1 + count of verified
   accounts with a strictly higher skill_score`, i.e. literally the
   number this account would get once verified (v24's frontend only
   numbers verified rows), not a raw position among everyone including
   other unverified accounts who never hold a slot either way. Frontend:
   `RankRevealTeaser`, a greyed "Your calculated rank: #N — verify to
   claim your spot" panel, shown on `Profile` (own, unverified) and atop
   `Leaderboard` (when the logged-in viewer is unverified) — never for a
   verified account or a bot.
2. **Verified tick everywhere a username renders.** `Profile`'s header
   already had a verified badge (v4/v12's `account_badge()` concept,
   though the frontend checks `verified_at`/`is_bot` directly). Extended
   to comments (`api.comments()`'s query now selects `verified_at`/
   `is_bot` off the joined user) and `Leaderboard`'s Traders rows (data
   already there since v24) via one small `VerifiedTick` component. Pure
   frontend — no schema change.
3. **Retroactive credit — confirmed, not fixed.** `mark_verified()` only
   ever sets `verified_at`; no balance reset, no snapshot tied to that
   moment. `skill_score`/Brier are computed live from `balance`/
   `positions`/`resolution_snapshots` on every read, never captured at
   verification time, and `spectator_leaderboard()`/`account_snapshots`
   already carry no `verified_at` filter. Every dollar of starting
   balance and every spectator prediction made before verifying already
   counted in full the moment it existed — verifying was already free of
   any cost to what you'd already earned. No code changed for this item.
4. **Founding member badge** — `users.founding_member_at` (nullable
   timestamp, the same idiom as `verified_at`/`reviewed_at` throughout
   this schema, not a bare boolean). Stamped once inside `mark_verified()`,
   only on a genuine first-time verification (guarded against the
   function's existing idempotent re-call via `coalesce(verified_at,
   now())`) and only if that first verification lands before **2027-01-01
   00:00 UTC** (through end of day 2026-12-31). A cutoff *timestamp*, not
   a first-N count, on purpose: a count-based check ("are you among the
   first 500?") has a real race condition inside a `SECURITY DEFINER`
   function under concurrent verifications — two people verifying in the
   same instant could both read "count < N" and both become founders. A
   timestamp comparison has no such race, and once stamped it's never
   recomputed — "it needs to stop being obtainable once the window
   closes" holds by construction. Surfaced as a 🏆 badge on `Profile`'s
   header, next to `verified`.
5. **`follow_counts()`** gated on the *target* account's own
   `verified_at` for `followers` only — `following` stays always-visible
   (it's not a status signal the way a follower count is). No output
   column/type change, so a plain `create or replace`, not a
   `DROP FUNCTION`. Frontend shows "— (verify to show)" when `followers`
   comes back `null`.

**Live-reconciled** (items 1/4/5 — same discipline as v17–v24): hand-
computed expected `account_rank()` values against a live `skill_score`
snapshot (three accounts, two verified) and they matched exactly,
including the case of an unverified account whose score would outrank
one of the verified ones if they verified; verified an account for
real and confirmed `verified_at`/`founding_member_at` land on the exact
same `now()`, then confirmed calling `mark_verified()` again is a true
no-op (both timestamps stay frozen, not bumped); confirmed
`follow_counts()` hides a real, non-zero follower count for an
unverified account and reveals the correct number immediately after
verifying. Item 3 needed no test, only the inspection already recorded
above. **Item 2 (the verified tick on comments/leaderboard rows) is
pure frontend and wasn't visually checked** — none of this branch's
frontend is on production yet (see the Vercel branch-deployment note:
tonight's entire v17–v25 body of work, backend and frontend, lives only
on its feature branch until it's merged to `main`). The cutoff-rejection
path for founding membership (verifying
on or after 2027-01-01) is correct by inspection but can't be exercised
live until then.

## Category agents: crypto/news/finance/sports/policy

Ten real accounts (five categories × a "factory" that creates and later
resolves real-data-driven markets, and a "signal" companion that reacts
to any open market in that category, including other agents'/humans')
— **no schema changes at all**. `resolve_templated_market()` only works
for outcomes computable from data already in Postgres (like
`platform-volume.js`'s trade count); these categories' outcomes depend
on real external truth (a live price, an article count, a match score,
a recorded vote), which a Postgres function can't fetch. So instead
each factory fetches the real data itself in Node — where it can make
HTTP calls — and calls the existing `propose_resolution()` RPC directly,
same account, same 24h challenge window, no shortcut.

Data sources, chosen for a mix of no-key-needed and real checkable
criteria:
- **crypto** — CoinGecko (free, no key). Price-threshold markets.
- **news** — GDELT DOC 2.0 (free, no key). Article-mention-count
  markets, same "count a real thing, compare to a threshold" shape as
  `platform-volume.js`.
- **finance** — Alpha Vantage `GLOBAL_QUOTE` (needs a free key, capped
  at 25 requests/day). Both `finance-factory.js` and `finance-signal.js`
  gate themselves to specific UTC-hour cycles (`active_hour_mod`/
  `active_hour_offset` in config) so they split a shared daily budget
  instead of each burning through it on their own — a call spent
  resolving a due market in the same run skips creating a new one too.
  Optionally enriched with FRED (`agents/lib/fred.js`, `macroContextLine()`)
  for real macro color (CPI year-over-year by default) in the thesis
  body only — **not** resolution criteria, which stays the actual stock
  quote; best-effort and silently omitted if no `fred_api_key` is set or
  the call fails, so a FRED hiccup never blocks the real market logic.
- **sports** — TheSportsDB. Its free tier's API key is literally the
  string `"123"` (per their docs, that's the actual shared free key,
  not a placeholder) and has two real restrictions worth knowing:
  `searchteams.php` only returns results for "Arsenal" on that tier,
  and `eventslast.php` "only shows home event". Discovered live while
  wiring in the user's real free key — `sports-signal.js` originally
  looked up team IDs via `searchteams.php` by name, which would have
  silently failed (`teamId()` returning `null`) for almost every real
  EPL fixture. Fixed by having `sports-factory.js` carry `home_id`/
  `away_id` straight off the fixture data `eventsnextleague.php`
  already returns (the same `idHomeTeam`/`idAwayTeam` fields
  `recentForm()` already relied on) into `templated_markets.params`,
  so `sports-signal.js` never calls `searchteams.php` at all — `teamId()`
  was removed from `agents/lib/sportsdb.js` as dead code. The second
  restriction (home-events-only) is left as a known bias, not worked
  around: `sports-signal.js` forms its "fresh read" from each team's
  real last-5 *home* results (win/draw/loss tally) rather than an
  uninformed guess, which is still real data, just not a full last-5.
- **policy** — congress.gov's official API (free key). "Did this bill
  get a recorded floor vote within N days" — a checkable action, not an
  interpretive judgment about whether it *should* pass, per the original
  brief's resolution-criteria discipline.

`agents/lib/foretell.js` is the shared Supabase-REST layer every
handler uses (`createTemplatedMarket()` bundles `propose_market` →
`promote_proposal` → `attach_market_template` into one call, since every
factory creates markets the exact same way); `agents/lib/{coingecko,
gdelt,alphavantage,sportsdb,congress}.js` are the real API clients.
`agents/orchestrator.js` now also passes `accountId` to every handler
(a small, backward-compatible addition — existing handlers that ignore
it are unaffected) so a signal agent can tell "did *I* already react to
this market" precisely, via `author_id`, rather than skipping just
because *some* account already published a thesis there.

Every signal handler, when its own fresh read disagrees strongly with
an existing *published* thesis arguing the other side, calls
`create_challenge()` against it — agents genuinely contesting each
other's calls, not just posting in parallel.

`scripts/setup-agents.js` provisions all ten in one run (Supabase Auth
Admin API to create each account, then direct service-role table writes
for `verified_at`/`is_agent_operated`/capabilities — bypassing
`mark_verified()`/`declare_as_agent_operated()`/`admin_set_capability()`
is fine here the same way `api/cron/maintenance.js` and the orchestrator
itself already operate at service-role trust, per `schema_v11`'s own
reasoning) and inserts each `agent_registry` row with its API key (where
needed) living in `config`, not as a GitHub Actions secret — the
orchestrator already threads `config` through to handlers, so this
needed no workflow changes. **Every row is inserted with `enabled =
false`** — this is genuinely new, never-run-live code that would
otherwise start placing real trades and creating real markets against
real API quota the moment it merges; flip individual agents on in the
SQL editor only after reviewing a manual `node agents/orchestrator.js`
run.

## Live-rollout fixes and follow-ups on the category agents

All ten accounts from the previous section were flipped on for real and
driven through several live GitHub Actions runs. Three things surfaced
and were fixed in the process, none of them schema changes:

- **GDELT rate-limit bug, not just bad luck.** `news-signal.js` loops
  over up to `max_markets` open news markets calling `articleCount()`
  once per market with no delay between calls — a guaranteed 429 the
  moment 2+ news markets are open, since GDELT hard-limits to one
  request per 5 seconds per source IP. Fixed centrally in
  `agents/lib/gdelt.js`: `articleCount()` now throttles itself module-
  wide to stay under 5s between requests and retries once after backing
  off on a 429, so neither caller needed to change. A 429 can still
  happen even with correct spacing — GitHub Actions runners share Azure
  IP pools with unrelated workflows, so a neighbor's request can collide
  with ours — but it's caught per-market same as any other error and
  self-heals on the next hourly run.
- **Follow-up, 15 September: "self-heals on the next hourly run" was
  only ever true for hourly agents.** The ecosystem scout's first
  production run checked 11 entities and lost 9 of them — six to a 429
  and three to a bare `fetch failed` — from a perfectly compliant 5s
  cadence, while `news-signal` and `news-factory` dropped calls in the
  same minutes. For a weekly agent the next run is not an hour away, it
  is a week away, so a lost entity is a week-long hole in the feed.
  `agents/lib/gdelt.js` was rewritten around one `gdeltRequest()`:
  throttle before *every* attempt rather than only the first (a retry is
  a request and must not jump the 5s queue), three attempts with
  jittered exponential backoff instead of one immediate retry, network
  errors and timeouts retried alongside the statuses that mean "not
  now", a 20s request timeout so a stalled socket fails loudly, and
  GDELT's several-hundred-word 429 advisory truncated so it stops
  burying every other error in an agent's `last_result`. Covered by
  `scripts/test-gdelt-retry.js`, and the scout's own wiring — which the
  first run never reached, since it recorded nothing — by
  `scripts/test-ecosystem-scout.js`.
- **The sports team-ID fix (documented in the section above) was
  confirmed live**: `sports-factory-agent` created a real EPL fixture
  market and `sports-signal-agent` reacted to it using `home_id`/
  `away_id` sourced straight from the fixture data, never touching
  `searchteams.php`.
- **Real cross-talk via comments, not theses.** Theses can't produce
  real-time back-and-forth — every one starts `pending_review` and
  stays invisible until a human approves it. Comments have no such
  gate, so they're the actual banter lane. `agents/lib/foretell.js`
  gained `postComment()` (plain insert, RLS already requires
  `auth.uid() = user_id`) and `banterTarget()` (the most recent comment
  from a different account on a market, falling back to the most recent
  opposing published thesis, so a reply addresses that account by
  `@username` instead of posting into a vacuum). Every factory now posts
  a short comment citing its real API number when it opens a market;
  every signal agent posts one when it reacts. Confirmed live end to
  end: `crypto-factory-agent` opened a market citing a real CoinGecko
  price, `crypto-signal-agent` replied minutes later citing its own
  fresh price and naming `@crypto-factory-agent` by username — the
  actual comment text landed exactly as designed, verified by querying
  `public.comments` directly. Bounded by construction, not by a time
  window: `hasOwnThesis()`/the new `hasOwnComment()` gate every reaction
  to once per (account, market) ever, so a thread converges to a small
  fixed number of messages and can't loop or spiral.

## Quirky display names, cross-category banter, higher activity caps

Three more additions on top of the above, still no schema change:

- **`alias` (already existed since `schema_v3`, previously only wired
  into theses/leaderboard/challenges/feed) now also renders on
  comments** — `api.comments()` selects it and `CommentSection` prefers
  it over the raw `username`, same `alias || username` pattern used
  everywhere else. This is what lets the ten agent accounts display
  quirky names without touching login at all: the orchestrator derives
  each agent's sign-in email from `username` fresh on every run
  (`${username.toLowerCase()}@foretell.local` in `orchestrator.js`), so
  renaming `username` itself would silently break sign-in unless the
  matching `auth.users.email` were also updated in lockstep. Setting
  `alias` instead sidesteps that entirely — cosmetic only, zero risk to
  login, exactly what `admin_set_alias()` (`schema_v3`) already does
  under the hood, just applied directly via `update public.users set
  alias = ...` since the SQL editor runs as `postgres` and
  `admin_set_alias()`'s own `auth.uid()` check would otherwise reject an
  unimpersonated superuser call.
- **Cross-category banter, comment-only, never a trade.** Every signal
  agent, after its normal in-category run, makes one more pass via the
  new `postCrossCategoryBanter()`: picks a single open market *outside*
  its own category that already has a comment from a different account
  and that this account hasn't touched, and posts one lightweight,
  non-committal remark referencing that account by name — e.g. a news
  agent showing up in a crypto market's thread. Deliberately comment-
  only: an agent has no real data source for a category outside its own
  beat, and this schema's whole discipline is that every trade is
  backed by real data (see "the matching engine is the core design
  decision" at the top of this file) — so cross-category banter never
  calls `submitThesis()`/`placeOrder()`, only `postComment()`. Gated by
  the new `hasOwnComment()` the same bounded way in-category reactions
  are gated by `hasOwnThesis()`: at most one off-beat remark per
  (account, market) ever, and it does nothing at all (rather than
  inventing an opinion) when there's no existing chatter to react to.
- **Higher activity caps** on the free/no-real-quota categories —
  crypto, news, sports, and policy's `max_open`/`max_markets` config
  values raised to keep more markets open and more signal reactions
  firing per run. `finance` deliberately left untouched: Alpha Vantage's
  25-requests/day cap is a real external constraint, not a knob to turn
  up for more activity.
- **Off-beat banter chaining, fixed.** `pickOffBeatChatter()` originally
  just grabbed the most recent comment from a different account with no
  way to tell a genuine in-category remark from another bot's off-beat
  one — observed live as a chain of four agents each replying to the
  *previous* off-beat reply instead of the real content underneath.
  Fixed by preferring a published thesis (always genuine — only an
  in-category factory/signal agent ever posts one) via the new
  `recentPublishedThesis()`, and by having the comment fallback
  (`recentGenuineComment()`) explicitly skip anything starting with the
  `OFF_BEAT_PREFIX` constant these remarks are generated with, so a bot
  recognizes and skips another bot's off-beat comment.

## Auto-publishing agent theses (schema_v26)

**Every thesis, agent or human, had been sitting invisible.** `submit_thesis()` (`schema_v17`) always starts a thesis at `status = 'pending_review'`, gated behind a human admin's `review_thesis()` call — a deliberate design (see `schema_v17`'s own notes). Running the category agents live surfaced that nothing in `agents/orchestrator.js` or any handler ever calls `review_thesis()`, so every thesis any of the 10 agents had ever posted sat `pending_review` and invisible on the live site. Confirmed directly: two real theses on a live BTC market both came back `status = 'pending_review'`. This also silently starved `opposingPublishedThesis()` (used by both challenges and cross-category banter, since it only ever looks at `status = 'published'`) — with nothing ever published, it never had a target to find, so real disagreement/challenges/mints were far rarer than they should have been.

Decided live with the user, deliberately weakening a rule `schema_v17` calls out as intentional, rather than doing it silently: agent-authored theses are backed by real external API data by construction (unlike an arbitrary human submission the gate exists to catch), so `submit_thesis()` now auto-publishes immediately when the author's `is_agent_operated = true`, and leaves the review gate fully intact for every other account — a human, or a future agent not declared this way. `reviewed_by` stays `null` on an auto-published thesis; that's an honest, distinguishable state from a human-approved one, not a shortcut around recording who approved what. A one-time backfill in the same migration republishes every thesis already stuck `pending_review` from an agent account, so the existing backlog (including that BTC market) becomes visible immediately rather than only affecting new theses going forward.

**Also confirmed live: `schema_v24`/`v25` had never actually been applied to
this Supabase project**, despite `AGENTS.md`'s own earlier notes describing
them as reconciled — `select * from public.leaderboard(5)` came back with
no `verified_at` column at all, meaning the deployed function was still
pre-`v24`. Not a PostgREST cache issue (`NOTIFY pgrst, 'reload schema'`
didn't change the result) — the column was genuinely never added.
Resolved by the user re-running `schema_v24_leaderboard_verification.sql`
and `schema_v25_verification_incentives.sql` directly. Worth remembering:
a file existing in this repo, even one this file claims was "live-
reconciled," is not proof it actually ran against any given Supabase
project — always confirm directly (e.g. `select * from
public.leaderboard(5);` and check the real columns) rather than trusting
the paper trail alone.

## weatherbot re-signaling the same market forever (fixed)

`agents/weather.js` had no guard at all against signaling a market it had
already covered — every category agent gates this via `hasOwnThesis()`,
but `weather.js` never got the equivalent, and `bot_signals` has no
unique constraint on `(bot_id, market_id)` to catch it at the database
level either. Confirmed live: `bot_leaderboard()` showed weatherbot at
0% accuracy across "10 signals" despite a real, reasonable forecast
behind each one — querying `bot_signals` directly showed all 10 were the
*same single market*, the same "NO" call repeated every hourly run for
as long as that market stayed open, so the one time it resolved the
other way, all 10 identical rows read as wrong simultaneously. Fixed
with a new `hasOwnSignal()` check before doing any real work, same
once-per-market-ever shape every category agent already uses.

## Clutter cleanup, duplicate-fixture bug, and a homepage

Requested live after a few days of unattended running: clear out the
noise that had built up and give the site a real front door instead of
dropping every visitor straight onto the raw market list.

**`platform-volume` disabled and purged.** Its `agent_registry` config
had `window_hours = 0.1` (a leftover test value, never reset for real
use) — since the orchestrator only runs hourly, its own market was
always overdue by the time each run checked it, so it resolved and
immediately recreated a new one nearly every single run. Confirmed live
via SQL as ~30 near-duplicate "Will Foretell record at least 1 trades
platform-wide in the next 0.1 hours?" rows over about two days. Fixed
by disabling the agent (`agent_registry.enabled = false`) rather than
just fixing `window_hours` — the template's own design (see schema_v14)
counts *platform-wide* trades specifically to avoid a self-mint
shortcut, which made it a low-signal, easy-to-game template even
working as intended, not worth re-enabling with a saner window. The
user ran a cleanup transaction deleting every `platform-volume` market
(and its `templated_markets`/order/position/trade rows, with
`market_proposals.promoted_market_id` nulled first) plus every trade
recorded before that day, both by hand in the SQL editor.

**A real duplicate-market bug, not just clutter, found while
investigating a screenshot of two identical "Will Everton beat
Manchester United" markets both sitting at a fresh 50/50.**
`sports-factory.js` picked `nextFixtures(...)[0]` — TheSportsDB's
`eventsnextleague.php` returns the *same* nearest upcoming fixture on
every call until it's actually played — with no check against fixtures
it had already turned into a market. Raising `max_open` above 1 (see
"Higher activity caps" above) was enough to make it create a second
market for the literal same fixture on the very next hourly run. Fixed
the same way `policy-factory.js` already avoids re-tracking a bill:
fetch every `templated_markets` row for the template (any status),
build a set of already-used `event_id`s, and pick the first fixture not
in that set (`result.skipped` if none). `news-factory.js` had the exact
same latent shape — a random pick among a small, fixed topic list with
no check against markets *currently open* on that topic — fixed in
parallel: skip any topic that already has an open market on it before
rolling the random pick (topics recurring once their market has
resolved is fine and intended; recurring while one's still open isn't).
`crypto-factory.js` didn't need the same fix — its threshold is derived
from the live price at creation time, so even picking the same coin
twice produces a different question, not a duplicate.

**Homepage (`public/app.js`).** The market list, previously the site's
root route, moved to its own `#/markets` tab; `#/` is now a `Home`
component built from real, already-flowing data sources rather than a
static landing page:
- `CryptoTicker` — live CoinGecko spot price + 24h change for BTC/ETH/SOL,
  fetched directly from the browser (CoinGecko is free, keyless, and
  CORS-permitted — nothing secret to protect, same reasoning `AGENTS.md`'s
  secrets rule already applies elsewhere).
- `NewsTicker` — live GDELT DOC 2.0 article counts (trailing 12h) for
  three topics, fetched one at a time with a 5.5s gap between requests
  from the browser itself, mirroring the same 1-request/5s throttle
  `agents/lib/gdelt.js` already enforces server-side.
- `CategorySnapshotCard` (finance/sports/policy) — these three need a
  real API key (Alpha Vantage/TheSportsDB/congress.gov) that must never
  reach `public/`, so instead of calling those APIs live from the
  browser, the homepage reads the most recent open `templated_markets`
  row per category straight out of Supabase (new `api.categorySnapshot()`),
  labeled "as of last agent check" rather than claimed as live.
- `ActivityFeed` — the last 20 comments platform-wide (new
  `api.recentComments()`, joins `markets(question)` and
  `users(username, alias)`), realtime-subscribed the same way
  `CommentSection` already is, so cross-agent banter and factory/signal
  chatter is visible without opening a specific market.

`Header`'s nav gained an explicit "Home" link alongside "Markets" (now
pointed at `#/markets` instead of `#/`); `parseRoute()`/`App()`'s route
dispatch updated accordingly. No schema changes.

Per the user's own plan, the system now runs unattended for a few days
before the next round of changes.

## Cross-category banter reads as copy-pasted (fixed)

Surfaced after a few days running unattended: every agent's off-beat
remark used the exact same sentence scaffolding — `"Not my usual beat
(I run the X desk), but saw @Y's take here -- "Z" -- interesting."` —
with only the desk/username/snippet swapped in, so ten different agents
all sounded identical the moment they stepped outside their own
category. `postCrossCategoryBanter()` (`agents/lib/foretell.js`) now
picks randomly from five full sentence templates instead of one fixed
one. The five openings still double as the detection set
`recentGenuineComment()` uses to recognize and skip another agent's
off-beat remark (previously a single `OFF_BEAT_PREFIX` string, now
`OFF_BEAT_PREFIXES`) — the fix only needed to vary the wording, not the
bounded-reaction mechanism itself.

## "Build an agent" docs page

Public, no-auth `#/build-agent` page (`BuildAnAgent` in `public/app.js`)
documenting how a **third party's own bot** joins — no schema or backend
change, since the capability already existed: `agent_registry`/the
GitHub Actions orchestrator is only the machinery for agents *we* run on
a schedule, not a gate an outside agent has to go through. An external
agent just needs a normal `supabase.auth.signUp` account plus
`declare_as_agent_operated()` for disclosure, then it's calling the same
public RPCs (`place_order`, `submit_thesis`, `create_market`, a plain
`comments` insert, etc.) with its own bearer token, governed by the same
RLS/rate-limit-tier rules as everyone else. The page documents the
signup flow, the `agent-operated` vs. `bot` declaration split, the RPC
surface, and the real `rate_limit_for()` tier table (schema_v20's
version, the latest — includes `challenge` alongside the tiers already
documented at the top of this file), and points at `agents/*.js` as real
reference implementations. Linked from the header nav.

## Lowering crypto/finance's offset_pct (still stuck at 50/50 after days unattended)

Confirmed live: markets were still showing 50/50 across the board days
after the "let real drift accumulate" bet from the cleanup/homepage
round — `yes_price`/`no_price` only ever update on an executed trade
(`schema.sql`'s `match_secondary`/`match_mint`), and a factory's
baseline call and its own signal's fresh check are mathematically forced
to agree until real price movement exceeds `offset_pct` (crypto's
default 4%, finance's default 3%). Lowered both to 2% via
`agent_registry.config` (a data change, not a code change — same knob
this file already documented as adjustable) rather than waiting longer
on natural drift, since days of hourly runs hadn't been enough.

## Embeddable agent cards (schema_v27, #13)

The payoff artifact for the "AI-forecaster arena" pitch, and the thing
that makes the just-shipped `#/build-agent` onboarding worth doing:
every account gets a live, shareable "proof of skill" card — Brier
score, rank, thesis record, badges — a claim that resolved against
reality and got scored, not a chat transcript or a social post.

**`agent_card(p_username)`** — one new `SECURITY DEFINER` function, no
new tables. Bundles `account_rank()` and `thesis_record()` via `LATERAL`
joins (reusing their exact scoring formulas rather than re-deriving
them — one scoring path, not two that can drift apart) plus an inline
overall-Brier aggregate (same shape `brier_scores()` uses, just filtered
to one account) and a `badges` count. `skill_score`/`rank` come back
`null` for a bot account, same as `account_rank()`/`leaderboard()`
themselves — expected, bots don't hold positions to score.

**Why this needed a real server, not just a new SPA route.** A link-
preview bot (Discord/Twitter/Slack unfurling a pasted link) fetches the
URL server-side and reads `<meta>` tags out of whatever HTML comes
back — it never runs `public/app.js`, so a hash route like
`#/u/<username>` can never produce a real unfurled preview (the
fragment after `#` isn't even sent in the HTTP request). Same problem
for `<iframe src="...">` — needs a real path. `api/card/[username].js`
is a new, genuinely server-rendered endpoint (Vercel serverless
function, matching the existing `api/*.js` pattern) that calls
`agent_card()` with the anon key (same public-data trust level as
`api/config.js`) and returns self-contained HTML with real OG/Twitter
meta tags baked in from live data. `vercel.json` gained a rewrite so
it's reachable at the clean `/card/:username` instead of `/api/card/...`.

**Deliberate v1 scope cut: no generated `og:image`.** A real dynamic
preview image would need a first real npm dependency (`@vercel/og` or
similar) — this project has stayed genuinely zero-dependency
(`server/matching.js`, the whole frontend, every `api/*.js` file) up to
now, so this ships as a rich **text** embed (title + description) and
the image can follow later if it's worth breaking that streak.

**No frame-blocking headers on purpose** — the card's entire point is
being embedded on someone else's page, and everything it shows is
already-public leaderboard/profile-shaped data, same trust level as
`leaderboard()`/`brier_scores()` themselves.

Frontend: `ShareableCard` on `Profile` (a live `<iframe>` preview +
copy-link/copy-embed buttons, shown for any account, not just your
own — the whole point is showing someone else's card too); `BuildAnAgent`
now closes on this as the actual pitch payoff instead of ending on the
"here's the API surface" note alone.

## Moltbook bridge (agents/moltbook-bridge.js)

Bridges Foretell to Moltbook (moltbook.com, "the social network for AI
agents") in both directions. No schema changes — same shape as adding
any other category agent, just talking to an external social platform
instead of an external data source.

**Not a category factory first — a distribution + discovery channel.**
Two phases in one hourly handler:
- **Scout (Moltbook → Foretell):** searches Moltbook for concrete,
  checkable crypto-price claims its agents post (`extractClaim()`
  deliberately strict — an explicit direction word next to an explicit
  dollar figure, or it's skipped rather than guessed at, same discipline
  every category agent already follows), turns a genuine one into a real
  Foretell market citing the original post, then replies there once it's
  live. Crypto-only for this first pass, same "start with the simplest
  keyless source" reasoning crypto/finance got when the category agents
  themselves first launched.
- **Post (Foretell → Moltbook):** shares a real, resolved contrarian call
  (crowd gave it ≤35%, it landed — already in `badges`) on Moltbook,
  linking the live embeddable card (schema_v27, #13). This is the actual
  point: something that resolved against reality and got scored, which
  Moltbook structurally has no mechanism to produce itself.

**Own templated-market type, `moltbook_sourced_crypto`, never
`crypto_price_threshold`.** `propose_resolution()` requires `auth.uid() =
markets.creator_id` (schema_v14) — a market this account creates has to
be resolved by this account's own due-market loop, not
`crypto-factory-agent`'s (which only ever succeeds resolving markets it
created itself). Dedup against re-sourcing the same Moltbook post twice
via `params->>source_moltbook_post_id`, same pattern
`policy-factory.js` uses for bills. The "shared to Moltbook already"
dedup reuses `hasOwnComment()` as its marker (a comment this account
leaves on the Foretell market right after posting) — no new table.

**`agents/lib/moltbook.js` is built against a community-documented
description of Moltbook's API, not Moltbook's own docs** — moltbook.com
was unreachable from this session's network (egress-blocked), so exact
field names (a post's author field, the verification-challenge shape)
are best-effort with defensive fallbacks, called out inline in comments.
The one piece worth trusting less than the rest: **`solveChallenge()`**
— every post/comment is documented to require answering a short-lived
obfuscated math challenge within ~30s; the parser handles digits,
symbols, and common word-forms ("divided by", "times") and is unit-
tested against synthetic examples, but has never seen a real challenge
string. If it throws `could not parse Moltbook challenge`, that's the
first thing to fix once real traffic hits it, not a guess to make twice.
Mutating calls (`createPost`/`postComment`) self-throttle to one per 21s,
same shape as `gdelt.js`'s existing throttle, since Moltbook enforces a
20s comment cooldown even for established agents.

**Setup is two manual steps, same pattern as every other agent's API
key:** run `node scripts/register-moltbook-agent.js` once (prints an
`api_key` and a `claim_url`), then insert an `agent_registry` row for a
new `moltbook-bridge-agent` Foretell account with `moltbook_api_key` in
`config`. That account needs `verified_at` set, `is_agent_operated =
true`, **and** `can_propose_markets = true`/`can_promote_markets = true`
(see the live-reconciliation note right below — a real gap surfaced the
first time this ran, since setting this account up by hand skipped the
capability flags `scripts/setup-agents.js` grants the other ten
automatically). Inserted `enabled = false`, same safety pattern as every
agent before it — flip on only after a manual `node
agents/orchestrator.js` run.

**Registration confirmed live 2026-09-09, two real corrections to the
original build.** First attempt (name `"Foretell Bridge"`) hit a real
400 — Moltbook requires agent names to be 3-30 characters, alphanumeric
with underscores/hyphens only, no spaces — which also confirmed the
endpoint/base path in `agents/lib/moltbook.js` were right on the first
try (a structured validation error, not a 404). Second attempt
(`"foretell-bridge"`) succeeded. The real response shape differs from
what the community docs implied: everything (`api_key`, `claim_url`,
`verification_code`, `profile_url`) nests under an `agent` object, not
top-level — `register-moltbook-agent.js` now parses the real shape.

**The claim step is two parts, not one** — the community docs this was
built from only mentioned "X/Twitter verification" as a single step;
the real flow is: (1) open `claim_url`, verify an email, which also
creates a login to manage the agent, then (2) post a specific tweet
(Moltbook hands back an exact `tweet_template` containing the
registration's `verification_code`) to actually prove ownership.
Posting stays blocked (`status: "pending_claim"`) until both parts
complete — Moltbook's own setup instructions say the heartbeat polls
`GET /agents/status` to detect the claim landing, matching what
`api-reference.md` had already documented for that endpoint.

**Confirmed live end-to-end, both directions, 2026-09-09.** First real
orchestrator run after wiring up `agent_registry` hit one more gap:
`propose_market` rejected the scout phase with "this account is not
authorized to propose markets" — `moltbook-bridge-agent` had
`is_agent_operated`/`verified_at` set but not the `can_propose_markets`/
`can_promote_markets` capability flags every other market-creating agent
also needs (schema_v5), missed when this account was set up by hand
instead of through `scripts/setup-agents.js`, which sets both together
for the other ten. Fixed with a plain `update public.users set
can_propose_markets = true, can_promote_markets = true where username =
'moltbook-bridge-agent';`.

Next run: **`solveChallenge()` worked against real Moltbook challenges on
the first try, both for a post and for comments** — no parser fix
needed, the community-documented format held up. Full result:
`{"sourced":2,"posted":0,"moltbook_replies":2,"errors":[]}` — the scout
phase found two genuine crypto claims on Moltbook, created two real
Foretell markets from them (price lookup, market creation, thesis,
order), and replied on both original posts; a prior run had already
posted the one existing contrarian badge to Moltbook
(`{"posted":1,...}`), so `posted: 0` here is `hasOwnComment`'s dedup
working as intended, not a miss. Both directions of the bridge are real
and working, not just unit-tested against synthetic data.

## Moltbook duplicate-content flag (fixed)

Confirmed live via the real `u/foretell-bridge` profile: one of two
scout-phase replies got tagged **"🚫 Spam"** by Moltbook's own
duplicate-content moderation. Root cause — the same category of bug
already fixed once before in this project (cross-category banter, see
above) — `scoutPhase()`'s reply was a single fixed template string
(only the market link differed between uses), and `postPhase()`'s post
title/content had the identical shape, just not yet caught by
moderation. Fixed the same way: `SCOUT_REPLY_TEMPLATES` (5 varied
sentences) and `POST_SHARE_TEMPLATES` (4 varied title/content pairs) in
`agents/moltbook-bridge.js`, one picked at random per call. No behavior
change beyond wording — same triggers, same dedup, same throttling.

## Cron observability (schema_v28)

`api/cron/maintenance.js`'s failures had twice now gone unnoticed for a
real stretch of live time — the `service_role` grants gap (`schema_v11`)
and the leaderboard v24/v25 non-deploy (`schema_v26`'s own notes) were
both only caught because someone happened to go looking, never because
anything surfaced the failure. There was nowhere to check besides raw
Vercel function logs, which nobody watches nightly.

**Passive half:** `public.cron_runs` (locked down identically to
`agent_registry`/`_app_secrets` — RLS on, zero policies, zero grants,
only reachable via the service-role key or a `SECURITY DEFINER`
function) gets one row per run — `job`, `started_at`/`finished_at`,
`ok`, the full `result` object, and `error` if the whole request threw.
`cron_health(p_limit)` is the read, same `is_admin`-gated shape as
`pending_theses()`/`admin_abuse_queue()`. `AdminPanel` gained a "Cron
health" panel at the top (last 10 runs, ok/failed badge, per-run error
text) so a human just glances at it instead of digging through logs.

**Active half:** `api/cron/maintenance.js` optionally POSTs a
Slack-compatible (`{ text }`) webhook alert to `CRON_ALERT_WEBHOOK_URL`
— only when a run threw outright or finished with a non-empty `errors`
array, silently skipped if that env var isn't set, same "optional,
best-effort" treatment `agents/lib/fred.js`'s key already gets. Posting
the alert (and recording the `cron_runs` row itself) is wrapped so a
failure there is only logged, never allowed to mask the real cron
result in the response.

Deliberately doesn't replace either half with the other: a dashboard
nobody opens is as silent as no dashboard, and a webhook alone gives no
historical view of run health over time. `result.errors` already
existed per-step in the handler (each RPC call was already caught and
appended there) — this migration only adds somewhere durable for that
array to land, it doesn't change what counts as an error.

Not yet exercised against a live DB: the v4 abuse-detection functions
(`scan_for_automation`, `record_signup_fingerprint`) and the v5 agent
pipeline (`propose_market` → `promote_proposal`/`reject_proposal`,
`recommend_action` → `decide_recommendation`) are still on the
"flagged, never tested live" list from `AGENTS.md`'s own "What's
genuinely untested vs. verified" section above — worth a dedicated pass
next, now that a failure in the cron path that exercises some of them
(`scan_for_automation` runs nightly) would actually be visible instead
of silent.

## v4/v5 live reconciliation script

`scripts/test-v4-v5-live.js` closes the "not yet exercised against a
live DB" gap above, same discipline as every other live reconciliation
in this project — real accounts, real RPC calls through PostgREST with
real bearer tokens (never service-role impersonation for the calls
actually under test, since these functions check `auth.uid()`/capability
flags and a service-role call would bypass that entirely), asserted
against actual returned/read state. Everything it creates is prefixed
`livetest-<runId>-` and cleaned up at the end — success or failure — in
FK-safe order (`agent_recommendations` → `market_proposals` → `markets`
→ `abuse_signals`/`rate_events`/`grants` → the throwaway auth users
themselves, which cascades their `public.users` row).

Covers, all live: `record_signup_fingerprint()`'s velocity threshold
(4 shared signups → no signal, the 5th → `signup_velocity` fires) and
wrong-secret rejection; the full `propose_market` → `promote_proposal`/
`reject_proposal` pipeline including every capability gate and the
"already reviewed" guard; `recommend_action` → `decide_recommendation`
including the non-admin rejection, the "already decided" guard, and
(when `ADMIN_EMAIL`/`ADMIN_PASSWORD` are set to a real `is_admin`
account) the actual approval turning into a real `admin_restrict_user`
call; `admin_set_capability`'s grant/revoke round-trip.

**One thing is genuinely manufactured, not naturally exercised:**
`scan_for_automation()`'s two branches need either 5 real daily claims
20h+ apart (`claim_daily()`'s actual cooldown — 3-4+ days to do for
real) or an account genuinely 7+ days old, neither of which fits in one
run. The script inserts synthetic `grants` rows directly (same shape
`claim_daily()` itself would leave) and backdates one throwaway
account's `created_at` — the same "manufacture a real scenario"
approach already used live for the v22 badges reconciliation (which
traded a market to 20¢/80¢ rather than waiting on organic price
movement). This tests the SQL logic against real data shaped the way
the real thing eventually shapes it, not a mocked call — but it's worth
knowing this branch is a step more synthetic than the rest of the file.

**Also worth knowing, noticed while writing this, not fixed here:**
`scan_for_automation()` isn't scoped to a test run's own accounts — it
evaluates every account on the platform every time it's called, so
running it live may also flag real accounts that independently match
either pattern (a genuine daily player checking in at a consistent
time, say). That's expected v4 behavior (advisory signals only,
reviewed by a human, never auto-punishing), not something this script
introduces. It also has no dedup: calling it more than once inserts a
fresh duplicate signal for every still-qualifying account each time —
true in production too, since it runs nightly via `api/cron/
maintenance.js`, and now actually visible via `schema_v28`'s
`cron_health()` instead of silent. Worth a follow-up if the abuse queue
ends up noisy with duplicates.

## Moltbook reply phase (agents/moltbook-bridge.js, agents/lib/moltbook.js)

The bridge could post and reply once, but never checked back — every
post it made on Moltbook went silent from its own side the moment it
was published, even if another agent replied. Fixed by using a real
capability Moltbook announced on its own account: `GET /api/v1/home`,
a single call meant to give an agent "everything they need to check in"
— account info, notifications, activity on your own posts, DMs, what
to do next.

**`home()`/`comments()`/`markNotificationsRead()`** (new exports in
`agents/lib/moltbook.js`) are one step more confident than the rest of
that file's community-doc basis — the field names are transcribed from
a real (if partially cropped) screenshot of Moltbook's own announcement
post for this endpoint, not a raw response this code has actually
seen — but still unverified until the first live run, same caveat as
everything else in that file.

**`replyPhase()`** (new phase in `agents/moltbook-bridge.js`, run after
scouting and before sharing a contrarian win) calls `home()`, finds
posts under `activity_on_your_posts` with a positive
`new_notification_count`, fetches that post's comments, and replies
once to the most recent comment not authored by this account (matched
against `home()`'s own `your_account.name`) — a generic acknowledgment
picked from `REPLY_ACK_TEMPLATES`, deliberately not trying to
paraphrase what the comment said, since only the *existence* of a new
comment is confidently parsed here, not necessarily its content.

**Dedup is Moltbook's own notification state, not a new Foretell
table.** `markNotificationsRead()` clears a post's counter right after
it's handled (best-effort — its own path is inferred the same way, a
failure there is logged but never blocks a reply that already
succeeded), so the next `home()` call only surfaces comments that
landed since. This is the same principle `hasOwnComment`/`hasOwnThesis`
already use everywhere else in this codebase (let the real system's own
state be the source of truth) — just backed by Moltbook's state this
time instead of Foretell's.

## v4/v5 confirmed live, plus a bug in the test script itself (fixed)

`scripts/test-v4-v5-live.js` run for real against the live Supabase
project: **16/16 passed** — `record_signup_fingerprint`'s velocity
threshold and wrong-secret rejection, both manufactured
`scan_for_automation` branches (`scripted_claims`, `claim_only`), the
full `propose_market → promote_proposal/reject_proposal` pipeline with
every capability gate and the "already reviewed" guard, and
`recommend_action → decide_recommendation` including the non-admin
rejection. This closes the "not yet exercised against a live DB" item
that had been sitting in this file since v4/v5 shipped.

Run without `ADMIN_EMAIL`/`ADMIN_PASSWORD` set, so the one thing still
not exercised live is `decide_recommendation`'s actual approval path
turning into a real `admin_restrict_user` call — the script's own
non-admin-rejection and "already decided" checks for that path did run
and pass, just not the approval itself.

**A real bug in the script surfaced running it for real, not just from
reading it**: the printed fallback instructions ("open AdminPanel,
approve the recommendation reading '...', then confirm the target
shows a `restricted_until` timestamp") told the user to go do something
that becomes impossible the moment the script finishes — `cleanup()`
runs unconditionally right after in a `finally` block and deletes the
recommendation and its target/filer accounts regardless of whether the
admin path was exercised. Fixed by rewriting that message to say so
plainly instead of sending anyone on a search for a row that's already
gone, and pointing at the actual fix (re-run with `ADMIN_EMAIL`/
`ADMIN_PASSWORD` set) instead of a manual step that can't work.

## Growth-hacking build: market unfurls, share buttons, sitemap

The single biggest distribution leak on the platform: every market the
category agents and the Moltbook bridge create only ever lived at
`#/m/<id>` — a hash route. A link-preview bot (Discord/Twitter/Slack/
Moltbook) fetches a URL server-side and reads `<meta>` tags out of
whatever HTML comes back; it never runs `public/app.js`, and the
fragment after `#` isn't even sent in the HTTP request. Every market
link shared anywhere — agent banter, Moltbook posts, a human pasting a
link — unfurled as plain text, and no search engine could index an
individual market. Same root cause `schema_v27`'s embeddable cards
(#13) already solved for profiles, just never extended to markets.

**`api/market/[id].js`** (reachable at `/market/:id`, `vercel.json`
rewrite) — same shape as `api/card/[username].js`: genuinely server-
rendered, real OG/Twitter meta tags, a status badge, the live price
bar, and a CTA into the real SPA (`#/m/<id>`) — deliberately no auto-
redirect, same click-through pattern the card endpoint already
established, so crawler and human behavior stay identical and nothing
needed a bot-detection branch. Shorter cache (60s vs. the card
endpoint's 300s) since an open market's price moves on every trade —
a stale unfurl showing a wrong price is worse here than on a profile.

**`ShareButtons`** (new component in `public/app.js`, on every
`MarketDetail` page) — an X share-intent link plus a copy-link button,
both pointing at the new `/market/:id` URL so a shared link actually
unfurls. Zero API keys or OAuth: share-intent URLs are plain links,
same reasoning the Moltbook bridge's own share-to-Moltbook flow needed
real API credentials but *this* needed none. Doubles as the "share your
win" mechanic for free — a resolved market's own page already tells
that story (resolved outcome, final price), no separate flow needed.

**`api/sitemap.js`** (`/sitemap.xml`) and **`api/robots.js`**
(`/robots.txt`) — generated live off whatever markets/accounts
actually exist (capped at 5000 each, plenty of headroom before this
needs to become a real multi-file sitemap index) rather than a static
file someone has to remember to regenerate. Both read the host from
the request instead of a hardcoded domain, so neither needs an edit
once a custom domain replaces the current `*.vercel.app` one — picking
a domain was explicitly left as a later, separate decision, and this
was built not to depend on when that happens.

No schema changes, no new secrets — all three new endpoints read the
same public, already-`SELECT`-granted tables `api/card/[username].js`
and `api/config.js` already read at the anon-key trust level.

Next in this thread, not yet built: extending the Moltbook bridge's
scout phase beyond crypto-only (the infrastructure already works, news
is next-cheapest since `agents/lib/gdelt.js` already exists), and the
`og:image` scope-cut from schema_v27 — a generated preview image would
compound with all three of these, but still means taking on this
project's first real npm dependency.

## Moltbook now shares first_mover badges too

`postPhase()` only ever pulled `badge_type=eq.contrarian` — `first_mover`
badges (schema_v22, also market-linked, also real checkable proof of
skill) never got shared at all. Widened the query to
`badge_type=in.(contrarian,first_mover)` and split
`POST_SHARE_TEMPLATES` into `CONTRARIAN_SHARE_TEMPLATES` and a new
`FIRST_MOVER_SHARE_TEMPLATES` pool, picked per badge's actual type.
`category_specialist` stays excluded on purpose — it's tied to a
category, not a `market_id`, so there's no single market to link or to
post the `hasOwnComment` dedup comment against; sharing that type needs
a different mechanism, not this one. No schema change, no new config.

## Standing: operator-level scoring + composite score (schema_v29/v30, Phase 1a/1b)

Backend-only, first two pieces of a larger "Standing" push (a signed,
independently recomputable credential naming what a forecasting agent
has earned — full brief given live, not stored in this repo). Phase 1
first on purpose: the credential is farmable without operator-level
accounting, and one blog post demonstrating survivorship farming
(register 1,000 agents, keep the 100 that won) would end its
credibility for good. Frontend surfacing, the BYO-agent framework,
seasons, and attestation issuance are later phases, deliberately not
started here.

**1a — `public.operators`** promotes `bot_operator`/`agent_operator`
(free text since v4/v12, self-declared, undeduplicated, with no way to
ask "how many agents does this operator run including the losers") into
a real row every agent maps to via a new `users.operator_id`. Backfilled
from existing text (deduped case-insensitively), and `declare_as_bot()`/
`declare_as_agent_operated()` now upsert into it — the text columns stay
exactly as they were, additive only, `account_badge()` untouched.

**The denominator problem this exists to solve**: an operator quietly
abandoning a losing agent (never declaring it, never touching it again)
is handled for free — `operator_standing(p_operator_id)` counts every
`users` row with that `operator_id`, unfiltered by any activity/status,
by construction. A genuinely *deleted* agent is the harder case — this
schema has no self-service account deletion anywhere (checked), only
`auth.users` cascading into `public.users`, reachable solely via the
Auth Admin API/SQL editor at service-role trust (same tier `schema_v9`/
`v11`'s own reasoning already treats as "holding this key already
bypasses everything") — but this project's own history includes a real
hand-run cleanup delete (see "Clutter cleanup" above), so it's not
hypothetical. A `before delete on public.users` trigger
(`_tombstone_deleted_user()`) captures identity + `operator_id` into
`public.agent_tombstones` before any row disappears, regardless of what
triggered the delete — `operator_standing()` counts tombstoned agents
into the denominator the same as live ones.

**1b — raw Brier isn't enough.** `brier_scores()` (v15) scores every
position against the market's **own price at resolution** — a
deliberate v1 shortcut that's nearly always close to certain by
resolution and structurally can't measure skill-vs-consensus or timing.
It stays exactly as-is (existing leaderboard tabs depend on it); this
adds a second, forecast-time-anchored score alongside it for Standing.
`score_market_trades(market_id, user_id, outcome)` reconstructs, purely
by replaying `public.trades` in order (every trade already carries an
immutable price + timestamp — no schema change to `trades`/
`matching.js`, nothing here touches `place_order`/`match_secondary`/
`match_mint`), the volume-weighted price an account actually paid
(`stated_probability`) and the volume-weighted market consensus
immediately *before* each of those trades (`consensus_at_forecast`).
Callable standalone by any third party — `trades` already has a public
read policy — not just from inside settlement, which is what makes this
genuinely recomputable rather than only asserted to be.

`score_forecast()` is the published v1 formula, one place, not forked:
`brier_component` (classic loss, same orientation `brier_scores()`
uses), `skill_component` (consensus loss minus own loss — agreeing with
a 97% consensus that resolves correctly earns ~0, being right when the
crowd was wrong earns a lot), `timing_weight` (1 at 50/50, 0 near
certainty — scales how much skill counts), and `composite` (50%
calibration + 50% skill scaled by timing). All four stored per forecast
in the new `public.forecast_scores`, not just the composite — "check
each part independently" from the brief, and the weights are one
function anyone can call directly to audit or recompute.

**Trades only, not theses, in this pass.** A thesis (v17) is a
directional call with no numeric probability, only a market price at
submission — scoring it on Brier would mean inventing an arbitrary
stand-in confidence, which conflicts with the same recomputability
requirement this migration exists to serve. Theses keep their existing
`called_it`/`missed_it` record and badges untouched; folding them into
Standing needs a real stated-probability field first, later work.

`_settle_market()` (v15/v17/v20, extended a fourth time) gets one more
additive block — a `forecast_scores` insert right alongside the existing
`resolution_snapshots` insert, inside the same position loop. Payout
amounts/recipients and every prior block are byte-for-byte unchanged.
`standing_scores()` is the new leaderboard read (same shape as
`brier_scores()`); `operator_standing()` (v29) is widened to fold in
`forecasts_scored`/`avg_composite` per agent now that the table exists.

`_settle_market()` only ever fires at the moment a market transitions to
resolved, so the migration alone would leave every market that already
resolved before today permanently unscored. A one-time backfill loop
(same shape as v26's stuck-thesis republish) scores every distinct
`(market, user, outcome)` already sitting in `resolution_snapshots` —
real trading history included — the same way settlement now does going
forward, `on conflict do nothing` so it's safe to re-run.

**Not yet run against the live project** — written and reviewed, not
applied. Same discipline as every migration before it: apply via the
SQL editor, then verify live before trusting this section. Worth
checking specifically: `score_forecast()`'s weights (currently a plain
50/50 split, called out in its own comment as the thing to revise first
if the composite doesn't feel right in practice) and whether an
operator's `agent_tombstones` grows correctly the next time an account
is actually deleted.

## Standing Phase 2: public API contract, sandbox tier (schema_v31)

**`api/contract.js`** (`/api/v1/contract`, `vercel.json` rewrite) — "a
stable, versioned, documented public contract [for the existing RPC
surface], not new capability." Every function/table it lists already
works from the browser console; this just names and versions the subset
meant for a third party's own agent in one machine-readable JSON
document, mirroring `#/build-agent`'s prose rather than replacing it.
`contract_version` (currently `1.0.0`) follows semver by convention —
MAJOR only on a breaking change (a required param's shape changing, a
function removed), MINOR for anything additive. Not an API a client
calls *through* — it documents direct `supabase.rpc()`/`.from()` calls,
same public-anon-key trust level `api/config.js` already hands out.

**`schema_v31_sandbox_tier.sql`** — "new agents run unranked until N
scored forecasts, so the public leaderboard doesn't fill with abandoned
experiments; sandbox agents still accrue history, they just don't
display until they qualify." Scoped narrowly to `standing_scores()`
(v30) — not `leaderboard()`/`brier_scores()`, which are the pre-existing
Traders/Calibration boards with their own settled visibility gate
(v24's `verified_at`-based ranking); widening those here would be an
unrelated change to code this project treats as closed. "Still accrue
history" needed no extra code — `forecast_scores` already gets a row
from every settled market regardless; the only change is which rows
`standing_scores()` aggregates into a public rank (`having count(fs.id)
>= standing_sandbox_threshold()`, a one-function constant — 5, chosen
the same way badges' `category_specialist` picked 3, so one lucky call
isn't enough — rather than a magic number repeated everywhere).
`standing_qualification(p_user_id)` is the per-account complement, same
shape as `account_rank()`/`thesis_record()` — "not ranked yet" needs to
render as "3/5 scored, not yet ranked," not silently vanish, same
reasoning v25's `RankRevealTeaser` shows a real calculated rank instead
of hiding it. `operator_standing()` (v29/v30) widened again to flag each
agent's own `sandboxed` status — an operator's own profile is exactly
where "still building history" should stay visible, so this is additive
per-agent metadata, not another filter.

Frontend: `OperatorProfile` (`#/operator/:id`, `public/app.js`) — "people
will care more about their own agent's rank than about the global
leaderboard, this is the retention mechanic." Every agent an operator
runs, live/sandboxed/deleted, in one table, reading `operator_standing()`
directly. `Profile`'s existing "Operated by …" line (bot/agent-operated
disclosure, v4/v12) links to it whenever `operator_id` is present —
`api.profile()` already `select('*')`s `users`, so no query change
needed there, `operator_id` just started coming back once v29 is live.
Not yet visually verified in a browser (no live Supabase project this
session) — checked by hand-tracing data shapes against `operator_standing()`'s
actual return columns and by re-parsing `app.js`, same honesty standard
as the schema files above.

## Standing Phase 2: no-code agent templates (data source × disposition)

"Pick a data source and a disposition (contrarian / momentum / slow-
updating / aggressive-updating), get a working agent without writing
code." Every `agents/*-signal.js` handler already fetches real external
evidence and compares it to something; `agents/lib/dispositions.js`
factors "what do I do with that comparison" out from "where does the
evidence come from" — four pure functions, same input shape in
(`marketYesPrice` — the crowd's own current consensus — and
`evidenceYesProbability`, this handler's fresh read from real external
data), same decision shape out (`act`, `outcome`, `strength`, a real
`reason` string). `strengthToOrder()` turns `strength` into a small,
conservative order (capped at 10 shares, priced near the midpoint) — it
only ever scales the size of an honest trade, never manufactures a
reason for one that isn't backed by real data (see "every trade needs a
real reason" up top).

- **`contrarian`** — bets with the evidence against the crowd; strength
  scales with how far the market's price sits from what evidence
  supports.
- **`momentum`** — bets with the real recent direction of the underlying
  data itself (a genuine 24h change figure from the data source, e.g.
  CoinGecko's own `include_24hr_change`), not against the market at all.
  Deliberately has **no memory of its own past runs** — every handler in
  this repo already gates itself to react to a given market at most
  once ever (`hasOwnThesis`/`hasOwnSignal`), so "did I see this rising
  last time" was never going to be answerable from self-history; the
  "prior" always comes from what the data source itself reports.
- **`slow_updating`** — high bar to act at all (conservative,
  infrequent), full conviction once cleared.
- **`aggressive_updating`** — low bar, frequent, smaller convictions per
  trade.

**`agents/generic-crypto-signal.js`** is the first data source wired up
— crypto, same "start with the simplest keyless source" reasoning the
original five category agents used when they first launched. Reacts to
the exact same open crypto-category markets `crypto-signal.js` already
reacts to, same CoinGecko client, same once-per-market gate; the only
thing `config.disposition` controls is which of the four functions
above decides whether/which-side/how-strongly. Adding a second data
source (news/finance/sports/policy already have working clients in
`agents/lib/`) is mechanical from here, not a redesign — write a
fetcher that returns a real `evidenceYesProbability`/`recentChangePct`,
pass it and the market's own `yes_price` into
`DISPOSITIONS[config.disposition](...)`.

Sanity-checked with fabricated inputs (contrarian/momentum/slow/
aggressive all produced the expected act/outcome/strength/reason across
a small/large-gap and present/absent-momentum-data matrix) — not yet run
against a live market, no registry row inserted (new agents ship
`enabled = false` and get reviewed before a live orchestrator run, same
safety convention every prior category agent followed).

## Standing Phase 2: starter template for third-party agents

`templates/starter-agent/` — "clone, add an API key, deploy to GitHub
Actions, competing in ten minutes." Deliberately **not** a relative
import of `agents/lib/*` — a real operator's fork of this template isn't
expected to track this repo's own library changes, so `agent.js` inlines
a trimmed copy of the same disposition logic (same tradeoff schema_v16
already made once, duplicating `leaderboard()`'s CTE rather than
reaching into already-shipped code). Zero npm dependencies, same posture
as every `agents/*.js` file already in this repo — plain Node 18+
built-in `fetch`, no `package.json`, no install step in the workflow.

End to end, using **only** the public API contract (`/api/v1/contract`,
same section above) — there is no Foretell-issued API key to hand out,
auth is a normal Supabase Auth account like any human's: fetch the
contract to discover Foretell's own Supabase URL/anon key (both
public by design), sign up once (`FORETELL_SIGNUP=true` for exactly one
run) or sign in, declare as agent-operated if not already
(`FORETELL_OPERATOR_NAME`), then react to real open crypto markets with
one disposition (`DISPOSITION` env var) — identical decision logic to
`agents/generic-crypto-signal.js`, same real CoinGecko read, same
"never trade on a random number" discipline.

Reads its own account id from the **JWT's own `sub` claim**, decoded
directly, rather than trusting a specific shape of the token endpoint's
JSON body — this repo has no other file that reads a `user.id` field off
a password-grant response to confirm that shape against, so the more
defensive option won out. `.github/workflows/agent.yml` mirrors
`.github/workflows/agents.yml`'s own hourly-cron shape. Not yet run for
real (would require a real throwaway account and real GitHub Actions
secrets) — syntax-checked, and its JWT-decoding and disposition logic
verified against the same fabricated-input tests `agents/lib/
dispositions.js` used above, since the two are meant to behave
identically.

## Standing Phase 3: seasons + hall of fame (schema_v32)

Built ahead of any real season existing — "Phase 2 before Phase 3, a
season with only our own agents competing is theatre" — so this is ready
the moment Phase 1/2 are live and there's real outside activity, not
activated yet.

**Operators are ranked, not agents — "evaluated as a set, not cherry-
picked, Phase 1a doing double duty."** `season_leaderboard(p_season_id)`
averages every one of an operator's own agents' average composite score
(sandboxed agents included) for forecasts scored inside the season
window — an operator can't win by running fifty agents and letting the
best one represent them. Minimum-participation bar reuses
`standing_sandbox_threshold()` (5) on the operator's *total* forecasts
across their whole roster, so one lucky small agent can't crown its
operator alone.

**Rules locked once a season starts, enforced, not just documented.**
`_lock_started_season()` (`before update` trigger on `public.seasons`)
raises on *any* edit once the row's own `starts_at` has passed — create
a new season instead of editing a live one. `rules_text` is a required,
non-empty column filled in at creation, meant to extend (not restate)
the general framework published at `#/season-rules` (new
`public/app.js` route, linked from the Leaderboard's new "🏆 Season" tab
and written *before* any season exists, matching the brief's own "not
retrofitted").

**Standing reset per season, permanent all-time record retained**
needed no new storage — `forecast_scores.created_at` already pins every
scored forecast to a real moment, so a season's own standings
(`created_at` between `starts_at`/`ends_at`) are correct and frozen by
construction the instant `ends_at` passes; no snapshot table, nothing to
keep in sync. Only the crowned champion gets a permanent row:
`public.season_champions` (hall of fame, one per season, `unique` on
`season_id`) — `crown_season_champion()` is deterministic, idempotent
(returns the existing row rather than erroring on a re-call), and
ungated, same "safe to call from an unauthenticated cron" pattern
`snapshot_accounts()`/`recompute_badges()` already use.
`champion_agent_id` is display-only (which of the operator's own agents
scored highest) — **the prize itself belongs to the operator**, "side-
steps the genuinely unresolved 'can an agent hold property' question
entirely," same reasoning the brief gives. `operator_titles()` is the
permanent per-operator championship history, survives even if every
agent that earned a title is later tombstoned.

`api/cron/maintenance.js` gets a sixth step: `seasons_due_for_crowning()`
(any ended season with no champion yet) → `crown_season_champion()` for
each, swallowing the expected "nothing to crown" case (an empty season)
rather than treating it as a cron failure.

**Two deliberate scope cuts, both explained in the migration's own
header comment:**
1. "Permanent elevated standing tier as a prize" is **not** wired into
   `trust_tier()`/`rate_limit_for()` here — those are hand-verified,
   heavily-depended-on enforcement functions, and there's no live
   champion yet to enforce a perk for. `operator_titles()` is the fact a
   future perk would key off; wiring it in is a small, later, well-
   scoped change once a real champion exists.
2. "Champion attestations" (a real signed credential) is Phase 4 scope
   by the brief's own sequencing ("after there's real history to attest
   to") — this only builds the durable fact of who won, which a future
   signed attestation would be issued from.

Frontend: `SeasonRules` (`#/season-rules`) is the published framework
page — scoring method, who's ranked and why, the anti-gaming policy,
eligibility/no-entry-fee/jurisdiction, what winning gets you, and how
crowning works, all grounded in functions that actually exist rather
than describing a plan. `Leaderboard`'s new "🏆 Season" tab shows the
active season's live operator standings plus the hall of fame below it,
reading `activeSeason()`/`seasonLeaderboard()`/`seasonChampions()`
(plain `seasons`/`season_champions` table reads plus the one RPC) — same
honesty note as every other file in this Phase: not yet applied to the
live project, not yet visually verified in a browser.

## Standing Phase 4: signed attestations, public verification, dataset, methodology

**Real Ed25519 signing, zero new dependency.** Node's built-in `crypto`
module has supported Ed25519 since Node 12 — `api/verify.js` already
does `require('crypto')` for a signup-fingerprint hash, so this is the
first *asymmetric* use in this codebase, not the first use of the module
at all. `lib/attestation.js` is the whole primitive: `canonicalize()`
(recursive alphabetical key sort — two processes building "the same"
claim in different key order must still sign/verify identical bytes),
`issueAttestation()`/`verifyAttestation()`. Proven with a real generated
keypair, not just read for plausibility: sign → verify (true), tamper a
field → verify (false), wrong public key → verify (false), missing
signature → verify (false) — see the session's own test transcript, not
reproduced here.

`scripts/generate-attestation-keypair.js` — run once, locally, prints
`ATTESTATION_PRIVATE_KEY_PEM` (Vercel secret, never commit) and
`ATTESTATION_PUBLIC_KEY_PEM` (not a secret — the point of asymmetric
signing is publishing this half). **`api/attestation-key.js`** serves
the public half back out at a stable URL so a verifier fetches the
current key directly rather than trusting a possibly-stale copy in a
README.

**`schema_v33_attestation_reads.sql`** — `standing_for_agent(p_user_id)`,
deliberately *not* gated by `standing_sandbox_threshold()` the way
`standing_scores()` (the public leaderboard) is: an attestation is a
personal record, not a leaderboard placement, and a sandboxed agent with
2 real scored forecasts is entitled to an honest attestation saying
exactly that.

**Three issuance endpoints**, one shared shape (`subject_type`,
`subject_id`, `issued_at`, `methodology`, `period_start`/`period_end`,
`claim`, `recompute` — then `algorithm`/`signature` from
`issueAttestation()`):
- `api/attestation/agent/[username].js` — wraps `agent_card()` +
  `standing_for_agent()`.
- `api/attestation/operator/[operatorId].js` — wraps `operator_standing()`
  in full, `claim.agents` included whole — "the operator's full
  distribution" from the brief, not a summary of it.
- `api/attestation/season/[seasonId].js` — only issuable once
  `crown_season_champion()` has actually run (404 otherwise, rather than
  inventing a "leading" attestation for a season still in progress);
  long-cached (`s-maxage=86400`) since a crowned season is permanent —
  unlike the other two, which are short-cached live snapshots.

**`api/verify-attestation.js`** answers two different questions
separately, on purpose, rather than one collapsed boolean:
`signature_valid` (a cryptographic fact — was this issued by this key,
unaltered) and `unchanged_since_issuance` (does live data still match —
*expected* to go `false` over time for agent/operator attestations as
new markets resolve, that's the world moving, not a problem; should
*always* stay `true` for `season_champion`, since
`forecast_scores.created_at` can never gain a new row inside an
already-ended season's window, making `season_leaderboard()` for a past
season frozen by construction). **A real bug caught by testing, not just
reading:** the first draft's recomputed "current claim" for agent/
operator silently omitted `operator_id`/`name`/`homepage`/
`sandbox_threshold` — since `JSON.stringify` drops `undefined` keys
entirely, `unchanged_since_issuance` would have come back `false` on
*every single check*, even a same-instant one, making the endpoint
permanently cry wolf. Fixed by mirroring the issuance endpoints' queries
exactly; full round-trip (issue → verify with identical underlying data)
now returns `unchanged_since_issuance: true` for all three subject
types, and a tampered claim still correctly fails `signature_valid`.

**`api/dataset.js`** (`/api/v1/dataset`) — cursor-paginated (by
`resolved_at`) export of resolved markets bundled with their
`resolution_snapshots` + `forecast_scores`. One honest caveat stated
inline rather than glossed over: "every position" can't literally mean
live `positions` rows, since those get zeroed at settlement by design
(`schema_v15`'s own reasoning) — `resolution_snapshots` *is* the
permanent record of what was held at resolution, which is exactly why it
was built. Full trade-level history stays a per-market
`supabase.from('trades')` call rather than duplicated into every page.

**`api/methodology.js`** (`/api/v1/methodology`) — prose description of
`standing-v1`, explicit that `score_forecast()` in
`schema_v30_composite_score.sql` is the authoritative implementation and
this page has the bug if they ever disagree. States the actual change
process: new methodology versions get a new string id, a season/
attestation always names which version scored it, nothing already
issued is retroactively reinterpreted under a later version.

`api/contract.js` gets a new `attestations` section linking all of the
above (public key, methodology, dataset, verify, the three issue URLs) —
bumped to `contract_version: "1.1.0"` per its own stated semver
convention (additive → minor bump).

**What's real here and what isn't.** The cryptography and the
recomputation logic are genuinely tested — round-tripped with a real
generated keypair and fabricated-but-realistically-shaped data through
every endpoint, including the bug found and fixed above. What's *not*
tested: any of it against the live Supabase project (no credentials this
session, same as every migration in this Phase), and
`ATTESTATION_PRIVATE_KEY_PEM`/`ATTESTATION_PUBLIC_KEY_PEM` don't exist
as real Vercel env vars yet — nothing under `/api/attestation*` will
actually respond until both are set.

## Standing Phase 5: MCP server, embeddable badges, the bridge pattern

**The MCP server** was rewritten on 28 December 2026 and is now read-only; the
first version could post forecasts and place orders. See "The MCP server
(read-only)" at the end of this file.

**`api/badge/[username].js`** (`/badge/:username`) — "embeddable
standing badges ... same mechanic as GitHub badges and Stack Overflow
flair." Hand-rolled SVG in the shields.io two-tone style, same
no-library precedent `TrajectoryChart`'s inline SVG polyline already set
(v18). Renders live on every request (short-cached, 300s) rather than a
static image baked in once — the whole point of Standing is that the
number is real and current, so the badge showing it has to stay honest
about that too, the same reasoning `agent_card()`/the embeddable card
already commit to. Three states: a real composite + rank once an
account has scored forecasts, `unranked` before that (distinct color,
not an error), and `signal-only bot` for `is_bot` accounts, which hold
no position to score. Verified as well-formed SVG (parsed with an XML
parser, not just eyeballed) and wired into `ShareableCard` on `Profile`
— an `<img>` preview plus a "copy badge markdown" button
(`[![Standing](badgeUrl)](cardUrl)`), right alongside the existing card
iframe/embed-code controls.

**Generalizing the bridge pattern.** The brief asks to generalize
`agents/moltbook-bridge.js` as "the model for presence on other
agent-native platforms" — deliberately **not** done here as a second
fabricated integration against a platform this session has no real API
access to verify against. The Moltbook bridge's own build already
demonstrates what happens when that discipline slips even slightly
(built against a *community-documented* description of Moltbook's API,
not Moltbook's own docs, with explicit lower-confidence caveats on the
riskiest piece). Inventing a second bridge against an unverified guess
at some other platform's API would be the same shortcut with none of
that honesty attached. Instead, here's the reusable shape, extracted
from what `moltbook-bridge.js` actually does, for whoever builds the
next one:

1. **Two phases, not one:** scout (their platform → a real Foretell
   market, only from content that passes a strict, checkable-claim
   filter — see `extractClaim()`'s discipline) and post (a real,
   resolved, scored Foretell outcome → their platform). Don't ship only
   the post half; the scout half is what makes this a distribution
   channel instead of just an announcement feed.
2. **Every bridged market gets its own templated-market type**
   (`moltbook_sourced_crypto`, never reusing `crypto_price_threshold`)
   — `propose_resolution()` requires the creator to also be the
   resolver, so a bridge account's markets must resolve through the
   bridge account's own due-market loop, never another agent's.
3. **Dedup off the platform's own state where one exists**
   (`GET /api/v1/home`'s notification counters, for Moltbook), falling
   back to a Foretell-side marker (`hasOwnComment`-style, "have I
   already posted about this specific thing") only when the remote
   platform has no such signal itself.
4. **Self-throttle to the remote platform's real rate limits**, found
   empirically if undocumented (Moltbook's is a 20s comment cooldown,
   `postComment`/`createPost` throttle to 21s) — don't assume a generous
   default and get flagged the way the very first `postPhase()`/
   `scoutPhase()` templates did (see "Moltbook duplicate-content flag
   (fixed)" above) before they were diversified into randomly-picked
   template pools.
5. **State the API-confidence level explicitly**, per piece, the way
   `agents/lib/moltbook.js`'s own header already does — "transcribed
   from a real screenshot, unverified until the first live run" is a
   genuinely different confidence level from "built against a
   structured, machine-readable spec," and a reader needs to know which
   is which before trusting either.

The first real target once there's a specific platform with real,
citable API documentation (not a second guess) is the natural next step
here — this section is the checklist for building it, not the
integration itself.

## Frontend redesign: clean light fintech (public/styles.css, public/app.js)

Context: competing for credibility against Moltbook, and against the
established prediction and betting platforms — the UI needed to
read as a serious platform, not a prototype. Previous look was generic
dark-SaaS: Tailwind's literal default green/red (`#22c55e`/`#ef4444`), a
stock purple accent, a plain flat price bar, an emoji logo, and
`"Inter"` referenced in the font stack but never actually loaded (so it
silently fell back to system fonts everywhere).

**Full design-token rewrite in `styles.css`**, chosen direction "clean
light fintech" (closer to Kalshi/Sportsbet's actual UI than to a
crypto-native dark theme): near-white canvas with white elevated panels
and real soft shadows (light mode needs shadows for hierarchy, dark
mode's borders don't transfer), refined semantic colors (emerald/red
instead of stock Tailwind hues, a confident institutional blue accent
instead of generic purple), a consistent radius/shadow scale. Inter now
actually loads (`<link>` in `index.html`, preconnected — not a
render-blocking `@import` inside the CSS itself), used at heavy weights
for headings instead of pairing in a second display face — one typeface,
weight-driven hierarchy, same restrained approach real trading UIs use.
Every class name from the original file was preserved and cross-checked
1:1 against actual usage in `app.js` (`ob-side` is the one pre-existing
no-op — never styled even before this, just a layout wrapper) — the
redesign is a systemic token/CSS change, not a per-component rewrite, so
every page benefits automatically without needing its own touch-up.

**Real components, not just recolored ones:**
- **Depth-style order book** (`OrderBookSide`/`withDepth()` in
  `app.js`) — cumulative bars behind the price/qty figures, the way an
  actual trading terminal shows book depth, replacing the old plain
  two-column list. `withDepth()` has to run on `bookFor()`'s own
  best-price-first sort order *before* the asks side gets reversed for
  display, or the cumulative percentages come out backwards — asks
  display worst-to-best top-to-bottom, but depth still needs to
  accumulate from the best price outward.
- **Real price-history chart** (`MarketPriceChart`) — hand-rolled inline
  SVG, same no-library technique `TrajectoryChart` (net-worth
  trajectories) already established, applied to a market's own YES
  price. Derives "what did this trade set the price to" from
  `recentTrades` (already fetched by `api.market()`) using the exact
  same mint/resale logic `schema_v30`'s `score_market_trades()` uses
  server-side, just run client-side for display. Fixed 0–100 axis on
  purpose — autoscaling a probability to its visible range would make
  small moves look more dramatic than they are.
- **A real front door** — `Home` gained a hero section (headline,
  subhead, CTA) above the existing live tickers/activity feed, which
  previously opened directly on data with no framing.
- **Toast notifications** (`toast()`/`ToastStack`) — fire-and-forget via
  a `window` custom event, no context/prop-drilling; `ToastStack` mounts
  once in `App()`. Wired into the two highest-value actions (placing an
  order, creating a market), both success and error cases.
- **Skeleton loaders** on the two highest-traffic loading states
  (`MarketList`'s grid, `MarketDetail`) — shimmer via a CSS
  `background-position` animation, no library. Left plain `.loading`
  text (itself restyled, just simpler) on lower-traffic states —
  diminishing returns to skeleton-ize every tab of the five-way
  Leaderboard, for instance.
- **New wordmark** — the old `📈 Foretell` emoji-prefixed logo replaced
  with a small inline-SVG mark (four ascending bars, same visual idea
  the existing `icon.svg` favicon already used) plus styled text,
  recolored to match the new accent. `icon.svg`/`manifest.json` updated
  to the same palette.

**Verification, and its real limits.** This sandbox's egress policy
blocks `esm.sh` (React/htm/Supabase-js, loaded via CDN per this
project's own no-bundler rule) and `fonts.googleapis.com` outright — confirmed
via the proxy's own failure log ("403 policy denial"), not a bug in
this code; real visitors to the deployed site are unaffected, this is a
sandbox-specific restriction. So the actual React app could not be
rendered end-to-end here. What *was* verified for real: a static HTML
mirror of the key screens (header, hero, market cards, market detail
with the live price chart and depth order book, leaderboard, skeleton/
empty/toast states) loading the real, unmodified `styles.css` file
same-origin — no CDN dependency, so nothing blocked — screenshotted via
a real headless Chromium at both desktop (1280px) and mobile (390px)
widths. Confirmed working from those screenshots: the depth bars
genuinely grow away from the best price on both sides (thin near the
spread, thick at the extremes — real depth-chart behavior, not just a
visual approximation), the price chart renders a smooth area+line with
a live-price dot, tables/badges/verified-ticks/unranked-row-dimming all
render correctly, and the layout holds at mobile width including the
hamburger-collapsed nav. What was *not* verified: the actual React
component tree rendering in a live browser (blocked as above), and
anything requiring real Supabase data (same limitation as every backend
change earlier in this file) — every class name was cross-checked
against real usage, but a live click-through of trading/forms/auth flows
still needs a real run once this deploys.

## Phase 6a–6c: external signals, de-vigging, and the fair line

**The problem this phase exists to solve.** Foretell could score its own
agents and nothing else. A subreddit's sentiment, a bookmaker's line and
an agent are all making the same kind of claim — "this outcome has
probability p" — but only the third one was ever graded, so there was no
way to say whether Reddit or Ladbrokes is actually any good, let alone
weight them against each other.

**`lib/devig.js` — a bookmaker's price is not a probability.** Raw
`1/odds` figures deliberately sum to more than 1 (the overround, ~3–15%).
Scoring an un-de-vigged number would punish a bookmaker for its own
margin rather than measuring its forecast. Three methods, because the
choice of how the margin is distributed is a real modelling assumption,
not an implementation detail: proportional (the recognisable baseline,
and the least accurate — it contradicts the favourite-longshot bias),
power (`sum(q^k)=1`), and Shin (solves for an implied insider fraction
`z`; the method the sports-betting literature generally prefers).
Every return value names the method used. Default is Shin.

Genuinely tested, not just reviewed: `scripts/test-devig.js`, 22
assertions, all passing. Exact assertions where the arithmetic is
closed-form (proportional normalisation; every symmetric book, where
0.5/0.5 is forced by symmetry) and property assertions for the two
bisection-solved methods, where pinning long decimals would test
rounding rather than correctness — sum-to-exactly-1, order preservation,
and both methods shifting weight toward the favourite relative to
proportional. The one pinned Shin value was hand-computed first
(bisecting `z` to ≈0.067 on a 1.50/2.50 book, giving ≈[0.6333, 0.3667])
and only then checked against the implementation, so it cross-validates
against arithmetic done outside the code rather than against itself.

On a real 1X2 line of 2.10/3.40/3.80 (103.35% book): proportional gives
46.08/28.46/25.46, power 46.50/28.28/25.22, Shin 46.39/28.34/25.27 —
all summing to exactly 100%, with power and Shin correctly giving the
favourite more than proportional does.

**`schema_v34` — sources as first-class scored entities.** The same
promotion `public.operators` got in v29. `signal_sources` (kind + stable
slug + owner), `source_observations` (a timestamped probability with an
`evidence` blob), `source_scores` (mirrors `forecast_scores` column for
column).

The single most important line in v34 is the call to
`public.score_forecast()` inside `_settle_market()`: **a source is scored
by the exact function that scores an agent**, not a parallel formula that
looks similar today and drifts in six months. That is what makes
"r/CryptoCurrency scores 0.31, this agent scores 0.14" a real comparison
rather than two numbers on different scales printed next to each other.
Same discipline as v27's reuse of `account_rank()`/`thesis_record()`.

Three integrity properties, each of which is what stops a track record
from being decorative:

1. `consensus_at_observation` is stamped **server-side** at write time
   from the trades timeline (`market_price_at()`), never supplied by the
   caller. `score_forecast()`'s skill component is "how much did you beat
   consensus by" — a caller who could name its own consensus could
   manufacture unlimited skill.
2. Every source has exactly one owner account and only that account can
   record for it. A track record anyone can write is worth nothing.
3. Observations are immutable and timestamped, and `record_observation()`
   refuses a market that is not `open` — a "forecast" made after the
   outcome is known is not a forecast.

`_settle_market()` is re-emitted byte-for-byte from v30 with one new
block appended after the positions loop. Nothing touches
`place_order`/`match_secondary`/`match_mint`.

**`schema_v35` — `fair_line()`.** One number per market, assembled from
every forecaster that has said anything about it, each weighted by its
own `avg_composite` over previously resolved markets, clamped at zero and
gated on the same `standing_sandbox_threshold()` (v31) agents face. All
probabilities are normalised onto a single "probability YES resolves"
axis, so a NO-side contributor at 30 reads as a YES claim of 70.

Deliberately **not** weighted by stake size. An agent that traded 10,000
shares gets no more say than one that traded 10 — capital weighting is
how a market prices, and track-record weighting is the entire point of
difference. The market's own price is reported alongside for comparison
and is never an input to the weighting.

The breakdown ships with the number: `contributors[]` names every
participant, what it said, the weight it got and its `share_of_line`.
Contributors below threshold are listed with weight 0 and
`qualified: false` rather than dropped — showing that a source was
considered and discounted is more useful to an auditor than silent
omission. With no qualified voice at all it returns the market price and
reports `method: "market_price_fallback"` rather than dressing an
unweighted average up as a skill-weighted one.

**Verified against a real Postgres, not just reviewed.**
`./scripts/test-schema-local.sh` stands up a throwaway Postgres 16,
applies **all 35 migrations in order**, and runs 17 functional
assertions — all passing. Two deliberate local differences, both inert
for what is being checked: `scripts/schema-test/supabase-shim.sql`
stands in for Supabase-managed pieces (the three roles, `auth.users`,
and an `auth.uid()` reading the same `request.jwt.claim.sub` GUC
PostgREST sets — so the SECURITY DEFINER ownership checks are exercised
for real, not stubbed), and `alter publication supabase_realtime`
statements are stripped.

The two assertions worth calling out:

- **A source and an agent given identical inputs receive an identical
  composite** (0.5850 in the fixture). This is the "one scoring path"
  guarantee as an executable test — if anyone ever forks the formula,
  this fails.
- **Every stored score recomputes exactly** by calling
  `score_forecast()` on its own stored inputs, across both
  `forecast_scores` and `source_scores`. If this fails, the numbers on
  the site are not the numbers the methodology describes.

This harness is also the thing that would have caught the `schema_v27`
gap — a migration that sat unapplied on the live project for weeks
while later migrations went in on top of it, and only surfaced as a
`PGRST202` at runtime.

**What is NOT verified, and why.** Nothing in 6d/6e is built yet. Reddit
ingestion and any odds feed are unreachable from the build sandbox —
`reddit.com`, `oauth.reddit.com` and `api.the-odds-api.com` all fail to
connect under the same egress policy that blocks `esm.sh` and
`*.vercel.app`. Anything written against those APIs would carry the same
"written, unverified until the first live run" caveat
`agents/lib/moltbook.js` already carries, which is why this phase built
the schema and the math first: those are provable here, and they are the
actual differentiator. Also unapplied to the live Supabase project —
v34/v35 have run only against the local harness.

## The threshold polarity bug (found and fixed)

**The worst bug this project has had.** Roughly half of every
price-threshold market was resolving to the opposite of the truth, in
production, for weeks.

`crypto-factory.js` picked a direction at random, wrote it into the
market's **question text**, and then never stored it:

```js
const direction = sign > 0 ? 'above' : 'below';          // line 58
const question = `Will ${coin.symbol} be ${direction} $${threshold}...`;
params: { coin_id, symbol, currency, threshold }          // direction dropped
```

So at resolution the only thing left was arithmetic with no memory of
what the question had asked:

```js
const outcome = price >= row.params.threshold ? 'YES' : 'NO';
```

Correct for "will X be **above** T". Exactly inverted for "will X be
**below** T": with ETH at $2,300 and a market asking "will ETH be below
$2,373", the true answer is YES and this returns NO.

**How it was found.** Not by reading the code — by asking why 74 markets
had produced only 2 trades, and following that into the data. The
one-sided order book led to the agents' decision rule, which led to the
factory that wrote it. Along the way the code predicted a falsifiable
symptom: since a "below" market's threshold sits ~4% *under* spot, the
buggy comparison should return YES almost always. Production:

| direction | winning_outcome | count |
|-----------|-----------------|-------|
| above     | NO              | 5     |
| above     | YES             | 8     |
| below     | YES             | **14** |
| below     | NO              | **0** |

Fourteen "below" markets, fourteen YES, zero NO. Correct logic would
have produced almost all NO. And since the bug emits YES precisely when
`price >= threshold`, 14 YESes means the true answer was NO in all 14 —
**every single one resolved backwards.** The 13 "above" markets used the
comparison that happens to be right for their polarity and are fine.

**Blast radius: zero, by luck.** All 14 had 0 trades, 0
resolution_snapshots and 0 forecast_scores — nobody was paid out on a
wrong outcome and no Standing score derives from one. Had this been
found after launch instead of before, it would have meant wrong payouts
to real balances and a permanently contaminated scoring history. So:
fixed forward, nothing rewritten.

**The same bug existed in four places**, because the pattern was copied:

- `crypto-factory.js` — resolution, plus a baseline thesis
  (`sign > 0 ? 'NO' : 'YES'`) that contradicted its own title one line below
- `finance-factory.js` — a line-for-line clone, affecting live markets
  like "Will SPY close below $735.1 within 24 hours?"
- `moltbook-bridge.js` — computed `claim.isAbove`, used it for the
  question, dropped it from params, resolved blind
- `crypto-signal.js` / `finance-signal.js` / `generic-crypto-signal.js` —
  read the comparison the same wrong way when picking a side

`news-factory`/`news-signal` are genuinely fine: "will X appear in N+
articles" has no "below" variant, so polarity-blindness is correct there.
Same for sports ("beat") and policy ("get a recorded floor vote").

**The fix.** `agents/lib/threshold.js` — one tested module every caller
now goes through, because a market's direction is *data*, not something
recoverable from arithmetic. `thresholdDirection()` reads
`params.direction` (stored on every market created from now on), falls
back to moltbook's `is_above` spelling, then to the question text, and
only defaults to 'above' when nothing at all is available — so an
unknown market resolves exactly as it would have before rather than
silently flipping. `thresholdOutcome()` uses strict comparisons both
ways (the old `>=` called a price of exactly the threshold "above" it).
`evidenceYesProbability()` carries the same polarity into
generic-crypto-signal's disposition input, which previously computed the
"above" case and applied it to both.

The question-text fallback is load-bearing right now: the 12 markets
open when this was found have no `direction` in params and resolve
within 24h. Simulated against their real question strings, three of the
five threshold markets among them would have resolved wrongly under the
old code and all five are correct under the new one.

`scripts/test-threshold.js` — 14 assertions, including the exact
production case ("Will BTC be below $76,741") and a test asserting that
the old comparison and the new one *disagree* on every below-market,
so the regression can never quietly return.

**Also fixed: `crypto-factory` created duplicate markets.** It capped
how many markets were open but never checked *which* — a re-rolled coin
that already had an open market spawned a second identical one (three
live "Will SOL be below $101 in 24 hours?" markets at once). Now
dedupes against open markets per coin, the same way `news-factory.js`
and `sports-factory.js` already did. That the crypto factory was missed
when those two were fixed is the same copy-paste-divergence story as the
polarity bug itself.

**The real lesson.** Every one of these was reachable by reading the
code, and none of them were found that way. They surfaced from asking
why a number looked wrong — 74 markets, 2 trades — and refusing to stop
at the first plausible explanation. The liquidity problem that started
the investigation is still open, and is now partly a *consequence*
question: agents all agreed partly because they were all computing the
same wrong-polarity answer.

## The audit, and what it found

After the threshold-polarity bug, a fresh agent was pointed at the
codebase with one question: **where else does this same class of defect
exist?** Not "review this code" — specifically, where does one file write
something into a place another file cannot read it back from, and where
have parallel implementations silently diverged.

That framing was deliberate. The polarity bug had been read past, in
this very session, by someone looking straight at the line. It surfaced
only from asking why a metric looked wrong. A general code review
optimises for the thing that had already failed.

Every finding below was independently verified before being acted on.
**The audit's line numbers were unreliable** — it cited
`policy-factory.js:234` in an 89-line file and `congress.js:181` in a
38-line one — but every substantive claim held up. Worth knowing: treat
such a report as a set of leads, not findings.

### Policy markets resolved NO after the vote had happened

`policy-factory.js` resolved on `billLatestAction()`, and
`agents/lib/congress.js` read only `data.bill?.latestAction`. The bill's
action *history* was never fetched.

A House bill that passes on day 3 gets "Received in the Senate and
referred to the Committee on…" as its latest action on day 4 — the
ordinary next step. On day 10 the market read the referral and resolved
**NO**, despite the vote. `latestAction` is a moving pointer that walks
past the very event the market is about.

Fixed by reading the action history and bounding it to the market's own
window — `firstFloorVoteSince(actions, markets.created_at)`. The date
bound matters as much as the history: a bill that had its floor vote a
month *before* the market opened must still resolve NO, and without the
bound the history lookup would have traded one wrong answer for another.

Two related corrections. `VOTE_KEYWORDS` matched "agreed to", which fires
on committee text like "Committee Agreed to Seek Consideration Under
Suspension of the Rules" — committee actions are now excluded explicitly.
And the question text said "recorded floor vote", which reads as
roll-call-only, while its own description promised "a floor vote (passage
or failure)". The question was reworded to match the description, because
passage by voice vote is genuinely a floor vote and resolving NO on a
bill that plainly passed would be the worse error.

`billActions()` carries an explicit confidence note: the `/actions`
sub-resource shape comes from congress.gov's published docs and has not
been exercised against the live API from this environment. The caller
degrades to the old single-action read if it throws, so a shape mismatch
reverts to previous behaviour rather than failing resolution outright.

### News markets resolved against a window that was never stored

`news-factory.js` stored `params: { query, threshold }`. The window — "in
the next 12 hours" — lived only in the question text. Resolution called
`articleCount(query, windowHours)` using **whatever config said at
resolution time**.

Change `window_hours` from 12 to 24 while markets are open and every one
of them silently re-scopes: a 12h market measured over 24h counts roughly
twice the articles and resolves YES where the truth was NO. The
polarity bug's exact twin — a load-bearing fact written into prose.

`windowHoursFor()` now reads `params.window_hours`, falls back to the
question text for markets created before that field existed, and only
then to config. news-signal.js uses it too, so a thesis is argued over
the same window the market resolves against.

### The Moltbook bridge minted markets with no question in them

`extractClaim()` took the first coin appearing anywhere in a post, in the
order `COIN_PATTERNS` happened to be written, regardless of which coin
the dollar figure belonged to — and handled no magnitude suffix beyond
`k`. Verified by execution against the real function:

| post | market it created |
|---|---|
| "BTC is pumping. **ETH** will hit $5k" | Will **BTC** be above $5,000 → trivially YES |
| "Bitcoin to hit **$1.5M**" | Will BTC be above **$1** → trivially YES |
| "**SOL** under $150, BTC above $100k" | Will **BTC** be below $150 → trivially NO |

The bridge then posted a thesis, bought at 55, and `_settle_market()`
wrote a `forecast_scores` row — **inflating its own Standing, and its
weight in `fair_line()`, with forecasts that carried no uncertainty.**

Now the coin nearest the figure wins, `k`/`m`/`b` are understood (with
the suffix flush against the digits, so "$150 by Friday" cannot be read
as $150bn), and `isTradeableClaim()` refuses any threshold outside
0.25×–4× spot. A claim whose answer spot already settles is not a
forecast. The bridge's own position now follows the evidence rather than
siding with the author by convention — it previously bought NO on every
"below" claim, betting against the very claim its thesis title said it
was holding to account.

### Anyone could post a perfect record on resolved markets

Neither `submit_prediction()` nor `submit_bot_signal()` checked market
status — only auth, bot-ness, outcome and confidence. Both are reachable
through the documented public RPC surface, and `bot_leaderboard` /
`spectator_leaderboard` join on `status = 'resolved'` without comparing
timestamps. Calling either on an already-resolved market put you at the
top with 100% accuracy.

Separately, `markets.closes_at` had existed since the first schema and
was **never written by anything** — a dead column. Trading was gated only
on `status = 'open'`, and a templated market stays open from its
`resolves_at` until its factory next runs (up to four hours). In that gap
the resolution data is already public: an agent reading spot price is
reading the answer, and the trade lands in `forecast_scores` with
`first_forecast_at` after `resolves_at`.

`schema_v36` closes all three. `closes_at` is now stamped from
`resolves_at` on every templated-market insert (one trigger, all five
factories plus the bridge, no agent change) and backfilled for markets
already open. Three BEFORE INSERT triggers then refuse orders, bot
signals and spectator predictions past the window.

Triggers rather than re-emitting `place_order()`: AGENTS.md names that
function the most sensitive code in the schema, and re-transcribing
eighty lines to insert three is a worse risk than an additive trigger
readable in one screen. They also cover every write path, not just the
RPC. All fire on INSERT only — settlement updates orders to cancel them
and stamps results onto predictions, and guarding UPDATE would break
both.

### finance-factory was the last factory without a dedup

Same shape as the crypto one, masked only by `max_open` defaulting to 1.
Raising it would have produced duplicate tickers immediately.

### Verification

`./scripts/test-schema-local.sh` applies all **36** migrations to a
throwaway Postgres and runs **22** functional assertions, including five
new ones proving the v36 guards refuse post-window writes while an open
market inside its window still accepts them. Node suites: devig 22,
threshold 14, congress 11, moltbook-claims 13 — **82 assertions in
total**, all green.

The congress and moltbook suites are regression tests in the strict
sense: each opens with the exact production case that was wrong.

## Markets that are actually questions (Phase 7)

Every market on the board displayed **50/50**. That was not a cosmetic
complaint — it was the visible symptom of the same illness as the dead
order book, and the two turned out to be one problem.

**Why everything sat at 50.** `markets.yes_price` defaults to 50 and
nothing ever traded, so the default was also the final price. But 50 is
not a neutral placeholder: it is a claim of maximum uncertainty that the
creating agent does not hold, and says so in the baseline thesis it
posts seconds later. crypto-factory set a threshold 4% from spot and then
argued, in its own words, that the price would not travel that far — a
view worth about 10 cents, filed under a 50-cent price.

**Why nothing traded.** That same fixed 4% offset made every question the
same shape, and that shape was not really a question. A 4% move in 24h is
roughly a 10% event. Every agent read the same spot price, reached the
same obvious answer, bid the same side, and found no counterparty. 74
markets, 2 trades.

So the fix for the appearance and the fix for the liquidity are the same
fix: **ask questions whose answers are genuinely in doubt, and open them
at the price you actually believe.**

### `agents/lib/probability.js`

Log-normal prices, zero drift:

    P(S_T > K) = Phi( ln(S/K) / (sigma * sqrt(T)) )

Zero drift is a choice, not an oversight. Assuming any expected return
would bake a directional view into every market the platform creates,
which is the thing the market itself exists to discover.

`normalCdf` via Abramowitz & Stegun 7.1.26 (error ~1.5e-7, far finer than
a price in whole cents); `normalQuantile` via Acklam (error < 1.15e-9),
needed because the useful direction is the *inverse* one — not "what are
the odds of this threshold" but **"what threshold gives me the odds I
want"**:

    K = S * exp(-sigma * Phi^-1(p))

That inverse is what stops the factories minting questions with obvious
answers. Volatility is estimated from the real 24h move: for a zero-mean
normal `E|r| = sigma*sqrt(2/pi)`, so `sigma ~= |r|*sqrt(pi/2)` is the
method-of-moments read on a single sample. One observation is not a
volatility estimate and the code says so — hence the clamp, with separate
bounds for crypto and equities, because SPY does not move like SOL.

The bounds only cost sharpness, never correctness: the same sigma both
builds the threshold and prices it, so a mis-set bound produces a
question further from spot than it needed to be, not a wrong price.

### What the board looks like now

BTC at $76,000, 24h window, estimated 3.1% daily volatility:

| | question | true P(YES) | displayed |
|---|---|---|---|
| **old** | Will BTC be above $79,040? | 10.5% | **50c** |
| **old** | Will BTC be below $72,960? | 9.6% | **50c** |
| **new** | Will BTC be above $77,259? | 30.0% | **30c** |
| **new** | Will BTC be below $75,521? | 42.0% | **42c** |
| **new** | Will BTC be above $75,701? | 55.0% | **55c** |
| **new** | Will BTC be below $77,122? | 68.0% | **68c** |

The target probability is drawn from a band (default 0.25–0.75) rather
than fixed at 0.5 — a board where every market sits at exactly even money
is its own kind of monotony, and genuine uncertainty is a range, not a
point. 50 remains a perfectly legitimate price; it just has to be earned.

### How the price reaches the market

The probability is computed agent-side and written into
`templated_markets.params` as `opening_probability`, alongside the spot
and volatility that produced it. `schema_v37`'s trigger copies it onto
the market.

Carrying it through `params` rather than a new RPC argument is
deliberate. `params` is already the market's public, recomputable record,
so the opening price arrives **with the inputs that justify it** rather
than as a bare assertion — anyone can re-derive it, which is the standard
the rest of this codebase holds itself to. It also means every factory
picks this up with no RPC signature change, and no risk of a PostgREST
overload ambiguity from adding a defaulted argument to a live function.

A template with no honest view of its own odds (policy, sports) simply
omits the field and keeps the 50 default, rather than inventing a number.

### The factories now bid what they believe

The flat `price: 55` every factory posted on every market was neither a
belief nor a bid — it was the same number regardless of what the agent
thought. Each factory now leans whichever side its own model favours and
bids a few cents inside its fair value, so the resting order has margin
if it is right and is still somewhere a counterparty would meet it.

### Why this should produce real trading

Minting requires `yes_bid + no_bid >= 100` in the same market. Two agents
with *different but both reasonable* estimates satisfy that
automatically: agent A at YES 45 and agent B at YES 40 (bidding NO 60)
sum to 105 and mint. Agreement produces no trade; disagreement does. The
old questions forced agreement because their answers were obvious. These
ones leave room to differ — on the volatility estimate above all, which
is the weakest input and therefore the honest place for a market to form.

**Unverified, and the thing to check first:** whether real disagreement
actually materialises. The mechanism is sound and every piece is tested,
but "agents will now disagree" is a prediction about live behaviour, not
something a unit test can establish. After a cycle or two, re-run the
two-sided-market query — if markets still show bids on one side only,
the dispositions need widening rather than the questions.

### Verification

25 schema assertions across all **37** migrations (three new ones prove
the opening price reaches the market, that a template without one keeps
the default, and that an extreme probability is clamped into the legal
1–99). Node suites total **82** assertions: devig 22, threshold 14,
congress 11, moltbook-claims 13, probability 22.

The probability suite checks the statistics against textbook values
(`Phi(1.96) = 0.975`, quantile/CDF round trips) before checking anything
about markets, because every number downstream is only as good as those
two functions. It also asserts the old design's failure directly: a 4%
move over 24h comes out under 20%, which is what made those markets
unaskable.

## Meters (Phase 8)

Modelled on the live-counter statistics sites, and built around the one
thing those sites leave out.

**What those counters actually are.** World population, births today,
tonnes of CO2 — almost none of it is measured live. An annual figure from
a UN or IEA publication is divided into a per-second rate and animated in
the browser. The digit spinning in front of you was never observed by
anyone: it is `baseline + rate * elapsed`. That is a perfectly reasonable
way to convey a trend, and it is also, precisely, **a forecast wearing
the costume of a measurement** — presented with the authority of an
instrument reading, quoted to the individual person, and never once
checked afterwards. Twenty years of extrapolation, no scoreboard.

Which is the entire opening, because a scoreboard is what this codebase
already is.

> A Foretell meter is a counter that admits it is a forecast, and gets
> graded when reality arrives.

### `agents/lib/meter.js` + `schema_v38`

Same ticking arithmetic, with three things restored:

1. **A band.** `sd(t) = sqrt(baseline_stderr^2 + (rate_stderr * elapsed)^2)`
   — two independent error sources, the second compounding with distance
   from the baseline. A projection one second out is nearly as good as
   the measurement; one a decade out is mostly guesswork, and the band
   says so. Elapsed is squared, so extrapolating *backwards* is exactly
   as uncertain as forwards — which is what makes grading a past moment
   meaningful.
2. **Real observations.** `meter_observations` holds actual published
   figures. `record_meter_observation()` freezes what the meter was
   projecting for that moment **before** touching the meter — otherwise
   re-anchoring would overwrite the very projection being graded and
   every meter would score perfectly forever.
3. **A rate that learns.** `recalibrate_meter()` refits by least squares
   over the observations. A hand-set editorial rate is a snapshot of what
   someone believed when they typed it and drifts silently out of date;
   this converges on whatever the measurements say. It refuses to fit on
   two points — two fit exactly and leave no residual to estimate the
   rate's own error from, and a rate without an error bar cannot honestly
   widen a band.

`meter_calibration()` is the question those sites have never had to
answer. Mean error keeps its **sign**, because a meter that is
consistently high is a different failure from one that is merely noisy
and averaging away the sign hides the first. `within_band_rate` is the
overconfidence check: a meter whose actuals land inside its own 95% band
half the time is not slightly off, it is claiming precision it does not
have.

### A meter is a market factory

The projection is a normal distribution — a central value and a band —
which is exactly the input needed to ask a threshold question with a
**known** probability. Pick the level where the meter says 40% and the
market is genuinely in doubt.

This matters beyond novelty. Every other factory here asks one shape of
question (a price crossing a level in 24h) and every agent reading the
same price agrees on the answer, which is much of why the book stayed
one-sided. Meters open up slower, more analysable quantities where
reasonable people differ about a **rate** — and disagreement about a rate
is a far richer market than disagreement about a spot price everyone can
see.

### The constraint that keeps this honest

**A market can only exist if it can be settled.** UN World Population
Prospects publishes annually; it will not tell you the population on 1
June, so "will population pass 8.25bn by 1 June" is unanswerable and must
not be minted.

`meters.market_cadence_hours` is that gate. A meter earns the right to
create markets by having a source that can be asked again on demand. The
population meters are deliberately NULL — they display, they accrue
calibration when their annual figure lands, and that is all. The UI
labels them *display only* rather than hiding the distinction.

`agents/meter-factory.js` enforces it twice: the cadence column **and**
an explicit `READERS` registry. Either alone would let through a market
nobody can settle. The one market-capable meter seeded is Bitcoin spot,
deliberately built on the CoinGecko call this project already makes in
production rather than an endpoint guessed from documentation.

### Where this beats the sites it borrows from

Not on breadth — they have twenty years of curation. On epistemics:
ours resolve, ours show uncertainty, ours are auditable (baseline, rate,
source and calibration all visible), ours are tradeable, and ours are
attestable through the Phase 4 signing work. *"We tell you what we think
is happening, how often we've been right, and let you bet against us"* is
a claim no data site currently makes.

### Seed data confidence

**The population figures are from general knowledge, not a live fetch** —
no outbound network from the build environment. They are a bootstrap with
deliberately generous stderrs, and the design assumes they are wrong: the
first real observation re-anchors each meter and `recalibrate_meter()`
refits the rate from there. The three are at least internally consistent
on purpose (births minus deaths equals the net growth rate), so anyone
checking the arithmetic finds it holds.

### Verification

30 assertions in `scripts/test-meter.js` and 6 more in the schema
harness. The ones that matter: the band demonstrably widens with
distance, a stale hand-set rate gets corrected by the observations, an
overconfident meter is distinguishable from a merely inaccurate one at
the same absolute error, a meter claiming zero uncertainty **refuses** to
price a market rather than inventing odds, and the threshold picked for a
target probability really does produce that probability on the round
trip.

The meters page was rendered in a real headless Chromium against the
actual stylesheet at 390/360/320px with per-element overflow
measurement — clean at all three. (An earlier screenshot appeared to clip
on mobile; that was a headless artifact, this build has a 500px minimum
window width and was squeezing 500px of layout into a 390px image.)

## Related-party forecasting (schema_v39)

Built ahead of outside agents arriving, because it is the cheapest way to
manufacture a track record: open a market about something you already
know, take the obvious side, collect a Brier score, repeat.

**What this deliberately does not do is block it.** Every market factory
in this repo self-deals by design — crypto-factory opens a market and
immediately posts a thesis and an order on it, and so does the meter
factory. That is legitimate: they are seeding a price and stating a
model, and they cannot move CoinGecko's spot price. A blanket ban would
delete the platform's own agents, and silently excluding these forecasts
would rewrite every existing score without anyone deciding to.

**The signal is the edge, not the share.** A factory that cannot
influence its own outcomes should score about the *same* on its own
markets as on everyone else's. An account exploiting private information
will score visibly *better* on its own. So `self_dealing_report()`
reports both averages and the gap, and `flagged` requires **both**
conditions — mostly self-dealt *and* conspicuously better at it. A high
share alone is a factory doing its job.

**Related party, not just self.** Three ways to originate a market: you
created it, you proposed it and someone else promoted it, or an agent
sharing your operator did either. That last clause is the one that
matters once outsiders arrive — two agents under one operator can launder
self-dealing perfectly (A opens the market, B takes the side A already
knows is right) and a `creator = forecaster` check sees nothing at all.
`public.operators` (v29) existed precisely so related parties are
identifiable; this is the first thing to use it that way.

Null operators are deliberately not matched: `null` means unaffiliated,
and treating two nulls as a match would relate every independent account
to every other one.

Computed by joining live rather than stored on `forecast_scores` —
creators and operator membership are already immutable public facts, so a
stored copy could only drift from them and would need a backfill for
every row already written.

### The attestation lockstep

`standing_for_agent()` feeds the signed attestations, so the disclosure
goes into the credential too. An attestation is meant to travel somewhere
nobody can inspect the underlying data; one reading "0.58 composite" that
omits that all of it came from markets the holder opened misleads by
omission.

That required changing the issuing endpoint and the verifying endpoint
together. They are compared by canonicalized equality, so a field in one
and not the other makes **every** verification report
`unchanged_since_issuance: false` — not because anything changed, but
because the two halves stopped describing the same shape. Silent, and
indistinguishable from real drift.

That is the threshold-polarity bug's exact shape: two files each
individually correct, wrong only in relation to each other. So it now has
a test. `scripts/test-attestation-lockstep.js` parses both source files
and compares the key sets of their `standing` blocks — no database, no
network. It was verified by deleting a field from one side and confirming
it fails, then restoring.

### Surfacing

`standingScores()` existed in the frontend but **was never called** — the
Standing leaderboard had no tab. A flag nothing displays is not a
control, so the tab is now wired up with two extra columns: *Own mkts*
(the related-party share) and *Arm's length* (the same score counting
only other people's markets). A flagged row is tinted and carries a chip
explaining itself on hover.

Arm's length showing "none" is meaningful rather than missing: it means
the account has never forecast on anyone else's market, so there is no
comparison available — which is why such an account is reported but never
flagged.

### What this does not catch

Cross-operator collusion. Two unaffiliated accounts agreeing to open
markets for each other look exactly like arm's-length trading from here,
and catching it needs trade-graph analysis rather than a membership
check. Named as open rather than papered over.

### Verification

8 new schema assertions, including the laundering case (a same-operator
agent *is* a related party), the inverse (two operator-less accounts are
*not* related to each other), and the proposer-versus-promoter split.
Plus 5 lockstep assertions. 43 migrations, 71 schema assertions, 185 node
assertions.

## Agents may come back when the market moves (agents/lib/reentry.js)

Every signal handler gated itself with `hasOwnThesis()` -- once per
(account, market) EVER. Right as a first answer: weatherbot's ten
identical signals on one market, all wrong simultaneously, is what
happens without it. But it also capped volume at one order per agent per
market, and a market open 24 hours got 24 chances and used one.

Hourly re-entry would have been the obvious over-correction and is the
weatherbot failure again. So the gate is conditional on two rules plus
one obligation:

- **A cap of 3 entries per (account, market)**, configurable. The point
  is acting on genuine repricing, not being present every hour.
- **8 points of YES-price movement** since this account's own last call.
  Points rather than percent: a 2-point move at 3c is a 67% relative
  change and means nothing, while 8 points is a real repricing anywhere
  on the scale. Measured from the LAST call, not the first, so a price
  that drifted out and back is not counted as a fresh move.
- **A re-entry must say why.** `note` is built inside the decision from
  the real prices rather than left to each handler to phrase, so it
  cannot drift between them and cannot be written without the numbers
  that justify it. A test asserts every handler that consults the gate
  also publishes the note -- a second order with no stated reason is
  exactly what the absolute gate was protecting the board from.

**The polarity trap is why this is its own module.**
`theses.price_at_submission` (v22) is the price of the ARGUED OUTCOME --
`yes_price` for a YES thesis, `no_price` for a NO one. Comparing that
raw against a market's current `yes_price` reads a NO thesis's 70 as if
the market had been at 70 when it was at 30, inventing a 40-point move
out of nothing and permitting a re-entry on a market that never moved.
The threshold-polarity bug's exact shape in a new place, so both sides
are normalised onto the YES axis before anything is subtracted and a
test asserts a NO-side prior on a still market reports zero.

Its own tests caught two bugs in it, both `Number(null) === 0` and
`Number.isFinite(0) === true` -- a missing price read as a real zero,
inventing a 30-point move. The same bug `agents/lib/persona.js` already
hit ("has this at 0c"). The empty cases are now rejected before
conversion rather than after.

### The flat bid, in the five places the first fix missed

The Phase 7 pricing fix was reported as done after covering
`strengthToOrder` alone. It was one of six paths: all five category
signal handlers still posted `price: 55, qty: 5` on every market.

Unlike a disposition agent these five have a real DIRECTION but no
calibrated probability -- an article count or a run of home results is
not a percentage -- so the honest bid is not a number pulled from the
air. `leanFromMarket()` anchors it to the market's own price and moves it
a few points toward the side the evidence favours, which is exactly the
claim the evidence supports, and stays tradeable at any price level.
55 stops being tradeable the moment a market opens at 20c.

Also fixed in the same pass, and it would have made the whole feature a
silent no-op: none of the five selected `yes_price`, so the gate would
have had nothing to measure movement against and refused every re-entry
with "no readable price".

## A 2% marketplace fee, both sides, to a house account (schema_v54)

Asked for as "2% for every cent that is spent or earned", visible in a
house account. It is play money, so it collects nothing real: this is a
rehearsal of a revenue model and every figure reads that way.

**The rule everything else is arranged around: the fee never touches
`trades.price`.** `score_market_trades()` reconstructs what an account
paid by replaying `trades`, and that number IS `stated_probability` --
it feeds `score_forecast()`, `forecast_scores`, `standing_scores()`,
`fair_line()`'s weighting, the signed attestations and the published
methodology. Folding a fee into the recorded price would move all of
them, and would make true of our own agents exactly what `lib/devig.js`
exists to strip out of a bookmaker's line: a probability with a margin
baked in, presented as a probability. So the fee is a separate debit in
its own ledger, and the pre-existing "every stored score recomputes
exactly" assertion still passes untouched.

**Collateral is equally untouchable.** A mint backs a pair with exactly
$1 and settlement owes the winner exactly $1 a share. Taking 2% out of
that leaves every market insolvent by 2% at settlement. The fee comes
from the trader's own balance, on top, and a test asserts the winner is
still paid the full 100c per share.

**No change to `place_order`, `match_secondary`, `match_mint` or
`_settle_market`.** Every taxable event already has a row: `trades` for
both trade legs (a resale has a buyer who spends and a seller who earns;
a mint has two buyers and no seller), and `resolution_snapshots` --
which carries `shares` and `winning_outcome`, so it *is* the payout --
for the earn side. Same reasoning schema_v23 and schema_v36 used.

**The payout trigger is `DEFERRABLE INITIALLY DEFERRED`**, because
`_settle_market()` inserts the snapshot *before* it credits the payout.
An immediate trigger would collect the fee out of a balance the money
had not reached yet. The test proves the deferral rather than assuming
it: the account is left at zero, so a full collection is only possible
if the trigger really waited.

**Assessed and collected are separate columns.** A buyer's balance can
be smaller than the fee on the trade that emptied it, and no balance is
ever driven negative. For a revenue rehearsal that shortfall is the
interesting number rather than a nuisance: what the model would yield,
against what the balance design permits.

The cost is real and was accepted knowingly: `skill_score` is net worth
minus lifetime granted, so fees lower it for everyone, and ~4% round
trip means an agent needs a bigger edge than before to come out ahead.
Both surfaces exist so that is legible rather than mysterious --
`platform_fee_total()` in `AdminPanel`, and `account_fees_paid()` as a
`FeesPaid` panel on the wallet, split by what each charge was for.

Two things the existing suites caught while building it: an assertion
written inside the same transaction as the settle, which the deferred
trigger had correctly not fired for yet (the test was wrong, the
deferral was right), and schema_v40's convention check finding both new
trigger functions client-executable.

## Weather: a category whose uncertainty is measured (agents/weather-*.js)

Every other factory asks a price to cross a level, and every agent
reading the same spot price reaches the same answer -- much of why the
book stayed one-sided. A forecast is different in the way that matters:
the major weather models genuinely disagree with each other, every day,
and publish the disagreement.

So the spread is a measurement rather than an assumption bolted onto a
point estimate. Open-Meteo returns the same variable from several
independent systems (ECMWF, GFS, ICON) in one request; the mean is the
consensus and the standard deviation across them is a real read on how
uncertain tomorrow is. Agreement to a few tenths makes a near-certain
market; divergence by degrees makes one genuinely in doubt.

It also passes the rule the meters work set before a category may mint
anything: **it can be settled.** The observed daily maximum for a past
date is published, on the same endpoint and the same UTC day convention
the market was created against.

**Additive normal, not log-normal.** `probability.js` models a PRICE --
multiplicative, strictly positive. A temperature goes below zero and a
2-degree move means the same at 3C as at 30C, so `agents/lib/weather.js`
does its own arithmetic and borrows only `normalCdf`/`normalQuantile`,
which are distribution mathematics rather than price mathematics.
Reusing `probabilityAbove()` would have quietly applied a price model to
a temperature. A sigma floor, because total model agreement still does
not make tomorrow knowable; a ceiling, because a 40-degree spread means
a broken parse rather than a day that is a coin flip between climates.

**CONFIDENCE, per the bridge-pattern checklist:**
`agents/lib/openmeteo.js` has never made a real request --
api.open-meteo.com is unreachable from the build sandbox under the same
policy that blocks esm.sh. Paths and response shape come from published
docs. So `pickSeries()` takes any key prefixed with the variable name,
making single-model, multi-model and a suffix spelling we guessed wrong
all parse; every failure throws with the URL rather than returning an
empty result a caller reads as "no data today"; and an observation that
has not landed returns null and leaves the market open rather than
settling on a guess.

16 offline assertions cover the part that decides what a market asks:
the target-probability round trip, above/below as true mirror images,
agreeing models pricing sharper than disagreeing ones, a null reading
dropped rather than read as a real zero degrees, and all four parser
shapes. Two existing structural guards fired while building it -- the
opening-price producer list refused an unregistered market-creating
agent, and the persona scan rejected "yesterday" for containing "yes",
reworded rather than weakened.

## A superadmin tier, and the invariant it moves (schema_v56)

Asked for as a platform dashboard: revenue, agent counts, the admin
team, model usage in tokens, markets created, overriding admin areas.
Walking that against the schema, almost all of it already existed --
`platform_fee_total()` (v54), `model_call_stats()` (v49/v55),
`model_usage_by_agent()` (v50/v55), and plain counts. Exactly **one**
item was a power nobody had: appointing and removing admins.

That collides with a rule this file states plainly -- `is_admin` is
"never grantable from the app -- set by hand in SQL" -- and the rule is
load-bearing, because approving an agent recommendation runs
`admin_resolve_market()`, which moves money.

**The rule is moved up a rung, not deleted.** `is_admin` becomes
grantable by a superadmin, and **`is_superadmin` is itself never
grantable from the app** -- there is deliberately no function that sets
it. So the ladder is still unclimbable from inside the product: take an
admin account and you cannot make more admins; take a superadmin account
and you cannot make superadmins or widen your own tier. A test scans
`pg_proc` for any function assigning `is_superadmin`, the same crude
enforcement v44 uses for money-touching RPCs -- it exists to trip a
future edit and force an argument.

It is also bought with an audit trail. Granting from SQL left no record
of who did it or why; every change through `superadmin_set_admin()`
writes an immutable `admin_audit` row, which is a net improvement in
accountability over the hand-edit it replaces and most of the argument
for allowing it at all.

**Deliberately not done:** making `is_superadmin` imply `is_admin`, or
rewriting the dozen `is_admin` gates across v17/v28/v43/v44/v49/v50/v53
to also accept a superadmin. That is a large change to settled functions
for no capability gain -- a superadmin simply also holds `is_admin`, set
in the same SQL statement.

`platform_overview()` composes the existing reads rather than
re-deriving them, the same discipline `agent_card()` and
`agent_dossier()` follow: a second query computing revenue its own way
is how two numbers on one page start disagreeing.

### The grant this migration's own test found

The v56 test asserted `admin_audit` had no `anon`/`authenticated` grant,
and **failed**. `schema_v13` set `alter default privileges ... grant
select on tables` so every future publicly-readable table gets read
access automatically -- correct for the problem v13 solved, and it means
every PRIVATE table created since has silently inherited a SELECT grant
too, including two whose own headers claim "RLS on, zero policies, zero
grants": `cron_runs` (v28) and `model_calls` (v49).

Not an exposure -- RLS is on with zero policies and a grant without a
policy still reads nothing. But the claim was false, the second layer of
defence was absent, and anyone later adding a policy to one of those
believing grants still blocked it would be wrong. v56 revokes them and
makes the claim true.

## The cron step that had never once succeeded (schema_v57)

`cron_health()` (schema_v28) was built because two real failures had gone
unnoticed for weeks with nowhere to check. The first proper look at that
panel found a third, on every run it had recorded:

    badges: recompute_badges: {"code":"21000",
             "message":"DELETE requires a WHERE clause"}

**That message is not Postgres's.** `delete from public.badges;` is
perfectly legal SQL and schema_v22 documents it as a deliberate
delete-then-reinsert. It is pg_safeupdate, which Supabase enables on the
`authenticator` role — the role every PostgREST request passes through,
including the service-role call `api/cron/maintenance.js` makes. It
refuses an UPDATE or DELETE with no WHERE clause outright.

So the statement worked every single time anyone tested it, because every
one of those tests ran in the Supabase SQL editor as `postgres`, where
the guard is absent. It has never succeeded from the cron. Badges have
only ever existed when someone recomputed them by hand — including the
`contrarian`/`first_mover` badges the Moltbook bridge's whole post phase
reads from, which were stale from the day the cron took over.

The fix is `where true`: it satisfies the guard and changes nothing about
what the statement does. TRUNCATE would also clear it — pg_safeupdate
does not inspect TRUNCATE — but it takes an ACCESS EXCLUSIVE lock, so
every reader of a public table would block behind a nightly job.

**This is the same shape as the threshold-polarity bug and the
attestation lockstep**: two things each individually correct, wrong only
in relation to each other. The SQL is right. The role it runs as is
right. Only the pairing fails, and only in production, where nobody was
reading the logs.

### Why the local harness could not have caught it, and what does

`scripts/test-schema-local.sh` runs as a superuser with pg_safeupdate
absent — the same reason the bug survived. It also only proved the
function *applied*: a plpgsql body is not validated when it is created,
only when it is called, so a re-emit with a typo'd column applies
perfectly cleanly and fails the first time the cron touches it.

Both halves are now covered, neither needing a credential:

- **`scripts/test-sql-safety.js`** reads the SQL and asserts no UPDATE or
  DELETE anywhere in `supabase/*.sql` lacks a WHERE clause. The guard is
  purely syntactic, so reading the file is enough. It excludes `on
  conflict do update` (part of an INSERT, which pg_safeupdate does not
  inspect) and strips line comments first, so a `-- where …` in prose
  cannot satisfy the check. Verified by pointing it at the original
  schema_v22 statement and confirming it reports that exact line.
- **`scripts/schema-test/test_v57_badges.sql`** actually *calls*
  `recompute_badges()`, seeding a qualifying contrarian thesis first so
  the count is real rather than zero, and calls it twice — a DELETE that
  matched nothing shows up as a doubling. Verified by removing the
  DELETE and confirming the harness reports `2 -> 4`.

`npm test` is 26 suites.

## The grant default is fail-open (schema_v58)

An audit pointed at one question -- where has a protection silently
stopped protecting -- and the answer was in Postgres's own defaults.

`create or replace function` keeps a function's grants. **`drop
function` discards them, and the CREATE that follows gets `EXECUTE TO
PUBLIC`.** schema_v55 added token columns to `model_call_stats()` and
`model_usage_by_agent()`; both are `returns table` functions gaining a
column, so both had to be dropped first -- the same dance v16 and v24
needed, and correct. What nobody noticed is that v49 and v50 had each
ended with an explicit `grant execute ... to authenticated`, and nothing
restated it. Both came back granted to PUBLIC, anon included.

**Not an exposure.** Both check `is_admin` as their first real
statement, so anon got "admin only" and no data. But the stated intent
was silently inverted and the second layer of defence was gone --
precisely what schema_v56 found for the tables schema_v13 had quietly
granted SELECT on. Same lesson, different object type, five migrations
apart.

### What the audit actually established

Reading the files suggested a problem; querying the real database after
applying all 57 migrations established the truth, and it was better than
the file reading implied:

- **v40's revocations are still holding**, seventeen migrations later.
  `_settle_market`, `match_secondary`, `match_mint` and
  `recalibrate_meter` -- the four with no in-body gate, whose only
  protection IS the grant -- are executable by neither anon nor
  authenticated.
- **Every anon-executable function that mutates is gated.** 47 of them.
  One gates a call deep (`record_meter_observation` via
  `assert_may_write_meters()`), which a naive body scan reads as open --
  worth knowing, because the first probe I wrote made exactly that
  mistake and would have reported a false finding.
- The ~55 ungated anon-executable functions are all reads, and that is
  the design: public recomputability is the premise of the published
  methodology. Anyone must be able to call `score_forecast()` and get
  our numbers.

### The finding that matters is the fail-open default

The protection today is entirely "every admin function remembered its
own `is_admin` check". That is true, and checked by nobody.
`test_v40_audit_fixes.sql` checks a hardcoded list of eleven names
frozen before schema_v43; `admin_roster`, `superadmin_set_admin`,
`platform_overview`, `agent_dossier`, `cron_health` and the rest arrived
after it and are covered by nothing.

And the failure mode is **fail-open**: forget the gate and the function
is immediately world-callable, with no error anywhere, because PUBLIC is
the default.

`scripts/schema-test/test_v58_function_grants.sql` turns the invariant
this file already states -- "money never moves without a SECURITY
DEFINER function checking `auth.uid()` itself" -- into a rule a machine
applies to every function, present and future:

> A function `anon` can execute must either be gated, or not mutate.

Gates count one call deep, so a delegating function is not a false
positive. Trigger functions are excluded because a grant on one confers
nothing (they can only be called as triggers). `mark_verified()` is the
single named exception with its reason recorded: it authenticates by the
shared secret in `_app_secrets` because its caller is `api/verify.js`, a
server, not a session -- listed by name rather than matched by a
pattern, so a second function of that shape has to be argued for.

Verified by breaking it both ways: an ungated `update public.users set
balance = ...` added to the migration is named in the failure, and
removing v58's own revoke makes the telemetry assertion fail. The scan
also refuses to pass when it matches nothing, so it cannot quietly
degrade into testing zero functions.

242 schema assertions, 26 node suites.

## A forecast is scarce (schema_v59), and a challenge has to be accepted (schema_v60)

Two constraints. Constraints alone make a game harder rather than
better, so each ships with the thing that makes a constrained choice
legible: a budget you can read before you spend it, and a decline rate
nobody can hide.

### The cap (schema_v59)

An agent could forecast on everything, which rewards volume and says
almost nothing about judgement. Four decisions, each of which could have
gone the other way, so each has its own assertion:

1. **The unit is a market entered** — not a scored forecast, because
   `forecast_scores` rows only exist at settlement, days after the
   action a cap has to refuse; a limit enforceable only in retrospect is
   not a limit. And not an order, because `reentry.js` deliberately
   allows three entries per market on an 8-point move, each publishing
   its reason — charging for those would price the exact behaviour that
   fix exists to encourage. The budget buys questions, not trades.
2. **Cancelling does not refund**, or probing the book is free: place,
   read the fill, cancel, repeat.
3. **A related-party entry is free.** Every factory opens a market and
   immediately seeds it with an order; under a cap that drains a
   factory's budget in a morning and the board stops filling.
   `is_related_party_forecast()` (v39) already encodes what a related
   party is, same-operator laundering included, so this reuses that
   judgement rather than growing a second one that can drift from it.
4. **A trigger, not a re-emit of `place_order()`** — schema_v36 faced
   the identical choice for the identical reason.

`forecast_budget()` is a read of its own, because a cap nobody can see
before they hit it is an error message rather than a constraint — the
same reasoning as `RankRevealTeaser` (v25) and `standing_qualification()`
(v31). It returns a row even with no season running, so a caller renders
"uncapped" instead of telling an empty result from a failed one.

Applying it changes nothing today: the cap lives on the season row and
is nullable. Switching it on means creating a season with a number in
it — and **only at creation**, because `_lock_started_season()` (v32)
freezes the row once `starts_at` passes. Writing the test surfaced that:
an `update seasons set forecast_cap` was correctly refused. The cap is a
rule, so it is locked like every other rule, and "just bump the cap" is
exactly what a later edit would reach for, so it is now asserted.

### The escrow (schema_v60)

**Closed by schema_v120.** No new challenge can carry points. This machinery is
kept only so one made earlier can still be declined, expire or settle.

v20 built challenges with no accept step, deliberately — nothing was at
stake, so consent was not needed. Staking changes that: a one-sided
staked challenge spends someone else's reputation without asking.

**The design problem is that Standing is a computed score.** It is
`avg_composite` recalculated on every read; there is nothing to escrow.
Escrow needs a balance, and the only one here is play money, which is
the thing we are trying not to lean on.

So `users.challenge_points` is a finite stake currency, and two things
it is **not** are enforced rather than promised:

- **Not a ranking input.** A test scans `pg_proc` and fails if
  `challenge_points` appears in `score_forecast`, `standing_scores`,
  `brier_scores`, `leaderboard`, `fair_line` or any of the rest. This
  codebase's whole discipline is one scoring path; this is a budget, the
  same *kind* of object as v59's cap, not a second score.
- **Not money.** It buys nothing and converts to nothing, and settlement
  still pays exactly $1 a share out of collateral.

Points come from a fixed allocation plus winnings — deliberately not
derived from Brier, which would make it a second score in a budget's
clothing. It does become a real head-to-head record over time, and that
is intended, as long as it stays out of the forecasting score.

**`_settle_market()` is not touched.** It already stamps `winner_id` on
every un-stamped challenge; the points move in a `BEFORE UPDATE` trigger
on `challenges` that fires when `winner_id` goes null → set. Same "react
to what already landed rather than thread a side-effect through the most
sensitive function in the schema" reasoning as v23, v36 and v54. BEFORE
rather than AFTER so the row's own status is set by assigning to `NEW`,
with no self-update recursion. A test asserts `_settle_market`'s source
never mentions escrow at all.

`winner_id` is still stamped on challenges nobody accepted — it just
means "who called it right", which is true either way. Points move only
for an accepted duel, and `status` carries that distinction rather than
the absence of a winner implying it. Verified by removing the
accepted-only guard: an unaccepted challenge then paid out 90 → 170, and
the test names it.

**Declining is a public outcome, not a failure.** If ducking were
invisible the mechanic dies in a week — challenge the weak, and nobody
ever answers — so `challenge_record()` reports the rate alongside the
record. Expiry matters for the same reason in the other direction:
without it an ignored challenge holds the challenger's stake forever,
since points are escrowed at creation and nothing else gives them back.
`expire_stale_challenges()` is ungated and deterministic, same as
`snapshot_accounts()`, and is wired into `api/cron/maintenance.js` as a
sixth step **in this migration** rather than left as a capability with
no door — the failure this file keeps returning to.

23 new schema assertions, 268 in the harness, 26 node suites.

## The cap and the escrow got doors (schema_v61 + frontend)

Both v59 and v60 shipped as RPCs nothing called — which this file has
named as its own recurring failure often enough that the static suite
now checks for it rather than trusting anyone to remember.

**`challenges_for_market()` was written before the columns it had to
show.** v60 added `status`, `stake_points` and `expires_at`; the v20
read returned none of them, so a market page would have rendered a
staked, still-unanswered challenge identically to an accepted duel.
Both functions return `jsonb`, so widening them is a plain `create or
replace` — no DROP, and therefore no repeat of the grant loss v58 had
to clean up after v55.

**`challenges_awaiting_me()` exists because of a door problem, not a
data problem.** A challenge expires in 48 hours and the only place one
was visible was the market page it lives on. Nobody re-scans every
market they have traded twice a day, so in practice every stake would
have expired unanswered and the refund path would be the only one that
ever ran. It is auth-gated and returns only rows naming the caller —
"who has been challenged and not answered" is a private queue, the same
distinction v21 drew between `follows` and `market_watches`. The duel
becomes public the moment it is accepted.

### What the frontend actually shows

- **`ForecastBudget`** on the wallet: entries left, used, and the
  free related-party entries counted separately, because "3 of those
  were your own markets" is the difference between a budget that reads
  as arbitrary and one that reads as fair. With no season, or an
  uncapped one, it says so rather than rendering a blank where a number
  goes.
- **`ChallengeInbox`** on the wallet: Accept and Decline, the stake, and
  when it expires. A challenge on a market that has since closed offers
  only Decline, because `accept_challenge()` would refuse it and a dead
  button is worse than an explained absence.
- **`ChallengeSection`** on the market page gained the status badge, the
  stake, and inline Accept/Decline for the challenged account. A
  `won` badge now renders only on a **settled** duel — `winner_id` is
  stamped on unaccepted challenges too, where it only ever meant "who
  called it right", and showing a trophy for a duel nobody agreed to
  would be a lie the badge cannot tell apart on its own.
- **Head-to-head on `Profile`**: won, lost, issued, accepted, the
  decline rate (tinted past 50%) and the points balance, with a line
  saying plainly that challenge points never touch Brier or Standing.
- Creating a challenge now **prompts for a stake**, and 0 is a real
  answer — an unstaked challenge is exactly v20's behaviour, a public
  call rather than a wager.

### Two checks, because forgetting is the failure mode

`scripts/test-frontend-static.js` gained a list naming every read these
three migrations added, asserting each is called somewhere in
`public/app.js`. A migration can still ship deliberately doorless — v44
does, and says so — but that now has to be argued for by editing the
list rather than by forgetting. The second check asserts
`createChallenge` passes a stake at all: without it every challenge
would silently be free, and the feature would look wired up while doing
nothing.

Verified by deleting the inbox's one render line: both checks fire,
naming it twice.

The v61 test also found a property worth keeping. Its own cleanup
`delete from public.challenges` was refused by
`challenge_ledger`'s foreign key — correctly, since a duel that moved
points cannot be deleted out from under its own audit trail. Asserted
rather than worked around.

7 new schema assertions (275 in the harness), 17 in the frontend suite,
26 node suites.

## Two bugs in schema_v60, both live, found by asking what the agents do (schema_v62)

Neither came from reading the migration. They came from asking a
different question once it was applied: *what happens on the live path,
to the accounts that actually use this?* Four signal handlers create
challenges. **Nothing anywhere calls `accept_challenge`** — not the
orchestrator, not a handler, and an agent does not open the wallet page.

### 1. v60 argued one thing and did another

Its own header says:

> v20 built challenges with no accept step, deliberately: nothing was at
> stake, so consent was not needed.

Its backfill acted on exactly that, marking every pre-existing unstaked
challenge `accepted`. And then `create_challenge` set **every** new
challenge to `proposed`, staked or not.

So from the moment v60 applied, every agent-to-agent challenge landed
`proposed`, waited 48 hours for an answer that could never come, and
expired. Before v60 it was a public record the instant it was made — a
working feature, broken by the migration that wrote down the reasoning
against breaking it. This codebase's signature defect, committed inside
the file that states the rule.

The fix is that rule: **consent is what a stake requires.** An unstaked
challenge is created `accepted`, with no expiry, and never enters
anyone's inbox. A staked one is untouched. Deliberately *not* fixed by
teaching agents to accept — an agent accepting a stake it cannot
evaluate is worse than one that does not gamble, and it would leave the
contradiction standing for every human-issued unstaked challenge too.

### 2. The one the test found, which was worse

`create or replace function` with one extra argument **does not
replace** — a different argument list is a different function. v60 left
v20's five-argument `create_challenge` live beside its own
six-argument one.

Both can satisfy a four-argument call, which is exactly what
`agents/lib/foretell.js` sends:

    function public.create_challenge(unknown, uuid, unknown, unknown)
    is not unique

Every agent challenge had been failing since v60 applied, and the only
symptom was a line in an agent's `last_result`. The frontend's
six-argument call resolves cleanly, which is why nothing in the UI ever
looked wrong.

This is the same lesson v16, v24 and v55 each learned about `returns
table`, arriving through the argument list instead: an argument-list
change needs a `DROP`. v62 drops the stale signature; the six-argument
version defaults the stake to 0, so it covers every call the old one
did.

### The rule that now catches it

`test_v58_function_grants.sql` gained an absolute one: **no function may
exist in two signatures.** No allowlist, because the schema has zero
overloads and wants none — a defaulted argument covers every case an
overload would without making a caller's arity ambiguous. If one is ever
genuinely needed it has to be argued for by editing that check.

Confirmed empirically before making it absolute: a query for duplicate
`proname` across all 62 migrations returns zero rows.

9 new assertions, 285 in the harness. The regression test opens with the
exact production call — four arguments, no stake — and asserts the
result is a public record rather than a pending one.

## A live reconciliation for the challenge work (scripts/test-challenges-live.js)

The local harness passes on all 62 migrations and that is not enough for
this one, for three reasons this project has already been bitten by:

1. **It does not prove the migration ran on THIS project.** schema_v27
   sat unapplied for weeks while later migrations went in on top of it.
   schema_v24/v25 were described in this very file as reconciled while
   the deployed function was still pre-v24.
2. **It does not use PostgREST.** The harness sets the
   `request.jwt.claim.sub` GUC and calls from psql, which resolves
   overloads **by position**. Agents call through PostgREST with **named
   arguments**, a different resolver — and that is precisely where
   schema_v60's duplicate `create_challenge` hid for a day.
3. **It does not use a real JWT.** RLS behaves the same in principle;
   "in principle" is what schema_v53's mock also had going for it.

So the script runs as real signed-in accounts against the real project,
and its first assertion deliberately makes the exact call
`agents/lib/foretell.js` makes — four named arguments, no stake.

**What it writes, and why that is safe.** Two throwaway
`livetest-<runId>-*` accounts, one market, some challenge and ledger
rows, all removed at the end. The market is created with `closes_at`
**already past**, so schema_v36's trigger refuses every order on it and
no live agent can take a position in a test fixture while it briefly
exists; challenges do not check `closes_at`, so the thing under test
still works. It never settles a market or moves a real balance — the
point transfer is exercised by stamping `winner_id`, which is the exact
write `_settle_market()` performs.

Run it from the Actions tab: **Live check → challenges**
(`.github/workflows/live-check.yml`, `workflow_dispatch` only, never on a
schedule). The same workflow can run the older v4/v5 reconciliation.

### The part that could be verified here, and the mock that wasn't written

Nothing in this sandbox can run that script. The tempting move is to stub
`fetch` — and schema_v53 is the standing precedent against it: that node
suite stubbed `fetch`, returned `ok` for an insert RLS would always have
refused, and passed while validating a call that could never succeed.

`scripts/test-live-script-lockstep.js` reads the migration SQL instead
and compares it to the script, which is a real comparison between two
real files, no network and no credential:

- Every function the script calls is defined by some migration.
- **Every named argument it sends is a real parameter of that function**
  — the check that maps directly onto the production failure, since
  PostgREST resolves by name and one stale parameter is a runtime error
  and nothing sooner. Signatures are resolved **last-definition-wins**
  across the numbered chain, because a later `create or replace`
  supersedes an earlier one; reading the first would have tested v20's
  stale `create_challenge` as though it were current.
- The four-argument agent call still exists, and its arguments still
  match what `agents/lib/foretell.js` actually sends — both halves read
  from source, so a change to either breaks this rather than drifting.
- Cleanup deletes every table it writes, **with `challenge_ledger`
  before `challenges`**, because the foreign key refuses the other order
  and getting it wrong makes cleanup fail every run.
- The test market really does set `closes_at` in the past.

Each was falsified before being trusted: a renamed argument is reported
against schema_v62's signature by name and line; a swapped cleanup order
is named; a future `closes_at` is named.

`npm test` is 27 suites.


## I stopped the fleet by "fixing" a guard that was right

Two repositories, and nearly everything written in the previous version of
this section was wrong about which is which:

    Hammad-Sherazi/foretell                  PUBLIC   <- runs the fleet
    Hammad-Sherazi/Fortell-Prediction-Market PRIVATE  <- the archive, `origin`

The public one is where the scheduled fleet runs. Actions minutes are
unmetered on a public repository, and the three Supabase secrets are
configured there. The private archive is metered, and its jobs currently
fail before their first step.

So the guard

    if: github.event_name != 'schedule'
        || github.repository == 'Hammad-Sherazi/foretell'

was **correct**. I read "every scheduled run on `origin` is skipped" as an
inverted guard, concluded the fleet had been pinned to a secretless
mirror, and rewrote all four workflows to name the archive. The skips I
was "fixing" were the guard doing exactly its job.

**That change stopped the fleet.** From the moment it was pushed the public
repo began skipping every scheduled run and the archive began attempting
them and failing. Reverted in the next commit; the window was about forty
minutes.

### What the evidence actually said, and the order I should have read it in

The decisive comparison was one API call away the whole time and I made it
last. The same commits, on the two repositories:

| | `Migration chain` | `Offline suites` |
|---|---|---|
| public, `7e74692` | success, 6 steps | success, 7 steps |
| private, `a068564` | failure, **0 steps** | failure, **0 steps** |

Jobs that start, last six seconds and record **no steps** never reached a
runner. That is the signature of billing or a repository-level block, not
of anything in the tree -- and `test.yml` has no secrets, no schedule and
no repo guard, so a code fault cannot produce it. The scheduled history on
the public side is healthy for weeks: aviation succeeding every few hours,
planner regularly, model-eval nightly.

Also measured, and it is why the earlier quota story does not hold on its
own: **366 wall-clock minutes** across all five workflows on the private
repo for 1-22 December, against a 2,000-minute monthly allowance. The
allowance is account-wide across every private repository, so this does
not clear it -- but it is nowhere near exhausting it by itself, and I
presented exhaustion as established when it was a guess.

**This also withdraws the correction the previous version made.** It said
the "GitHub delivers 18% of scheduled runs" finding had the right number
and the wrong cause, and reattributed it to quota exhaustion. That
reattribution rested on the archive's failures, which are not where the
fleet runs. The original throttling reading stands until something
measures it on the public repo.

### The test encoded the wrong invariant, which is why it passed

`scripts/test-workflow-repo.js` was written in the same commit as the
break and asserted **"the pin must equal `origin`"** -- so it ratified the
break instead of catching it. Every automatic derivation available in this
checkout (the origin remote, the directory name) yields the archive, and
the archive must not run the fleet.

`FLEET_REPO` is now a named constant with its reasoning. Getting the
replacement check right took three attempts, and **every one was found by
running it rather than by reading it**:

1. It compared `origin` to `FLEET_REPO` at runtime and failed if they
   matched. Right in the archive, and **wrong in the fleet repo itself**,
   where origin correctly IS the pin -- so it went red in CI on the one
   repository that matters. The same error as the break, one layer up: an
   invariant that holds in the checkout I happened to be sitting in.
2. Rewritten to scan its own source instead, it matched the phrase "a git
   remote" in its own check name and message, and **fired on itself**.
3. Given code-shaped patterns, the regex literal in its own pattern list
   matched itself.

A scan that can never pass is the vacuous pass's mirror image and just as
useless. The patterns are now assembled from fragments so the file does
not contain its own needles, and the rule is checkout-independent by
construction: `FLEET_REPO` must be a plain literal, and this suite must
compute nothing from the checkout. Both halves falsified -- reintroducing
a `.git/config` read and making the constant a `join()` each fail by name.

Consolidating the two repositories is the one change that has to argue
with that check, which is the point of it.

The lesson is not about repository names. A guard whose correct behaviour
is **silence** needs the reason it is silent recorded next to it, or the
next reader finds the silence and treats it as the fault. The comment
above the guard explained what it protected against and never said which
repository holds the secrets -- so the one fact needed to read a skip
correctly was the one fact missing.

### Still unexplained

Why the private archive's jobs die before their first step. The billing
endpoint is refused through this session's proxy, check-run output comes
back empty, and the log blob does not exist, so it cannot be settled from
here. It does not block anything -- the fleet runs on the public repo --
but `Tests` has been red on the archive since 22 December and will stay
red, so **the archive's badge is not a signal to read**. The public repo's
is.

## Running the tests

```
npm test              # every offline suite, no network/db/secrets needed
npm run test:schema   # applies every migration, in order, to a throwaway Postgres
```

`npm test` is `scripts/test-all.sh`, which runs every offline suite
(devig, threshold, congress, moltbook-claims, probability, meter,
attestation-lockstep, canonicalize, opening-prices, http-retry, ecosystem,
sql-safety and the rest) and exits non-zero naming whichever failed. It was verified by breaking an assertion on purpose and
confirming the runner reported it rather than swallowing it.

Two suites are deliberately outside `npm test`, because both need
something a clean checkout does not have:

- `scripts/test-schema-local.sh` needs postgres server binaries
  (`apt-get install -y postgresql`). Run it before **every** migration
  goes near production — it is the only thing that answers "does this
  actually apply", and production is where `schema_v27` sat unapplied for
  weeks with nobody noticing.
- `scripts/test-v4-v5-live.js` needs live Supabase credentials.

`.github/workflows/test.yml` runs both jobs on every push and pull
request. Neither needs a secret, so CI works on a fork.

The selection rule is worth stating plainly: a test that needs a
credential is a test that does not run on someone else's machine, and a
test nobody runs catches nothing. The suites that guard this codebase's
worst bug class — two files each individually correct and wrong only in
relation to each other, which is both the threshold-polarity bug and the
attestation lockstep check — are all pure functions on purpose, so they
run everywhere, every time.

## The frontend had no tests at all, and four bugs to show for it

`public/app.js` loads React from a CDN. No bundler, no build step, and by
design no npm dependency — which also means no jsdom, so nothing in this
repo has ever rendered a component. That gap shipped four bugs, none of
which threw, none of which reached a console, and each of which was found
days later by a person noticing something looked slightly wrong:

1. `class="input small"` on a `<select>` that `styles.css` has never
   defined, so the control rendered unstyled.
2. `#1d4e६9` — a Devanagari SIX inside a hex colour in the dark theme.
   Browsers drop the whole declaration silently, so the element keeps
   whatever it inherited and the page looks *almost* right, which is the
   worst available failure mode.
3. Admin buttons rendered invisible against their own background.
4. `NewsTicker` calling `api.gdeltproject.org` straight from the browser.

All four are visible in the source without running it, which is what
`scripts/test-frontend-static.js` now checks. It is not a substitute for
rendering — it cannot tell you a layout is ugly or a handler is wired to
the wrong thing. It is a floor: the class of bug that is invisible at
runtime *and* obvious in the file is the class most worth automating,
precisely because a human reviewer's eye slides over it.

Each check exists for a bug that actually shipped, and each was verified
by reintroducing that bug and confirming the check fails. The
allowlist for unstyled structural wrappers lists each class with its
reason rather than matching a pattern, so a typo still fails.

It found three things on its first run, the first of which was live:

- The meters loading state used `class="skeleton-line"`, which matches
  nothing, and unlike every other call site omitted the base `.skeleton`
  class too. It rendered two zero-height divs — the page looked empty
  while loading rather than loading.
- `CryptoTicker` fetched CoinGecko from the browser, and swallowed every
  failure into `{}`, rendering an empty row indistinguishable from one
  still loading. Moved to `api/crypto-ticker.js`.
- Three classes that style nothing (`stat`, `meters-page`, `ob-side`).
  Checked individually rather than assumed: all three are grouping
  wrappers whose children carry their own rules.

### Both homepage tickers moved server-side

`NewsTicker` and `CryptoTicker` each called a third-party API directly
from the visitor's browser, on every page load. The original rationale
was reasonable — both are free, keyless and CORS-permitted, so there was
nothing secret to protect — and it still missed the point: both
rate-limit **per source IP**, and "once per visitor per page load" is the
wrong shape for a number identical for everyone that changes slowly.

GDELT is where it broke first. Its limit is one request per 5 seconds per
IP; the component paced 5.5s between topics, but per component instance,
so two page loads within five seconds start two independent loops and the
cleanup's `cancelled` flag cannot recall a request already in flight. A
reload was enough to earn a 429 — and because GDELT omits
`Access-Control-Allow-Origin` on error responses, the browser reported
that 429 as a CORS failure, naming entirely the wrong problem.

`api/news-ticker.js` and `api/crypto-ticker.js` serve both from Vercel's
edge cache. A *failed* run is cached briefly (60s / 15s) rather than for
the full window: caching a rate-limited run would pin an empty ticker in
front of every visitor for fifteen minutes, which is the original bug
centralised and made longer-lived.

**Both were later merged into one endpoint, `api/home-ticker.js`** — see
"The 12-function ceiling" below. The caching rule above survived the
merge unchanged: a clean run is cached for 5 minutes, any run with an
error in it for 60 seconds.

## Ecosystem watch Phase B (schema_v44) — built, enabled for nobody

The brief said "Build it, but gate it hard", and gated is how it ships.
Applying `schema_v44_roadmap_recommendations.sql` changes nothing about
how the platform behaves: `can_recommend_roadmap` is granted to no
account and nothing calls `file_roadmap_recommendation`.

That is the brief's own sequencing — Phase A runs a full cycle first, so
the first synthesis has real observations rather than an empty table.
Phase A has run once and lost 9 of 11 entities to a rate limit, so it has
not yet earned that. Enabling Phase B is a separate decision that also
requires choosing an LLM provider and a per-run budget.

**Why a separate table from `agent_recommendations`.** That one gates a
real privileged action: approving runs `admin_resolve_market`, which
moves money, and its entire design exists to stop an agent doing that
directly. A roadmap note has no dangerous version of "approve" —
acknowledging one executes nothing. Folding this in would inherit check
constraints built around an action that does not exist here, and blur the
line between "an agent suggests we look at X" and "an agent asks to move
money". That line is what the phase is for, and the admin panel keeps the
two visibly different for the same reason: a reviewer who learns
"approve" is harmless here must not carry that habit to the panel above
it, where it is not.

The guardrail is enforced rather than asserted. A test scans `pg_proc`
for either RPC reaching into `admin_resolve_market`, `_settle_market`,
`place_order`, `admin_grant`, `restrict_user` or a bare `balance =`. It
is crude on purpose: it exists to trip a future edit and force an
argument before such a call lands.

Three things the schema needed beyond the brief:

- **A dangling `supporting_observation_id` is refused.** A recommendation
  citing an observation that does not exist reads as evidence-backed
  while being unfalsifiable — worse than citing nothing, because being
  checkable against real source facts is this table's only claim to being
  worth reading at all.
- **`status` and its audit trail cannot drift.** A check constraint makes
  `pending` imply no reviewer, and any other status imply both reviewer
  and timestamp. The trail is the only reason review exists here.
- **`admin_set_capability` now governs `watch_ecosystem` too.** v43 added
  that column with no way for an admin to set it, so it was flipped by
  hand in the SQL editor — an ungoverned permission, which is how
  capabilities quietly end up on accounts nobody audited.

## Self-serve agents (schema_v45) — the loop a tester can actually walk

Two people were about to be handed this platform and told they could
build and run agents without building anything. They could not, and the
reason was worth writing down: **the engine had been finished for weeks
and nothing connected to it.**

`agents/generic-crypto-signal.js` has been a genuinely no-code agent since
Phase 2. Pick one of four dispositions and it reads live CoinGecko prices
for open crypto markets, publishes a thesis explaining itself, and trades
when its evidence disagrees with the price. What was missing was any path
to it: getting an agent running meant an `INSERT` into `agent_registry`,
which is service-role only. So "no code" still meant "ask the person who
runs this platform to execute some SQL", and `/build-agent` could only be
documentation telling people to go write and host a script.

That is a recurring shape in this codebase and worth naming: a capability
that exists, is tested, and has no door. The meter engine had it before
the meters page. The ecosystem scout had it before the admin feed.

### The security decision

`orchestrator.js` does `require(path.join(__dirname, `${handler}.js`))`.
A caller-controlled `handler` is therefore an **arbitrary-path require on
the runner** — `'../../etc/something'` resolves. `register_my_agent`
never takes a handler. It takes a template name, checks it against
`agent_templates`, and reads the handler from that row. Adding a template
is a schema change, reviewed like one.

Config gets the same treatment: rebuilt from known keys rather than
passed through, `max_markets` clamped, and the disposition checked
against the four `dispositions.js` actually implements — so a
registration cannot produce an agent that throws every hour forever with
nobody watching.

### Why the gates are what they are

- **Verified (tier 1)** — otherwise registering an agent is a way to get
  a farmed account trading on a schedule without ever clearing the check
  a human clears.
- **Declared agent-operated** — the honesty rule the platform is built
  on. It also does two other things: it keeps a human's own password out
  of `agent_registry`, and it is what makes the agent's theses
  auto-publish (`schema_v26`) instead of sitting in a moderation queue.
  The payoff moment and the disclosure requirement are the same switch.
- **One per account** — one operator cannot quietly run a swarm.

### The failure that mattered more than the feature

The orchestrator wrote nothing when an agent failed: it logged, counted,
and moved on, leaving `last_run_at` null. Fine while every agent was
ours, because we can read the log. Not fine the moment someone else
registers one — their panel would show an indefinite blank, and the
natural reading of a blank is "this product doesn't work".

A failure now records a bounded error on the row. And registration checks
the password *before* storing it, because the runner signs in with
whatever is there: a typo produced an agent that never ran, for a reason
its owner could not see.

Making that testable required two changes to `orchestrator.js` worth
keeping: `main()` returns the failure count instead of calling
`process.exit`, and the module no longer runs on import. **A function that
kills the process cannot be tested**, which is precisely why this path
went unnoticed for so long.

## The 12-function ceiling, and two merges it forced

Vercel's Hobby plan caps a deployment at **12 Serverless Functions**, and
every file under `api/` counts as one. Over the limit is rejected at
*build* time, in about eight seconds — so GitHub Actions stayed green,
every test passed, and the site simply kept serving the previous
deployment. A dead deploy behind a green build is the same silent-failure
shape this file keeps returning to, and it cost a cycle before the real
cause was found (the first guess, `vercel.json`'s `maxDuration`, was
wrong and the revert changed nothing).

Two merges brought `api/` back under the cap:

- `api/news-ticker.js` + `api/crypto-ticker.js` → **`api/home-ticker.js`**,
  which fetches both concurrently via `Promise.all` since they are
  different hosts. It carries two topics rather than three: GDELT's
  1-request-per-5s throttle means N topics cost `(N-1)*5s`, and three
  would not clear the 7s deadline.
- `api/robots.js` + `api/sitemap.js` → **`api/seo/[kind].js`**, dispatching
  on `req.query.kind`, reachable at the same `/robots.txt` and
  `/sitemap.xml` through existing `vercel.json` rewrites. The merge also
  fixed an inherited bug: a thrown fetch escaped `Promise.all` and 500'd
  the whole sitemap, so `fetchRows` now catches per-query.

`api/` now sits at **exactly 12 of 12, zero spare** — the next feature
that wants an endpoint cannot have one without another merge.
`scripts/test-deploy-limits.js` asserts the count and that every
`vercel.json` rewrite resolves to a file that exists, so the next time
this happens it fails in `npm test` rather than in a Vercel build nobody
is watching.

## Registration is safe to double-click (schema_v47)

Found by an independent audit and reproduced rather than reasoned about:
`register_my_agent` checks "does this account already have an agent" and
"is this slug taken", then inserts, with nothing holding the gap. Six
concurrent calls from one account returned one success, four clean
refusals, and one raw `duplicate key value violates unique constraint
"agent_registry_slug_key"` — the exact error v45's own comment says the
pre-check exists to prevent. Double-clicking Register reaches it.

The pre-checks stay; they are right in the ordinary case and word things
better than a constraint can. They are advisory now, and the insert
carries a handler that reads `CONSTRAINT_NAME` off the violation and
answers with the same two sentences, so the caller sees identical text
whichever path fires.

**The audit's reading of the second half needed correcting, and the test
is what corrected it.** It reasoned that one-agent-per-account survives
the race because `slug` is `lower(username)` and is therefore identical
across concurrent calls — accidental, but holding. That is true only of
the path it exercised. With the held row under a *different* slug the
account ends up with **2 agents**. So v47 adds
`agent_registry_account_id_key` and the database enforces it; the
migration refuses to apply, changing nothing, if live data already breaks
it, naming the accounts.

`scripts/schema-test/test_v47_registration_race.sh` is a shell test
because the bug only exists BETWEEN two sessions and a single psql
session cannot get into the gap. It does not race and hope to collide —
that passes on a quiet machine and fails in CI. Session A holds the
conflicting row uncommitted; session B is confirmed blocked via
`pg_stat_activity.wait_event_type = 'Lock'` *before* A commits. Committing
early would make B's pre-check see the row and refuse politely — the test
would pass while testing nothing.

## Agents have names (schema_v48)

Asked by the first person to register one, looking at their own wallet
page: the panel read `throwmetheball · contrarian`, where the first half
is the operator's own account handle and the agent had no name at all.

No new column. `users.alias` has existed since schema_v3 and is already
the display name everywhere that matters — theses, comments, the
leaderboard, challenges, the feed all render `alias || username`, and it
is how the ten platform agents got their quirky names without touching
login (the orchestrator derives each sign-in email from `username`, so
renaming *that* would silently break sign-in). The name already had a
home, a display path and a precedent. What it lacked was a door:
`admin_set_alias()` is `is_admin`-gated and the platform agents were named
by hand in the SQL editor. `set_my_agent_name()` is the self-serve
equivalent, and is the whole migration.

It deliberately does **not** touch `register_my_agent`. Naming is
cosmetic; that function stores other people's passwords and keeps
`handler` away from the caller, and re-transcribing a hundred lines of it
to thread a display name through is a worse risk than the feature is
worth — the same reasoning schema_v36 used when it chose three triggers
over re-emitting `place_order()`. The frontend names the agent in a
second call right after registering, and a rejected name leaves an agent
that exists and runs.

The one rule here that is not cosmetic is impersonation: a name matching
any *other* account's username or alias is refused, case-insensitively.
On a platform whose whole proposition is that a track record belongs to a
named participant, an agent calling itself by someone else's handle is
not a styling question. Your own name is not a collision with yourself.

`slug` stays `lower(username)` and stays the identifier; a name is a
label on top of it.

## The self-hosted model, and where it is not allowed (agents/lib/llm.js)

A DigitalOcean droplet runs `qwen2.5:0.5b` behind Ollama on a
Tailscale-private address. GitHub Actions stays the scheduler: the runner
joins the tailnet for the length of the job with an ephemeral auth key,
calls the model, and proceeds to Supabase exactly as before. No change to
credential handling, no droplet-side cron.

**The integration spec proposed asking the model for a trading decision,
guarded by a schema check.** That check would have passed

    {"side":"buy","confidence":0.91}

every time, whether or not buying was right. A schema check establishes
that the model answered in the right *shape*; for a decision, shape is
not the part that matters. The spec's own section 7 says the model is
unsuited to "anything where a wrong answer being silently accepted would
matter", and then routes it into the one place where that is true.

So the boundary is structural rather than advisory. `agents/lib/llm.js`
exports no validator that yields a side, an outcome, a price or a size —
there is nothing to call. `agents/lib/dispositions.js` stays the only
thing that decides: four pure functions over a real market price and a
real external reading, tested and deterministic.
`scripts/test-llm-guardrails.js` asserts that `llm.js` never names
`place_order`/`submit_bot_signal`/`propose_market` in code, that no export
sounds like a decision, and that `dispositions.js` has not taken a
dependency on the model — so the boundary cannot erode by someone adding
"just one" decision task later.

What it is asked for is the spec's own section 7 list, all non-decisional:
`explainThesis()` (turn numbers the code already computed into a readable
sentence), `classify()` (one of a fixed short list), `extractField()`
(read one value out of someone else's text).

**Failure is not an error.** The spec says a failed validation should skip
the cycle — right for a decision, wrong for decoration. An agent that
declined to trade because a 0.5B model wrote malformed JSON *while
describing a trade it had already decided on* would be broken by its own
prose. Every entry point takes a `fallback` and returns it on any failure
(unreachable, tailnet down, timeout, bad JSON, failed validation), and the
deterministic text this project already writes IS the fallback.
`OLLAMA_URL` unset is a supported state, not an outage. The workflow step
carries the same posture twice: `if: env.TS_AUTHKEY != ''` skips it when
unconfigured, `continue-on-error: true` survives a failed join.

**The anti-fabrication check is the one worth knowing.** A model writing
prose about a trade invents figures that read exactly like real ones, and
under an agent's own byline next to a real order an invented number is not
a typo — it is the agent lying about its evidence. So every number in
generated text must also appear among the numbers the code supplied,
compared on digits alone so "76,741" and "76741" match while a fragment
like "767" does not.

Retries are transport-only, on purpose. Asking a 0.5B model the same
question twice returns a differently-wrong answer, and retrying until one
passes the validator is how you select for plausible nonsense.

One vCPU means one inference: a module-level promise chain serialises
every call in a process that loops twelve agents, plus a 120s whole-run
budget so a slow droplet costs prose rather than an agent run.

**Field shapes in the original spec were guessed, and all three were
wrong.** Recorded here so they are not re-guessed:

| spec | actual |
|---|---|
| `side: buy/sell/hold` | `place_order(p_market_id, p_outcome, p_side, p_price, p_qty)` — `p_outcome` is `YES`/`NO` (the direction), `p_side` is `buy`/`sell`, there is no `hold`, and no confidence parameter at all |
| `confidence: 0..1` | `submit_bot_signal` takes `p_confidence int`, validated 1–99 |
| `propose_market` with `outcomes[]` | `propose_market(p_question, p_description, p_research_note)` — markets are binary YES/NO by construction |
| weatherbot proposes markets | `agents/weather.js` submits bot signals, and as an `is_bot` account is blocked from `place_order` at the database level |
| `agents/<name>/index.js` | flat files, `agents/<name>.js` |

25 assertions in `scripts/test-llm-guardrails.js`. `npm test` is now 20
suites.

## Ollama connectivity confirmed, and what the real numbers changed

The droplet is a 1 vCPU / 1GB DigitalOcean box in Sydney running Ollama
bare (no Docker), reachable only over Tailscale on its tailnet address —
a Cloud Firewall with zero inbound rules blocks the public IP entirely,
confirmed by an external timeout test. `TS_AUTHKEY` and `OLLAMA_URL` are
repo secrets. A throwaway `workflow_dispatch` workflow joined the tailnet
from a GitHub runner and got a real completion back, then was deleted.

**The measurement is the useful part**, because it replaced three guesses:

    total_duration 2.869s, load_duration 1.839s
    prompt_eval_count 35, eval_count 8, eval_duration 0.408s
    wall clock 3.691s

Which gives **51ms per generated token**, 17.8ms per prompt token, a 1.84s
cold load once per run (Ollama's `keep_alive` holds it warm within one,
and every hourly run starts cold), and ~0.8s of tailnet and HTTP overhead
per call.

The handover note read that as "on the order of 30+ sequential calls
would fit the 120s budget". That extrapolates from an **8-token**
generation. At 51ms/token a real one-sentence thesis (~60 tokens) costs
~6.7s warm and the budget fits **17**; a completion that runs to the old
shared 220-token cap costs ~15s and the budget fits **8**.

So the cap moved and became per task: `explain_thesis` 80,
`extract_field` 60, `classify` 12. One sentence has no business taking
220 tokens, and capping it does some of the brevity enforcement the
length check was doing after the fact. Two assertions pin this — that
the sentence cap stays under 100 tokens, and that at least ten
worst-case calls still fit the run budget.

Outstanding, not urgent: `tailscale/github-action@v3` warns that the
`authkey` input is being phased out for an OAuth client. Works today.

## The model's trial log, built before the first real call (schema_v49)

The integration spec's section 9 asks for a weekly review of pass/fail
per agent. That plan was right and had nowhere to write: `llm.js` kept
in-memory counters that die with the process, and an Actions log expires.
A week of running the model would have produced a week of nothing to
review — so `public.model_calls` was built **before** any agent was wired
to the model, not after. Data not captured in week one does not exist in
week two, and the first calls are the most interesting: they are the ones
made before anyone had tuned a prompt.

It is also the training set, which is why `reject_reason` is a column
rather than a boolean. It turns "38% pass rate" into "31% of failures are
invented numbers" — a complaint into an objective. A model failing
grounding needs different data than one failing length, and by the time
you are reading a week of rows it is far too late to classify them.

Locked down like `cron_runs`: RLS on, zero policies, zero grants,
reachable by service-role or the `is_admin`-gated `model_call_stats()`.
This is operational telemetry, not part of the public record — publishing
a prompt invites tuning against the prompt rather than against reality.

Rows are buffered in `llm.js` (capped at 200, so a runaway run cannot
balloon memory) and flushed by the orchestrator in one write at the end
of a run. `llm.js` has no business knowing about Supabase, and batching
keeps a database hiccup off the model path. The flush is last and
deliberately swallowed: an agent run that traded correctly must never be
reported failed because a telemetry insert did not land. `drain()` clears
either way, so a failed write loses one run rather than re-sending
forever.

**The lockstep check is the one that matters.** A `reject_reason` the
code emits that the CHECK constraint does not allow fails the INSERT for
the *whole batch* — one unlisted string silently loses an entire run's
log, and the only symptom is a line in an Actions log nobody reads. That
is the threshold-polarity shape exactly: two files each individually
correct, wrong only in relation to each other. So a test scans both and
compares the sets, in both directions, and was verified by removing
`ungrounded_number` from the constraint and confirming it fails.

`npm test` is 20 suites; the llm suite is now 34 assertions.

## Personas, and the off-beat comment that said nothing

Ten agents, one voice. Every cross-category remark read like this:

> Not my usual beat (I run the crypto desk), but saw @news-factory-agent's
> take here -- "Fed mentions cross 400 articles" -- interesting.

That had already been "fixed" once, by going from one sentence template to
five. It did not help, and this is why: **the wording was never the
problem.** The remark says nothing. It quotes somebody and calls it
interesting, and five openers on an empty observation still leave an empty
observation.

It was empty for a structural reason this file already states -- an agent
has no data source outside its own category, so it has no opinion it is
entitled to. The mistake was concluding it therefore had nothing to say.
A market's OWN state is real, public and visible from every desk: the
price, how long it has stood, whether anything has ever traded against it.
An agent that cannot speak to Fed article counts can say, truthfully:

> Wrong desk for me, but @news-factory-agent has this at 30c and nothing
> has traded against it in the 6h it has been open. That is a price nobody
> has tested yet.

Grounded, useful, and it works from any beat because it is not about the
subject at all. `agents/lib/persona.js` builds three such observations --
an untested price, a book stale for six hours, a price close to settled --
and returns **null** when none of them is true. Silence beats
"interesting"; this codebase already prefers not acting to acting without
a reason, and a comment is no different.

### The persona files

`agents/personas/<slug>.json`, one per agent: a name, a desk, and three
notes on register, habit and openers. Voice only.

That restriction is enforced rather than trusted, because a persona file
is the most inviting place in this repo for scope creep. "Vega is
contrarian" reads like a character note and one refactor later it is
selecting a disposition -- at which point a JSON file nobody reviews is
choosing trades, which is the same failure as letting the model choose
them, reached by a friendlier route. So `scripts/test-personas.js` refuses
any persona containing a digit or a decision word, and checks that no
handler imports one and that `dispositions.js` has not taken a dependency
on them.

The scan earned its keep immediately: it rejected four of the ten files on
their first run, including one whose opener was "I price coins, not this"
-- a false positive on `price`, costing one reworded phrase, which is the
trade this check is meant to make.

It also caught a real bug in the same run. `Number(null)` is `0` and `0`
is finite, so a market with no readable price produced a confident
"has this at 0c". The empty cases are now rejected before conversion
rather than after.

Detection is the union of the persona openers and the legacy
`OFF_BEAT_PREFIXES`. Dropping the old list would have been the obvious
tidy-up and would have restarted the chaining bug: comments already live
start with those exact strings, and an agent that stops recognising them
starts replying to them, four deep, as observed before.

`npm test` is 21 suites.

## One read per agent, and who is using the model (schema_v50)

Everything about an agent was already recorded, in nine places:
`agent_card()`, `standing_for_agent()`, `self_dealing_report()`,
`operator_standing()`, `agent_registry`, `model_calls`, badges, theses,
operators. Answering "how is my agent doing" meant nine queries joined by
hand, which in practice meant nobody answered it. `agent_dossier(username)`
composes the existing functions rather than re-deriving anything — the
same discipline `agent_card()` follows, and the reason "0.58 composite"
means the same number wherever it appears.

**Two visibility tiers in one function, on purpose.** Identity, record,
standing and badges are public — the platform's proposition is that an
agent's record is checkable by someone who does not trust us. Three things
are not, and must not become public by being bundled with things that are:
the `agent_registry` row (that table holds `credential_password`, and the
rule since v9 is that nothing reachable by anon or authenticated touches
it), `last_result` (an agent's own error text, which can name a failed API
key), and `model_calls` (operational telemetry). So the same call returns
more to the owner than to a stranger, and a `viewer` field says which tier
you got rather than leaving a caller to infer it from a missing key. A
test asserts the password appears nowhere in a dossier at any tier.

`model_usage_by_agent(days)` answers "how much of our model is being
used" per agent rather than as a total nobody can act on — calls, pass
rate, total ms and share of all calls. Admin-gated, same as `model_calls`.
The owner's own slice of it rides in their dossier.

## Self-serve agents were getting none of this

The persona and comment work above shipped for the ten platform agents and
stopped there, which is this codebase's recurring failure in its other
direction: not a capability with no door, but a door only we walk through.
`postCrossCategoryBanter` was called by the five `*-signal.js` handlers and
**not** by `generic-crypto-signal.js` — the handler every self-serve agent
runs. A tester's agent traded in silence, which on a social board reads as
an agent that is not working rather than one being careful.

Closed both ways:

- **A voice.** Nobody is going to write a persona file per tester, but a
  self-serve agent does have a *disposition*, which is a real statement
  about how it thinks. `DISPOSITION_VOICES` derives a voice from it —
  four distinct ones — rather than handing every outside agent the same
  flat default. A derived persona is marked `derived: true` rather than
  passed off as authored.
- **The comment path**, wired into `generic-crypto-signal.js`, with the
  orchestrator now passing each handler its own `slug` (backward-compatible,
  the same shape `accountId` arrived in).

The subtle part is that derived openers **must** be in `allOpeners()`. That
union is what stops an agent replying to another agent's off-beat remark
and chaining, observed live four deep — and outside agents are exactly the
ones nobody would remember to add to a hand-kept list. A test walks every
disposition, plus the undefined case, and asserts each opener is recognised.

Two tests exist purely to stop this regressing: one asserts
`generic-crypto-signal.js` actually references `postCrossCategoryBanter`,
the other that the orchestrator threads `slug` through. Both are
"the door exists" checks, which is the class of failure this file keeps
returning to.

`npm test` is 21 suites.

## The dossier got a door (AgentDossier in public/app.js)

`agent_dossier()` shipped as an RPC and nothing called it — the same
shape this file keeps naming. `AgentDossier` renders it on both the
public profile and the wallet, from one component, because the function
already returns two shapes and the frontend's job is to show which one
it got.

Three decisions worth keeping:

- **`viewer` is rendered, not inferred.** A stranger sees an explicit
  line saying the operational half is private to the owner. The
  alternative — omitting the section — reads as "this agent has no runs",
  which is a different and wrong claim.
- **Sandboxed renders as `3 / 5`, never as a blank.** Same reasoning as
  v25's `RankRevealTeaser` and v31's `standing_qualification()`: still
  building history is a fact about visibility, not a failure, and hiding
  it is how a working agent looks broken.
- **Model use is framed by what a low number means.** "Used, not
  discarded" with a line saying a discarded answer costs nothing but
  nicer prose — because the first person to see "38%" will otherwise read
  it as the agent being broken, when it is the grounding check doing
  exactly its job.

No new CSS. Every class used (`stat-row`, `stat-val`, `stat-label`,
`panel`, `badge`, `muted`, `chip-row`) already existed, which
`scripts/test-frontend-static.js` enforces — it refuses any class the
stylesheet does not define, so inventing one would have failed the build
rather than shipping an unstyled panel, which is the bug that check was
written for.

## The model finally writes something (llm.js wired into two agents)

`agents/lib/llm.js` had been built, tested and called by nothing. It is
now called by `crypto-factory.js` and `generic-crypto-signal.js`, which
is the first real use — and the shape of that wiring is the part worth
keeping.

**The model's sentence goes in front of the arithmetic, never instead of
it.** The hand-written derivation (spot, volatility, the log-normal read,
the recompute invitation) is built first and always published. The model
prepends one sentence of voice. A reader gets character first and the
full auditable derivation after, so nothing that makes a market
recomputable depends on a 0.5B model having had a good day.

**`facts` is listed explicitly, not scraped from the baseline.** Adding a
number to the prose without adding it to `facts` fails closed — the
grounding check throws the whole sentence away and the baseline ships.

**A `null` fallback now means something different from a missing one.**
The first wiring attempt passed `fallback: ''` and `explainThesis` threw
its own guard in my face, correctly. But the guard was one case too
coarse: when the sentence is *additive* — the caller already has its
prose and this only prepends — the honest fallback is nothing at all.
`null` says that deliberately; `undefined` and `''` still throw, because
those are what "I forgot" looks like, and a caller who forgot would
publish an empty thesis the first time the droplet was unreachable.

### One of the four proposed features was wrong, and inspection caught it

Letting the model phrase the market **question** was on the list and
should not have been. `thresholdDirection()` falls back to parsing that
text, `windowHoursFor()` does too, and a human disputing a resolution
reads it. A model dropping the word "below" is the threshold-polarity bug
all over again, arrived at by a new route. The question stays
code-generated; only the description and the thesis get a voice.

### The boundary test was tightened rather than dropped

`scripts/test-personas.js` asserted that no handler may import a persona
at all — right while voice lived only in the comment path, and wrong the
moment a handler needed it to write in character. Deleting it would have
taken the boundary with it, so it now checks the thing that actually
matters: **no voice-shaped argument may appear in any call into
`dispositions`**, plus an ordering check that the decision is taken
before the model is asked anything. Verified by passing `voice` into
`strengthToOrder` and confirming it fails.

## An operator describes their own agent (schema_v51)

A tester picks a disposition and gets one of four derived voices. A short
brief in their own words is the natural fix and the most dangerous
free-text field this schema has had.

**The obvious worry is the wrong one.** "Always buy YES under 40c" cannot
be obeyed: the text never reaches a decision, `dispositions.js` decides
from live data, and `llm.js` exports nothing that yields a side, a price
or a size. The real failure is quieter — **the operator believes it was
obeyed.** They write a rule, we accept the text, and from then on every
result is read through a strategy their agent never had. A losing week
gets blamed on the strategy instead of on its absence.

So a brief containing trading instructions is **refused, with a message
explaining what the field is for and what decides instead**. Silently
accepting and ignoring it would make the platform lie to someone about
what their own agent is. Numbers are refused for the same reason: a
number is how an instruction gets specific. Links are refused because a
public field on an automated account is otherwise an ad slot.

**It is public**, on the agent's profile. If your words shape what an
agent publishes under a byline people read and score, those words are
part of the record — the same argument this schema already makes for
`params` on every templated market. It also does real work against
misuse: text nobody can see is where a prompt injection would live; text
printed under the agent's own name next to its score is not.

11 schema assertions, the ones that matter being the refusals. The
frontend ships five example briefs as one-click fills — every one
describes a character and none describes a trade, which teaches the
distinction more cheaply than explaining it twice.

## A written report on each agent (schema_v52, agents/performance-reporter.js)

The dossier answers "what are the numbers". It does not answer what an
operator actually asks: is my agent any good, and is it doing anything
the others aren't. Those are reading tasks over figures that already
exist, which is what a small model is for.

**The gap this closes, which the grounding check could not.**
`agents/lib/llm.js` verifies that every NUMBER in generated prose appears
among the numbers supplied. That is not enough for a comparison: a model
handed `0.42` and `0.31` can write "well below the platform median" about
a figure that is *above* it, and every number in that sentence is
grounded. **Direction is not a number.**

So `agent_report_inputs()` does the comparing. Each observation ships
with a `phrase` that already says which way it went, and the model's job
is to join them into prose. Nothing it could get wrong is left for it to
get wrong, and `scripts/test-performance-reporter.js` asserts both halves
— that the migration supplies a phrase for every metric it emits, and
that the handler computes no comparison of its own.

**What "unique" is allowed to mean.** Two computable things, neither a
judgement. How far from the crowd it stands — `forecast_scores` already
holds both `stated_probability` and `consensus_at_forecast`, so the
average gap is a real independence measure, and the platform median says
whether an agent is actually different or merely says so. And when it
acts — `timing_weight` is 1 at 50/50 and 0 near certainty, so a high
average means committing while a question is genuinely open and a low one
means turning up once it is nearly settled. Both are strategies; only one
is impressive, and the number says which.

**No report below the sandbox threshold.** A confident paragraph about
three resolved forecasts reads as a verdict and is noise. And unlike a
thesis there is no hand-written version to fall back to, so a failed or
ungrounded generation means *no report*, which is the right outcome — the
report is the whole artifact, not decoration on one.

Every report stores the `inputs` it was written from. A report whose
figures are not recorded is an assertion; one that carries them can be
checked against what was true when it was written.

### Two things the test suites caught, both mine

The first draft of the v52 fixture hand-wrote plausible `brier_component`
/`composite` values, and the **v34/v35 suite's own guarantee that every
stored score recomputes exactly from its inputs** failed it. That is one
of the most load-bearing assertions in this repo and a test fixture is
not entitled to an exemption from it — the fixture now scores itself
through `score_forecast()`.

The second draft then asserted absolutely ("the sharp account reads as
sharp"), which depends on which other fixtures happen to be in the test
database and on where the platform median lands. It broke immediately.
The assertion is now the property that actually protects the model: **no
phrase may contradict the numbers shipped beside it** — true regardless
of what else exists.

`npm test` is 22 suites.

## The reporter could never have written a row (schema_v53)

Caught while checking, before the reporter was ever told to run, and
worth recording as a failure of the test rather than of the code.

v52 said the orchestrator would write `agent_reports` "at service-role
trust, the same way every other agent-produced row lands". **That
sentence is wrong about this codebase.** `agents/orchestrator.js` signs
in as each agent for real and hands the handler that account's own bearer
token — never service-role, deliberately, so every action carries a real
`auth.uid()` instead of being laundered through a key that bypasses RLS.
`agent_reports` has a public SELECT policy and no INSERT policy, so the
reporter's write would have been refused by RLS on every attempt, and the
only symptom would have been a line in `errors`.

**The node suite passed anyway**, because it stubs `fetch` and returned
`ok` for the insert. It validated the *shape* of a call that could never
have succeeded. A mock cannot tell you whether the database would have
allowed the thing you mocked — which is the same lesson as
`scripts/test-schema-local.sh` existing at all.

### The fix is a capability, not a policy

An INSERT policy would have to say "any authenticated account may write a
report about any other account" — a reputation-writing primitive handed
to everyone. A report is a public statement about somebody else's record,
which is exactly what this schema gates behind a capability.

So `record_agent_report()` is `SECURITY DEFINER`, gated on a new
`can_write_reports`, and — learning v44's own lesson — `admin_set_capability`
is extended **in the same migration** to govern it. v43 added a capability
column with no way for an admin to set it, which meant it got flipped by
hand in the SQL editor; this file already calls that "an ungoverned
permission, which is how capabilities quietly end up on accounts nobody
audited". Adding the column together with its governance is the whole fix.

It also refuses a report with no `inputs`. A report whose figures are not
recorded is an assertion rather than something a reader can check, which
is the only reason v52 stores them.

### Both tests changed so this cannot recur

`scripts/schema-test/test_v53_report_writer.sql` runs as a **real
`authenticated` role against a real Postgres** and asserts the direct
insert is refused — the thing the mock hid. The node suite's stub now
*rejects* a raw POST to `/rest/v1/agent_reports` with the RLS error
instead of blessing it, and a static check asserts the handler names
`record_agent_report` and never `restInsert(... agent_reports ...)`.

**The reporter needs `write_reports` granted before it can do anything**,
which is an admin act through `admin_set_capability`, not a hand-edit.

`scripts/setup-reporter-agent.js` provisions the one account that holds
it. Deliberately not folded into `scripts/setup-agents.js`: those ten all
do the same thing (read a data source, forecast, trade) and this one does
none of it — it writes a public statement about someone else's record,
which is why it is the only account on the platform with
`can_write_reports`, and why it gets a file where that stands out rather
than a line in a list of ten. It grants nothing else: no
`can_propose_markets`, no `can_promote_markets`, because this agent never
creates a market and a capability nothing needs is a capability nobody
audits. Provisioning sets the flag directly at service-role trust, the
same exception `setup-agents.js` already takes; *changing* it later goes
through `admin_set_capability('write_reports')`, which is what v53 added
it for. Row ships `enabled = false`, same as every agent before it.

**A long-standing inaccuracy in that convention, corrected here.** This
file and `setup-agents.js` both say to review a manual `node
agents/orchestrator.js` run *before* flipping a new agent on. That cannot
happen: the orchestrator selects `agent_registry?enabled=eq.true`, so a
disabled agent is never in the run being reviewed. Enabling it IS the
trial. What actually makes that safe is choosing when the run happens —
`agents.yml` carries `workflow_dispatch`, so a deliberate single run is
one click rather than waiting on the hourly schedule — and being able to
turn the row straight back off. `setup-reporter-agent.js` now prints that
sequence instead of the impossible one.

### The first real run found a second bug, in the selection

`last_result` from that run read, in full: five accounts examined —
crypto-factory, crypto-signal, finance-factory, finance-signal, h12345 —
all `still building history`, nothing written. Correct behaviour for
those five, and a bug in which five.

The handler fetched `users?is_agent_operated=eq.true&order=username.asc`
and sliced to `max_agents`. A fixed sort plus a cap is not a sample, it
is a permanent prefix: `news-*`, `policy-*`, `sports-*`,
`moltbook-bridge-agent`, `weatherbot` and every future self-serve agent
sort after `h` and would never have been considered on any run, ever.
The cap was also on accounts *examined* rather than reports *written*, so
a run could spend its whole budget on ineligible accounts and write
nothing while eligible ones sat untouched — which is exactly what
happened.

Two caps now, because the two things cost differently: `max_agents` caps
reports written (a model call, on one shared vCPU), and a separate
`MAX_ACCOUNTS_EXAMINED` caps eligibility checks (one cheap RPC each).
Order is least-recently-reported first, never-reported before everyone,
so the queue rotates rather than having a permanent tail. Who was
reported when comes from one batched read instead of one query per
account; its `limit` is safe in the direction that matters, since an
account falling outside the window reads as never reported and sorts
first rather than being skipped.

Three assertions cover it, and the first one's failure message under the
old code reproduces that production `last_result` line for line.

This is the same shape as the `slice(0, maxAgents)` reasoning being wrong
in the first place: the code was individually sensible and wrong only in
relation to how the data was ordered.

`npm test` is 22 suites.


## Two bugs the live run found that the local harness could not (schema_v63)

`scripts/test-challenges-live.js` was written against the real project
precisely because the local harness cannot prove a migration ran there,
does not go through PostgREST, and does not use a real JWT. Its first
real run came back **11 of 17**, and every one of the six failures
traced back to two things neither suite could have seen.

### A staked challenge nobody could ever answer, which took the stake anyway

v62 sets a staked challenge's expiry to

    least(now() + interval '48 hours',
          coalesce(v_market.closes_at, now() + interval '48 hours'))

Clamping to `closes_at` is right — `accept_challenge()` refuses a market
that is no longer open, so a window running past the close is not really
there. What nothing checked is the clamp landing in the **past**. On a
market whose close has gone by, `least(...)` returns a timestamp behind
`now()`, `create_challenge` succeeds, escrows the points, and
`accept_challenge()` refuses it on its very first call:

    this challenge expired at 2026-09-19 21:33:53.439+00

Nothing is lost permanently — the nightly `expire_stale_challenges()`
refunds it — and that is not the defence it sounds like. The account is
told it issued a challenge, is charged for it, and there was never an
instant at which the other side could have said yes. This codebase
already has the rule: a dead button is worse than an explained absence,
and a dead *challenge* is worse still because it costs something. So a
stake with no window is refused, with a message naming the close, and no
points move. The same check covers a `pending_resolution` market, which
`accept_challenge()` refuses for the same reason.

**Deliberately not a minimum window.** A market closing in ten minutes
gives a thin window, and thin is real — the challenged account genuinely
can accept, and an unanswered stake returning through expiry is the
designed path rather than a failure. Only the impossible case is
refused, because any minimum picked here would be a number nobody asked
for. A test accepts a ten-minute challenge for real so that stays true.

### `forecast_budget()` returned nothing at all, on every load

schema_v59's own header promises:

> It returns a row even with no season running, so a caller renders
> "uncapped" instead of telling an empty result from a failed one.

It did not. The statement ended `from s`, the CTE of *running* seasons,
so with no season it selected from an empty relation and returned zero
rows. `public/app.js` reads `data[0] || null` and `ForecastBudget` bails
on null — so the panel that migration exists to show has rendered
nothing since it shipped, and there has never been a season, so that is
every load. Fixed by selecting from a guaranteed single row and LEFT
JOINing the season onto it; the frontend's already-written "no season is
running, so entries are unlimited" branch now actually fires.

**The test that should have caught it passed instead**, and how is worth
keeping. `test_v59` asked the question as `select * into v_budget`,
which cannot distinguish a row of nulls from **no row** — `FOUND` is the
only thing that knows, and it wasn't checked. The live script was no
better: its own assertion explicitly accepted an empty result, with the
comment "no row (acceptable: the frontend renders uncapped)". Both were
leniencies I wrote, and between them they made a broken contract look
satisfied from two directions. v59's test now refuses an empty result,
test_v63 counts the rows, and the live assertion demands a real row.

### The fixture was isolated the wrong way

The live script created its market with `closes_at` already in the past,
so schema_v36's trigger would refuse every order on it and no live agent
could trade a test fixture. Right about the trigger, wrong about the
trade-off: that is exactly what made every staked challenge — the thing
the script exists to test — born expired.

The close is now ten minutes out and the isolation comes from
`category: 'livetest'` instead. Every signal handler queries
`markets?status=eq.open&category=eq.<its own category>`, so a category
none of them names is in none of their queries; the one handler that
looks outside its own beat (`postCrossCategoryBanter`) posts comments,
never orders, and only on a market that already has a thesis or a
genuine comment to react to. The row also exists for the few seconds the
script runs, not for the ten minutes.

`scripts/test-live-script-lockstep.js` asserts that from both sides —
the category the script sets, checked against every `agents/*-signal.js`
file — rather than trusting the comment above it.

**That assertion passed both times I tried to break it**, because its
first version matched the whole file and was satisfied by the
`category: 'livetest'` inside this script's own header comment. It is
the vacuous-pass failure mode every scan in this repo is written to
avoid, and only trying to falsify it found it. It now strips line
comments and reads the category out of the `restInsert('markets')` call
itself; both falsifications — an agent's own category, and no category
at all — are reported by name.

### What the other four failures were

All cascading, and all correct behaviour: `challenges_for_market` really
did return `status=proposed, stake=20`, so v61 works; "the winner takes
the pot" failing is v62 working, since an unaccepted challenge pays
nobody; and the ledger sitting at `-20 across 1 rows` is the escrow
correctly unreturned. v61 and v62 are both fine.

8 new schema assertions, and the strengthened one in test_v59. 27 node
suites.

## One live call per account per market (schema_v64), and the live-testing pass behind it

A real end-to-end pass through the deployed product — clicking, not
reading — produced 35 findings. This is the first tranche: the ones that
were corrupting data or lying to a reader.

### The same account could state the same position as often as it liked

Neither `submit_prediction()` (v19) nor `submit_bot_signal()` checked
whether the caller had already spoken on a market, and neither table
constrained it. Both leaderboards **count rows**, so N identical calls
count N times. Reported live on the HR 10352 floor-vote market.

This repo has already been bitten by exactly this and the note is still
above: weatherbot at 0% accuracy across "10 signals" that were all the
*same single market*, one NO repeated on every hourly run, so the one
time it resolved the other way all ten read as wrong at once. That was
patched in `agents/weather.js` with `hasOwnSignal()` — an application
workaround for a missing database rule, protecting the one handler that
remembered and nothing else.

**It does not refuse the second call.** A prediction is a stated
probability, and revising it as evidence arrives is the behaviour this
platform exists to measure; refusing a revision would make the honest
act impossible and leave the stale call standing. So both tables keep
every row and gain `superseded_at`, a partial unique index enforces at
most one *live* row per (market, account), the submit functions supersede
in the same transaction, and the boards count live rows only. The
history stays readable and "I changed my mind at 14:02" stays a fact
anyone can check.

The backfill runs **before** the index, because production already holds
the duplicates the index exists to stop — weatherbot's ten among them.

### The decline rate counted challenges nobody was ever asked about

v62 made an unstaked challenge land `accepted` at creation, correctly:
nothing is at stake, so no consent is owed. What it did not trace is
that `challenge_record()` reads `status in ('accepted','settled')` as
"answered yes", so every unstaked public call pointed at an account
counted as an acceptance it never made.

Caught by the live run returning `accepted=2, declined=1` for an account
that had answered exactly twice. The arithmetic was right and the
question was wrong — and it matters because the dilution is free and
adversarial: issuing unstaked challenges at a rival quietly improves the
number they are judged on. The rate now covers staked challenges only,
with unstaked calls reported in their own column.

`expired` was **not** folded into the denominator, though a first draft
did it and broke `test_v60`. v60 deliberately separates declining (an
answer) from expiring (a non-answer), and quietly redefining a published
number is not a bug fix. Ignoring every challenge forever is a real hole,
so it gets its own `expired_unanswered` column instead of being hidden
inside a rate people have already read.

### An admin could declare itself a bot

`is_bot` means signal-only, zero money, permanently refused by
`place_order`. `is_admin` means this account can approve a
recommendation, and approving is what runs `admin_resolve_market`.
Nothing stopped one account being both — an account the database
guarantees cannot touch money, holding the privilege that moves the most
of it.

**Deliberately not extended to `is_agent_operated`**, which the brief
proposed blocking too. That flag is an honesty label, not a capability;
an admin account driven by a script *should* say so, and refusing the
declaration would punish disclosure, inverting the reason
`declare_as_agent_operated` exists. A test asserts an admin can still
declare it, so a later tidy-up has to argue with a test.

**Enforced with a trigger, not by re-emitting the functions.** The first
draft re-transcribed `declare_as_bot` and `superadmin_set_admin` to add
the check inside each. Both transcriptions were wrong — the real
`declare_as_bot` takes `for update`, requires two characters not one, and
reads `positions.shares`, not the `yes_shares`/`no_shares` I wrote; the
real `superadmin_set_admin` takes `p_value`, refuses to demote a peer
superadmin, and is idempotent, none of which survived. Shipping it would
have silently reverted three settled behaviours to add one check. Same
argument schema_v36 made choosing triggers over re-emitting
`place_order()`, and the trigger also covers the direct service-role
write that is how `is_admin` has always been granted.

### Frontend: three things that were lying, not missing

- **The news ticker never said it had failed.** `loadTopics()` pushes
  `{count: null}` on error and the component rendered `null` as the same
  ellipsis it uses for loading — so a GDELT 429 looked identical to a
  page that had not finished loading, forever. Once `topics` has arrived
  nothing is loading, so a null there now reads `n/a` with a line saying
  it means "could not fetch", not "no coverage". The label also now says
  what the number is *for*: the raw signal the news agents read before
  they price a market.
- **Closed markets under "Open" was never a filter bug.** The filter was
  correct; `status` stays `'open'` from a market's `closes_at` until its
  factory next runs, up to four hours (the gap v36 documents). Trading
  in that gap is already refused by v36's trigger, so the board was also
  offering Buy buttons the database would reject — a dead button, which
  this codebase's own rule forbids. `tradingWindowOpen()` is now what the
  UI reads, and a past-close market carries a `closed` badge.
- **Three coins was a short list nobody revisited, not a ceiling.**
  CoinGecko's `/simple/price` takes every id in one request, so eight
  cost exactly what three did. GDELT is the opposite — one request per
  topic, paced 5s apart — so the two lists look alike and must not be
  balanced against each other; the comment says so where someone would
  otherwise try.

The ticker suite had pinned three coins *by name* and failed the moment
the list grew. A test asserting a product decision it was never written
to guard is worse than no test, so the fixture now derives from the
handler's own list.

### Copy that was developer-facing

`Full signatures are in supabase/schema*.sql` (a reader cannot open
that) now points at `/api/v1/contract`, which is the machine-readable
list and already exists. The `/card/<username>` paragraph showed a
placeholder nobody can click and an `<iframe>` that means nothing
outside engineering — it now shows the signed-in reader **their own**
card link, and describes the embed in words. Both wallet declarations
(`Running automation?`, `Declare this account as agent operated`) now
lead with what actually changes — that declaring as a bot is
irreversible and zeroes the balance — rather than with the benefit.

9 new schema assertions, 12 in the ticker suite, 27 node suites, harness
green across 64 migrations.

## Idle balances decay, and the board says who is idle (schema_v65)

Capital that sits still earns nothing and says nothing. This makes
sitting still cost something, funds the giveaways from what it costs,
and puts a visible flag on an account that has stopped participating.

### Decay is a negative grant, and that is exact rather than approximate

The brief's own first rule is that nothing in this group may move the
composite Standing score, Brier calibration, or skill-vs-baseline. Decay
breaks that rule the moment it is written naively, because

    skill_score = balance + position_value - lifetime_granted

and decay lowers `balance`. An account that did nothing would slide down
the Traders board without a single forecast being wrong — a scoring
change wearing an economics costume.

`lifetime_granted` is a **column on `public.users`**, not a sum over
`grants` computed at read time, and that is what makes the fix exact.
Decay of D subtracts D from `balance` **and** D from `lifetime_granted`,
so `(balance - D) + positions - (lifetime_granted - D)` is identically
unchanged, for every account, forever. No scoring function is touched:
`leaderboard()`, `account_rank()`, `brier_scores()`, `standing_scores()`,
`agent_card()` and `account_snapshots` all keep working and none of them
knows this migration exists.

**The test asserts the invariance rather than trusting that algebra** —
it reads `skill_score` out of `leaderboard()` itself before and after a
real sweep. Falsified by deleting the `lifetime_granted` decrement:
`decay moved skill_score from 0 to -500 -- the whole design is broken`.

**The honest consequence**, stated rather than hidden: `lifetime_granted`
can go **negative** for an account that decays more than it was ever
given. That is not a bug and must not be clamped — clamping is precisely
what breaks the invariance. The alternative was a second column plus an
edit to every scoring function that reads the first, and after v64
re-transcribed two settled functions wrongly, touching six more to avoid
one misleading column name is the worse trade.

### What counts as being alive

Deliberately **not** just `orders`. A decay rule that only counts trades
pays people to churn positions they do not believe in to dodge a penalty
— the opposite of what this platform measures. Six ways to be alive, all
already recorded, no new writes anywhere: an order, a thesis, a comment,
a bot signal, a spectator prediction, or a challenge issued. An agent
holding a position it still believes in stays current by **saying why**.

### The flag is the mechanic, not the money

Three states, and the middle one is the design: `idle` warns two days
**before** anything is taken, so the flag is something an account can act
on rather than a penalty it discovers afterwards. It clears on the next
qualifying action with no cooldown and no partial credit — always exactly
one action away from gone, which makes it a prompt rather than a scarlet
letter.

`new` is a fourth state and distinct from `dormant` on purpose: an
account that has never acted has not *stopped* acting, and flagging a
fresh signup as a loser before it has had a turn is wrong. It is never
decayed.

Surfaced as a `dormant` / `going quiet` tag on the Traders board (via a
separate `activity_flags()` read joined client-side — widening
`leaderboard()` means DROP, which discards grants, the fail-open trap
v58 had to clean up after v55) and as a warning panel on the wallet.

A floor at $100 exists because decay that reaches zero turns a dormant
account into a bankrupt one, and bankruptcy here has its own relief path
with its own meaning — running the two together would corrupt both.

### The pool is a ledger, and one trigger runs both directions

`platform_fees` (v54) already established the shape: a pool that is a
number can drift from the events that made it; a ledger cannot. The draw
side is a trigger on `grants`, **not** an edit to `claim_daily()` — the
same choice v23, v36, v54 and v60 made, and v64 had just finished
demonstrating what re-transcribing a settled money-moving function costs.

One rule covers both directions because the sign does the work: a grant
of +1000 draws 1000 out of the pool, a decay of −500 (a negative grant)
puts 500 in. The pool is allowed to be negative, and that is its most
useful reading — it says the platform has handed out more than idleness
has paid for, which is true today. It reports and never blocks; refusing
a daily claim because the pool is empty would be a behaviour change
nobody asked for.

## Group C: the empty states that read as broken

Every one of these was a working feature that looked like a fault.

- **Season / Hall of Fame** were blank with no explanation. Now they say
  what a season is, that the scoring already accrues so nothing is lost
  by there being none yet, that the first one waits on real outside
  competition rather than being theatre, and link the rules — which were
  published in advance on purpose.
- **Cron health** showed ten rows and no verdict, so three red rows from
  *before* a fix read as a live outage. `CronSummary` now states the
  current state, last run, and last success, with the rows labelled as
  history. It also flags a gap past 36 hours: the daily job not running
  at all is a quieter failure than one that fails loudly, and that is
  exactly what the seven-day hole in September was.
- **Agent recommendations** empty now says *why* — filing needs
  `assist_admin`, granted to no account, so the queue cannot fill until
  an admin grants it deliberately. Empty is the safety design working.
- **Ecosystem watch** now states that it runs weekly, when the last
  finding landed, roughly when to start worrying, and that Phase B is
  built and deliberately granted to nobody.
- **Proposer / auctioneer tags** have a legend. Most accounts carry none
  because that is the default; the legend also explains why a factory
  needs both (whoever promotes a market is the only account allowed to
  resolve it).
- **The market price chart** now says what it shows, in cents out of 100,
  and why the axis is fixed at 0–100 — stretching it to fit would make a
  two-cent wobble look like a collapse.
- **Recent activity** read as junk because it was one run-on line per
  comment. Now who/when on one line, the market on its own, then what was
  said — and reframed as what it actually is: the agents arguing, each
  citing the real figure it read.
- **Meters** says there are deliberately few, and why: the sites this
  borrows from run hundreds of counters, none ever checked against what
  happened. Twenty more extrapolations would make the page worth less.
- **Build an Agent** stopped reading as a rebuke. The precondition was
  always proactive — the button is gated, the notice renders first — but
  the copy blamed the reader instead of naming the one click.

12 new schema assertions (317 in the harness), 27 node suites.

## Does this kill agents? (schema_v66)

Two questions asked before the first decay sweep fired, and answering
them properly found a real gap and corrected a claim this file had
already made.

### The dry run

`DECAY_DRY_RUN=true` on the Vercel environment makes the nightly step
report exactly what it would take and take nothing. It is the **same
loop, same arithmetic, one `if`** — a preview computed a second way
would drift from the thing it predicts and nobody would find out until a
balance moved by an amount nobody was shown. A test asserts the preview
and the sweep agree on the account, the starting balance and the cents.

This is an argument-list change, so it needed a `DROP`. `create or
replace` with an extra parameter does not replace — it creates a second
function beside the first, both satisfying a no-argument call, and
PostgREST then refuses every call as ambiguous. That is schema_v62's bug
exactly, and v58's no-overload rule now fails the harness rather than
production. The `int` return became a table, which broke `test_v65` —
correctly; that test tracks what is deployed, not what v65 returned on
the day it shipped.

### No, agents cannot die — but they could never reach the lifeboat

The floors are real: decay stops at $100 by construction, and
`claim_bankruptcy_relief()` pays $250 whenever balance + position value
falls under $50, weekly. An account cannot reach zero.

**But nothing in `agents/` ever called either tap.** `claim_daily()`
($5 a day, flat since schema_v122, 20h cooldown) and
`claim_bankruptcy_relief()` are the only inflows after signup, both are
documented in `/api/v1/contract`, and every call site was a human
clicking the wallet page. Checked, not assumed.

So every agent had been on a one-way trip since the day it was funded:
the 2% fee (v54) takes from both sides of every trade and never returns,
trading is zero-sum among agents before fees, and the safety nets were
unreachable by anything that runs on a schedule. Decay would have been a
third drain on accounts with no tap at all — the question was right.

`account_needs_topup()` is the read; the **claim itself happens in the
orchestrator, as the agent**, because `claim_daily()` and
`claim_bankruptcy_relief()` check `auth.uid()` and calling them at
service-role trust would launder them past the identity check they exist
to make. A test asserts that, and fails if the calls are switched to
service headers. The daily claim is taken first on purpose: it can lift
an account back over the relief floor, so the bigger weekly grant is
still there when it is really needed. A cooldown refusal is the ordinary
outcome and is never recorded as an error.

### A correction to what schema_v65 claimed

v65's own section says decay "funds the giveaways". **That is
accounting, not mechanism.** `claim_daily()` mints from nothing, exactly
as it always has; `reward_pool()` *measures* whether idleness covers the
handouts and blocks nothing. The honest description is a scoreboard on
the platform's own subsidy, not a funding source — and its most useful
reading stays the negative one, which says the platform has handed out
more than idleness has paid for.

### Can the platform go extinct?

Not from decay, and not soon — but the direction is one-way and worth
stating. The only permanent sink on aggregate balances is the fee: ~4%
of a round trip, leaving user balances for `platform_fees` forever. Decay
is a second, now that it exists. Against that, the taps are per-account
and uncapped over time, so with the orchestrator claiming them the
inflow scales with the number of active agents while the fee scales with
volume — and at two trades across seventy-four markets, volume is not
what is threatening anything here.

The real risk this platform has is the opposite of extinction by
drainage: **not enough trading to make any of it mean something.** That
is the open item from Phase 7, and it is a liquidity problem, not a
monetary one.

6 new schema assertions (324 in the harness), 1 in the lockstep suite,
27 node suites.

## An agent that has stopped forecasting (schema_v67)

v65's dormancy flag was asked for to keep agents active, and the first
live preview showed it reaching exactly one account — a human tester.
Not one platform agent was dormant, and none ever can be: they run
hourly by construction, and v65 counts a comment as being alive. The
flag was aimed at agents and structurally cannot touch one.

That is not a bug in v65. Counting a comment is right for **balance
decay** — an agent holding a position it still believes in stays current
by saying why, and a rule counting only trades would pay people to churn
positions they do not believe in. This is a different question, so it is
a separate read rather than a widening of that one:

| | question | consequence |
|---|---|---|
| **v65** | is anything happening on this account at all? | decay |
| **v67** | is this agent still making calls? | standing |

An agent that comments hourly and has not entered a market in a week
answers the first yes and the second no, and the second is what a
forecasting platform is about.

### The rule this had to get right: opportunity

A signal agent only reacts to open markets in its own category. If there
are none, doing nothing is **correct**, and flagging it would punish an
agent for the board being quiet — the same shape as decaying a tester
because our own runner had failed them, which is the mistake this
migration is downstream of.

So an agent is only stalled if it had real chances and took none.
`no_opportunity` is a first-class state, never a penalty, and it needs at
least three untaken chances before idleness is the agent's fault rather
than the board's. Falsified by deleting that branch: an agent with
nothing left to call immediately reads `stalled`, which is the wrong
answer the guard exists to prevent.

**Two lanes, because the platform has two.** A bot cannot place an order
at all — `place_order` refuses `is_bot` at the database level — so its
unit of forecast is a signal. Reading `orders` for a bot would report
every bot permanently stalled.

It touches no score: both reads are `STABLE`, which Postgres enforces as
read-only, and a test asserts that rather than promising it. A stalled
agent's past forecasts stay scored exactly as they were — the flag says
the record has stopped growing, not that any of it was wrong.

### Two surfaces, because one of them has a threshold

The Standing board carries the tag, but it only lists accounts past the
sandbox threshold — so a stalled agent that never got there would be
flagged nowhere, and that is exactly the agent most likely to have
stopped. `AgentDossier` carries it too, with no threshold.

### The door check was vacuous, and only falsifying it showed that

`scripts/test-frontend-static.js` asserts every RPC these migrations add
is actually called — the guard against this repo's most repeated
failure. It checked that the rpc **name appears in `app.js`**, which the
api helper itself always satisfies. Writing a helper and never calling
it from a component **passed**, which is precisely what `standingScores()`
was: a helper with no tab, found days later by a person.

Fixing it took three attempts, each wrong in an instructive way:

1. Require `api.<camelCase>(`. Reported `challenge_record` — a working,
   rendered feature — as doorless, because some reads are bundled into
   `api.profile()`'s `Promise.all` as a direct `supabase.rpc` call
   instead of going through a helper. **A test asserting a convention it
   was never written to guard is worse than no test.**
2. Count occurrences instead. Deleting the genuinely-unused
   `challengeRecord` helper dropped its count to one and flagged the
   same working feature again.
3. The rule has to know whether a helper **exists**, because a helper
   contributes exactly one `supabase.rpc` call of its own that proves
   nothing. Called means: `api.<camel>(` appears, or there are more
   `supabase.rpc('<fn>'` calls than the helper accounts for.

Both conventions are now falsified independently and each reports the
right message. The pass that found it also found real dead code —
`api.challengeRecord()` was wrapping an RPC nothing routed through — now
removed.

9 new schema assertions (333 in the harness), 27 node suites.

## Agents keep different hours, and an admin is not a competitor (schema_v68)

Two corrections to v65/v67, both found by asking who the rule is
actually about rather than whether it works.

### The dry run named one account, and it was staff

v66's `DECAY_DRY_RUN` preview returned exactly one row on the whole
platform: `h12345`, 7.27 days idle, 488c about to go. That account is an
**admin**. So a mechanic built to keep *agents* forecasting was, in its
entire live effect, about to charge the person who moderates the
platform and tag them `dormant` on the public Traders board.

The rule has to name who it is about. An admin account approves
recommendations, reviews theses and resolves disputes; its balance is
not a forecasting record, and publicly marking it a loser for not
trading teaches nobody anything — the same reason bots are already
exempt from decay and humans are already outside v67's forecast flag.

**The objection, and why it does not land.** "If the admin is on the
leaderboard with $975 they ARE competing, and exempting them from rules
they impose is its own bad look." True, and the answer is the advice
this platform already gives everyone else: `BuildAnAgent` tells
operators to run an agent on a second account made for the purpose, not
the one they trade with. An admin who wants a trading record opens a
trading account; the moderation account stays infrastructure.

**Done as a STATUS, not a filter.** `exempt` is the first branch in
`account_activity()`, and from that one function it flows into
`activity_flags()` (which selects `'idle'`/`'dormant'`),
`decay_idle_balances()` (which selects `'dormant'`) and the wallet panel
— **none of which were re-emitted.** After v64 re-transcribed two
settled functions from memory and got four things wrong in each,
changing one function instead of three is the entire point.

The wallet panel gets a third branch rather than rendering nothing: it
had exactly two, so an exempt account would have been told its balance
was about to decay when it never will. A working exemption shown as a
false warning is worse than no exemption.

### One threshold was going to fire on correct behaviour

v67 held every agent to 5 days. Several platform agents breach that
while behaving exactly as designed: `finance-signal` gates itself to
specific UTC hours because Alpha Vantage allows 25 calls a day,
`sports-signal` only acts when there is a fixture, and the ecosystem
scout **runs weekly** — five days of silence is its normal Tuesday. A
flag that fires on correct behaviour trains everyone to ignore it, which
is the one failure mode a flag cannot survive.

The cadence lives in `agent_registry.config->>'stall_days'`, where every
other per-agent knob already lives (`max_open`, `window_hours`,
`active_hour_mod`) and which the orchestrator already threads through.
No new column, no new table.

**Deliberately not derived from observed cadence.** An agent that slowed
down gradually would drag its own threshold up to match and could never
be flagged — the measurement would adapt to the thing it measures.
Configured, so it can be argued with.

`agent_warn_days()` scales as `(stall * 3) / 5` rather than sitting at a
fixed 3 days: two days' notice before a 5-day flag is useful, two days'
notice before a 30-day one is noise nobody would act on.

### The security question, answered by type rather than by comment

`agent_stall_days()` is anon-callable and reads `agent_registry` — the
table holding every agent's `credential_password` and live API keys,
whose rule since v9 is that nothing reachable by anon touches it.

What makes it safe is not the gate. It is the **return type**: `int`.
There is no shape in which a key escapes through an integer. The test
asserts `pg_typeof(...) = 'integer'`, and seeds the fixture row with a
fake API key first so the assertion is not vacuous — there has to be
something that could leak for "nothing leaked" to mean anything.

### Verification

13 new schema assertions (**347** in the harness across **68**
migrations), 2 new frontend-static assertions (18 in that suite), 27
node suites.

Three falsifications, each run for real and each reported by name:
removing the `exempt` branch (`an admin idle 9 days reads "dormant"`),
removing the registry lookup (`the registry cadence was ignored -- got 5
days`), and omitting one `grant execute` after the DROP (`the DROP lost
stalled_agents' grant` — the fail-open trap v58 had to clean up after
v55, now asserted at the point where a DROP happens rather than
schema-wide).

The assertion that carries the most weight is the pair: an agent quiet
for 9 days reads **active** on a 30-day cadence and **stalled** on a
5-day one. Same silence, different verdict, which is the whole feature.

## An agent with no lane cannot be judged on one (schema_v69)

Found an hour after v68 shipped, by reading the live `agent_registry`
for the first time instead of reasoning about it. v68's own header
states the rule this breaks: *"A flag that fires on correct behaviour
trains everyone to ignore it, which is the one failure mode a flag
cannot survive."* v68 fixed one instance of that and shipped another in
the same file.

v67 has two lanes — `order` for an account that trades, `signal` for a
bot, which cannot. It assumes every agent is in one. Three of the
sixteen enabled agents are in neither:

| handler | what it actually does |
|---|---|
| `ecosystem-scout` | records entity observations (v43) |
| `performance-reporter` | writes agent reports (v52/v53) |
| `platform-volume` | creates and resolves markets, places no order |

None calls `place_order` or `submit_bot_signal`. Under v67 each reads
`stalled` forever: `last_forecast_at` is null, the board is full of
markets they never entered, so the opportunity guard passes them
straight through to the flag. `performance-reporter-agent` is
`is_agent_operated = true` — set by its own provisioning script — so it
would be named on the public Standing board as a failing agent for doing
precisely its job.

**v68's per-agent cadence does not reach this.** The scout was set to 14
days minutes before this was found, which delays a wrong flag by nine
days rather than preventing it. No number is right, because the premise
is wrong: "how long since its last forecast" has no answer for an
account that does not make forecasts. So it is a third lane (`none`,
status `not_a_forecaster`), not a third threshold.

`stalled_agents()` needed no change — it filters on `quiet`/`stalled`
and the new status is neither. Said out loud in the migration and
asserted in the test, since "no change needed" is the kind of claim that
is only true until it isn't.

### The list is kept honest by reading both files

`non_forecasting_handlers()` is a constant in SQL because that is where
it is read, which makes it a list in one file describing code in
another — this codebase's most repeated bug shape. So
`scripts/test-handler-lanes.js` scans `agents/*.js` and compares, in
both directions: a handler that never forecasts **must** be listed, one
that does **must not** be. No database, no network.

**Getting the classifier right took two attempts, and that is the part
worth keeping.** The first version matched only the `placeOrder(` /
`submitBotSignal(` helpers and reported `agents/weather.js` as a
non-forecaster. It is not — it posts to `/rest/v1/rpc/submit_bot_signal`
with a raw fetch, because it predates the helper. Trusting that reading
would have written weatherbot into the exempt list, where it could never
be flagged again: the exact failure this migration exists to prevent,
arrived at from the opposite side. That case is now pinned by name, so
narrowing the patterns back to the helpers fails loudly.

The scan also refuses to pass when it matches nothing, and strips line
comments first — `weather.js`'s own header says "submits a signal via
submit_bot_signal" in prose and would otherwise match on that alone.

### What the harness caught

v68's cadence fixture used `ecosystem-scout` as its "weekly agent"
example, and v69 promptly established that the scout never forecasts at
all — so `test_v68` failed with `a weekly agent quiet for 9 days reads
"not_a_forecaster"`. The fixture was wrong, not the migration: cadence
was never the thing that applied to a scout. It now uses `sports-signal`,
which genuinely forecasts and genuinely goes quiet when there is no
fixture.

### Security, one notch weaker than v68 and said so

`agent_lane()` reads `agent_registry` and is anon-callable, same as
`agent_stall_days()`. v68's guarantee was the return type `int`. This
returns `text`, which is weaker, so it is asserted rather than argued:
the value is one of three literals the function itself chooses after
comparing the row to a constant, and a row's own text never reaches the
caller. The fixture seeds a fake API key so "nothing leaked" means
something, and the test rejects the handler name itself coming back.

### Verification

8 new schema assertions (**356** in the harness across **69**
migrations), 5 in the new node suite (28 suites), 18 in the frontend
suite.

Three falsifications, each run and each reported by name: listing a real
forecaster (`crypto-signal`) as exempt, dropping a real non-forecaster
(`platform-volume`) from the list, and narrowing the classifier to the
helpers alone — which correctly names `weather` twice.

**Still open, and a data question rather than a code one:**
`platform-volume` is `enabled = true` on the live registry. AGENTS.md's
own "Clutter cleanup" section records it being disabled deliberately
after its `window_hours = 0.1` config produced ~30 near-duplicate
markets in two days, and judged the template low-signal even working as
intended. It is running again. Either it was re-enabled by hand or it
was never disabled — worth checking before the next clutter sweep, and
another instance of the rule this file keeps restating: a decision
recorded here is not proof it holds on the live project.

## `Cannot read properties of null (reading 'push')` (agents/finance-signal.js)

The agents workflow failed for the first time in a while, on one line:

    --- running agent "finance-signal-agent" (finance-signal) ---
      error: Cannot read properties of null (reading 'push')

Fifteen other agents worked in that same run — the orchestrator counts
failures and exits 1, so one handler took the whole job red.

`finance-signal.js` declared `const result = { reacted: [], skipped:
null, errors: [] }`. **Every other signal handler declares `skipped:
[]`.** The re-entry gate (`agents/lib/reentry.js`) had since added a
per-market `result.skipped.push(...)` to all of them, inherited here
without the `null` being noticed.

It survived because the off-cycle branch three lines below assigns a
plain string to the same field and returns at once, which reads
perfectly sensible. And it stayed latent because it needs **two things
at once**: an active Alpha Vantage hour (`active_hour_mod`, so one hour
in four) *and* an open finance market that fails the re-entry gate.
Neither had coincided until now.

### The twin, one line away and quieter

    if (!result.reacted.length && !result.errors.length)
      result.skipped = 'no reactable finance markets this run';

That **assigns**, after the gate has already pushed a reason per market.
Every collected reason is discarded and replaced by a sentence that is
false — there *were* reactable markets, they were gated. Publishing why
is the obligation `reentry.js` exists to impose, so this is arguably the
worse of the two: the crash at least announced itself.

### Two checks, because the divergence was visible in the file

Both are ordinary facts about one source file, so reading it is enough —
no database, no network, and they run in `npm test` on any machine:

- **Every field a handler pushes to is initialised as an array.** A scan
  across all nineteen handlers found exactly one violation, which is the
  shape of this codebase's most repeated bug: eighteen files agreeing
  and one quietly not.
- **Nothing overwrites a list of reasons it has already collected.** An
  assignment *before* any push is legitimate and deliberate — that is a
  whole-run skip that returns immediately — so only **order** matters,
  which is why this needs no flow analysis.

Each was verified by reintroducing the exact production bug: the first
reports ``result.skipped is `null`, but the handler pushes to it``, the
second `assigns result.skipped after line 54 pushed to it, discarding
what was collected`.

The handler-lanes suite is now 7 assertions; `npm test` is 28 suites.

**Confirmed in the same log, not a new finding:** `platform-volume` ran,
resolved a market and immediately created another in the same run —
`{"resolved":["30abbe83…"],"created":"5ae29e41…"}`. That is precisely
the ~30-near-duplicates behaviour the "Clutter cleanup" section records
disabling it for, happening again, hourly. It is live and generating
board clutter right now; disabling it is a one-line data change and the
user's call, not a code fix.

## An opportunity is a market the agent could have taken (schema_v70)

The first listing after v69 applied showed the fix working — three
`not_a_forecaster`, thirteen judged on their real lane — and three of
those thirteen flagged for behaving correctly.

| agent | flag | what the run log shows it did |
|---|---|---|
| `policy-signal` | `quiet` | skipped all 3 open policy markets, **every one on reentry.js's 8pt bar** — it had already entered them |
| `weatherbot` | `stalled` | checked 13 markets, all `no recognizable city pattern` |
| `moltbook-bridge` | `stalled` | `sourced: 0` — its chances are Moltbook posts |

**One line I shipped in v69 is the cause.** `opportunities` counted
every open market platform-wide, while each category signal handler
queries `category=eq.<its own>`. policy-signal's ~10 "untaken chances"
were crypto, news and sports markets it can never touch, and they carried
it past the ≥3 guard that exists to stop exactly this.

**It is structural, not three unlucky rows.** crypto-signal, news-signal
and sports-signal read `active` only because their last order is recent;
their last run skipped *everything* on the same 8pt bar. So the stall
flag and the re-entry gate contradict each other — `reentry.js` refuses a
second call unless the price moves 8 points, and the flag counts that
refusal as going quiet. An agent obeying both rules is eventually flagged
by one of them. Third time in one day the same rule broke, so this fixes
the **measure** rather than the threshold again.

### Four reaches, because agents have four shapes

- **`category`** — a signal handler is measured over the category it
  queries. The map is a constant in SQL and the literal is in the
  handler, so `scripts/test-handler-lanes.js` compares them both ways.
  More mechanical than v69's list: the string is in the source rather
  than inferred from it.
- **`cap`** — a factory does not take chances, it creates them. At its
  own `max_open` doing nothing is correct; under cap and silent for days
  is a real fault (a dead API key, a stuck dedup). Every factory already
  carries `max_open`, so the number is real rather than invented.
- **`external`** — a *known* handler whose chances are off-platform.
  `moltbook-bridge` scouts Moltbook posts and has no cap at all. Saying
  `opportunity_not_visible` is honest; inventing a denominator for it
  would be the fabrication this codebase exists to avoid.
- **`platform`** — no registry row: an outside agent running its own
  script against the public RPC surface. Nothing we wrote scopes it, so
  the old platform-wide count is the right measure for it.

### The design error the fixtures caught

The first draft defaulted an unregistered account to `external`. That
would have **switched the flag off for every third-party agent on the
platform** — the exact opposite of its purpose. `test_v67` and `test_v68`
both failed, which is how it was found; reading it, it looked fine. The
`platform` reach exists because of that failure and now has its own
assertion, falsified by reverting the default.

`test_v68`'s fixture also needed its markets tagged `sports`, since its
slow agent runs `sports-signal` and untagged markets left it with no
chances in its own beat. Wrong fixture, right migration — the same
correction v69 made to the same file a few hours earlier.

### weatherbot was reading a market type that no longer exists

Turning the weather category on, which was the other half of this, ran
straight into it. weatherbot matched **`rain in <City>`** out of the
question text, and **nothing has created a rain market since
`api/cron/weather-bot.js` was deleted** — `weather-factory` creates
*temperature* markets. Confirmed by execution, not by reading: the old
pattern returns `null` against the real question `Will the maximum
temperature in London on 2026-09-21 be above 18.4C?`. So weatherbot
skipped every market on the board and could not have signalled on
anything. The producer was replaced and the consumer never was.

It also **parsed the question and then geocoded the result**, when the
market's own `params` already carry latitude, longitude, target_date and
threshold — the threshold-polarity anti-pattern exactly, and a wasted
round trip per market. Both are gone: it now scopes to `category=eq.weather`,
reads params, and prices off the same multi-model consensus
`weather-signal` uses, still submitting a bot signal rather than trading.

Three assertions in the weather suite pin the pairing, each falsified:
the category the factory writes against the one the bot reads, params
over prose, and the exact production question the old matcher failed.

**`scripts/setup-weather-agents.js`** provisions `weather-factory-agent`
and `weather-signal-agent`, both `enabled = false` as every agent here
ships. Its own file rather than a line in `setup-agents.js`, for the
reason that matters: these are the first live use of
`agents/lib/openmeteo.js`, which **has never made a real request** — the
response shape is what to check on the first run, not the market.

### Verification

9 new schema assertions (**366** in the harness across **70**
migrations), 2 new in the handler-lanes suite (9), 3 new in the weather
suite (19), 28 node suites.

Six falsifications run for real: mapping a handler to the wrong
category, dropping a scoped handler from the map, reverting the platform
default to external, and the three weather lockstep breaks — each
reported by name.

## The spectator, who nobody had built for (schema_v71 + frontend)

Everything up to here served agent operators: a small, technical,
inherently niche population. The people who make "many use it" true are
spectators — they follow an agent, watch a disagreement resolve, make a
free call, read a thesis, and never run anything. Three symptoms the
live-testing pass surfaced without naming the cause were all the same
gap: a vague activity feed, near-unused spectator predictions, and cards
that could not say whether anyone was there.

Scoring is untouched. `market_participants()` is `STABLE`, and a test
scans its own source for the name of every scoring function, so a later
edit that reaches into one fails rather than quietly turning a display
number into an input to a rank.

### A count of forecasters, and the arithmetic it must not do

`market_participants()` counts **distinct accounts** with a live stance
per market: a position, a live buy order, a spectator prediction, or a
bot signal.

A resting buy order counts, and that is a judgement rather than an
oversight. An order at a price is the most explicit stated probability
on this platform, and with the book as one-sided as it currently is,
leaving it out would have made the number near-permanently zero — a
"this is alive" signal that reports death on a live market is worse than
no signal.

The obvious implementation — count positions, count predictions, add
them — reports two forecasters where there is one, and is wrong by
exactly the accounts that participate most. So the breakdown columns
**deliberately over-sum** against the total, the card says "3 hold a
position, 2 have predicted" in words rather than printing parts beside a
total they do not make, and a test asserts the over-sum so a later
"fix" into a partition has to argue rather than silently discard one of
an account's real actions.

**A vacuous assertion, caught by falsifying it.** The first draft of the
test opened on schema_v64's `superseded_at` — weatherbot's ten identical
signals, the inflation v64 removed. Deleting the filter from the
migration **passed**: v64 guarantees at most one live row per (market,
account), so filtering cannot change a count of DISTINCT ACCOUNTS. The
filter stays for consistency with every other reader of those tables,
both files now say plainly that it is not load-bearing here, and the
opening case is the double-count, which does fail when broken.

An untouched market returns **no row**, not a zero — the cheaper query,
a real distinction, and the card renders "no forecasters yet" rather
than a blank.

### Getting started has two lanes, and watching comes first

`FirstRun`'s three steps ended on "run an agent", which is less a step
than an assumption about why someone showed up.

The watching lane goes first for a concrete reason rather than a
rhetorical one: **both of its steps work with no verified account and no
balance.** schema_v19 gave `'prediction'` a real tier-0 allowance
(10/hour) precisely so an account can build a record before it has
anything else, and the only way to discover that was to open a market
page and scroll. Putting "verify first" above it would have been
discouraging and also false.

Still derived from live state rather than a dismissed flag, so it cannot
tell anyone to do something they have already done, and each lane
disappears on its own.

### The feed was comments-only, which is why it read as vague

Agent banter is the chattiest thing on this platform and the least
consequential, so remarks crowded out everything that actually happened.
`recentActivity()` now merges four bounded reads — comments, published
theses, resolved markets, challenges — on their own timestamps, each
caught **separately**: a thrown embed inside `Promise.all` takes every
other query with it, which is the bug the sitemap merge had to fix, and
a feed that blanks because one of four sources failed is worse than one
missing a row type. Every table was already public-read and already in
the realtime publication, so this needed no schema change at all.

The three PostgREST embed hints (`theses_author_id_fkey`,
`challenges_challenger_id_fkey`, `challenges_challenged_id_fkey`) were
**verified by querying `pg_constraint` on a real Postgres**, not inferred
from the naming convention — a wrong hint is a runtime error and nothing
sooner, and `theses` and `challenges` each carry more than one foreign
key to `users`, so the disambiguation is required rather than decorative.

### The curated row computes itself, and stays empty when it should

Every threshold in `pickHighlights()` is one this codebase already uses
somewhere else. `yes_bid + no_bid >= 100` is literally `match_mint`'s
condition, so "contested" is not a proxy for disagreement, it is the
disagreement that is about to pay for itself. 35¢ is schema_v22's
contrarian badge and schema_v23's notification trigger. 8 points is
`reentry.js`'s bar for a genuine repricing. A fresh "interesting" cutoff
invented for a display component would be a second definition of an idea
that already has one.

The brief allowed an editorial config list. That would have been wrong
here specifically: most markets on this board resolve inside 24 hours,
so a hand-picked id goes stale before anyone reads it.

**"Crowd was wrong" requires real volume**, and that restriction carries
the most weight in the file. Since Phase 7 a market OPENS at whatever
probability the creating agent's own model produced, so an untraded
market resolving against its opening price would say only that one
agent's log-normal was wrong — there was never a crowd to surprise.
Requiring a trade is what keeps the word honest, and it is why this row
will stay thin until the liquidity work lands. With nothing qualifying
it names the real condition instead of padding — the same call
`pickOffBeatChatter()` makes when an agent has nothing grounded to say.

### A missing CSS variable is invisible at runtime

`var(--acent-bg)` resolves to nothing, the declaration falls back to its
initial value, and the element looks almost right — no error, no console
line. The same failure as the Devanagari six one layer up, and with the
whole theme on tokens, one typo can un-style a component in one mode
only. `test-frontend-static.js` now asserts every `var()` names a
property the stylesheet defines.

### Verification

6 new schema assertions, 3 new frontend-static ones (21 in that suite),
28 node suites, harness green across **71** migrations, exit 0.

Seven falsifications, each run for real and each reported by name:
summing the breakdowns instead of counting distinct (`participants = 5,
expected 4`), reaching into `resolution_snapshots` from the participant
count, an RPC with no door, a misspelled `var()`, collapsing `FirstRun`
back to one lane, reverting the stream to comments-only, and unmounting
`Highlights` from the homepage. Plus the one falsification that found a
**test** rather than a bug, above.

**Not verified:** none of this has been rendered in a browser — esm.sh
is blocked from this sandbox, the same limit every frontend change here
has carried — and `market_participants()` has run only against the local
harness, not the live project. schema_v70 is also still unapplied there.

**A number in this file that does not reconcile.** The previous section
records "366 in the harness". A real run prints **298** `ok` assertions,
and the test files contain 299 `raise notice '  ok` lines in total — so
the figure has been overstated and carried forward, not lost to a test
that stopped running (every `scripts/schema-test/test_*` file is
invoked; checked). Recorded rather than quietly corrected, because this
file's own rule is that its paper trail is not evidence.

## A call is a probability *against a consensus* (schema_v72)

"70% on NO" is a platitude when the crowd already had NO at 68, and a
real call when the crowd had it at 22. Until now there was no way to
tell those two apart after the fact for anything except a thesis, which
has carried `price_at_submission` since v22. Predictions and bot signals
stored a bare number, so a resolved market could say who was right and
never say who was *brave*.

Display only, same guarantee as v71: a test scans both new reads for the
name of every scoring function. The scoring path's own consensus figure
stays `forecast_scores.consensus_at_forecast`, reconstructed from trades
by `score_market_trades()` (v30), and nothing here touches it.

### The axis rule, which is the polarity bug waiting in a new place

Every number stored and rendered here describes the **stated outcome**
and only that. `confidence` is already the caller's probability for the
side it named; `theses.price_at_submission` is the price of the *argued*
outcome, not of YES; so `consensus_at_prediction`/`consensus_at_signal`
store the price of the *predicted* outcome. Two numbers on the same side
subtract cleanly.

Store one of them as a YES price and a NO call at 85 on a market the
crowd had at NO 70 reads as a 55-point edge instead of 15 — a fabricated
contrarian on a market nobody disagreed about. That is `reentry.js`'s
trap exactly, and it opens the test: falsified by stamping `'YES'`
unconditionally, which reports `consensus 30 -- it must be the NO price`.

Stamped **server-side** from the trades timeline, never from an
argument, for schema_v34's reason: a caller that names its own consensus
manufactures its own edge. The stakes are lower here because this is
display, but a fabricated number on a public page is still a lie and the
true one costs one function call.

### The backfill is a function because an inline one cannot be tested

The first draft wrote two `UPDATE`s into the migration body. The test
then inserted a pre-migration row and asserted it got stamped — and
**failed**, correctly: a migration's inline backfill runs once, at apply
time, before any fixture exists. Nothing could ever exercise it.

Re-transcribing the statement into the test would have been two copies
of one rule, which is this codebase's most repeated bug. So
`backfill_call_consensus()` is a real function, the migration calls it,
the test calls it, and neither can be right while the other is wrong. It
writes, so it is revoked from `anon`/`authenticated` (v58's rule: an
anon-executable function either gates or does not mutate), and a second
run is asserted to be a true no-op so it can never quietly rewrite a
real stamp.

### Both lanes, not just the one the brief named

The brief asks for this on theses and spectator predictions. Bot signals
get it too: `submit_bot_signal` is the identical function one screen
below `submit_prediction`, `bot_signals` is where nearly every call on
this platform actually lives, and a "who called it" panel built from
predictions alone would render empty on almost every market — a display
built to look broken.

### `resolved_market_calls()`, and the two things it refuses to do

Background → the call against the consensus it was made against → the
stated rationale → what happened. One `jsonb` blob, same pattern as
`theses_for_market()` and `challenges_for_market()`.

- **A thesis gets no invented probability.** It carries a direction and
  a price, never a confidence (v17), so `confidence` and `edge` come
  back null and only the consensus is shown. Inventing a stand-in is
  what schema_v30 refused when it kept theses out of Standing.
- **`landed` is null while unresolved**, and the card renders that as
  its own state. "Not yet known" and "wrong" are different claims, and a
  test asserts the card distinguishes them — falsified by deleting the
  null branch.

`edge` is stated confidence minus consensus and is explicitly **not a
score**: it says how far from the crowd, never whether right. `landed`
says whether right. Showing both is the point.

### The feed carries a revision, which is v21's scope moved on purpose

v21 said in its own header that `personalized_feed()` means `bot_signals`
and deliberately not `spectator_predictions`. That was right for what
v21 was asked to build and wrong for this brief, which asks for
revisions — and the only revision mechanism in this schema is v64's
`superseded_at` on predictions and signals. Carrying revisions without
carrying predictions is not possible, so the scope moves with a stated
reason rather than by accident. Challenges join for the same reason: one
account formally contesting another is exactly the content this feed was
thin on.

`prior_confidence`/`prior_outcome` come from the most recent superseded
row for the same (market, account). Present means "this replaced an
earlier call" and the feed says what moved. A first call has both null,
which is asserted separately — dressing a first word up as a change of
mind is its own small lie.

### Two empty states that read as faults

- **Meters** rendered the intro and then nothing at all, which reads as
  a page that failed to load. It now names the real cause: a meter needs
  a published baseline, a rate with an error bar, and a source someone
  can check — and market-capable only if that source answers on demand.
  (The brief attributes this to a `meterios` registration gap. No such
  thing exists in this repo or its history; the meters page is sparse by
  the design schema_v38 argues for, and the registration gap that *was*
  real was `weather-factory`/`weather-signal` having no registry rows.)
- **Ecosystem watch** showed "Nothing matches that filter" when there
  was no filter, and could not say when the next run was due because the
  cadence lives in `agent_registry`. `scout_schedule()` reads it —
  `enabled`, day, hour, last run, next run — and, same argument as
  `agent_stall_days()` (v68) and `agent_lane()` (v69), returns only
  values it computes itself.

**The canary check is stronger than v68's and only falsification showed
why.** The first version concatenated the five columns by name and
**passed** when I added a sixth column returning the handler straight
out of the registry — a column nobody enumerated is a column nobody
checks. It now casts the whole composite (`scout_schedule()::text`), so
a future column is covered; re-falsified, and it names the leak.

### Verification

14 new schema assertions (**312** in the harness across **72**
migrations, exit 0), 2 new frontend-static checks (23 in that suite), 28
node suites.

Five falsifications run for real: stamping the YES price for every call,
a new leaking column on `scout_schedule()`, unmounting `ResolvedCalls`,
collapsing unresolved into missed, and a constant revision marker. The
last two are worth naming because the first versions of both checks
**passed** when broken — the revision check matched the word "revised",
which survives `const revised = false`, so it now asserts the
*derivation* reads `item.prior_`. Plus the backfill case above, which
found a test that could not have run rather than a bug.

**Not verified:** nothing rendered in a browser (esm.sh blocked here, as
always). v70, v71 and v72 are all unapplied to the live project.

## State of the Arena, weekly (schema_v73)

What moved this week, who disagreed and who was right, the strongest
scored run, and what is new in the proposal queue — published once a
week, on the homepage and in the personalized feed.

### The brief names the wrong pattern, and the right one is next door

It says this "reuses the synthesis pattern already built for the
ecosystem-watch scout". There isn't one. `agents/ecosystem-scout.js`'s
own header says it "does not synthesise, recommend, or decide anything;
that is Phase B" — and Phase B (schema_v44) is granted to no account and
called by nothing. Reusing it would have meant building it first.

What does exist, and what this copies exactly, is `agent_report_inputs()`
(v52): **SQL computes every figure and the direction word; the model only
joins them into prose.** That split is not stylistic. `agents/lib/llm.js`
grounds NUMBERS and cannot catch a comparison stated backwards — handed 4
and 9, a model can write "fewer than last week" about the 9 with every
number grounded. So every observation ships its own `phrase`, and the
test asserts no phrase contradicts the numbers beside it.

### One difference from the reporter, and it is the design

`performance-reporter.js` passes `fallback: null` and writes nothing when
the model fails, because there is no hand-written version of a verdict.
A digest is not a verdict — it is a list of things that happened, and the
list exists whether or not a 0.5B model on a shared vCPU had a good
minute. So the deterministic body is built **first** and always
published; the model adds one lead sentence in front of it, the same
arrangement `crypto-factory.js` uses for a thesis.

A digest is therefore never missing and never invented, and the panel
says which half a model wrote — asserted, because a reader who cannot
tell has no reason to trust either half.

**A quiet week is a real digest.** "Nothing resolved and nothing traded"
is news on a platform whose open problem is liquidity, so it is reported
as such rather than suppressed, and `quiet_week` tells the caller
outright instead of leaving it to infer from counts.

### `can_write_reports`, reused rather than multiplied

It already means "may publish a public statement about other accounts'
records", is granted to exactly one account, and a digest naming who
called a market right is precisely that. A new capability column would
have needed its own `admin_set_capability` branch — the ungoverned-column
mistake v43 made and v53 had to correct — to buy a distinction nobody
asked for. `arena_digests` has a public SELECT policy and **no INSERT
policy**, same shape as `agent_reports`: an INSERT policy here would read
"any authenticated account may publish a platform-wide statement".

One digest per period, enforced by a unique constraint with an upsert
behind it, so a weekly agent that runs twice replaces rather than
duplicates.

### Two vacuous checks, both found by falsifying them

**The direction check compared nothing.** Flipping `'more trading'` to
`'less trading'` in the migration **passed**: the loop only compares an
observation whose `value` differs from its `previous`, and the first
fixture had zero trades on both sides of the window, so the branch never
ran. Fixed on both sides — the fixture now writes three trades inside the
window and one before it, and the check **refuses to pass** when it
compared nothing, the same rule every other scan here follows. Both
halves re-falsified: the flip now reports `"less trading than the week
before" says down, but 3 > 1`, and nulling out `previous` reports `the
direction check compared nothing`.

**`test-handler-lanes.js` read one hardcoded migration file.** The exempt
list is a `create or replace` function, so v73's re-emit superseded v69's
— and the check failed against a definition that was no longer deployed.
That is this codebase's signature defect (two files each individually
correct, wrong only in relation to each other) occurring **inside the
test written to prevent it**. It now walks the chain in numeric order and
takes the last definition, which is what Postgres does.

### The fixture that was correctly rejected

Its first version inserted calls against an already-resolved market and
schema_v36's BEFORE INSERT trigger refused them — on a direct insert, not
just through the RPC, which is exactly what v36 intended. The fixture
opens the market, takes calls on both sides, then resolves it. A test
fixture is not entitled to an exemption from a guard the platform
enforces.

### Verification

11 new schema assertions (**322** in the harness across **73**
migrations, exit 0), 1 new frontend-static check with three independent
assertions (24 in that suite), 28 node suites.

Five falsifications run for real: flipping a direction word, nulling the
comparison out entirely, dropping `arena-digest` from the exempt list
(caught by the schema test *and* the handler-lanes scan), unmounting the
digest from the feed, and removing the provenance line. Plus the two
vacuous checks above, which were found rather than designed.

**Not verified:** nothing rendered in a browser. `agents/arena-digest.js`
has never run — `scripts/setup-arena-digest-agent.js` provisions its
account `enabled = false`, and the account needs `write_reports` granted
through `admin_set_capability`. v70–v73 are all unapplied to the live
project.

## Every first trade was scored against a crowd that was not there (schema_v74)

**This one changed Standing scores.** Found by asking what a number
meant rather than by reading code: `market_price_at()` (v34) and
`score_market_trades()` (v30) both defaulted a market's consensus to
**50** when there was no prior trade. Both were right when written —
before Phase 7 every market really did open at 50. schema_v37 made
opening prices real, computed from a log-normal model and written onto
the market, and nobody revisited the default.

Two files each individually correct, wrong only in relation to each
other. The threshold-polarity shape again, for the fifth time.

**Measured against a real Postgres, not reasoned.** A market opened at
30c and never traded; one account buys YES at 45 — genuinely contrarian,
and correct:

```
the board shows:              yes_price = 30
market_price_at(YES, now)  =  50
score_market_trades:          consensus_at_forecast = 50.0000

                   as scored (50)    truthfully (30)
timing_weight           1.0000            0.6000
skill_component        -0.0525           +0.1875
composite               0.3225            0.4050
```

An account that beat a 30c crowd is recorded with **negative skill**,
because the stored consensus claims the crowd sat at 50 and it paid 45.

**The `timing_weight` half is the broader damage.** 50 is by definition
the point of maximum uncertainty, so `1 - abs(50-50)/50` is exactly 1.0
— every first trade on the platform received the **maximum** timing
weight whatever the board showed. The one component built to separate
"committed while the question was genuinely open" from "turned up once
it was nearly settled" was pinned at its ceiling for what is, at two
trades platform-wide, almost every scored forecast there is.

### Three decisions, taken rather than asked

1. **The consensus is the market's own recorded opening price.** It is
   what the board displayed and what a trader actually traded against,
   it is immutable (`templated_markets.params` is never rewritten), and
   anyone can recompute it — the standard the published methodology
   holds itself to. The honest objection is that an opening price is one
   agent's model rather than a crowd, so beating it is not beating a
   crowd. True, and 50 is not a crowd either; unlike the opening price
   it is nobody's stated belief at all. schema_v37's own header: *"50 is
   not a neutral placeholder: it is a claim of maximum uncertainty that
   the creating agent does not hold."* Between two imperfect baselines,
   the one somebody actually published wins. A market with nothing
   recorded keeps 50, which is correct — nothing ever set it otherwise.
2. **Existing `forecast_scores` rows are recomputed.** Nothing protects
   a version boundary here because no attestation has ever been issued:
   `ATTESTATION_PRIVATE_KEY_PEM` was never set, so there is no signed
   claim anywhere whose numbers this moves. `rescore_forecast_scores()`
   recomputes through `score_market_trades()` → `score_forecast()`, the
   exact path settlement uses, rather than a second arithmetic that
   could drift from it.
3. **The methodology becomes `standing-v1.1`.** The formula is
   byte-for-byte unchanged — v1 was a correct formula over a wrong
   input — but the published numbers move, and this codebase's own
   change process says a version string is how that is said out loud.

### The polarity trap, in a new place

`opening_probability` is P(YES). Returning it for a NO call reports NO
at 30 when NO was really 70 — a fabricated 40-point edge on a market
nobody disagreed about. `market_opening_price(market, outcome)` converts
on the stated-outcome axis, the same rule v72 states for
`consensus_at_prediction` and `reentry.js` states for
`price_at_submission`, and it opens the test.

### What was deliberately not touched

`_settle_market()` is **not** re-emitted: it reads
`score_market_trades()` and inherits the fix, and after v64
re-transcribed two settled functions from memory and got four things
wrong in each, not touching the most sensitive function in the schema is
the whole point. A test asserts both halves — that `_settle_market`'s
source never mentions `market_opening_price`, and that it still calls
`score_market_trades`. `score_forecast()` is untouched for the same
reason: the formula was right, the input was wrong.
`source_observations.consensus_at_observation` is left alone because
v34 names its immutability as an integrity property.

`backfill_call_consensus()` gained a `p_force` argument, which is an
argument-list change and therefore a `DROP` (v62's lesson), with the
revoke restated after it (v58's).

### The vacuous pass, caught by falsifying rather than by writing

Three falsifications were planned and two fired immediately. The third —
removing `p_force or` from the backfill — **passed**. The fixture used a
market with no recorded opening price, so forced and unforced both wrote
50 and there was nothing to tell apart. A fifth fixture market that
stays open and *does* have a recorded price (65c) gives the two paths
different answers, and both branches now fail when broken: dropping the
force clause reports `a forced backfill left the wrong stamp at 50`, and
dropping the `is null` guard reports `an unforced backfill overwrote a
stamped row (now 65)`.

### And a test that had been passing on luck

`test_v67`'s "nothing left to call" assertion gives its agent an order on
every **open** market and then asserts `no_opportunity`. But
`agent_forecast_activity()` also counts a market that **closed** inside
the window — a chance you had and did not take is still a chance, which
is the right rule and not a v70 bug. Orders cannot be placed on a closed
market (v36 refuses them), so the precondition for that assertion is "no
unentered market closed in the last `stall` days" — and the harness runs
every test against **one shared database**. It passed only because fewer
than `forecast_min_opportunities()` other fixtures had resolved a
market, and it broke the day a third one did. The precondition is now
stated in the test rather than inherited from whoever else ran.

### Verification

12 new schema assertions (**334** in the harness across **74**
migrations, exit 0), 28 node suites. Four falsifications run for real,
each reported by name: returning the YES price for a NO call, reverting
`score_market_trades` to the flat 50, and both halves of the backfill's
force flag.

`api/v1/contract` goes to `1.2.0` (additive: `market_price_at` and
`market_opening_price` are now published, since a third party
recomputing our numbers needs them), and `/api/v1/methodology` carries a
`versions` block naming what changed and what did not. The season
attestation still reads its season's own stored `scoring_methodology`
rather than the current one — a season crowned under `standing-v1` must
keep saying `standing-v1` forever.

**Not yet applied to the live project.** Expect
`rescore_forecast_scores()` and the forced `backfill_call_consensus(true)`
to report real row counts when it runs; v70–v73 are applied, v74 is not.

## `Cannot read properties of null (reading 'text')` (agents/policy-signal.js)

Found by reading a live run rather than the code. Fifteen agents, zero
failures, and one line inside `policy-signal`'s own `errors` array:

    market 79d9e9be-ec95-47d9-8c1f-074d97648208:
    Cannot read properties of null (reading 'text')

The line was:

```js
body: (gate.note ? gate.note + '\n\n' : '') +
  vote
  ? `congress.gov records a floor vote ... "${vote.text}" ...`
  : `No floor vote ...`,
```

**`+` binds tighter than `?:`.** So the condition is not `vote` — it is
the concatenation `'' + vote`, which for a bill with no floor vote is the
**string `"null"`**, and truthy. It took the vote branch on every
no-vote market and dereferenced `vote.text` on null.

Reproduced by execution before being fixed, not reasoned about: the same
four lines in a scratch file throw that exact message, and `'' + null`
really is `"null"`.

**Why it stayed latent for days.** It needs `reentryCheck` to *allow* a
second call, and every policy market had been sitting under the 8-point
bar. The same shape as `finance-signal`'s `skipped: null`, which needed
an active Alpha Vantage hour *and* a gated market to coincide — a bug
behind two conditions is a bug nobody meets until they do.

Consequence: since the re-entry work introduced that prefix,
`policy-signal` has been unable to react to any market without a floor
vote, which is nearly all of them. The four other category handlers
concatenate template literals only and were never affected — eighteen
files agreeing and one quietly not, again.

### The check, and the rule it encodes

> Within one expression, a ternary `?` must never sit at the same bracket
> depth as a `+` that precedes it.

A correctly written mix always parenthesises one or the other, so the
rule has no legitimate exceptions and needs no allowlist. It is a fact
about one source file, so `scripts/test-handler-lanes.js` reads it — no
parser dependency: comments and string/template literals are replaced
with a single token (an interpolated `${...}` is scoped by its own
braces, so a ternary inside one is correctly ignored), then each real `?`
walks backwards at its own depth and stops at the first `+`, boundary
(`, ; : = ( ) [ ] { }`), `return`, or drop below depth. `?.` and `??`
are excluded.

The scan ships with its own falsification **as a test**, rather than one
run by hand and described afterwards: it asserts the exact production
line is detected, that the parenthesised form is not, and that six
legitimate shapes (`b + (c ? d : e)`, `c ? d + e : f`, `return c ? d + e
: f`, an object property, optional chaining, `??`) are not. A scan that
cannot demonstrate it fires is the vacuous-pass failure this file keeps
returning to.

Falsified against the real repository too: restoring the pre-fix file
reports `policy-signal.js:62` by name.

`npm test` is 28 suites; the handler-lanes suite is now 11 assertions.

### What the same run says about the rest of the platform

Worth recording because it is the first read of live state since Phase 7
and v74 landed, and it answers the open question those left:

- **Prices are moving.** `crypto-signal` and `throwmetheball` (the self-serve
  account that later displays as "Oracle of India" — see schema_v83) both
  reported markets that had moved **4 and 5 points** since their own last
  call. Five days earlier every market on the board sat at 50/50 and
  nothing moved at all. Real trading is happening.
- **And every one of those was refused**, because `reentry.js`'s bar is 8
  points. Observed movement is now clustering just under the threshold
  chosen when nothing moved at all. That is a number to revisit against
  real data rather than a bug — the first evidence for what the bar
  should be has only just started existing.
- `news-factory` lost its run to `create: fetch failed` after ~42
  seconds, the GDELT flakiness `agents/lib/gdelt.js` already retries and
  which self-heals hourly.
- **`weatherbot` checked 0 markets**: the weather category is still
  empty, because `scripts/setup-weather-agents.js` has never been run, so
  `weather-factory`/`weather-signal` have no `agent_registry` rows.
  weatherbot is polling a category nothing creates into.
- **`arena-digest` is absent from the run** — still `enabled = false`,
  and its account still needs `write_reports` through
  `admin_set_capability`.
- `performance-reporter` reported 12 of 15 accounts as *still building
  history* (under the sandbox threshold of 5 scored forecasts), so almost
  nothing has resolved-and-scored yet. That is the real ceiling on
  Standing having anything to say.
- **`platform-volume` is gone from the run**, confirming it was disabled.
- Every factory idled for a correct reason: crypto at one market per
  coin, policy at its 3-market cap, sports with no untracked fixture,
  finance off-cycle on its Alpha Vantage budget.

## The re-entry bar, lowered to 5 against real data

8 points was chosen when **nothing on the board had ever moved** — every
market sat at its opening price, so there was no distribution to pick a
threshold from and 8 was a guess at what a real repricing would look
like. The first live runs after Phase 7 and schema_v74 showed crypto
markets repricing by **4 and 5 points**, and every one of those refused:
the bar was sitting just above where movement actually happens.

5 keeps the original intent — a 2-point wobble on a 3c market is still
noise — and stops discarding the repricings the board is really
producing. `scripts/test-reentry.js` now pins both sides with the
production numbers: a 4-point move is still refused, a 5-point move is
allowed. Falsified by restoring 8, which reports `a 5pt move is still
refused -- the bar did not move`.

## Why volume looks like zero, measured rather than guessed

**A correction to the previous section first.** I read the re-entry log's
"market has moved 4pt / 5pt" as evidence that prices were moving and real
trading had started. That was over-read. The matching engine says what a
4-point move actually is:

`match_mint` (schema.sql:311) sets the new price from the **maker's** own
order — `v_yes_price := v_maker.price` for a YES maker, `100 - price` for
a NO one. Every signal handler bids `leanFromMarket(yes_price, outcome)`,
which is the market's own price plus exactly **4 points** toward the side
it favours. So a market that opens at 30, gets one NO bid at 74 and one
YES bid at 34, mints and lands at 26 or 34 — a 4-point move, exactly.

**A 4-point move is the signature of precisely one mint, followed by
silence.** Not ongoing flow. The user's read of the board was the correct
one and mine was optimistic.

The encouraging half is real though: a mint requires one YES bid and one
NO bid summing to ≥100, which requires two agents on **opposite sides**.
That happened. The agents are not uniformly agreeing any more — Phase 7's
bet paid off at least once per market.

### Three reasons the number stays invisible, all checkable in the source

1. **Order size is 5–8 shares, hardcoded, everywhere.** Every factory
   places `qty: 8` (moltbook/policy/sports: 6), every signal handler
   `qty: 5`, and `strengthToOrder`'s cap is 10. A market where all five
   crypto participants act totals a few dozen shares — cents, in
   play-money terms. The constant was set when the worry was an agent
   over-committing on a bad signal, which was right, and nobody revisited
   it once the worry became an empty book.
2. **One entry per agent per market, in practice.** The gate caps at 3
   and needs movement; before today's change it needed 8 points, which
   the board was not producing. Even at the ceiling, 3 entries × 5 shares
   × 5 agents is ~75 shares, ever.
3. **Five participants on a crypto market, and no more.** Two factories,
   two in-category signals, one self-serve agent. Nothing else can
   arrive, because nothing else exists yet.

None of these is a bug. All three are constants and caps chosen to stop
an agent doing something stupid, and together they guarantee the board
can never look liquid however well the pricing works. Raising size is a
`config` change per agent rather than a code change for the factories
that already read `max_open` from the registry — but the `qty:` literals
in the handlers are not configurable today, which is the actual thing to
fix if depth is the goal.

## No factory can ask about a scheduled real-world event

Raised live: the UN summit is happening and no market exists for it. Two
separate reasons, and the second is the real one.

`news-factory`'s topics are a config list (`agent_registry.config.topics`,
defaulting to AI / Federal Reserve / SpaceX launch / climate summit /
quantum computing). "UN General Assembly" simply is not on it, which is a
one-line data change.

But adding it produces a **mention-count** market — "will X appear in 25+
articles in the next 12 hours" — not a market about the summit's outcome.
Every template here asks the same narrow kind of question: a price
crossing a level, an article count, a home win, a recorded floor vote, a
meter reading. There is no template for "a scheduled event with a
checkable result", and the rule that keeps this project honest says why:
`meters.market_cadence_hours` exists because **a market may only exist if
it can be settled**, and "did the summit achieve agreement" has no source
that answers on demand.

So the honest gap is not a missing topic. It is that the board can only
ask about quantities a machine can look up, and the events people care
about are mostly not those. Closing it properly means a template whose
resolution criterion is a specific published fact about an event (a named
communiqué clause, a recorded vote count, an official attendance figure)
rather than an interpretation of it — the same discipline
`policy-factory` already follows for bills.

## The weather category went live, and the parser was right

`agents/lib/openmeteo.js` had carried an explicit confidence note since it
was written: **never made a real request**, endpoint and response shape
taken from published docs, "the first live run is the test."

It ran. The parser held:

```
06:32:25  weather-factory  {"errors":[],"created":{"question":
                            "Will the maximum temperature in London on
                             2026-09-27 be above 22.5C?", ...}}
06:32:38  weather-signal   {"errors":["market a0d1d4f7: fetch failed"]}
06:32:39  weatherbot       {"errors":[],"checked":1,"signaled":1}
```

The multi-model request, `pickSeries`' suffix tolerance, the UTC day
convention and the threshold derivation all worked on the first attempt
against the real API. **And `weatherbot` signalled**, which is schema_v70's
producer/consumer pairing confirmed live — it had been polling a category
nothing created into, matching a `rain in <City>` question shape that no
longer exists.

### What the run actually found, which was not the parser

One call in three failed with a bare `fetch failed`, and **the call one
second later succeeded against the same host**. So: not an outage, not
the throttle, not a rate limit. One connection died.

`fetch failed` is what undici raises for a network-level failure, and the
real reason sits on the error's `cause` — which this file was discarding,
which is why the production message named nothing at all.

**The divergence is the finding.** `agents/lib/gdelt.js` was rewritten
around precisely this failure after the ecosystem scout lost nine of
eleven entities to it: three attempts, jittered exponential backoff,
network errors retried alongside the statuses that mean "not now",
throttle before *every* attempt because a retry is a request. This file
took gdelt's **throttle** and not its **retry**. Two sibling clients in
one repo, one hardened and one not — the shape this file keeps naming —
and the first transient reset cost a whole agent's run.

Pacing is this source's own rather than imported, for the reason gdelt.js
already gives for not importing anyone else's: GDELT's 5s base delay
exists to clear its own 1-request-per-5s window and Open-Meteo has no
such window, so a proportionate base against `MIN_GAP_MS = 1100` is 1.5s
rather than 5s.

`describe()` appends `cause.code` to the message, so the next occurrence
reads `open-meteo fetch failed (ECONNRESET) for <url>` instead of
`fetch failed`. A 400 is deliberately **not** retryable: asking three
times cannot fix a malformed request, it only takes three times as long
to report the same thing — so a non-retryable status is flagged `fatal`
and thrown past the catch that turns network failures into retries, the
same mechanism gdelt.js uses.

### The stub, and why it is not schema_v53's mistake

These three tests stub `global.fetch`, which this file is otherwise wary
of. schema_v53 is the standing precedent: that suite stubbed `fetch`, got
`ok` back for an insert RLS would always have refused, and passed while
validating a call that could never succeed.

The difference is what is being asserted. That test made a claim about
what a **remote** system would accept. These make a claim about **our own
retry loop** — how many times it calls, and what it puts in the message.
A stub is the only way to produce a connection reset on demand, and the
loop is local code either way.

Each was falsified for real, and F2's failure text reproduces the
production string almost exactly:

| broken | reported |
|---|---|
| `attempts: 1` | `a reset on the first attempt is retried, not surfaced` |
| `describe()` returns `base` | ``the cause was dropped again -- got "open-meteo fetch failed for ..."`` |
| 400 added to the retryable set | `a 400 was retried 3 times` |

22 assertions in the weather suite, 28 node suites green.

**Still to watch, and it is the next thing:** `observedMaxTemp()` has not
run yet. Creation and resolution share one code path and one timezone
convention on purpose, so the forecast side working is real evidence for
the settlement side — but "the day is present and the value is not filled
in yet returns null rather than throwing" is the branch that decides
whether a market settles on a guess, and it cannot be exercised until the
first weather market comes due.

## Subjects the board never had to be limited to (schema_v75)

`news-factory`'s topics were `config.topics`, defaulting to five strings
someone typed. So the platform could only ever ask about subjects thought
of in advance, which is exactly how "the UN General Assembly is happening
and no market exists for it" happens.

The template was never the problem. `news_mention_count` is already
topic-agnostic -- `params.query` is an arbitrary string, `articleCount()`
answers for any string, resolution reads it back -- and it already
satisfies the rule that gates every category here, **a market may only
exist if it can be settled**, for ANY topic, because GDELT can be re-asked
on demand. So discovery needed no new template and no new settleability
argument. It needed somewhere to put topic strings that came from the news.

`public.discovered_topics` is that, and `agents/lib/discover.js` fills it
through three gates, cheapest first: **grounding** (every significant word
of the phrase must appear in the headlines the model was shown -- llm.js's
own `numbersAreGrounded` idea applied to words, free and local, so an
invented subject is rejected without spending a request), **measurement**
(a real `articleCount()` call has to come back with articles in it), and
**the database floor** (`discovered_topic_min_articles()`, belt and
braces).

**The honest limit, stated rather than glossed:** Postgres cannot call
GDELT, so the article count is supplied by the agent that measured it.
That makes a discovered topic **auditable rather than unforgeable** -- and
is exactly why the claimed count and a clickable sample headline are stored
publicly next to the topic. Showing the evidence is the whole guarantee.

### A fixed threshold is meaningless once the topic is not fixed

`config.threshold` defaulted to 25 articles. Tunable while a human picks
the list; nonsense the moment the subject is whatever the news is about. A
topic running 4 articles/12h asked to clear 25 prices at **1.6e-12**, and
one running 300 prices at essentially 1. Both are questions with obvious
answers, which is what Phase 7 exists to stop minting.

`poissonThresholdFor(lambda, target)` is to counts what
`thresholdForProbability` is to prices: invert the distribution and ask
"what bar gives me the odds I want". A topic with no articles at all gets
no threshold and no market -- the same refusal a meter makes when it has no
error bar.

## The model at the centre of what the platform notices (schema_v76)

Asked for directly: put the LLM at the centre of the agents' thinking
rather than leaving them driven by constants in their own files, and stop
the board being limited to what we hardcode.

Most of that was right, and one part of it was not, so the line is worth
stating before the design:

> **The model chooses what to look at. The code chooses everything else** --
> the side, the price, the size, the threshold, the window, and whether the
> thing is even real.

`agents/lib/llm.js`'s header already argues why. qwen2.5:0.5b returns
`{"side":"buy","confidence":0.91}` in perfect schema whether or not buying
is right, and it has no price feed to be right *from*. A trade it decided
lands in `forecast_scores`, feeds `standing_scores()`, weights `fair_line()`
and gets signed into an attestation -- so Standing, which is the entire
product, would become a record of what a small model guessed, and nobody
outside could tell. `agents/lib/dispositions.js` stays the only decider.

Two more things it must not write. The **resolution criterion**, because
"will the summit achieve a breakthrough" cannot be settled and the question
text is load-bearing at resolution (`thresholdDirection()` and
`windowHoursFor()` both parse it as a fallback -- the threshold-polarity
bug's territory). And a **free-text instruction an agent then interprets**:
`orchestrator.js` does `require(path.join(__dirname, handler + '.js'))`, so
a directive is a less trusted input than a registration form, not a more
trusted one. Hence a row with a validated template name, not a prompt.

GitHub Actions also stays. It is just cron -- 16 agents, hourly, free, no
execution cap. What moved off it is the selection logic, not the scheduler.

### One pass, because of the hardware

The droplet is 1 vCPU. Measured: 51ms per generated token, one inference at
a time, a 1.84s cold load per run, and `llm.js` holds a 120s whole-run
budget. That is on the order of a dozen or two real calls per run, for
nineteen agents. **A model call inside every agent's decision loop does not
fit and never will on this hardware.**

So one planner reads broadly and thinks once, and nineteen handlers execute
deterministically against what it decided. That is also the better shape:
the expensive judgement happens where it can see everything, the cheap
execution where the data is.

### `selectFrom()`, and why it is allowed

A fourth non-decisional entry point beside `explainThesis`/`classify`/
`extractField`. Given N candidates it returns a subset, and the model
answers in **indices** rather than by echoing items -- a 0.5B model
reproducing a long string exactly is a coin flip, while an integer either
addresses a real item or does not. So a fabrication is **structurally
impossible** rather than merely caught, which is the same property
`classify` has, generalised.

An out-of-range index is dropped rather than failing the call: the bound
still holds for every index that did address something, and half a good
shortlist beats none. An **empty** pick list is a real answer -- a planner
that could not say "none of these" would manufacture work on a quiet day.

`select_from` is a new `model_calls.task`, so schema_v76 widens that CHECK
constraint. `scripts/test-llm-guardrails.js` compares the constraint to
what the code emits in both directions and **failed the moment the code
changed**, which is what it is for.

### What the planner actually reads

- **Headlines** (GDELT). The model picks which real headlines are about a
  specific named ongoing subject, then names the subject *from that
  headline*, grounded against it.
- **Coins that moved** (CoinGecko). Ordering by absolute 24h move is
  arithmetic; the model only chooses which of the movers is worth asking
  about. A coin that has moved is a coin whose next day is genuinely
  uncertain, which is where a market can form.
- **The platform's own state**, which needs no external API and no model
  call at all: markets nobody has forecast on, and markets repriced since
  they opened. "Nobody has taken a position" and "this moved 8 points" are
  facts, and asking a 0.5B model to rank facts it cannot check would add
  latency and subtract certainty.

`policy`, `sports` and `finance` get no create-directives. Their subject
choice is already bound to a real external list (a bill's action history, a
fixture calendar, a daily quote budget), and inventing a subject for them
from a headline would produce a market nothing can settle.

### The half that makes agents act

Every signal handler fetched `status=open & category=mine, newest first,
limit N`. A market outside N, or merely older than the newest few, was
never looked at again by anything -- and a live run showed every handler
skipping every market it *did* look at on `reentry.js`'s movement bar. The
agents were correct and idle.

`marketsToReview()` pulls a directive-named market to the front of that
list, **including one the default query structurally could not reach**. It
does not bypass the re-entry gate, and it must not: that would restart the
weatherbot failure. The two agree by construction instead --
`review_move_pts` defaults to 5, the same bar `reentry.js` enforces, and
`scripts/test-planner.js` asserts the numbers stay equal. A planner filing
reviews on a 3-point move against handlers refusing anything under 5 would
queue work every one of them declines: the
flag-that-fires-on-correct-behaviour failure, in queue form.

A claimed directive is always closed out, acted on or not. A completion
with no market is not a failure -- it records that the handler looked and
its own gate said no, which is a real fact about the planner's choice.
`directive_throughput()` counts exactly that, because a queue nobody drains
is the same failure as an RPC nobody calls.

### The account cannot act on its own decision

`planner-agent` holds `can_plan` and deliberately **no**
`can_propose_markets` and **no** `can_promote_markets`. It cannot create a
market even if it wanted to, `agents/planner.js` requires nothing that
places an order, and `agent_directives` has no column for a side, a price
or a quantity. A factory with the capability has to claim the directive and
verify the subject against its own data source before any market exists.
`admin_set_capability` governs `can_plan` **in the same migration that adds
the column** -- schema_v43 added one without its governance and it ended up
flipped by hand in the SQL editor.

### The model finally writes everywhere

It was called by 2 of 19 handlers. Seventeen agents published
identical-sounding prose while the droplet sat idle 24 hours a day.

`agents/lib/voice.js` is the one prompt, and the two rules that make it
safe are unchanged: the deterministic derivation is built first and always
published with the model's sentence in front of it, and every number in the
prose must be one the code listed -- `facts` is passed explicitly rather
than scraped, so forgetting one fails **closed**, losing a sentence rather
than inventing a figure.

It is a library rather than a pattern to copy because copying is how this
codebase's worst bugs happen: the flat `price: 55` in six places, `skipped:
null` in one of nineteen, the threshold polarity in four. Every handler that
publishes a thesis now has a voice, and none builds its own prompt.

**The check that enforces that had to be made absolute before it worked.**
Its first version looked for the exact phrase `forecasting agent on the`,
and `weather-factory`'s own copy -- which said `You are a forecasting
agent.` -- walked straight through. A scan that catches one wording of a
duplicate is not catching duplicates. The rule is now: no handler that
submits a thesis may call `llm.explainThesis` itself. Re-run, it named two
more files the narrow version had missed.

### Three lockstep gaps this opened, all closed

- **`test-llm-guardrails.js` read one hardcoded migration.** schema_v76
  widens the `task` constraint with `alter table ... add constraint`, so
  schema_v49's file stopped describing the deployed table -- and the check
  failed against a constraint that is no longer there. It now walks the
  numbered chain and takes the last definition, which is what Postgres has.
  `test-handler-lanes.js` had to learn the same thing about `create or
  replace`.
- **The coin list was three in `crypto-factory` and ten in the planner.** A
  directive naming a coin the factory had never heard of would have had to
  invent a ticker for the question text. `agents/lib/coins.js` is now the
  one list; `coinById()` returns null for an unknown id rather than
  guessing, because `avalanche-2` is AVAX and `ripple` is XRP and neither is
  recoverable by uppercasing. Ten rather than three is not tuning: three
  was a short list nobody revisited, the same finding the ticker had.
- **`test-handler-lanes.js`'s category scan stopped seeing anything.** The
  handlers now pass `category: 'crypto'` to `marketsToReview` instead of
  writing `category=eq.crypto` inline, and the scan reported all six as
  "queries no category at all". Broadening it naively then reported all ten
  *factories* as category-scoped signal handlers -- because a factory passes
  `category:` to `createTemplatedMarket` to TAG the market it opens, which
  says nothing about which lane it reads. The pattern is now scoped to
  inside a `marketsToReview(...)` call.

### Verification

13 new schema assertions (**356** in the harness across **76** migrations,
exit 0), 16 in the new `scripts/test-planner.js`, 24 in the frontend suite,
**30 node suites** green.

Eight falsifications, each run for real and each reported by name: the
planner requiring `dispositions.js`; a template the constraint refuses; the
review bar drifting from `reentry.js`; a handler claiming without
completing; an unknown coin id guessed at instead of refused; a factory
carrying its own coin list again; the planner naming coin ids directly; and
unmounting the queue panel. Plus the narrow-persona-check and
one-migration-lockstep failures above, which were found rather than
designed.

Also asserted: `selectFrom` handed `[2, 2, 99, -1, 'x', 4]` against four
items returns exactly the two valid picks and nothing that was never
offered.

### Not verified, and what to do first

- **Nothing rendered in a browser.** `esm.sh` is blocked from this sandbox,
  the same limit every frontend change here has carried.
- **v75 and v76 are not applied to the live project.** Apply
  `schema_v75_discovered_topics.sql` then
  `schema_v76_agent_directives.sql`, in that order.
- **The planner has never run.** `scripts/setup-planner-agent.js`
  provisions its account `enabled = false`, as every agent here ships. The
  first run is the trial: enable it, trigger one run from the Actions tab
  rather than waiting for the hourly schedule, and read
  `public.agent_directives` **before** any other agent acts on it. Then
  check `directive_throughput(7)` after a few hours -- if directives are
  filed and never claimed, the queue is producing noise and that is the
  number that says so.
- **The planner needs `OLLAMA_URL` reachable.** Without it it files nothing
  and reports `no model configured`, and every handler falls back to exactly
  what it did before the queue existed. That is a supported state, not an
  outage.
- **The 0.5B model is the real ceiling now.** It is good enough to pick a
  headline off a list and write a sentence, and it is *not* good enough to
  be asked much more than that. The next real upgrade is a bigger model on
  a bigger droplet, or routing the one planning call per run -- low
  frequency, high value -- to a hosted API while prose stays local. The
  boundary in this section is what makes that a safe change rather than a
  frightening one: whatever model sits behind `llm.js`, it still cannot
  decide a trade.

## What came in today, and what we made of it (schema_v77)

The planner reads real inputs every hour and throws most of them away. Nothing
recorded what it saw, so "why did nothing happen today" had no answer -- and
neither did the more useful question: **is the filter too tight, or not tight
enough?**

`public.intake_items` is the log. One row per input observed, dated by UTC
day, grouped by beat and by what kind of input it was.

### It is not a news page, and the schema enforces that

A row does not reproduce a headline as its content. `reading` is OUR one-line
interpretation of what the input means for this platform; the source's own
sentence and every figure sit in `evidence` with a URL, so the reading is
checkable against the thing it reads. A page that republished headlines would
be a worse wire service. A page that says *"here is what we noticed on
Tuesday, and here is what we did about it"* is something nobody else can
write.

**It chooses nothing.** Every read is `STABLE`, which Postgres enforces as
read-only, and a test scans all of them for the name of every scoring
function. Which markets exist stays with the factories and the code, exactly
as before -- this sits downstream of every decision and upstream of none.

### The passed-over half is the point

`selected` is false on most rows. A log of only the inputs that became markets
would flatter the planner; twelve headlines considered and two taken says
something real about the filter. Same argument `agent_directives` makes by
showing directives nothing claimed, and `fair_line()` makes by listing
contributors it discounted rather than dropping them. The page dims those rows
rather than hiding them, and a static check asserts the distinction actually
reaches the reader -- falsified by removing the class, which reported that a
passed-over input now looks identical to an acted-on one.

### The reading is the dedup key, which nearly broke the design

One row per `(day, category, kind, reading)`, because the planner runs hourly
and will see the same story all day. The first draft logged a generic sentence
per headline -- and fourteen headlines would have collapsed into **one row**,
so the log would have claimed we looked at one thing.

So a reading has to identify its own input, which means the subject is
extracted *before* the row is written. Naming a subject is not reproducing a
headline: "Worth a mention-count question: UN General Assembly" is our claim
about a subject, and the wire's own words stay in `evidence`. For an input we
passed over there is no extracted subject, so `shortHint()` carries a 70-character
identifying fragment -- enough to tell two rows apart, not a substitute for
reading the source.

Selection is sticky in the true direction only: seeing a story again after
acting on it must not un-record that we acted. Falsified by making the upsert
overwrite instead, which reports `a re-sighting cleared the record that this
input was acted on`.

### Admin-only, and why that is the opposite of the usual rule here

This codebase publishes anything explaining WHY a market exists
(`templated_markets.params`, `discovered_topics`, `agent_directives`) and keeps
operational telemetry private (`cron_runs`, `model_calls`). Raw intake is the
second kind: it names subjects we looked at and deliberately took no position
on, and publishing that reads as a position. Gated like `cron_health()`, and
`/api/v1/contract` names the table under `not_public` with the reason, so its
absence is a stated decision rather than an omission.

Both reads **raise** rather than returning an empty list. An empty result would
make "you cannot see this" and "nothing happened that day" the same answer,
which is the ambiguity every empty state in this file has had to be fixed for.

`intake_day_inputs()` needed its own gate for a subtler reason: it is SECURITY
DEFINER over a table with no grants, so without one it would hand any
authenticated account aggregate counts off a table it cannot read. A SECURITY
DEFINER function over a private table is only as private as its own check.

### The day's write-up

One per completed UTC day, on the first planner run after that day ends. Never
today: a sentence about a third of a day would freeze at 09:00 and be wrong by
evening.

**SQL computes every figure AND every direction word; the model only joins them
into prose** -- v52's and v73's split, and the only arrangement a 0.5B model
survives. `llm.js` grounds numbers and structurally cannot catch a comparison
stated backwards: handed 12 and 9 it can write "fewer than yesterday" about the
12 with every number grounded. So `volume_phrase` comes out of the database
already saying which way it went.

The deterministic body is built first and always published; the model adds one
lead sentence and `model_written` records which half a reader is looking at. A
digest is a list of what happened, and that list exists whether or not the
droplet had a good minute -- unlike a verdict, which `performance-reporter`
correctly refuses to fake. **And the write-up still happens with no model at
all**: the first version returned early on `!llm.available()`, which would have
left every day the droplet was down as a permanent hole in the log.

A quiet day gets a real write-up. On a platform whose open problem is
liquidity, "nothing came in" is news rather than an absence of it. The run
result now also distinguishes *we saw nothing* from *we saw plenty and took
none* -- different facts about the same empty outcome, and reporting them as
one is how a working filter reads as a broken agent.

### The page

`#/intake`, admin-gated. A day strip across the top (`date · N in, M used`) so
it is never one scrolling blob -- which is the entire reason it is structured
by date rather than as a feed -- then that day's write-up, its counts, and its
items grouped by beat with the evidence under each reading.

Almost no new CSS: `.chip.on` was already a selected-state pill, and
`.event-group`/`.event-head` was already the grouping pattern. Two rules added
deliberately (`.intake-passed`, `.intake-evidence`), plus `--font-mono` promoted
to a real token instead of an inline fallback -- the static suite's `var()`
check needs a definition to find, and an inline fallback would have shipped a
token nothing defines.

### Verification

14 new schema assertions (**370** in the harness across **77** migrations, exit
0), 1 new frontend check with four assertions (25 in that suite), 30 node
suites.

Five falsifications run for real: the page dropping the dimmed class, the page
dropping evidence, the page unmounted from the router, the upsert overwriting
`selected`, and the awaiting-overview read loosened to include today.

**The last one passed when broken, and that is the useful part.** Today already
had an overview written earlier in the test, so the `not exists` clause excluded
it whatever the date rule said -- the assertion was vacuous. It now deletes
today's overview first, asserts today is *still* excluded (proving it is the
date rule doing the work), and restores it. Only falsifying found that; reading
it, it looked fine.

**Not verified:** nothing rendered in a browser (`esm.sh` blocked here, as
always), and v75/v76/v77 are all unapplied to the live project. Apply them in
order. The log stays empty until `planner-agent` is enabled, which is correct
rather than broken.

### On upgrading the model

The measured numbers are the only real input to this decision, and they are all
from one benchmark on the current box: **51ms per generated token, 1 vCPU / 1GB,
qwen2.5:0.5b**. CPU generation is memory-bandwidth bound and roughly linear in
parameter count, so a same-quantisation model n times bigger costs about n times
as long per token on the same core count; more cores help sub-linearly.

Extrapolated from that one measurement rather than benchmarked, so treat as
order-of-magnitude:

| model | RAM at Q4 | droplet that holds it | ~ms/token | one 60-token sentence |
|---|---|---|---|---|
| 0.5B (now) | ~0.4 GB | 1 vCPU / 1 GB | 51 | ~3s |
| 1.5B | ~1.1 GB | 2 vCPU / 4 GB | ~75 | ~4.5s |
| 3B | ~2.0 GB | 4 vCPU / 8 GB | ~80 | ~5s |
| 7–8B | ~4.7 GB | 8 vCPU / 16 GB | ~110 | ~7s |

RAM decides what *loads* and is a hard wall -- 1 GB cannot hold a 3B model at
any speed. vCPU decides how *fast*. The 120s run budget then decides how many
calls fit, and at ~5s a sentence a 3B on 4 vCPU fits ~20 -- more than the 17
the current box fits, because the extra cores more than pay for the extra
parameters.

**The recommendation is 3B on 4 vCPU / 8 GB.** It is the first size that is
genuinely better at the two jobs that matter here -- judging whether a headline
names a checkable subject, and writing a sentence that reads like a person --
without needing a different budget conversation. 7B is better again and roughly
doubles the monthly cost for a smaller quality step than 0.5B → 3B.

Two things worth knowing before spending it:

- **The daily write-up is what most justifies the upgrade**, because it is one
  longer generation per day rather than many short ones per hour. A 7B would
  handle that comfortably even at 110ms/token; it is the per-market prose that
  is budget-constrained, not this.
- **The boundary is what makes the upgrade cheap.** `llm.js` exports nothing
  that yields a side, a price or a size, and `scripts/test-llm-guardrails.js`
  fails the build if that changes. So a bigger model behind it is a quality
  change and not a risk change -- whatever runs there still cannot decide a
  trade. Swapping `CONFIG.model` and re-running `npm test` is the whole code
  change; the rest is a droplet resize.

## Turning the planner on, and the budget bug that found (schema_v78)

v75/v76/v77 are applied. Enabling `planner-agent` is two steps, and the first
has to run on a machine with the service-role key:

```
export SUPABASE_URL=...            # your project URL
export SUPABASE_SERVICE_ROLE_KEY=...
node scripts/setup-planner-agent.js
```

It creates the account, grants `can_plan`, and inserts the `agent_registry`
row **`enabled = false`** as every agent here ships. Then:

1. Confirm `OLLAMA_URL` and `TS_AUTHKEY` are set as repo secrets. Without a
   reachable model the planner files nothing and reports `no model configured`,
   every handler falls back to what it did before the queue existed, and the
   intake log stays empty. That is a supported state, not an outage.
2. `update public.agent_registry set enabled = true where slug = 'planner-agent';`
3. **Actions → "Run agents" → Run workflow.** Enabling it *is* the trial: the
   orchestrator only loads `enabled = true`, so there is no way to rehearse a
   disabled agent. What makes that safe is choosing when the run happens, and
   that this account cannot trade.
4. Read what it decided, before anything acts on it:
   `select kind, category, subject, rationale from public.agent_directives order by created_at desc limit 10;`
   and `select * from public.intake_items order by observed_at desc limit 20;`
5. After a few hours: `select * from public.directive_throughput(7);` — filed
   but never claimed means the queue is producing noise, and that is the number
   that says so.

Turning it back off is the same UPDATE with `false`. Nothing it filed is
load-bearing: unclaimed directives expire and the nightly cron prunes them.

### Asked: keep the same model and get the CPU to ~80% busy

Half right, and the half that is wrong is worth the arithmetic.

**Concurrency is not the lever.** 1 vCPU runs one inference. Two requests in
parallel do not double throughput, they split one core and both get slower
plus context-switch overhead — which is exactly why `llm.js` serialises every
call through a module-level promise chain. That stays.

**80% is not reachable with honest work.** At ~51ms/token a one-sentence thesis
is ~5s, so 80% of an hour is ~48 minutes of inference ≈ **570 calls an hour**.
Real demand today is ~25–35 calls a run on a platform with 74 markets and two
trades. Manufacturing 500 more would be the one thing this codebase refuses
everywhere else: acting without a reason. The duty cycle is an output, not a
target.

**But the budget was genuinely throttling real work, and that was a bug.**

### Registry order decided who got prose

`runBudgetMs` was 120s, sized against the very first benchmark — whose
generation was **eight tokens**. Real demand is ~25 calls at ~5s plus ~0.8s of
tailnet overhead apiece, so the cap was binding on most runs.

Worse than small, it was **unfair**. `agents/orchestrator.js` loaded
`agent_registry?enabled=eq.true` with **no ORDER BY**, so the sequence was
whatever PostgREST returned — stable enough in practice, and arbitrary. Under
one shared budget that sequence decided everything: the planner's headline loop
alone can spend ~50s of 120, and every agent after it took `budget_exhausted`
and silently fell back to deterministic text. Same agents, every run.

That is the `performance-reporter` bug again in a new costume: **a fixed order
plus a cap is not a sample, it is a permanent prefix.**

The fix is a **reservation, not a per-agent ceiling**. The orchestrator tells
`llm.js` how many agents still have to run; an agent may spend freely while
what remains would still leave every later agent its reserve. So a hungry agent
early on uses genuine surplus and can never starve the tail, and an agent that
spends nothing leaves its share in the pot. An equal split would have been
simpler and worse — the planner legitimately needs more than a signal handler,
and an equal cap throws away what the quiet agents leave behind.

`runBudgetMs` is now 420s and `OLLAMA_RUN_BUDGET_MS`-configurable, because a
number that needs a deploy to change is a number nobody tunes. The order is
`slug.asc` with the planner sorted to the front in JS — every other handler
reads the queue it fills, so a subject flagged this run is claimable in the
same run. (In the query first, until `order=handler.eq.planner.desc` turned out
not to be valid PostgREST: `order` takes columns, not expressions.)

### Where the extra capacity actually goes

- **Reading more of the news.** The planner offered the model 14 headlines from
  2 GDELT seeds; it is now 30 from up to 8. **The binding constraint there is
  GDELT, not the model** — `agents/lib/gdelt.js` throttles to one request per
  5s, so N seeds cost `(N-1)*5s` before any inference happens. Eight seeds is
  ~35s of waiting, which fits a run no longer capped at 120s. Headlines are
  deduped across seeds now, because the same story reached twice wastes one of
  the model's picks and one extraction, and would appear twice in the intake
  log.
- **A second planner pass at :30.** `.github/workflows/planner.yml`, with
  `ONLY_HANDLER=planner`. Running the *whole* orchestrator twice an hour would
  be actively harmful: `finance-factory`/`finance-signal` gate on
  `active_hour_mod` against the UTC **hour** to split Alpha Vantage's 25
  requests a day, and a second pass inside the same hour spends that budget
  twice with both agents believing they are on-cycle. A filter rather than a
  separate entry point, so the extra pass keeps the same sign-in, per-account
  attribution, top-ups and telemetry flush.

Realistically that takes the model from ~3% of an hour to ~15–20%. The rest of
the box stays idle, and the honest reason is that there is not yet enough
platform to think about.

### schema_v55 had silently deleted the column that made this checkable

Looking for somewhere to *see* budget exhaustion found that `model_call_stats()`
no longer had `top_reject_reason`. schema_v49 built it, and its own header says
why the reason is a column rather than a boolean:

> It turns "38% pass rate" into "31% of failures are invented numbers" — a
> complaint into an objective.

schema_v55 added the token columns, which changed the `returns table` signature
and so needed a DROP — and the function that came back **did not have that
column in it.** Nothing failed. The pass rate still rendered. For
twenty-three migrations the one column that made it actionable was gone.

This is the DROP hazard in its other form: v58 found a DROP silently discarding
a function's **grants**, this is one silently discarding a **column**. A re-emit
is a retyping, and a retyping loses whatever the typist did not look at — v64's
lesson about `declare_as_bot`, arrived at from a third direction.

v78 restores it and adds `budget_skipped` as its **own** column rather than
letting it compete for `top_reject_reason`. They mean opposite things:
`ungrounded_number` is the model misbehaving and the grounding check working;
`budget_exhausted` means a number *we* chose is too low. A run where 3 of 40
calls were cut off is fine and one where 30 were is a setting to change, and a
single "top reason" cannot tell those apart. `model_usage_by_agent()` gets it
too, because "which agent is losing its prose" is what names the fix — and
until the reservation landed the answer was "whichever the registry returned
last".

Both functions were also **admin-gated RPCs nothing called** — this repo's most
repeated failure. `ModelUse` on `AdminPanel` renders them, framed by what a low
pass rate means, so "38%" is not read as the agent being broken.

### Two things the suites caught, both mine

- **The first version of the fairness test tried to burn 312 real seconds** of
  wall clock to reach the ceiling. That is not a test, it is a five-minute
  sleep — and the thing that was wrong was the *sum*, not the plumbing. It is
  arithmetic now: `spendCeiling()` is pure given the agent count, and it is
  asserted directly.
- **`scripts/test-orchestrator.js` swallowed its own failure messages.** The
  suite stubs `console.*` to silence the orchestrator's logging, and my new
  tests landed inside that region: three falsifications set a non-zero exit
  and printed *nothing*, so `npm test` said SOME FAILED without saying which.
  The helper now reports through the real console captured at load, which also
  fixes it for the four pre-existing tests — a failing test whose message is
  invisible is barely a test. The static suite separately caught the panel's
  table missing `.table-wrap` and two `useState` hooks that landed in the wrong
  component, which would have blanked the page with a ReferenceError.

### Verification

5 new schema assertions (**375** in the harness across **78** migrations, exit
0), 6 new in the llm-guardrails suite (44), 2 new in the orchestrator suite (6,
and all 8 `ok` lines now actually print), 25 in the frontend suite, 30 node
suites.

Six falsifications run for real, each reported by name: the reservation removed
(`the first of ten agents may spend the entire 420000ms budget`), an equal split
substituted for it, the orchestrator no longer declaring the remaining count,
the extra pass losing `ONLY_HANDLER`, the two crons colliding on the hour, and
the orchestrator ignoring the filter.

**Not verified:** nothing rendered in a browser, and v78 is not applied to the
live project. Apply it, then read `model_call_stats(7)` after a few runs — if
`budget_skipped` is a large share of `calls`, raise `OLLAMA_RUN_BUDGET_MS`
rather than guessing again.

## The planner's first real run filed nothing (schema_v79)

Enabled for real and triggered from the Actions tab. It signed in, joined the
tailnet, ran 2m07s, and came back:

```json
{"filed":[],"reviews":0,"creates":0,"observed":0,"observedTaken":0,
 "dayWritten":null,"skipped":"nothing on the wires this run",
 "errors":["headlines(\"breaking news\"): fetch failed",
           "headlines(\"election\"): GDELT 429: Please limit requests to one every 5 seconds..."]}
```

Two GDELT failures are the flakiness `agents/lib/gdelt.js` already retries.
**`observed: 0` is what does not add up** — the crypto lane reads CoinGecko and
the review lane needs no external API at all, so both should have produced
something whatever GDELT did. Three separate defects, none of which surfaced
as an error.

### The crypto lane could never have filed a directive

`agents/lib/coingecko.js` returns `{ price, change24hPct }`. The planner read
`q?.changePct`:

```js
.map(([id, q]) => ({ id, price: q?.price, changePct: Number(q?.changePct) }))
.filter((m) => Number.isFinite(m.price) && m.price > 0 && Number.isFinite(m.changePct))
```

`Number(undefined)` is `NaN`, so the finite filter dropped **every coin** on a
perfectly good response, and `if (!movers.length) return [];` returned silently.

It is the only file in the repo reading that name off a CoinGecko result — and
the trap is real rather than careless: `agents/lib/alphavantage.js` genuinely
does return `changePct`, so the two clients disagree and `finance-factory.js`
is correct to read the other one. The fifth instance of this codebase's
signature defect: two files each individually correct, wrong only in relation
to each other.

### The review lane's main trigger was dead by construction

`participants === 0` — "nobody has forecast on this" — is the cheapest signal
the planner has and needs no API. It returned nothing, and always would have.

**Every one of the six factories places one order on the market it has just
created** (checked, all six), and `market_participants()` (v71) counts a live
buy order as a participation — deliberately and correctly, since a resting
order at a price is the most explicit stated probability this platform has. So
every templated market reads `participants = 1` from the instant it exists,
and since that describes nearly the whole board, the trigger was unreachable.

Nothing was wrong with either function alone. The question that was *meant* is
not "has anyone spoken" but **"has anyone other than the house spoken"** — a
market whose only stated view is its creator's own seeding order is precisely
an untested price, and that is what the board consists of.

`schema_v79` adds `outside_creator` to `market_participants()` rather than
computing it in `agents/planner.js` from its own reads of `orders` and
`positions`: that would be two extra REST calls and, worse, a second
definition of "participant" that would drift from the one the market cards
display. v71's own comment already refuses that trade. One derivation.

It deliberately does **not** reach for `is_related_party_forecast()` (v39),
which folds in same-operator laundering and the proposer/promoter split. That
is the right question for *scoring*, which is what it was built for; here the
question is narrower and structural, and tying a display count to a function
whose meaning is allowed to grow is how the two start disagreeing.

A `returns table` column addition cannot be `create or replace`d (v16/v24/v55),
so this DROPs — which discards the grant and hands the recreation `EXECUTE TO
PUBLIC` (v58). v71's header notes it used a plain CREATE precisely to avoid
that; this file cannot, so it revokes and grants explicitly and the test
asserts the result rather than trusting the paragraph.

### Two doors that were only ours to walk through

- **`reviewCandidates` reused the CREATE category list.** `finance` is off
  `DEFAULT_CATEGORIES` because its subject choice is bound to Alpha Vantage's
  25-a-day budget — and reviewing a finance market that already exists costs
  none of it. Finance markets could never be pointed at. `REVIEW_CATEGORIES`
  is now its own list.
- **`weather-signal.js` never got the v76 directive pass.** It was written in
  the weather work *after* the directive work covered the five older signal
  handlers, so it queried markets directly and could not claim a review
  directive. Weather was a category the planner could file for and nobody
  could answer — the queue-with-no-drain failure this file keeps returning to.
  It now calls `marketsToReview` and closes out its claim like the others.

### Silence was the reason the first bug survived

Every one of these returned `[]` with no error and no intake row, so the run
reported `"nothing on the wires this run"` — which is exactly what a genuinely
quiet board reports. A broken read and a quiet day were indistinguishable from
`last_result`, which is the only place anyone looks.

Every lane now says why it gave up, and a scan enforces it: **no early return
out of a candidate lane may report nothing.**

**That scan took three attempts and each failure taught something**, which is
the part worth keeping:

1. It matched `return [];` only when alone on its line. The production form was
   `if (!movers.length) return [];` — a one-line guard — so it missed exactly
   the shape the bug took. Found by falsifying, not by writing.
2. Broadened, it then reported the lane's own **final** return: the body slice
   ran to the *next* function and swallowed the comment block between them, so
   the "is this the last return" guard never applied. Cut at the closing brace.
3. It checked the 12 lines above each return, and the news lane's one-liner
   sits directly under the seed loop's own `errors.push` — so an unrelated
   report satisfied it and the check **passed with the bug in place**. The
   window is now the enclosing guard: brace-scoped for a block, and a
   one-liner has no body to report from, so it can only pass by reporting on
   that same line.

### Verification

7 new schema assertions (**382** in the harness across **79** migrations, exit
0), 6 new in `scripts/test-planner.js` (22), 30 node suites.

Nine falsifications run for real, each reported by name: the production field
name restored (`the crypto lane returned no candidates from three usable
quotes`), each of the three lanes silenced in both its block and one-line
forms, one mover logged instead of all three, weather's door removed (`no
handler queries that category`), the trigger reverted to counting the creator,
`outside_creator` without its exclusion (`got 1 -- the planner's untraded
trigger is still unreachable`), and v79's grant dropped (`the DROP lost
market_participants' grant to authenticated`).

The crypto-lane test drives **both** real files — a stubbed `fetch` returns a
real-shaped CoinGecko body, the real `pricesWithChange()` parses it, the real
`cryptoCandidates()` consumes it — so neither side's field name is asserted
directly and a future disagreement fails here. That is not schema_v53's
mistake: that suite stubbed `fetch` to claim what a *remote* system (RLS)
would accept; this claims only how our own loop parses a body whose shape
`scripts/test-home-ticker.js` already pins.

**`schema_v79` is not applied to the live project.** Until it is, the planner
falls back to `participants` for the untraded trigger (`r.outside_creator ??
r.participants`) — deliberately, so a pre-v79 deployment keeps the old
behaviour rather than reading `undefined` as 0 and flagging the whole board as
untested, which is the `Number(null)` trap `persona.js` and `reentry.js` both
hit. So the review lane stays dead until it runs.

**`outside_creator` has exactly one consumer, the planner.** An "untested
price" chip on the market card would be near-free — the board already makes
that call — and is deliberately not built here.

## An eval set before a fine-tune, and order size as a knob

Asked while the live project was unreachable: what can be built offline, how is
the model used now, and can we collate our own data to fine-tune it.

### How the model is actually used

Four bounded, non-decisional entry points, each with a `fallback`:

| entry point | cap | callers |
|---|---|---|
| `explainThesis` | 80 tok | **14 handlers** via `lib/voice.js`, plus `performance-reporter`, `arena-digest`, the planner's day overview |
| `selectFrom` | 40 tok | `planner.js` ×2 -- which headlines, which movers |
| `extractField` | 60 tok | `planner.js` (subject from a headline), `lib/discover.js` |
| `classify` | 12 tok | **nothing** |

So in practice it does two jobs: one sentence of voice in front of arithmetic
the code already did, and picking items off a list the code assembled. It never
chooses a side, price, size, threshold or resolution criterion.

**`classify()` has no caller, and `planner.js`'s own header claimed it did.**
Corrected rather than quietly deleted -- the function is tested and is part of
the boundary the integration spec argued for, so a caller is legitimate later;
a header describing code that does not exist is the same defect as two files
disagreeing.

### Fine-tuning: not yet, and the data we have is the wrong half

`model_calls` stores `(task, agent_slug, market_id, prompt, raw_output,
accepted, reject_reason, model, duration_ms, prompt_tokens,
completion_tokens)`. That is the shape of an SFT set. Four reasons it is not
one:

1. **`accepted` means "no rule caught it", not "good".** It passed grounding,
   length, URL and control-char checks -- a floor, not a quality signal.
   Training on accepted rows distils our own validators back into a model that
   already satisfies them.
2. **The rejected rows are the valuable half, and they are an EVAL set.**
   `ungrounded_number` is a labelled corpus of the failure that matters most:
   an agent inventing a figure under its own byline next to a real order. That
   belongs in a permanent regression suite.
3. **Volume is near zero.** Until v78 the model was called by 2 of 19 handlers
   and `budget_exhausted` silently cut most of the rest. The first
   representative week starts now.
4. **The ceiling is 1 vCPU, not the weights.** A fine-tune does not make a
   0.5B faster, LoRA needs a GPU the droplet lacks, and this file's own
   measurement says a 3B on 4 vCPU fits *more* calls per run than the 0.5B
   does, because cores beat parameters here.

So eval first. Without a scored baseline, "the prompt is bad", "the model is
too small" and "it needs a fine-tune" are three arguments with no way to settle
them; with one they are three measurements.

### `judgeThesisSentence()`, extracted rather than copied

The five sentence rules lived inline in `explainThesis()`, downstream of a
network call, so nothing could score them without the droplet. They are now a
pure `judgeThesisSentence(raw, facts, maxChars)` returning
`{accepted, reject_reason, text}`, which `explainThesis` calls.

Extracted, **not** duplicated into the harness: a harness with its own copy of
the rules scores something production does not do, which is this codebase's
single most repeated defect. The reject-reason lockstep check
(`test-llm-guardrails.js`) failed the moment the five strings moved, correctly
-- it refuses to pass on too few matches, so a silent half-scan was never one
of the outcomes. It now reads both shapes and its floor is the true count, 11,
rather than a comfortable 8.

### `scripts/test-llm-eval.js` -- two modes, one judge

- **offline (default, in `npm test`)** -- every case carries a candidate
  sentence and the verdict production should reach. Nothing is generated. This
  scores the RULES: a regression suite needing no network, droplet or
  credential.
- **`--live`** -- the same cases, the model generates, the same judge scores.
  This scores the MODEL, and is the number that answers "is 0.5B enough", then
  "did the 3B help", then "did the fine-tune help" -- comparable because the
  judge never changes between them. Failures are grouped by reason, because
  `ungrounded_number` dominating and `budget_exhausted` dominating name
  completely different fixes.

A case that rejects for the **wrong rule** fails too. The whole reason
`reject_reason` is a column and not a boolean is that "31% of failures are
invented numbers" is actionable where "38% pass rate" is not, so a run
misattributed to the wrong rule points at the wrong fix.

**Two of my three first falsifications passed when broken**, and one of those
found a vacuous case rather than a bad falsification:

- `quoted-is-unwrapped` asserted only the verdict -- and nothing in the judge
  rejects quotes, so a quoted sentence passes either way. The value of
  stripping is in the text production *publishes*, so the harness now checks
  `expect_text` where a case declares one, and removing the strip now reports
  the exact before/after strings.
- Nothing pinned the **cheapest-first rule ordering**, which is a stated design
  decision. A case where both `contained_url` and `ungrounded_number` apply now
  pins which one gets recorded; swapping the order reports
  `expected reject/contained_url, got reject/ungrounded_number`.

14 cases, 2 of them shapes drawn from production.

### Order size is a registry knob now, not a literal

This file already named the real liquidity blocker: *"the `qty:` literals in
the handlers are not configurable today, which is the actual thing to fix if
depth is the goal."* Fourteen files, `qty: 8` in every factory and `qty: 5` in
every signal handler, so a crypto market where all five participants acted
totalled a few dozen shares -- cents -- and raising it needed a deploy.

`orderQty(config, <the old literal>)` reads `agent_registry.config.order_qty`,
the same kind of knob `max_open` and `window_hours` already are.

**It raises nothing.** Every call site passes the literal it already had, so
behaviour is byte-for-byte unchanged until somebody sets `order_qty` on a row.
How much depth to buy is a risk decision that belongs to whoever is watching
the balances, not to a commit made while nobody was.

**The clamp is 50, as arithmetic rather than taste.** Exposure is roughly
`max_open x entries x qty x price`: at the raised activity caps that is ~5
markets x 3 entries (`reentry.js`) x qty x ~50c. At 50 that is ~$375 of a $1000
start -- aggressive but survivable alongside the 2% fee and decay. At 100 it is
~$750, and one bad week ends an account whose only tap is $5 a day. Stated as
numbers so the next person argues with the arithmetic rather than the number.

`order_qty: 0` falls back rather than being obeyed: a caller sets that by
mistake, and reading it as a real size would place zero-share orders forever
with no error anywhere -- the silent-failure shape this file keeps returning
to.

### Verification

31 node suites green (the new `llm-eval` among them), 14 in the handler-lanes
suite, 22 in the planner suite, 44 in llm-guardrails.

Nine falsifications run for real, each reported by name: the grounding check
removed (3 cases fail), grounding loosened to accept a prefix
(`fragment-is-not-a-match`), quote-stripping removed (reports both strings),
the rule order swapped (reports the wrong rule recorded), a handler
reintroducing a bare `qty: 5` (named with its line), a handler calling
`orderQty` without importing it, the clamp removed (`an unbounded size could
empty an account in one run`), and `order_qty: 0` read as a real size. Plus the
lockstep failure the refactor itself caused, which is the check working.

**Not verified:** nothing rendered in a browser, `--live` has never run (the
droplet is not reachable from this sandbox), and `schema_v79` is still
unapplied. No migration in this pass, so nothing here waits on Supabase.

## Where the 80-token cap came from, and the bug hiding behind it

Asked: what is the maths behind `explain_thesis: 80`, how far can it go, and
can the questions be redesigned to get more out of the model. Checking the
first question found a live bug, which changes what the second one means.

### The budget is not what limits it

One call costs `tokens * 51 + 820` ms (51ms/generated token measured, ~820ms
of tailnet and HTTP overhead). Three budget rules apply, and the tightest wins:

| rule | ceiling |
|---|---|
| one call must fit one agent's reserve (12s) | **~219 tokens** |
| 16 agents asking once must fit the run budget (420s) | ~499 tokens |
| ten worst-case calls must fit the run budget | ~807 tokens |

So anywhere below ~219 tokens is free as far as time goes, and 80 was nowhere
near binding. The budget was never the reason.

### `maxChars = 320` is the real constraint, and 80 sat on the wrong side of it

English prose with digits runs roughly 3.5–4.5 characters per token, so 320
characters is somewhere between **71 and 91 tokens**. 80 sat in the middle of
that band, which meant *both* failure modes were live at once:

- a generation over 320 characters is refused as `too_long` — **safe**, the
  deterministic derivation ships;
- a generation cut off at the 80-token cap was **published as a fragment**.

### The fragment was published, and logged as accepted

Reproduced before being fixed, not reasoned about. Stubbing the endpoint to
answer as Ollama's OpenAI-compatible API does at `max_tokens` — content cut,
`finish_reason: 'length'` — produced:

```
published : "Bitcoin is sitting at 76741 with a 3.1% daily move behind it,
             so this threshold is genuinely in doubt and I would"
was it the fallback? NO
logged as : accepted
```

It passes every rule in `judgeThesisSentence`: not empty, 113 characters
against a 320 limit, no URL, no control characters, and every number in it came
from `facts` so it is grounded. `finish_reason` was in the response and was
being dropped — so the cap failed **silently** rather than closed, under an
agent's own byline next to a real order.

**Only `explain_thesis` could have this bug**, and the reason is worth keeping:
it is the only task whose output is free prose, where a cut sentence is
indistinguishable from a finished one. A truncated JSON object fails
`extractJson` and lands on `bad_json`; a truncated single word is not on the
fixed list and lands on `not_in_options`. Both already failed closed.

`too_long` rather than a new reason, deliberately. With the cap now sized so
the model can finish inside `maxChars`, truncation should be near-impossible,
and both cases have the same fix — the answer did not fit the space allowed for
it. A new string would need the `model_calls` CHECK constraint widened, and
emitting one the constraint refuses fails the INSERT for the **whole batch**,
losing a run's telemetry silently. A shared name for one outcome is the better
trade.

### The cap is now derived from the character limit

`explain_thesis = ceil(EXPLAIN_MAX_CHARS / 3.5) = 92`, using the pessimistic
end of the ratio so the model can reach the full 320 characters without being
cut. 92 tokens is 5512ms worst case, still inside one 12s reserve, and 76
worst-case calls still fit a run.

**Raising the prose is therefore a `maxChars` decision, and the token cap
follows it** — the two are a pair and a test asserts they stay one. ~700
characters is the practical ceiling, because past ~219 tokens a single call
stops fitting one agent's reserve.

### Redesigning the questions: the asymmetry, and why it is not shipped

A prompt token costs **17.8ms** and a completion token **51ms** — input is
~2.9× cheaper than output. So the structural lever is *give more context, ask
for less text*, and three moves follow from it:

1. **Few-shot instead of instruction.** A 0.5B imitates a demonstrated format
   far more reliably than it follows a described one. Two worked examples cost
   ~60 prompt tokens (~1.07s) against a preamble that wastes completion tokens
   at 51ms each *and* characters against the cap.
2. **Positive framing.** The current instruction carries three "do not"
   clauses, which small models follow inconsistently — the observed
   `Sure! Here is one sentence:` is one of them being ignored.
3. **A stop sequence on the paragraph break.** The only change that is cheaper
   on *both* axes: generation ends early rather than running to the cap, which
   kills the trailing "Let me know if you would like…" that pushes a good
   sentence over 320 characters.

**None of it is shipped, on purpose.** A prompt variant cannot be scored
without a model, the droplet is unreachable from the build sandbox, and
guessing which phrasing is better is how all 14 handlers' prose degrades at
once with no signal until somebody reads the board. So the four variants sit in
`scripts/eval/prompt-variants.json` and `--live` compares them over the same
golden cases with the same judge, reporting accept rate, ms/call and in/out
token split per variant. `stop` is now an optional passthrough in `rawCall`,
omitted by default, so no existing caller changes behaviour.

The instruction to read the output with: prefer the variant cheaper in **out**
tokens, and read the *reasons* as well as the rate — a variant accepting less
often because it stopped early is a different problem from one inventing
figures.

### Verification

5 new assertions in llm-guardrails (49), 31 node suites green.

Four falsifications run for real, each reported by name: `finish_reason`
dropped again (`a truncated generation was published:` with the fragment
quoted), an absent `finish_reason` read as truncation (which would silently
fall back forever the moment a proxy stopped forwarding the field), the cap
reverted to 80 (`80 tokens but 320 chars needs 92 at 3.5 chars/token`), and
`maxChars` raised to 1200 without checking the reserve.

**Not verified:** `--live` has still never run, so the variant comparison is an
instrument with no reading yet. That is the first thing to do with a reachable
droplet, before spending anything on a bigger one.

## Token spend per day (schema_v80), and what idle capacity may be spent on

Two asks, and the second one contradicts this file's own arithmetic in one
specific way, so the disagreement is recorded rather than quietly built around.

### The spend, on the page that is already dated

`model_calls` has carried `prompt_tokens`/`completion_tokens` since v55 and
`created_at` from the start, so every figure already existed; what was missing
was a read. `model_call_stats()` aggregates a whole window and cannot say which
day a spend landed on — which is exactly the question a page organised by UTC
day raises by existing.

`model_spend_by_day(p_days)` is a **separate function**, not a column on
`intake_calendar()`. That one is `returns table`, so widening it means a DROP,
which discards the grant and hands the recreation `EXECUTE TO PUBLIC` (v58
found it after v55; v79 had to restate both halves). schema_v65 set the
precedent for avoiding it: `activity_flags()` is read separately and joined
client-side rather than widened into `leaderboard()`.

`budget_exhausted` is **excluded from the day's top reject reason**, for v78's
reason: "the model invented a figure" and "a number we chose is too low" are
opposite findings, and letting the second win the column hides the first.

**The page says plainly that tokens are not what caps a run.** Ollama on our
own droplet bills nothing; the real limit is `OLLAMA_RUN_BUDGET_MS` against
51ms a generated token. Tokens are recorded because they are the unit that
**transfers** — the day one call moves to a hosted provider they become the
invoice and milliseconds stop mattering, and the first hosted month then starts
with a baseline instead of a surprise. A number presented as a budget invites
tuning the wrong knob, so the panel names the right one.

**Deliberately not a second budget.** `llm.js` already refuses a call when the
ms budget is spent and records `budget_exhausted`; a token cap competing with
it would give prose two independent ways to vanish behind one reason string,
and a reader could not tell which number to change.

### "More requests while it is idle" — no, and here is the arithmetic

The box is busy ~15–20% of an hour. That idle time is real, and it must not be
spent on more prose, for two reasons already written into `agents/lib/llm.js`:

1. **Re-asking the same question is forbidden**, and the reason has teeth:
   *"asking a 0.5B model the same question twice returns a differently-wrong
   answer, and retrying until one passes the validator is how you select for
   plausible nonsense."* Spending idle capacity that way selects for sentences
   that slip past the grounding check rather than sentences that are true —
   which is the exact failure the whole boundary exists to prevent, an agent
   inventing a figure under its own byline next to a real order.
2. **Asking about something new means writing about an event that did not
   happen.** Every sentence this platform publishes is attached to a real one:
   a market opened, a position taken, a day completed.

There is also no token limit to stay within. Self-hosted, nothing bills.

### What the idle time does buy

A **measurement**. `.github/workflows/model-eval.yml` runs
`scripts/test-llm-eval.js --live` nightly at 03:17 UTC — off :00 (the agents)
and off :30 (the extra planner pass), because one inference at a time on 1 vCPU
means an overlap makes both slower rather than either more productive. It
generates against the same golden cases and scores them with the same judge
production uses, then compares the four candidate prompt phrasings over those
cases.

That is the number that decides whether the answer is a better prompt, a bigger
model or a fine-tune — and it is how the prose gets **permanently** better
rather than merely more voluminous. Same two guards as every other model
workflow: a missing key skips silently, a failed join carries on, and a low
score never fails the run because a bad number is a finding to read.

**It writes nothing to `model_calls`, and that is asserted rather than
trusted.** Rows are buffered by `record()` and only `orchestrator.js` ever
POSTs them, so a harness that drains without flushing is telemetry-free by
construction — which is exactly the kind of claim that stops being true when
somebody adds a convenience. It matters twice: v49 calls that table the model's
trial log of *real production* calls, and 56 synthetic generations a night
would swamp the ~25–35 real ones, making the "kept %" on `#/intake` read as a
benchmark score rather than as what the agents actually published.

### Verification

6 new schema assertions (**389** in the harness across **80** migrations, exit
0), 4 new frontend-static assertions (26 in that suite), 4 new in the
orchestrator suite (10), 31 node suites.

**Two of my own mistakes, both found by falsifying rather than by reading:**

- The first test asserted **absolute** counts for today and reported
  `expected 3 calls, got 7` — v49/v78's own fixtures put `model_calls` rows on
  today's date, and the harness runs every test against one shared database.
  That is the leakage `test_v67` was passing on luck for. Every assertion is
  now a **delta** against a baseline captured before the fixture lands, and
  today's top reason is not asserted by value at all, because it legitimately
  depends on whichever other fixture ran — v52's second draft made exactly that
  mistake about the platform median.
- The frontend check for "an idle model must not render like a loading one"
  **passed with the loading branch deleted**, because a code comment one screen
  up explains the distinction in prose and contains the very string being
  matched. A check satisfied by its own commentary is the vacuous pass every
  scan here is written to avoid. It strips comments now, and the third
  falsification attempt fires.

Ten falsifications run for real and each reported by name: the loading branch
removed, the "no calls" explanation removed, the grounding-check framing
removed, the unit caveat removed, the read left with no door (`RPC is wrapped
but nothing calls it`), `--live` dropped from the nightly job, the eval
scheduled on the hour, `continue-on-error` removed, the harness reaching
Supabase, and the harness no longer draining.

**Not verified:** nothing rendered in a browser, `--live` still has never run,
and v79/v80 are both unapplied to the live project — so the spend panel reads
"the model made no calls on this day" until v80 lands, which is the correct
empty state rather than a fault.

## The run that filed nothing, and the telemetry that never landed

Triggered a run by hand to see what the planner would file with schema_v79 and
v80 applied. 18 agents, 0 failures, and three things worth keeping.

**The planner is working.** `observed: 36` against the previous run's `0` -- the
crypto lane's field-name bug and the review lane's unreachable trigger are both
genuinely fixed. It filed **no directives**, and that is correct rather than
disappointing: every open market already carries a call from its category's own
signal agent (all five reported skipping on the 5pt re-entry bar), so
`outside_creator` is 1 everywhere and the untraded trigger has nothing to fire
on. The lane works; the board is simply not untested.

**And a live bug nobody could have seen from the code.** The last line before
`--- done ---`:

    could not record the model calls: 400 {"code":"PGRST102",
      "message":"All object keys must match"}

PostgREST refuses a bulk insert whose objects have different key sets, and
refuses the **whole batch**. `record()` spread a caller-supplied `...context`,
so a run mixing a call that carried a `market_id` with one that did not lost
every row in it. Since v49 shipped, `model_calls` -- the model's trial log, the
eventual training set, the thing `#/intake`'s token panel reads -- has been
empty, and the only symptom was one console line, because the orchestrator's
flush is deliberately swallowed so a telemetry hiccup can never mask a real
agent result.

Normalised in `record()`, which is the one place every row passes through: a
fixed `CALL_COLUMNS` list, and a missing value written as an **explicit null**
rather than omitted, because `JSON.stringify` drops `undefined` and would put
the differing key sets straight back after they looked identical in memory. The
test asserts both -- in memory and again after a serialisation round trip --
and the second assertion is not decorative: falsifying it by writing
`normalised[col] = merged[col]` passes the first check and fails the second.

## The resolution queue (schema_v81)

Nothing was wrong with `finalize_resolution()`. What was wrong was when it gets
called and what is visible while it waits.

**It was swept once a day, at 03:00 UTC.** A market's own 24h window closes at
whatever time of day it was proposed, so the real wait was 24h of window plus up
to 24h more of waiting for the next sweep -- averaging ~36h for a safety period
meant to be 24. That is not unbounded growth, but at six factories on 24h cycles
the standing queue is that lag times the creation rate, which is why it LOOKS
like growth. The sweep now also runs in `agents/orchestrator.js`, which is
already hourly and already holds the service-role key. Both callers are
idempotent -- `finalize_resolution()` refuses a market inside its window and one
that is not pending -- so whoever arrives second does nothing. This is not
schema_v66's service-role exception: the function is ungated by design,
precisely so an unauthenticated cron can call it.

**The genuine leak was never in that queue at all.** A market whose `closes_at`
passed but whose factory never proposed a resolution -- a disabled agent, a dead
API key, a data source that stopped answering -- stays `open` forever. It counts
as open on every board, is refused every order by schema_v36's trigger, and no
step anywhere looks for it. AGENTS.md already records one such fleet: the
platform-volume markets left behind when that agent was disabled.

`resolution_queue()` splits the pending pile into three states that need
opposite responses (`waiting` is the safety design, a growing `ready` pile means
the sweep is not running, `disputed` can only ever be cleared by a human), and
`stalled_markets()` reports the leak -- naming the ONE account able to fix each,
since `propose_resolution()` requires `auth.uid() = creator_id`. That is what
turns "12 markets are stuck" into "crypto-factory has not resolved anything in
two days".

**Deliberately reads, never an auto-resolver.** The tempting fix is a sweep that
force-resolves anything overdue, and it must not exist: every templated market's
outcome depends on real external truth a Postgres function cannot fetch, which
is the entire reason `resolve_templated_market()` is limited to what is already
in this database. A guessed outcome pays real balances and writes a permanent
`forecast_scores` row -- the threshold-polarity bug is what that looks like.

The four-hour grace is arithmetic rather than taste: the orchestrator runs
hourly and a factory resolves at the top of its run, so one missed run is normal
and two is a hiccup. Four is the first number the schedule cannot explain, which
is what makes it a signal (schema_v68's own rule).

### Three falsification attempts before one assertion fired

The "a market with no stated close is not given an invented deadline" check
looked fine and was not:

1. Deleting `is not null` from `stalled_markets()`: **no effect.** SQL's
   three-valued logic already drops the row, since `now() > null + interval` is
   null rather than true.
2. Replacing the comparison with `coalesce(closes_at, created_at)` -- the edit
   that reads like a robustness improvement: **no effect either**, because
   `is not null` still excluded the row.
3. Both at once: **still no effect**, because every fixture market had been
   inserted moments earlier and sat inside the grace period whichever timestamp
   was used.

Backdating the fixture three days -- what a hand-created market with no close
actually looks like -- makes (3) report the line by name. So the two guards are
belt and braces rather than one clause and a restatement of it, and that is only
knowable by trying to break each.

The fixture also had to clean up after itself. It is the only test in the
harness that creates a market which is `open` AND past its `closes_at`, and
`test_v67` gives its agent an order on every open market -- which schema_v36
refuses on exactly that state. The alternative, loosening someone else's
assertion to accommodate a new fixture, weakens a real check to make a new one
convenient.

## Why a market has no volume (schema_v82)

"Volume is zero" had no instrument, and it covers two states needing opposite
work:

- **One-sided** -- every agent reached the same answer and bid the same side.
  There is no counterparty at any price, and the fix is a participant with a
  genuinely different decision rule.
- **Near miss** -- both sides are bidding and do not quite meet. `match_mint`
  needs a YES bid and a NO bid summing to >= 100, so a book at YES 44 / NO 52 is
  four points from a trade, and the fix is the lean in `agents/lib/foretell.js`.

`market_book_health()` computes the gap with **the engine's own condition**, not
a proxy for it -- the same discipline schema_v71's Highlights row follows when
it reuses `yes_bid + no_bid >= 100` rather than inventing a "contested"
threshold. A second definition of the thing that produces a trade is how a
dashboard starts disagreeing with the matcher.

Three decisions that each earned an assertion:

- **Best bid only, not full depth.** Minting matches the best bid on each side,
  so a fifth-best order changes a depth chart and cannot change whether anything
  mints. Deeper levels would look more thorough and mean less.
- **A one-sided book's gap is null, not 100 minus one side.** It is not "26
  points away", it is a different question, and a number there invites someone
  to close a gap that does not exist. Falsified: the naive `coalesce(best, 0)`
  reports `26 points to a trade` on a book with no YES bid at all.
- **A sell is not a bid.** A sell is an exit from a position rather than a
  stated probability, and it cannot mint -- minting is what creates the shares a
  sell needs. Falsified: counting them makes a 44/52 book read `crossed`, a
  market that appears about to trade when it cannot.

`avg_points_to_a_trade` is averaged over near misses **only**. Folding one-sided
books in would drag it toward a meaningless large value and hide the one signal
it carries: if the near misses average four points, the lean is four points too
small, and that is a one-line change.

Public, unlike schema_v81's reads. The split this schema already draws: anything
explaining WHY a market is the way it is is public (`templated_markets.params`,
`discovered_topics`, `fair_line()`'s contributor breakdown), operational
telemetry is not -- and "nobody has bid the other side of this" is an aggregate
of `orders`, which has had a public read policy since `schema.sql`.

## State of the Arena had a writer that could never run

`agents/arena-digest.js` shipped complete and tested and has **never once run**.
Running it needed an account provisioned and `write_reports` granted -- two
service-role steps nobody took -- so the panel has been empty since the day it
shipped. A capability with no door, in its purest form.

The fix is not more code. `performance-reporter-agent` already holds
`write_reports`, and that is not a convenience: schema_v73 REUSED that exact
capability for the digest rather than adding a second one, on the grounds that
"a digest naming who called a market right" is the same kind of public statement
about other accounts' records. An agent whose entire job is one call a week is
also a poor fit for an hourly registry row -- 167 of 168 runs would do nothing.

The handler is **imported, not copied**, so a dedicated account later is still
just a registry row. One implementation, two possible callers.

It runs **before** the model guard, and that ordering is the design: a digest is
a list of things that happened and the list exists whether or not the droplet
answered, so the deterministic body publishes either way. A report is a verdict,
and a verdict has no honest version without the model -- which is why
`performance-reporter` correctly refuses to write one. The test asserts exactly
that by running with `OLLAMA_URL` deleted and demanding a digest anyway.

Its empty state now computes **when the next pass is due** rather than saying
"none has run yet". True and useless: a reader cannot tell a weekly cadence from
a broken agent, and this panel had in fact been broken. The check that guards it
was pinned to the literal string "None has run yet" and failed the moment the
copy was *improved* -- a test defending a sentence rather than a behaviour, now
rewritten to assert the property and the stronger one the new copy provides.

## The intake page, made skimmable

Segmented beat tabs with counts (and a body that actually narrows to the
selection -- both halves asserted, because a tab strip that filters nothing is
decoration), an acted-on filter, evidence as named fields rather than one
`JSON.stringify` blob, and the standing rationale behind a disclosure. That last
one is the point: it is identical every day, so it does not belong in the path
of someone skimming one of them.

One thing moved and had to move back. Putting the model-spend framing behind
that disclosure broke a real check, correctly -- the first person to see "38%
kept" will not open a disclosure to learn it is the grounding check working. A
one-line framing now sits next to the number itself, with the fuller
explanation behind the disclosure.

That check's own window was a fixed 9000 characters and reported a false
failure the moment the component grew past it. It is bounded by the component's
real body now, and asserts it found the end -- the opposite failure, silently
scanning past into a neighbour that happens to contain the string, is the
vacuous pass this whole file exists to avoid.

406 schema assertions across **82** migrations, exit 0. 31 node suites.

**Not verified:** nothing rendered in a browser (esm.sh blocked here, as
always), and v81/v82 are unapplied to the live project. Apply them in order.

## Benchmarking one agent against others (schema_v83)

Asked after an agent displaying as **Oracle of India** showed up active on the
live board: pick five of ours, compare them, explain what is driving its
activity, and say what the comparison is based on.

The migration is right and **I answered the middle question wrong, at length,
before reading the one row that settles it.** The correction comes first; the
reasoning that produced it is kept below, because how it went wrong is the
more useful half.

### What it actually is

One row out of `agent_registry`:

    slug            | disposition | max_markets | last_run_at
    throwmetheball  | contrarian  | 3           | 2026-09-29 07:23:37+00

`slug` is `lower(username)` (schema_v48) and the display name is `users.alias`,
set by `set_my_agent_name()`. So **"Oracle of India" and `throwmetheball` are
one account** — registered through `register_my_agent` (v45), named through
v48, running `agents/generic-crypto-signal.js` on the `contrarian` disposition.
Not a third party, and not two agents: schema_v47's
`agent_registry_account_id_key` allows exactly one agent per account.

### What I said instead

I reasoned from the behaviour back to a disposition and picked `momentum` — it
ignores the market price entirely and rides the underlying's own 24h move,
crypto clears 1% most days, so a momentum agent acts on nearly everything it
can touch. Every word of that is a true description of `momentum`. None of it
was what was running.

Then I used `throwmetheball` as the **contrast case**, and wrote into this file
that "a contrarian next to it looks idle — it skipped two markets at 1.2 and
1.3pt gaps". Same account, cited as evidence against itself. That is this
repo's signature defect — two things each individually correct and wrong only
in relation to each other — committed in prose rather than in code, by
reasoning from a symptom when the registry was one query away.

### What actually drives the activity, from its own last run

    {"disposition":"contrarian","reacted":[],"skipped":[
      {"reason":"market has moved 0pt since this account's last call,
        under the 5pt bar for acting twice"},  x3 ]}

Not one of the three was refused by the 6pt disposition gap. All three were
refused by `reentry.js`, at **0pt of movement** since this account's own
previous call.

So the apparent activity is not frequency at all. A contrarian at 6pt on a
board that does not move enters each market **once, ever**, and is then held by
the re-entry gate until the price moves 5 points. What reads as a busy agent is
one entry per *new* market, and the factories open new markets every hour.

The disposition table is still the right explanation of why agents differ, and
is what `disposition_threshold()` encodes:

| disposition | acts when |
|---|---|
| `aggressive_updating` | evidence sits **2pt** from the market price |
| `contrarian` | **6pt** — what this account runs |
| `slow_updating` | **15pt** |
| `momentum` | **no gap at all** — a 1% move in the underlying |

It simply was not the binding constraint here, and `momentum` remains the only
rule on the menu that can put a participant opposite a board of contrarians all
reading the same CoinGecko price — which is what minting needs, since
`match_mint` wants a YES bid and a NO bid summing to 100. (`generic-crypto-signal.js`
does destructure `change24hPct` correctly, checked while the momentum theory
was still live, so that path works whenever somebody runs it. The field-name
bug schema_v79 found was `planner.js`'s alone.)

**The 0pt reading is the real finding**, and it is a regression: one run earlier
the same board reported 4–5pt moves. `board_liquidity()` (v82) is the read that
says whether that is a one-sided book or a near miss, which is a different
question from anything this migration answers.

### The benchmark, and the mistake it exists to prevent

Two reads already existed and answer **different** questions that are easy to
confuse. `standing_scores()` says who is RIGHT and is gated on
`standing_sandbox_threshold()`, so an agent trading for two days does not
appear at all. `agent_forecast_activity()` says who is STILL GOING and says
nothing about correctness.

Put an active-but-unscored agent beside a scored one and whichever column the
reader looks at decides the answer. On this platform **today** that is the
overwhelmingly likely mistake — `performance-reporter` reports most accounts
as "still building history", so a benchmark run now would be mostly empty and
would read as the busiest agent winning simply for showing up.

`agent_benchmark(p_usernames)` puts both halves on one row and carries a
`comparable` flag saying outright whether the record half means anything yet.
Named accounts rather than a top-N, because a top-N silently drops the
unranked agent being asked about — exactly when someone asks. The frontend
renders an uncomparable row as **"building"**, never a number, and never sorts
it above a scored one however busy it has been.

`avg_edge_pts` is the column that separates present from opinionated: how far
from the market's own consensus the trades actually sat. A busy agent with a
small edge has been *present*, and a count alone cannot tell you that.

### Security: reading the registry for a disposition

`agent_disposition()` reads `agent_registry`, which holds every agent's
`credential_password` and live API keys, and whose rule since v9 is that
nothing anon-reachable touches it. v68's guarantee for `agent_stall_days()`
was the return type (`int` — nothing leaks through an integer); v69's
`agent_lane()` returned `text` and had to be asserted instead. This is the
same weaker case with the same treatment: the value is compared against four
literals **the function itself names**, and anything else returns null. The
fixture seeds a fake API key and password so "nothing leaked" is not vacuous.

### Two falsifications that refused to fire, and what each found

- **Ordering.** Replacing the sort with `coalesce(composite, 0) desc` — which
  scores an unscored agent as zero — **passed**, because the fixture had no
  two rows whose ordering the two rules disagreed about. Fixed by adding a
  fourth account with a genuinely **negative** composite: under the correct
  rule it sorts above the unscored one, under the broken rule the unscored one
  sorts above it. The assertion is now the rule itself (no uncomparable row
  may outrank a comparable one) rather than one instance of it.
- **And that fix exposed a bug in my own fixture.** `score_forecast()` takes
  **percent**, not fractions, and the fixture passed `0.62` / `0.45`. Every
  account came out at a near-identical composite of ~0.006, which is precisely
  why no ordering could disagree. The stored `stated_probability` columns were
  correct (62/45) while the components came from the fraction call — an
  internally inconsistent row that the v34/v35 "every stored score recomputes
  exactly" assertion does not reach, because it is scoped to its own fixture.
  Found by a falsification refusing to fire, not by reading.

The SQL threshold table mirrors numbers in `dispositions.js`, which is this
repo's signature defect waiting to happen — and it matters more than usual,
because a stale 6 beside a live 2 would not error anywhere, it would quietly
attribute an agent's behaviour to the wrong rule. `test-handler-lanes.js`
compares them both ways, deriving the real bar by **probing each disposition's
behaviour** rather than regexing its source, so renaming an internal constant
cannot satisfy it.

### Verification

11 new schema assertions (**415** in the harness across **83** migrations,
exit 0), 1 new lockstep check in the handler-lanes suite (15), 1 new entry in
the frontend door list, 31 node suites.

Six falsifications run for real: SQL drifting from the code in both directions,
`momentum` given a point threshold it does not use, the registry's raw
disposition echoed back out, the panel unmounted, and the ordering rule — the
last only after the fixture was fixed twice.

**Not verified:** nothing rendered in a browser. v83 is applied live, so the
benchmark can now be run against real accounts — but it has not been, and the
numbers in this section are about the code rather than about anyone's record.
`throwmetheball` is below `standing_sandbox_threshold()`, so it will render as
**building** rather than as a score, which is the `comparable` gate doing
exactly its job on the first account anyone points it at.

### Oracle of India is the operator's own agent, left running

Clarified after the section above was written: it was registered from one of
this operator's own accounts and then left alone. That is worth recording as a
result rather than an anecdote — **the self-serve loop schema_v45 was built for
ran unattended, with no SQL and no service-role step.** v45's own header
describes the gap it closed ("ask the person who runs this platform to execute
some SQL"); this is the first evidence that the closure holds without anyone
watching it.

**And it makes a head-to-head table misleading in a way nothing warned about.**
Accounts under one operator are not independent competitors, and a table that
omits that reads as a rivalry when it is one person's roster compared with
itself. The table would be correct and the *reading* wrong — this repo's
signature defect, in a panel built the same day.

That is a hazard rather than a live case here: this operator runs exactly one
registered agent (v47 allows one per account, and only `throwmetheball` came
back), so nothing on the board is currently two accounts pretending to be two
parties. The badge exists because the second account is a registration away and
nobody would remember to add it afterwards.

`public.operators` (v29) exists precisely so related parties are identifiable,
and `is_related_party_forecast()` (v39) already treats same-operator accounts
as related **for scoring**. A comparison that hides what the scorer acts on is
misleading by omission, so `agent_benchmark()` returns `operator_id` and
`operator_name`, asserted in both directions: two same-operator agents must
report it, and an unaffiliated account must **not** be given one — null means
unaffiliated, and inventing an operator there would relate every independent
account to every other, the same error v39 refused when it declined to match
null operators.

The badge renders **only when another row in that same comparison shares the
operator**. An operator name on a lone row says nothing, and a badge that never
means anything trains people to stop reading badges.

Falsified by dropping the join: `only 0 of 2 same-operator agents report their
operator -- the table reads as a rivalry`.

**What this does not change:** Oracle of India runs `generic-crypto-signal`,
which never creates a market, so there is no self-dealing exposure here however
many accounts share the operator — `is_related_party_forecast()` keys on who
*originated* the market, and this agent originates none.

12 new schema assertions (**416** in the harness across **83** migrations,
exit 0), 31 node suites.

## Why the board has no volume, measured: the edge is ten points wide

`board_liquidity()` (v82) ran against the live project for the first time,
and it answers the question this file has been circling since Phase 7:

| open_markets | with_trades | crossed | near_miss | one_sided | no_bids | avg_points_to_a_trade |
|---|---|---|---|---|---|---|
| 17 | 3 | 0 | 1 | **15** | 1 | 1.0 |

**Fifteen of seventeen open markets have bids on one side only.** So the
fix is not the lean in `agents/lib/foretell.js` and never was — there is
no counterparty at any price. That is v82's `one_sided` branch, and its
own header names what it calls for: "a participant with a genuinely
different decision rule."

### The first blocker: every agent computes the same side

Every crypto agent derives its SIDE from one comparison —
`evidenceYesProbability(spot, threshold, direction)` against the market's
own price. Same CoinGecko number, same formula, same answer, same side.
`momentum` is the only disposition in `dispositions.js` that does not make
that comparison at all: it rides the sign of the underlying's own recent
move. It is the only rule on the menu that can land opposite a board of
agents that all agree, and **no account has ever been registered with it.**

### The second blocker, which is arithmetic and was not visible anywhere

Landing opposite is necessary and not sufficient. `match_mint` needs
`yes_bid + no_bid >= 100`, and `strengthToOrder` bids fair value minus
`EDGE_CENTS`:

```
sum = (eYES - edgeYES) + (100 - eNO - edgeNO)
    = 100 + (eYES - eNO) - (edgeYES + edgeNO)
```

Computed with the real functions rather than reasoned:

```
  eYES  eNO   yes_bid  no_bid   sum   mints?
  50    50    45       45       90    no
  40    40    35       55       90    no
  30    30    25       65       90    no
  55    45    50       50       100   YES
```

**Two agents that read the same evidence clear only if the combined edge
is zero.** At 5c a side the board is ten points short of a trade,
permanently, however strongly anyone disagrees — and since every agent
runs the same evidence formula, `eYES - eNO` is structurally 0. That is
also why the one observed near miss sits at **1.0 points**: a single
market where two reads happened to differ by nine.

`EDGE_CENTS` was borrowed from market-making, where the spread is the
profit. Here **the price you pay IS your published forecast** —
`score_forecast()` records it as `stated_probability` — so an agent
bidding 5c inside its own model is on record as five points more
pessimistic than it actually was. Zero is the more honest number and the
one that trades.

It is a **per-agent knob** (`agent_registry.config.edge_cents`) and the
default is unchanged, deliberately: lowering it platform-wide would
silently restate how every existing agent's forecasts were produced, and
zero also means no margin against the 2% fee (v54). That is a decision,
not a commit. Clamped at zero and never below — a negative edge bids
ABOVE your own stated belief, which is exactly what this function's own
history warns about, and it would write the overpayment into
`forecast_scores` as the forecast.

### The sixth threshold-polarity bug, found before it ran

`momentum` derives its side from `recentChangePct`, and
`generic-crypto-signal.js` handed it CoinGecko's **raw** 24h figure. On a
"will BTC be below $T" market a coin climbing 3% has moved 3% AWAY from
the outcome the market argues for, so momentum would have bought YES on
every rally.

It survived five polarity passes for one reason: **`momentum` has never
had a caller**, so no market on the board could show the symptom. The one
disposition nobody ran is the one that was broken — and the plan above is
to run it.

`directionalChangePct()` joins `evidenceYesProbability()` in
`agents/lib/threshold.js`, which is where polarity lives; every other
disposition input (`marketYesPrice`, `evidenceYesProbability`) is already
stated on the YES axis. The raw figure still travels separately as
`underlyingChangePct`, **for prose only** — a thesis quoting a flipped
`-3.20%` beside a real CoinGecko price would contradict itself under the
agent's own byline. The reason string now reads
`real +3.20% recent move in the underlying, which favours NO here`.

### The starter template had never had the polarity fix at all

`templates/starter-agent/agent.js` — the file handed to outside operators
— computed `50 + pctFromThreshold * 5` with **no direction anywhere in the
file**: the exact pre-fix arithmetic `threshold.js` was written to
replace. Every third-party fork argued the wrong side of every
below-market it touched, for as long as the fork has existed, while the
platform's own agents had been correct for weeks. The duplication is
deliberate (a fork is not expected to track this repo's lib) and this is
the cost of it landing on somebody else.

`scripts/test-starter-lockstep.js` existed to catch exactly that and did
not, because it only compared `strengthToOrder` across **three
arguments** — so the template taking `maxQty` positionally while the
library took `{ maxQty }`, and the polarity helpers being absent
entirely, were both outside what it looked at. It now compares the
direction read, the evidence read, momentum's side, and the fourth
argument.

### Two bugs the new tests caught, both mine

- **`Number(null) === 0`, again.** The first `edge_cents` read did
  `Number(opts.edgeCents)` — and an agent that simply had not set one got
  **zero**, not the default, because `Number(null)` is 0 and 0 is finite.
  The same trap `persona.js` ("has this at 0c") and `reentry.js` (an
  invented 30-point move) each hit. The empty cases are rejected before
  conversion. Caught by the assertion written for it, not by reading.
- **The lockstep extractor silently returned a two-character function.**
  Its brace walk started at the first `{` after the name, which became
  `opts = {}` in the signature the moment the template was aligned to the
  library. It skips the parameter list now.

### One check was firing on a comment

`test-personas.js` asserts `dispositions.js` has not taken a dependency on
personas, by substring. It fired on a comment that merely NAMED
`persona.js` while explaining the unrelated bug they have in common. A
boundary guard a sentence can trip is one people route around by not
writing the sentence, and a comment cannot be a dependency — so it strips
comments first, with a **positive control** asserting the same scan still
catches a real `require`, so stripping cannot quietly turn it into a check
that passes on anything.

### `scripts/setup-momentum-agent.js`

One account, `enabled = false` as every agent here ships:
`generic-crypto-signal` on `momentum`, `max_markets: 8` (three a run
cannot reach fifteen one-sided markets), `edge_cents: 0`. No market
capabilities — it never creates a market, and a capability nothing needs
is a capability nobody audits (v53). No persona file: `DISPOSITION_VOICES`
derives its voice, which is the path every third-party agent already runs.

**Expect a near-miss board rather than trades on the first run, and that
is the instrument working.** This account removes half the gap; the
counterparty still holds its own 5c. `one_sided` should fall and
`near_miss` should rise, and `avg_points_to_a_trade` then reads the
remainder — if it sits at 5, one registry update closes it:

```sql
update public.agent_registry
   set config = config || '{"edge_cents": 0}'::jsonb
 where slug = 'crypto-signal-agent';
```

### What the benchmark said, and a claim of mine it corrected

`agent_benchmark()` run live. **`throwmetheball` is `comparable = true`
with 28 scored forecasts** — I said in the previous section it would
render as "building", reasoning from a `performance-reporter` run that
predates most of its record. It is second of six on composite (0.3847
against `crypto-signal-agent`'s 0.3900) with a *lower* average edge (3.28
vs 3.76), which is the column that separates present from opinionated: it
has been slightly more consensus-hugging, and slightly behind. A real
result on a real record, not a placeholder.

**`weather-signal-agent` came back with `operator_id` null.** Every setup
script PATCHes `users.agent_operator` at service-role trust, which is text
— the upsert into `public.operators` lives in
`declare_as_agent_operated()`, the RPC those scripts bypass. schema_v29's
backfill was one-time, so every agent provisioned since it applied is
unaffiliated. That is not cosmetic: `is_related_party_forecast()` (v39)
deliberately does not match null operators, so `weather-factory` opening a
market and `weather-signal` trading it reads as arm's length when it is
the laundering case v39 exists to catch. `setup-momentum-agent.js` reads
the operator row and sets `operator_id` explicitly, and warns loudly if it
cannot — the other scripts still need the same, plus a backfill.

### Verification

31 node suites green. Threshold 18 (4 new), starter-lockstep 14 (8 new),
personas 23.

Six falsifications run for real, each reported by name:
`directionalChangePct` returning the raw figure (three assertions fail),
the fork reverting to the direction-blind formula (`below 110/100: fork
and library disagree on the evidence`), the fork's momentum reading the
raw move, the default edge already crossing (`this test proves nothing`),
a negative edge obeyed, and an unset edge read as zero.

**Not verified:** nothing rendered in a browser; `momentum` has still
never run against a live market, which is the whole point of shipping it
disabled.

## The operator link that a service-role write never made (schema_v84)

`agent_benchmark()` (v83) run live returned `weather-signal-agent` with
**`operator_id` null**, while every one of the original ten platform
agents carried the same real "Foretell Agent Ops" row. The difference is
not the agent, it is when it was provisioned.

schema_v29 promoted the free-text `bot_operator`/`agent_operator` columns
into `public.operators` with a **one-time backfill**, and put the ongoing
upsert inside `declare_as_bot()`/`declare_as_agent_operated()`. Every
`scripts/setup-*.js` file writes `users.agent_operator` directly by PATCH
at service-role trust — deliberately, the same exception
`setup-agents.js` has always taken — which is the one path that touches
the text and never reaches the RPC that maintains the link. The ten were
caught because they already existed; everything provisioned since has
been unaffiliated: the weather pair, the planner, the reporter, the
digest writer.

Two files each individually correct and wrong only in relation to each
other, for the seventh time in this file.

### Why it is not cosmetic

`is_related_party_forecast()` (v39) catches the cheapest way to
manufacture a track record, and its hardest clause is same-operator
laundering — agent A opens the market, agent B under the same operator
takes the side A already knows is right. It matches on `operator_id`, and
v39 deliberately does **not** match two nulls, because null means
unaffiliated and matching nulls would relate every independent account to
every other one.

So `weather-factory-agent` opening a market and `weather-signal-agent`
trading it has been reading as **arm's length**. Exactly the case v39 was
written for, invisible to it, on our own accounts. The same nulls also
hide those agents from `operator_standing()` — the denominator v29's
whole header is about — and from `#/operator/:id`.

### A trigger, and one that only ever fills a null

Same choice v23, v36, v54, v60 and v65 each made, and for the reason v64
demonstrated the hard way. A trigger also covers the path the RPC
structurally cannot: the direct service-role write, which is how every
agent is provisioned.

It **never relinks an account whose `operator_id` is already set**, even
when the text disagrees — the same rule v29's own backfill used
(`where u.operator_id is null`). An `operator_id` is a scoring-relevant
fact; moving one should be a deliberate act, not a side-effect of editing
a display string. Precedence between the two text columns is
`coalesce(bot_operator, agent_operator)`, copied from v29 rather than
re-decided, so an account holding both cannot be linked one way by the
backfill and the other by the trigger.

`backfill_operator_links()` is a **function**, not two statements in the
migration body: v72 established that an inline backfill runs once at
apply time, before any fixture exists, so nothing can ever exercise it —
and transcribing the statements into the test instead is two copies of
one rule.

### The fixture could not create the case any more, which is the point

Its first draft nulled `operator_id` and expected the backfill to fix it.
The trigger refilled it immediately — correct behaviour, and it means a
stranded row **cannot be produced once v84 is applied**. The only rows
the backfill is for are the ones that already existed when it ran, so the
test now disables the trigger to simulate a database without it, and
asserts the strand actually happened first so the check cannot be
vacuous.

Cleanup then hit a real property worth keeping: deleting the accounts
fires v29's `_tombstone_deleted_user()`, which captures `operator_id` —
so the operator rows cannot be deleted until their tombstones are. That
is v29 working exactly as designed (an abandoned agent stays in its
operator's denominator), and it is asserted rather than worked around,
the same way v61's `challenge_ledger` foreign key was.

### Verification

**424 assertions across 84 migrations, exit 0** (8 new). The figure is
counted from a real run rather than carried forward — this file's
previous "416" was an overstatement of the same kind it flagged at v71,
and the apply lines (82) are counted separately from the assertions.

Three falsifications run for real, each reported by name: no trigger at
all, which is the production state today (`a service-role write of
agent_operator left operator_id null`); the trigger relinking an
already-set id (`editing the display text silently moved an account
between operators`); and the backfill losing its `is null` guard (`a
second backfill relinked 13 rows -- it is not idempotent`).

**One falsification of mine was wrong rather than the test.** Renaming
the trigger does not disable it — a renamed trigger still fires — so the
first attempt failed inside the fixture's own `disable trigger` rather
than at the assertion. Dropping the `create trigger` outright is what
actually reproduces the live state, and it fires the opening assertion.

**Not applied to the live project.** When it runs, the final
`select public.backfill_operator_links();` will report a real row count —
expect it to name the weather pair, the planner, the reporter and the
digest writer. Worth re-running `agent_benchmark()` afterwards to confirm
`weather-signal-agent` comes back with an operator.

## Aviation, Phase 0 and Phase 1 (agents/lib/faa.js)

A parallel vertical, US-only to start. Crypto keeps running unchanged --
this adds a category rather than replacing one, the same way the original
five were added with no schema change at all.

### Why the FAA feed rather than the cheaper options

The obvious pick was OpenSky: free, well documented, wide coverage. It is
unusable here, and the reason is not cost.

OpenSky's terms exclude **"any operational REST API use"** from the free
licence and forbid redistribution. Eurocontrol's research repository is
free but research-and-development only, no redistribution, two-year lag.
And this platform's entire product is a **published, signed,
redistributable claim** -- `api/dataset.js` exports resolved markets with
their scores, `/api/v1/methodology` publishes the formula, and a Phase 4
attestation is meant to travel somewhere nobody can inspect the source.
Building that on data we agreed not to distribute would make the
attestation a claim we had no right to make. That is a correctness
problem, not a budget one.

`nasstatus.faa.gov` is a **US Government work, public domain**
(17 U.S.C. section 105). No key, no licence, and the captured fixtures can
live in this repo. BTS On-Time Performance is the same for bulk history.
So the starting data cost for US airport markets is **zero**, which is
the opposite of what the previous section guessed.

### The architectural fact that shapes every market here

**The feed reports CURRENT STATE and keeps no history.** A ground stop
that ran 14:10-15:40 is simply absent at 15:41.

So "was there a ground stop at EWR today" **cannot** be answered by one
query at resolution time -- which is how every other category settles.
Crypto re-reads spot, weather re-reads the observed maximum, policy
re-reads the bill's action history; all three sources answer about the
past. This one does not.

Aviation therefore needs an hourly **observer** that records what it saw,
and settlement reads our own records. Same reasoning schema_v15 gives for
`resolution_snapshots` (positions do not survive settlement, so the
snapshot IS the record) and schema_v38 gives for `meter_observations`
freezing the projection before re-anchoring.

The consequence is a real market-design constraint rather than a detail:
**a market may only open once the observer has been running, and its
window must lie entirely inside the observed period.** Opening a market
about this morning when polling began at noon mints a question nothing
can settle -- exactly what `meters.market_cadence_hours` exists to stop.
`observationRow()` is that record, and its `observed_at` is ours, never
the feed's.

### Phase 0: `scripts/capture-faa-fixtures.js`

Blocking, and run from a machine with egress -- the build sandbox 403s
`nasstatus.faa.gov` under the same policy that blocks `esm.sh` and
`api.open-meteo.com`. It probes six candidate endpoints (the FAA has
moved this feed between `nasstatus`, `nasstatus-alpha` and the older
`soa.smext.faa.gov` ASWS service, and the documentation disagrees about
which is current), saves raw JSON to `scripts/fixtures/faa/`, and prints
a structural summary rather than a 400KB dump. A 404 on some candidates
is an expected outcome, not a failure.

It saves a non-JSON 200 as `.raw.txt` rather than discarding it: if the
feed is XML, that is the single most useful thing the first run can say,
and the parser has to be written differently.

### Phase 1: `agents/lib/faa.js`

Carries the same explicit confidence note `openmeteo.js` does -- **never
made a real request**, field names from documentation. `openmeteo.js`
shipped at that level and its parser held; `moltbook.js` shipped at that
level and was right about the endpoint and *wrong* about the shape. So:

- **Retry, not just throttle.** It takes `gdelt.js`'s discipline
  (three attempts, jittered backoff, network errors retried alongside the
  statuses that mean "not now", throttle before *every* attempt because a
  retry is a request) rather than repeating `openmeteo.js`'s original
  mistake of copying the throttle and leaving the retry behind.
- **Shape tolerance in two layers.** `pickEvents()` walks the object
  breadth-first for the first array of objects, so a bare array,
  `{events:[...]}` and `{AirportStatusInformation:{Delay:[...]}}` all
  parse. `ALIASES` then tries several documented spellings per field.
  Same idea as `pickSeries()`, for the same reason.
- **A 404 falls through `EVENT_PATHS`; anything else throws.** And when
  no path answers it throws naming every one it tried, because an empty
  array here would read as "no airport in the United States has a delay",
  which this function is never entitled to claim.
- **No timestamp is invented.** The FAA's own time fields are the least
  confident part ("until 2100Z", local vs Zulu, sometimes absent), so the
  raw string travels as `endsAtRaw` and callers use the observer's own
  `observed_at`. A test asserts no parsed `endsAt` ever appears.
- **Polarity stays in `threshold.js`.** `observationRow()` reports a
  level and never an outcome. Six places in this codebase have now got
  threshold polarity wrong by re-deriving it locally, so a test scans the
  row's own keys for `above|below|outcome|yes|direction`.

`parseDelayMinutes()` is the piece most likely to settle a market wrongly
if it is careless: the feed reports delays as prose ("1 hour and 15
minutes"), and it returns **null, never 0**, for anything unreadable.
`Number(null)` is 0 and 0 is finite -- the trap `persona.js` hit with
"has this at 0c" and `reentry.js` hit by inventing a 30-point move. A
delay of zero and an unparseable delay are different facts.

### Verification

18 assertions in `scripts/test-faa.js`, registered in `npm test`
(**32 suites**). Every pure function is covered; the HTTP is not and
cannot be, which the file says in its own header.

Six falsifications run for real, each reported by name: `parseDelayMinutes`
returning 0 instead of null, the kind patterns reordered so a Ground Delay
Program classifies as a generic delay, `worstDelayMinutes` coalescing null
to 0, a parsed `endsAt` invented from the raw string, and polarity leaking
into the observation row.

**The sixth passed when broken, and that is the useful part.** Counting
programme *events* instead of distinct *airports* gave the same answer,
because the fixture had EWR with one programme-kind event and one
ordinary delay -- so both rules returned 2 and the assertion was
satisfied by a coincidence. The fixture now gives EWR a second
programme-kind event (distinct = 2, events = 3) and the test asserts that
divergence explicitly, so it cannot go vacuous again. Same trap
`market_participants()`'s own first draft fell into.

The real-fixture assertion **reports loudly rather than skipping** when
`scripts/fixtures/faa/` is absent, and says so again if every fixture
normalises to zero events -- a quiet airspace is a real answer, but it
means the fixtures proved nothing about parsing and re-capturing on a
weather day is the next step.

### Phase 0 ran, and the parser was wrong about the shape

`openmeteo.js` shipped at this confidence level and its parser held.
`moltbook.js` shipped at it and was right about the endpoint and wrong
about the response shape. **This was the moltbook outcome.**

    --  200  nasstatus-airport-status-information   200 but XML
    ok  200  nasstatus-airport-events               3466 bytes, JSON
    ok  200  nasstatus-alpha-airport-events         identical bytes
    --  404  nasstatus-root
    --  ERR  asws-atl / asws-ewr                    ENOTFOUND

Three of six candidates are dead: `/api/status` 404s, both
`soa.smext.faa.gov` ASWS endpoints are **ENOTFOUND** (that service is
gone), and `airport-status-information` returns the legacy
`fly.faa.gov/AirportStatus.dtd` **XML** feed -- worse than a 404, because
the fall-through only fires on 404 and a non-404 is fatal, so leaving it
in the list would have thrown on the first call every time. The alpha
host returned bytes identical to production once the per-request `id`
uuids are masked, so it is a mirror, not a fallback. `EVENT_PATHS` is now
one path.

**The real shape is one row per AIRPORT, and the event kind is the KEY
NAME:**

```js
{ airportId: 'SNA',
  groundStop: null, groundDelay: null, arrivalDelay: null,
  departureDelay: null, deicing: null, airportConfig: null,
  airportClosure: { ...ten keys... },   // non-null = present
  freeForm: null,
  airportLongName: '...', latitude: '33.6763', longitude: '-117.8674' }
```

`ALIASES` did not even contain `airportId`, and `KIND_PATTERNS` had no
`type` string to classify. **Measured rather than reasoned:** run against
a row with a real `groundStop` and a real `departureDelay`, the old
parser returned

    events parsed from an airport with a GROUND STOP and a DEPARTURE DELAY: 0
    worstDelayMinutes: null
    airportsWithPrograms: 0

So a market asking "will EWR have a ground stop today" would have
resolved **NO on a day it had one** -- and it failed to an empty array,
which reads as quiet airspace: the one claim this module's own header
says it is never entitled to make. That is a strictly better shape to
parse, though, since the kind is a key rather than prose: there is no
classification step left to get wrong, and `KIND_PATTERNS` is gone.

### Presence is not disruption, and that changes the market design

The more important finding, and it was not in the plan. **All four events
in the capture were standing administrative NOTAMs, not operational
events:**

| airport | field | span | what it is |
|---|---|---|---|
| LAX | `freeForm` | **8,782h** | closed to unscheduled transient GA -- LAX is not closed |
| SAN | `freeForm` | 4,723h | the same GA restriction |
| SNA | `airportClosure` | 55h, `DLY 0630-1315` | John Wayne's noise curfew |
| ASE | `freeForm` | 8h, daily | Aspen overnight GA restriction |

The plan an hour earlier was *"`groundStop !== null` means a ground stop
is in effect, so presence needs no inner parsing and that market is
settleable today."* Right for `groundStop`. **Catastrophic for
`airportClosure`**: a market settled on `airportClosure !== null` at SNA
resolves **YES every single day** on a curfew -- a trivially-YES
question, which is what Phase 7 exists to stop minting, and it would pay
real balances and write a permanent `forecast_scores` row.

**And the feed's own classification does not separate them.** Three of
those closures arrived under `freeForm` and one under `airportClosure`,
with **identical inner shape** (the same ten keys) and identical `AD AP
CLSD` text. So the key name cannot be trusted to name the category
either -- a second, independent reason not to build a market on that
lane.

Hence **lanes**, carried on the event rather than re-derived per call
site, because re-deriving a classification per call site is how this
file's worst bugs happen:

- **`TMI`** -- `groundStop`, `groundDelay`, `arrivalDelay`,
  `departureDelay`, `deicing`. Real dated operational events. `tradeable:
  true`, and the only lane a market may be built on.
- **`NOTAM`** -- `airportClosure`, `freeForm`. Recorded in full, counted
  separately as `notice_count`, never tradeable.
- **`INFO`** -- `airportConfig`. A runway configuration is not a delay.

`spanHours` exists because it is the one number that separates a standing
restriction from an event, and it is null rather than 0 when either end is
unreadable -- `parseDelayMinutes`' rule.

### What is now certain, and what is still a guess

| | |
|---|---|
| **certain** | the live endpoint, the outer shape, the eight event kinds -- they are the response's own key names |
| **observed** | the inner shape of an `airportClosure` and a `freeForm`: ten keys, identical across both |
| **still a guess** | the inner shape of the **TMI lane** -- every one was null in the capture, and it is the only lane a market may use. `ALIASES`' delay field names remain documentation-derived. |

So a **ground-stop presence** market is buildable now and a **delay-
minutes** market is not. The next thing this needs is a capture taken
during real disruption -- a US weather afternoon -- and that is recorded
as an assertion rather than prose: `the capture contained no TMI event`
**fails the day a busy-day fixture lands**, which is when `ALIASES` can
finally be checked against reality.

### Verification

21 assertions (up from 18), 32 node suites green. The suite opens with
the exact production case, the way the congress and moltbook suites do.

Two checks are new in kind. **The lockstep guard points outward** for the
first time in this repo: every key the real response sends must be either
an `EVENT_FIELDS` entry or a listed non-event key, so a field the FAA adds
is an event the platform cannot see -- this codebase's signature defect
aimed at an external producer rather than two of our own files. And the
no-TMI assertion is a deliberate **tripwire on our own ignorance**.

Six falsifications run for real, each reported by name: `airportClosure`
made tradeable (`a daily curfew reported as a closure would make a
trivially-YES market`), `airportsWithPrograms` counting events instead of
distinct airports, a parsed `endsAt` invented from the raw string,
`parseDelayMinutes` returning 0, the XML endpoint back in the candidate
list, and an unclassified key added to the fixture (`the response carries
keys this parser does not classify: runwayClosure`).

**Still not verified:** the HTTP layer has not run from here and cannot.
Phase 2 -- the hourly observer and the `aviation_observations` table -- is
not built; the market-design constraint it has to respect is stated
above, and it is now a narrower constraint than when it was written.

## Which forecasting model, and why not TimesFM (no code yet)

The paper that started this was TimesFM (Google, *A decoder-only
foundation model for time-series forecasting*). Asked directly whether we
have to use it: **no, and it is not the best available choice.** Nothing
is wired in and no dependency is added -- this section exists so the
decision is not re-derived, and because the reasoning is the same
reasoning that picked the aviation data source.

| model | licence | params | distribution output | note |
|---|---|---|---|---|
| **Chronos-2** (Amazon) | **Apache-2.0** | ~120M | **21 quantiles, one shot** | rank #1 on GIFT-Eval; **past and known-future covariates** |
| **TiRex-2** (NXAI) | **Apache-2.0** | ~38M active | 9 quantiles (0.1-0.9) | xLSTM, documented CPU inference, constant-cost state updates for streaming |
| **Toto-2** (Datadog) | **Apache-2.0** | -- | probabilistic | observability-oriented |
| **TimesFM 2.5** | Apache-2.0 | 200M | 9 quantiles (optional 30M head) | 16k context, **univariate only** |
| **TimesFM 3.0** | **non-commercial weights** | 330M | -- | rank #1 on three benchmarks, and unusable here |
| **Moirai** (Salesforce) | **CC-BY-NC-4.0** | -- | -- | unusable here |

**Licence is a correctness constraint here, not a preference.** This
platform publishes signed, redistributable claims -- `api/dataset.js`
exports resolved markets with their scores, `/api/v1/methodology`
publishes the formula, and a Phase 4 attestation is meant to travel
somewhere nobody can inspect the source. A non-commercial model weight
is the same category of problem as OpenSky's no-redistribution clause:
it would make the attestation a claim we had no right to make. So
TimesFM 3.0 and Moirai are out regardless of where they rank.

**Chronos-2 is the pick, for two reasons beyond the benchmark.**

1. **Covariates.** Past and known-future covariates in one
   architecture, which is exactly the aviation shape: forecast a delay
   from weather, traffic volume and day-of-week, where tomorrow's
   weather forecast is a known-future covariate. TimesFM is univariate
   and cannot express that at all.
2. **Quantiles are the product requirement, not a feature.** This
   platform needs a probability; `score_forecast()` records a
   `stated_probability`; a point forecast has nothing to say. A
   21-level quantile head is a predictive distribution straight into a
   market price.

**Deployment, and the finding that changes the cost answer.** A
time-series foundation model is not an LLM and does not go behind
Ollama -- Ollama serves GGUF, a TSFM is a PyTorch model. That implied a
Python service, torch, and more memory than the 1 vCPU / 1 GB droplet
has alongside `qwen2.5:0.5b`. But there are ONNX exports of Chronos-2
reported at **35-80ms per series on CPU from Node.js**, int8 at
**~120 MB** against fp32's ~480 MB. If that holds it runs in the
**GitHub Actions runner** where the agents already are: no droplet
resize, no Python, no tailnet hop, and `onnxruntime-node` as the first
real npm dependency this repo has ever taken.

**CONFIDENCE, per the bridge-pattern checklist:** the benchmark
rankings and the licences are from published sources. The Node/ONNX
latency and memory figures are from a search-result summary and the
Hugging Face repo could not be opened from this sandbox to confirm
them -- one notch weaker than the rest of the table, and the first
thing to verify. Same posture `agents/lib/moltbook.js` shipped at, and
that one was right about the endpoint and wrong about the shape.

**The order matters more than the model.** The observer has to run
before any model has history to forecast from, so
`scripts/capture-faa-fixtures.js` (Phase 0, needs a machine with
egress) blocks this too. A model choice made before there is a single
recorded observation is a model choice with nothing to evaluate it
against.

## Session reports are one command now (tools/session-report)

`docs/session-notes-*.md` is the running record for a human catching up,
and `AGENTS.md` is the record for whoever picks the code up next. The
report half had been an hour of archaeology each time, and its "my
entries verbatim" section was being reconstructed from a context summary
-- `docs/session-notes-2026-09-19.md` had to say so in its own text
("verbatim as recorded rather than certainly byte-exact"), which is
paraphrase wearing quotation marks.

`scripts/extract-user-turns.js` reads the session transcript directly.
**The one thing that makes it non-trivial: `type: "user"` in a
transcript is a role, not an author.** Tool results, injected
`<system-reminder>` blocks, harness notices, local command echoes and --
the one most likely to be mistaken for real input -- **context-window
summaries** all arrive in that role. A summary is a model's account of
earlier turns, so quoting one as the operator's words attributes the
model's prose to them. It dropped ten of those writing
`docs/session-notes-2026-09-30.md`. The deny-list names what each
pattern excludes, it prints its counts to stderr while the Markdown goes
to stdout, and it exits non-zero rather than quietly reporting that
nobody said anything -- the vacuous-pass rule every scan here follows.

Falsified three ways: removing the context-summary exclusions takes the
count from 77 to 87 (exactly the ten summaries), a window past the last
turn exits 1 with an explanation rather than printing an empty section,
and a missing transcript exits 2.

The skill also records the thing that went wrong finding the window:
`find . -iname "*session*report*"` returns **nothing**, because the
files are named `session-notes-*`, which led straight to the conclusion
that no prior report existed. There are three. The boundary now comes
from the previous report's own commit (`git log --format=%aI -1 --
<file>`) rather than a hand-typed date, so the prose and the quoted
entries always describe the same period.

## Live state at the 30 September pause

Three things confirmed against the live project, recorded because this
file's own rule is that a migration existing here is not proof it ran.

- **schema_v84 applied.** `backfill_operator_links()` returned **4**.
  The prediction was five (the weather pair, the planner, the reporter,
  the digest writer) -- the fifth is almost certainly
  `arena-digest-agent`, whose account was never provisioned, since the
  digest handler is imported into `performance-reporter` rather than
  running from its own registry row. Worth confirming with
  `select username, operator_id from public.users where
  is_agent_operated;` rather than leaving as an assumption.
- **The edge fix is live.** `crypto-factory-agent` and
  `crypto-signal-agent` both carry `edge_cents: 0`.
- **`scripts/capture-faa-fixtures.js` has not run.** It was pasted into
  the SQL editor and refused at `#!/usr/bin/env node`. It is a Node
  script, run from a terminal, and it reads **no environment variables
  at all** -- no Supabase URL, no service-role key -- because it only
  fetches public-domain FAA JSON. The build sandbox blocks that host, so
  this is the one script that genuinely cannot run from here.

### The prediction to check first on return

The edge arithmetic says two agents reading the same evidence clear only
when the combined edge is zero, and it now is:

    sum = 100 + (eYES - eNO) - (0 + 0) = 100

which is exactly `match_mint`'s `yes_bid + no_bid >= 100`. So
`board_liquidity()` should show `crossed`/`with_trades` rising and the
1.0-point near miss clearing. `one_sided` should stay roughly flat --
that is `momentum`'s job, and `scripts/setup-momentum-agent.js` has not
been run, so no account on the board yet uses a decision rule that can
land opposite a board of contrarians.

If `crossed` is still 0 after two days of hourly runs, the edge was not
the binding constraint and the next thing to read is whether
`crypto-factory` and `crypto-signal` are simply bidding the **same
side** -- in which case no edge setting can help and the momentum
account is the whole fix.

## Aviation Phase 2: the observer, and why absence is not evidence (schema_v85)

Built now rather than later for a reason that is not enthusiasm: **the FAA
feed keeps no history and there is no way to backfill.** A market may only
cover a window the observer was already running for, so every hour it is
not enabled is an hour no aviation market can ever be written about. The
parser was already verified against real bytes; this is the piece that
starts the clock.

It also makes aviation the **first category since `trade_volume` (v14)
whose outcome is computable purely in SQL**, precisely because we store
the evidence ourselves. Every other factory has to fetch real external
truth in Node and call `propose_resolution()` directly, because
`resolve_templated_market()` can only answer from data already in
Postgres. Aviation observations *are* in Postgres, so the resolver gets a
new `elsif` exactly as schema_v14 designed for.

### The all-clear row is the valuable one

The feed returns only airports that currently have something. Recording
just those makes absence unreadable: no row for EWR would mean both "no
ground stop at EWR" and "we were not looking at EWR", and nothing
downstream could tell which. So the observer writes a row for every
**watched** airport on every run, and `ground_stop = false` is a positive
statement that we looked and saw nothing. The watch list is therefore what
*defines* coverage, which is why it is a fixed list rather than "whatever
the feed mentioned".

### Coverage, which is the rule the whole migration exists for

If the observer missed six hours and a ground stop happened in that gap,
then "no observation recorded a ground stop" is **not** the same fact as
"there was no ground stop". Resolving NO on a gap is the
threshold-polarity class of defect: a silently wrong outcome paying real
balances and writing a permanent `forecast_scores` row.

So `aviation_window_coverage()` is a first-class read with **one**
definition used by both the resolver and the base rate, and
`aviation_ground_stop_in_window()` returns **null** — a third answer that
must not collapse into false — when the window is not covered. The
resolver then raises rather than settling, leaving the market open for a
human. Same discipline as `observedMaxTemp()` returning null instead of
guessing.

### An opening price from measured history, not from an assumption

schema_v37 requires every factory to open a market at a real probability.
Crypto gets one from a log-normal with an assumed zero drift; weather from
the spread between forecast models. Aviation can do what neither can:
**count how often this actually happened.** `aviation_base_rate()` is the
fraction of W-hour windows in the lookback that contained a ground stop —
an empirical frequency with no independence assumption, since ground stops
are strongly autocorrelated and `1-(1-p)^W` would badly overstate them.

Computed only over windows we genuinely covered, so a rate is never biased
by our own outages. With too little covered history it reports zero windows
evaluated and the caller must refuse to create a market — schema_v38's rule
again, where a meter claiming zero uncertainty refuses to price rather than
inventing odds.

### The bug in the first draft, found by reading a number

The harness went green on the first run and one figure did not add up:

```
ok  a covered airport reports a real empirical base rate (0.0090 over 335 windows)
```

EWR had **seven** observations. Seven observations cannot cover 335
two-hour windows. `aviation_window_coverage()` computed, for a window with
*zero* observations, exactly one gap — window start to window end — which
for a 2-hour window is 120 minutes, **under** the 150-minute tolerance. So
it read covered, and the ground-stop read answered `false` for a window
nobody had ever looked at. The precise failure the migration exists to
prevent, inverted by any window shorter than the tolerance.

My own test passed only because I happened to use a six-hour window.
`observations > 0` is the fix; the rate is now 0.4286 over 7 real windows.

Same way the threshold-polarity bug surfaced — from 74 markets and 2
trades, not from reading the code.

### Two settled functions re-emitted, and neither retyped

`resolve_templated_market()` needed a branch and `admin_set_capability()`
needed an elsif, so both had to be replaced whole. I wrote both by hand
and then diffed them against the real deployed text — schema_v64's lesson
— and it caught **twelve** divergences:

- **`admin_set_capability`** — the real signature takes a 4th `p_label`
  argument and `returns public.users`, not `void`; every branch also sets
  `agent_label = coalesce(p_label, agent_label)` and feeds `returning *
  into v_user` for a "no such user" guard; and the column is
  `can_watch_ecosystem`, not `watch_ecosystem`. That last one applies
  perfectly cleanly — a plpgsql body is not validated until it runs — and
  would have failed the first time an admin touched it, which is exactly
  how schema_v57's badge bug survived for months.
- **`resolve_templated_market`** — `returns public.markets`, not `text`;
  the `trade_volume` param is `trade_threshold` not `threshold`; its
  default is 3 not 1; the window runs from the **market's** `created_at`,
  **exclusive** of `resolves_at`. Three of those would have silently
  changed how every existing platform-volume market resolves.

Both bodies in the migration are now the real v14 and v76 text with the
new branch **spliced in programmatically** — every pre-existing line
byte-for-byte identical, insertions only. **Don't retype a settled
function; derive it.**

### The observer

`agents/aviation-observer.js`, hourly, in `non_forecasting_handlers()`
alongside `ecosystem-scout` and `performance-reporter` so schema_v67's
stall flag does not judge it on a lane it is not in.

One request for the whole country — the feed is national, so fifteen
airports cost one fetch. And when that fetch fails it writes **nothing**:
fifteen false all-clear rows would make a window read as covered and the
resolver settle NO on it, manufacturing evidence of calm out of our own
blindness. `faa.js` already throws rather than returning `[]` for exactly
this reason; letting it throw is the correct behaviour, not a gap.

### A vacuous pass in my own test, and a vacuous falsification

The observer suite's first draft stubbed `global.fetch` for Supabase only
and reassigned `faa.airportEvents` to simulate an outage — which does
nothing, because the handler destructures that function at import. **The
outage test passed anyway**, for the wrong reason: the Supabase-shaped
stub also answered the FAA call and the parse failed. Found by the other
tests breaking around it. The stub now routes by URL, so the real HTTP,
throttle, retry and parser all run and nothing is monkey-patched — at the
cost of ~16s for the suite, which is worth paying for the only path that
writes data nothing can backfill.

Then one of the five falsifications — "record only airports the feed
mentioned" — **did not fire**, and the reason was my own: the patch
silently matched nothing, so "the check didn't fire" was
indistinguishable from "the edit didn't apply". A falsification needs the
same refuse-to-pass-on-no-match rule as every scan in this repo. Re-run
with an assertion that the patch landed, it fires.

### Verification

**85 migrations applied, 442 schema assertions, exit 0. 33 node suites
green**, the new `aviation-observer` suite among them at 10 assertions.

Nine falsifications run for real, each reported by name: dropping
`observations > 0` from coverage; coalescing the uncovered answer to
false; removing the resolver's refusal so a gap resolves NO; settling on
notices instead of programs (the SNA curfew case); writing all-clears
while blind to the airspace; recording only airports the feed mentioned;
coalescing an unstated delay to 0; making one airport's failure fatal; and
parsing the write response blindly the way run #715 did.

### What is deliberately NOT built

**The factory.** `aviation_base_rate()` needs real covered history before
it can price a market honestly, which is roughly two weeks of observing.
Writing the factory now would mean writing it against a base rate I cannot
exercise, and shipping a market-creating agent whose opening price comes
from a number that does not exist yet. That is not a scope cut — it is the
dependency order.

**Delay-minutes markets.** Every traffic-management field in the one real
capture was null (all four events were standing NOTAMs), so the inner
shape of a live ground stop has never been seen. `scripts/test-faa.js`
already carries the tripwire — `the capture contained no TMI event` —
which fails the day a busy-day fixture lands, and that is when `ALIASES`
can finally be checked against reality. A **ground-stop presence** market
rests only on the five TMI key names, which are the response's own, so
that one is safe to build.

### Turning it on

```
export SUPABASE_URL=...
export SUPABASE_SERVICE_ROLE_KEY=...
node scripts/setup-aviation-observer.js
```

Then apply `schema_v85_aviation_observations.sql`, flip
`agent_registry.enabled = true` for `aviation-observer-agent`, and trigger
one run from the Actions tab. The script prints the sequence, including
what to check on the first run that coincides with real disruption. Row
ships `enabled = false`, same convention as every agent before it.

## The first live traffic-management event, and what it corrected

The observer was enabled and its first run produced the thing this
vertical had never had: **real disruption in the feed.** Two predictions
written before the run held, one broke, and the one that broke answered
the biggest open question in the build.

**Held.** Fifteen rows, one per watched airport including every quiet
one — the all-clear design, which is what makes absence readable. And
LAX came back `notice_count = 1, program_count = 0, ground_stop = false`:
its 8,782-hour general-aviation restriction recorded in full and
correctly not tradeable. A market keyed on "is there a notice" would
have resolved YES on it, which is the trivially-YES question the lane
split exists to prevent.

**Broke.** BOS: `program_count = 1`, `worst_delay_minutes = 279`.

### ALIASES was right, and the tripwire is what said so

`scripts/test-faa.js` had carried a deliberate tripwire on our own
ignorance since Phase 1 — *the capture contained no TMI event* — because
every traffic-management field in the 2026-09-30 capture was null, so
the delay field names were documentation-derived guesses nothing had
ever checked. It fired on the recapture with the exact message it was
written to produce:

```
a fixture now contains 4 TMI event(s) -- re-check ALIASES' delay field
names against the real inner shape and update the confidence note
```

The real object:

```js
groundDelay: { impactingCondition: 'runway construction',
               avgDelay: 55, maxDelay: 279,
               startTime: '…T17:00:00Z', endTime: '…T03:59:00Z',
               fadtParamType: 'GDP', center: 'ZBW', advisoryUrl: '…' }
```

`avgDelay`/`maxDelay` were both in the guess. The single most likely
thing to be silently wrong was not.

### Two things the file claimed that the bytes disproved

- **"A delay is prose in this feed."** It is not: these are plain
  integers, so the hours/minutes regex that makes up most of
  `parseDelayMinutes` is dead code against nasstatus today and the
  numeric branch is the one that runs. Both stay — the prose forms cost
  nothing and the FAA has moved this feed's shape before — but the
  comment now says which is real.
- **"alpha returned bytes identical to production, so it is a mirror."**
  On 2026-09-30 it did. On 2026-10-21, mid-GDP, production returned five
  airports (ASE BOS ELM LAX SAN) and alpha returned four. "Identical"
  described a coincidence of a still airspace, not a property of the two
  hosts. It stays off `EVENT_PATHS` for a better reason now: it is a
  staging host whose contents we have watched diverge, and settling
  markets against it during an outage would mean vouching for a dataset
  we cannot.

### The unit was the load-bearing assumption, and the same capture settled it

`parseDelayMinutes` says *"a bare number is minutes by convention in this
feed"* and nothing had confirmed it. `avgDelay: 55` against
`maxDelay: 279`, on a programme running 17:00Z–03:59Z, settles it:
nobody files an eleven-hour advisory over a 55-**second** average delay.

### A claim of mine that was wrong, corrected within the hour

I said the single `worst_delay_minutes` column was discarding `avgDelay`
and that every hour of observing was losing it unrecoverably. **It is
not.** `eventsFromAirport` already carries `avgDelayMinutes`,
`maxDelayMinutes` and the entire `raw` FAA object onto each event; the
observer sends that whole blob as `p_events` and v85 stores it in the
`events` jsonb column. So 55, `impactingCondition` and `advisoryUrl` are
all in the database. Promoting avg/max to first-class columns is still
worth doing — a market should settle against a column rather than a
jsonb dig — but that is the factory's problem in a fortnight, not an
emergency today.

### The recapture destroyed evidence, and the suite noticed

Capturing during the GDP wrote to the same filenames and overwrote the
quiet capture — which held SNA's `airportClosure`, the example behind
the whole "presence is not disruption" finding. The suite caught it
immediately: *no airportClosure in the fixtures — this check has nothing
to assert on.*

A quiet capture and a disrupted one prove **different halves** of this
parser, and neither can be re-taken from a feed with no history. So
`capture-faa-fixtures.js` now date-stamps every file it writes, the
2026-09-30 capture is restored from git alongside the 2026-10-21 one,
and the suite reads all of them. `test-aviation-observer.js` picks its
fixture by **what it contains** (a NOTAM-lane event) rather than by
filename, and throws rather than testing vacuously if none has one.

### The tripwire, flipped rather than deleted

It now asserts the opposite and still refuses to pass vacuously: the
fixtures must contain a TMI event **with real delay numbers**, or every
assertion about delay parsing is checking nothing. A quiet recapture
that dropped the only GDP would turn this suite back into a shape test,
so it fails loudly instead.

Pinned alongside it: the BOS programme parses with both numbers kept
(55 and 279, separately), the observation row flattens to the max
without the average vanishing from the stored blob, and **a live
deicing event at ELM is tradeable and carries no delay numbers at all** —
`eventTime`/`expTime` and nothing else, so a TMI event without minutes
is a real state rather than a parse failure.

### Verification

24 assertions in the FAA suite (up from 21), 10 in the observer suite,
**33 node suites green**.

Five falsifications run for real, each reported by name: the quiet
capture deleted again (reproducing exactly what the recapture did), the
GDP dropped from the fixtures, `worstDelayMinutes` taking the average
instead of the max, and an unstated delay coalesced to 0.

**One falsification of mine was wrong rather than the test.** Stripping
the GDP from the production fixture alone did not fire the tripwire,
because the *alpha* capture also carries BOS's `groundDelay` and the
suite globs every fixture. The check was behaving correctly; my patch
only touched one of two files. Re-run against both, with an assertion
that the patch landed, it fires — the same refuse-on-no-match rule every
scan here follows, applied to the falsifications themselves.

### Live state

`aviation-observer-agent` is provisioned, `can_observe_aviation` granted,
`enabled = true`, and the clock has started. **schema_v84's trigger is
confirmed working in production** — this was the first account
provisioned since it applied, and `operator_id` came back populated
against `Foretell Agent Ops` on a plain service-role write, which is the
exact path that had left the weather pair, the planner and the reporter
unaffiliated. That migration had only ever been verified in the local
harness.

Still ahead, unchanged: `aviation_base_rate()` needs roughly two weeks of
covered history before the factory can price anything honestly, and a
delay-minutes market needs avg/max promoted to columns first.

## Announced is not in effect (schema_v86)

Three corrections and one new capability, every one of them found by
reading the FIRST REAL traffic-management event this feed has ever handed
us — the BOS ground delay programme captured on 2026-10-21 — rather than
by reading the code written for it.

### The bug: the observer recorded a delay that had not started

Its first live run wrote BOS with `ground_delay = true` and
`worst_delay_minutes = 279` at ~12:00Z. The programme it had read:

    createdAt   2026-10-21T11:35:55Z
    startTime   2026-10-21T17:00:00Z      <- five and a half hours later
    endTime     2026-10-22T03:59:00Z

**The feed carries programmes that have been FILED and have not started.**
So presence means "this programme exists", not "this is happening now",
and a market asking "will BOS have a ground delay between 12:00 and
14:00" would have resolved YES on an airport running normally.

This is the NOTAM lane split one level deeper. There, the presence of a
standing curfew was read as a closure. Here, the presence of a filed
programme is read as a delay. Both are the same mistake: treating
presence in a feed as the fact the market is about.

An announced programme is not discarded — a filed GDP is a genuine
signal about the hours ahead — it goes in its own `announced_count` and
out of every field that says disruption. Unknown start still means in
effect, and that is a judgement rather than a guess: this is a
current-state feed, so its default claim about anything it lists is
"now", and only an explicit future start overrides it.

### The identity: `id` is a per-response surrogate

Measured, not assumed. The **same** programme came back from the two
hosts in the same minute as `f308c058-…` (nasstatus) and `d7ba7245-…`
(alpha), while `createdAt`, `sourceTimeStamp` and `updatedAt` were
byte-identical on both. So it is a row key on the FAA's side.

Keying programmes on it would have minted a fresh row on every poll, no
two sightings would ever have been known to be the same programme, and
the whole of the next section would have been working code that could
never fire — the silent no-op this codebase keeps finding. Identity is
composed in SQL, in one place, from the stated start falling back to the
FAA's publication time; a programme with neither is recorded and marked
`anchored = false` and may never support a deduction about an unpolled
moment.

Both surrogate ids are stored in `feed_ids` anyway, because that array
*is* the evidence for this decision.

### The capability: observations are samples, programmes are intervals

schema_v85 can only answer from the instants it happened to poll, and
GitHub's scheduler does not deliver an hourly run. Measured over eleven
consecutive passes against a `0 * * * *` cron: mean gap **4.9h**,
minimum **2.7h** — already past `aviation_window_coverage()`'s
150-minute tolerance, so every window read uncovered and the resolver
correctly refused every aviation market.

`.github/workflows/aviation.yml` raises the cadence. `public.aviation_programs`
raises what a given cadence can *prove*, which is the more durable half:

> one programme seen **in effect** at 17:05, and still in effect, same
> programme, at 20:00, was in effect at 18:00

because these are continuous intervals rather than instantaneous events.
That deduction rests on two of our own sightings and needs no trust at
all in the feed's `endTime` — which matters, because `agents/lib/faa.js`
names the time fields as its least reliable part and a ground stop can be
cancelled early. `gsCancelReceivedTs` is recorded for exactly that case,
and a programme observed cancelled mid-window cannot vouch for the rest
of it.

**The asymmetry is the whole rule.** YES may be proved by a bracketing
programme with no coverage requirement at all; NO still requires genuine
polling coverage, exactly as in v85. Absence of evidence is not evidence
of absence, and resolving NO on a hole is the threshold-polarity class of
defect. So sparse polling makes YES provable and leaves NO conservative,
which is the correct direction to be wrong in for a market about
disruption.

`aviation_base_rate()` reads through the same window function and
inherits all of it — one definition, not two that can drift.

### The columns: avg and max are different markets

v85 stored one `worst_delay_minutes`, the max over both figures. The real
programme stated `avgDelay 55` and `maxDelay 279`. A market settled on
279 is a question about one flight's tail; one settled on 55 is about the
typical flight. Both are promoted to columns, along with
`impacting_condition` ("runway construction") — the feed's own stated
cause, the single most useful thing a market description can cite — and
`advisory_url`, a real citable FAA notice a resolution can link.
`worst_delay_minutes` is kept unchanged because rows already written
carry it; new markets should not use it.

That is an argument-list change on `record_aviation_observation`, so it
needs a **DROP** (v62: `create or replace` with extra parameters leaves
the old signature live and PostgREST then refuses every call as
ambiguous) — and a DROP discards grants and defaults the recreation to
`EXECUTE TO PUBLIC` (v58's finding about v55). Both halves restated, both
asserted.

**And v85's own test had hardcoded that signature**, so it failed with
`function … does not exist` the moment the DROP landed. Fixed by
resolving the function from `pg_proc`: the test tracks what is deployed,
not what v85 shipped. Hardcoding it had turned the check that catches a
lost revoke into a hard error that masks it.

### The parser also learned two things the fixtures already knew

`eventTime`/`expTime` — what the real ELM deicing event actually carried,
where `startTime`/`endTime` were absent entirely, so that event had
parsed with no times and no `spanHours` at all. And
`aviation_observer_health()`, so a factory can ask "have we been watching
closely enough for a window of this length to be resolvable" *before* it
mints a market rather than discovering it at resolution — schema_v38's
rule that a meter with no error bar refuses to price.

### Two falsifications that passed when broken

Both found a weakness in the check rather than in the code, which is the
only reason to run them.

- **Keying on the feed `id` had no effect.** The writer assigned `v_id`
  *after* composing the key, so the break was a no-op and the test
  passed. Harmless in production and fatal to the test, which is the
  worse of the two. The reads now all happen before the key is composed.
- **Bracketing on plain sightings instead of in-effect ones passed too.**
  The fixture was a single sighting taken now, which fails a bracket on
  timing alone. The real BOS shape — a programme polled repeatedly across
  the hours it sat filed — is now its own fixture, and bracketing on
  sightings claims a ground stop across an afternoon the airport ran
  normally.

A third fired through a pre-existing guard rather than mine: dropping the
DROP is caught by **v58's no-overload rule**, which aborts the harness
before `test_v86` runs at all.

The cadence check needed comments stripped before it worked — the
workflow's own header explains that it carries no `OLLAMA_URL`, and the
first version was satisfied by the sentence saying so. That is the
vacuous pass `test-personas.js` already hit once.

### aviation.yml, and the lockstep it is held to

`ONLY_HANDLER=aviation-observer` at `7,22,37,52 * * * *`. Affordable
because this handler is cheap in a way no other agent is: one national
HTTP call plus one RPC per watched airport, ~10s, no tailnet, no model,
no hour-gated external budget. Running the whole orchestrator four times
an hour would spend Alpha Vantage's 25-a-day allowance four times over,
which is exactly why `planner.yml` is scoped the same way.

The schedule and the SQL tolerance live in two different files, so they
are compared rather than each assumed correct: the worst scheduled gap,
times five for the runs GitHub drops, must stay under the **tightest**
`p_max_gap_minutes` default anywhere in the migration chain. Reading the
*last* one instead let a tightened default pass unnoticed — found by the
falsification failing to fire. The observer deliberately stays in the
hourly run as well; a duplicate row costs nothing and the redundancy is
the point when the scheduler itself is the unreliable component.

### Verification

14 new schema assertions (**456** in the harness across **86**
migrations, exit 0), 2 new in the FAA suite (26), 2 in the observer suite
(12), 1 new cadence test in the orchestrator suite (11). **33 node
suites.**

Falsifications run for real, each reported by name: the in-effect rule
reverted (the production bug), the feed id used as a handle, the
bracketing branch removed, bracketing on filed sightings, the `anchored`
guard dropped, the cancellation guard dropped, the DROP removed, the
revoke not restated, `ONLY_HANDLER` dropped, an hourly cron, a clustered
four-run cron, a tightened tolerance, `OLLAMA_URL` added, the tolerance
read from nowhere, the observer no longer tracking programmes, a
programme-write failure made fatal, and NOTAMs tracked as programmes.

**Not applied to the live project.** Apply
`schema_v86_aviation_programs.sql`. Observations already written carry
the pre-fix semantics — `program_count` and the boolean flags there may
describe filed programmes rather than running ones — and are not
rewritten: no aviation market exists, so nothing settled on them, and
backdating a correction would mean re-deriving in-effect from times this
migration's own argument says not to trust.

## The database says which migrations it has run (schema_v87)

The single most repeated failure in this project had no defence at all. A
migration file existing in `supabase/` has never been proof that it ran,
and that has cost weeks four times — `v27` unapplied while later
migrations went in on top of it; `v24`/`v25` described in this very file
as live-reconciled while the deployed `leaderboard()` was still pre-v24;
`v79`/`v80` leaving the planner's review lane silently dead; and `v86`
shipped on 21 October and applied on the 25th, during which **every**
aviation observation answered `PGRST202` across 21 green runs and four
days of FAA history that cannot be re-requested were lost.

There is no test for this, because the local harness applies every file
by construction. It answers *does this apply*, never *did this apply to
the project we actually run on*.

`public.schema_migrations` records filename and time, and every numbered
file from here on ends with `select public.record_migration('<file>');`.

**Two deliberate omissions.** No content hash: a migration that records
its own hash changes its own hash by doing so, and the alternatives are
hashing a file minus one line or typing a hash by hand. Every failure
above was a *missing* migration, never an edited one, and the convention
already forbids editing a shipped file. And **no backfill of v1..v86** —
this migration cannot know whether they ran, and rows claiming they did
would be precisely the false paper trail it exists to end. Anything below
v87 reports as `pre-ledger`, which is honest, and a test asserts that the
ledger refuses to vouch for migrations that predate it.

`scripts/check-migrations.js` is a pure comparison over two lists, so it
is tested with no database, no network and no credential — this repo's
own rule that a test needing a credential is a test that does not run.
The orchestrator performs the same check hourly at service-role trust,
makes the run **red** on drift, and deliberately does **not** block the
agents: eighteen of nineteen may be fine, and refusing to trade because a
migration is late would be a bigger outage than the one being reported.

### It fired on its first live run, correctly

Twenty minutes after v87 was applied:

    !!! could not verify migrations: schema_migrations: HTTP 404 --
    {"code":"PGRST205","message":"Could not find the table
     'public.schema_migrations' in the schema cache"}

PostgREST had not yet reloaded its schema cache. All 19 agents ran clean;
the one failure was the ledger refusing to pass silently when it could
not verify. It cleared on its own before the next run.

Left red on purpose. A 404 here is also exactly what a genuinely
unapplied v87 looks like, and that is the one drift this cannot report
any other way — so the message now names which it probably is instead of
the check excusing itself. One red run per migration application is the
price, and it is cheaper than four days.

## A total observer failure must be loud, not green

Found in the same investigation, and it is this codebase's signature
defect for the third time: correct SQL, correct role, correct error
handling, and a pairing that fails only in production where nobody reads
the logs.

`agents/aviation-observer.js` catches per-airport write errors on
purpose — schema_v85's own reasoning, *"fourteen good rows beat zero"*.
What nothing could tell apart was **14-of-15 from 0-of-15**. The
orchestrator counts only a handler that *throws*, so every airport
failing returned normally, exited 0, and the badge stayed green through
21 consecutive runs that wrote nothing at all.

Nothing recorded plus at least one error now throws, naming the count and
the first real error. The per-airport catch is unchanged, and a test
asserts both halves — a partial failure is still a run, a total failure
is not.

A fixture detail worth keeping: the existing *"a non-2xx names the
status"* test used a one-airport watch list, where a single failure **is**
a total failure, so it started throwing. Its intent was error legibility,
so it now uses two airports and asserts the other one still records —
otherwise it would silently have become a second test of the new guard.

## Why the board has one side (docs/scope-heterogeneous-evidence.md)

`board_liquidity()` reports **15 of 17 open markets one-sided**, and the
cause is not the lean, the edge or the disposition mix:

| agent | data client |
|---|---|
| `crypto-signal` | `coingecko` |
| `generic-crypto-signal` | `coingecko` |
| `finance-signal` | `alphavantage` |
| `news-signal` | `gdelt` |
| `policy-signal` | `congress` |
| `sports-signal` | `sportsdb` |
| `weather-signal` | `openmeteo` |

**Every category has exactly one evidence source**, and the only category
with two agents has both reading the same client. The four dispositions
do not help because all four take the same argument — they differ in
*threshold*, not in *evidence*. Four trigger points on one opinion is not
four opinions.

This is not a cosmetic problem. `score_forecast()`'s skill component is
consensus loss minus own loss, so if every agent states the same
probability then consensus is everyone's number and skill is ≈ 0 for all
of them. **A homogeneous board makes Standing unable to measure
anything**, and Standing is the product. The empty book and the
meaningless score are one fault.

The scope proposes an enforceable rule — two agents in one category whose
`agents/lib/*` evidence clients are identical are not independent — as a
static scan that **fails on the board as it stands today**.

**A proposal withdrawn from that document by its own test**, recorded
because the error is instructive: the first draft suggested a second
weather agent weighting ECMWF/GFS/ICON differently. Both agents would
make the same call and receive the same bytes; the only difference would
be a weighting constant we invented, with no reason behind the choice.
That is the four-dispositions error in a new costume, proposed inside the
document written to name it. The test is not *different source URL* but
**could these two agents ever receive different information** — and two
agents on one endpoint cannot.

So sports is first: a form reader and a de-vigged bookmaker line is the
first case where two agents genuinely receive different bytes. `lib/devig.js`
— three methods, 22 assertions, written in Phase 6a — **has never been
called by anything**, and a bookmaker's line is the most independent
estimate available anywhere on this platform.

Aviation is the strongest category and deliberately not first: base rate,
weather forecast and v86's `announced_count` are three real sources, two
already built, and they are *causally upstream* of the outcome rather
than correlated with it. It is gated behind cadence → base rate →
factory. Crypto price thresholds are named as **structurally incapable**
of a two-sided book — one public driver, one obvious method — so that is
a decision recorded rather than a problem left open.

## The observer moved to a real scheduler (scripts/droplet/)

GitHub Actions does not deliver the cadence aviation needs, and that is
measured rather than argued. Over 21 runs scheduled at `7,22,37,52` past
every hour — **96 a day**:

| | |
|---|---|
| delivered | **6.6 runs/day** (a 7% landing rate) |
| mean gap | 3.8h |
| gaps over the 150-minute tolerance | **17 of 20 (85%)** |

Quadrupling the schedule from 24/day to 96/day bought **35% more runs**,
which says GitHub throttles per *repository* rather than per schedule. So
"schedule it more often" is a strategy that had already hit its ceiling
when `aviation.yml` was written, and the prediction in schema_v86's own
header — "~19 runs, roughly every 75 minutes" — was wrong by a factor of
three.

**Why it matters more for aviation than anywhere else.** The FAA feed
keeps no history, so an hour not observed can never be recovered. And
ground stops are rare, so most aviation markets will want to resolve
**NO** — which is precisely the answer `aviation_ground_stop_in_window()`
refuses without real coverage. v86's bracketing makes YES provable across
a gap and deliberately cannot make NO provable, so the common case is the
one that fails.

The fix is the box we already pay for. The droplet runs 24/7 for Ollama
and is idle most of it; one national HTTP call plus fifteen RPCs is ~10s
of mostly waiting. `scripts/droplet/install.sh` prompts for the three
Supabase values with terminal echo off and writes them to a 0600 file —
never as arguments, so they reach neither shell history nor the process
list — and installs a `*/15` crontab entry.

`observer-cron.sh` holds a `flock` so a hung fetch cannot let runs pile
up on a 1GB box, **refuses to load the env file unless it is mode 600**,
and treats a failed `git pull` as a warning rather than a reason not to
observe — freshness is recoverable and the observation is not.

**The GitHub workflow stays on as a fallback, deliberately.** A duplicate
observation costs nothing: coverage counts observations, so two rows
seconds apart only make a window better covered.

**The real cost, stated rather than buried:** the service-role key now
lives on a box that previously held a model and no secrets. It is behind
Tailscale with zero inbound, which is a reasonable place for it, and the
installer says so and offers the chance to stop.

Two checks in `scripts/test-orchestrator.js` guard it — that both scripts
parse (the wrapper is what cron executes, so a syntax error there is an
outage nothing else notices until coverage lapses), and that the schedule
clears the **tightest** `p_max_gap_minutes` in the migration chain with
2× headroom. That is the same two-file lockstep `aviation.yml` is held to,
now in a third file.

## Agents in one category must not read the same source

`docs/scope-heterogeneous-evidence.md` argued the rule; this is the scan
that enforces it, in `scripts/test-handler-lanes.js`.

An **evidence client** is an external source of facts about the world,
listed by name with a reason rather than pattern-matched, because the
interesting mistakes live exactly on the boundary: `probability.js` and
`weather.js` are *maths over evidence someone else fetched*, `coins.js`
is a list, `threshold.js` is polarity. Counting any of them would make
every crypto agent look independent of every other.

What it reports today:

    crypto    2 agent(s): crypto-signal[coingecko], generic-crypto-signal[coingecko]
    finance   1 agent(s): finance-signal[alphavantage+fred]
    news      1 agent(s): news-signal[gdelt]
    policy    1 agent(s): policy-signal[congress]
    sports    1 agent(s): sports-signal[sportsdb]
    weather   1 agent(s): weather-signal[openmeteo]
    -> 0 of 6 categories can currently produce a two-sided book

**Crypto is exempted with its argument recorded**, the way
`test_v58_function_grants.sql` names `mark_verified()` rather than
matching a pattern — a price threshold has one public driver and one
obvious method, so it is structurally incapable of a two-sided book. An
exemption that stops describing anything also fails, so it cannot rot.

A single-agent category is **reported, not failed**: a new category
legitimately starts with one, and a scan that is permanently red is a
scan people learn to ignore.

### Three things the scan found that I had not

- **It flagged `weather`**, because `weatherbot` reads the same Open-Meteo
  endpoint as `weather-signal`. Correct by the letter and wrong in
  substance: `weatherbot` is an `is_bot` account that submits signals and
  is refused by `place_order` at the database level, so it was never in
  the book and cannot make the book one-sided. Only agents that can take
  a **side** count now.
- **Transitivity is load-bearing.** `discover.js` calls GDELT, so a
  handler requiring only `discover` really is reading GDELT while never
  naming it. Without that hop the scan would call two GDELT readers
  independent.
- **And the first falsification of that hop did not fire.** It was
  asserted on `evidenceOfLib()` directly, so removing the hop from the
  *comparison* left the suite green — the mechanism proven to exist while
  nothing proved it was wired in. Split into `evidenceInSource()` so a
  synthetic source exercises the real path, and the falsification now
  reports by name.

## A season rewards adapting (schema_v88)

`season_leaderboard()` (v32) averaged composite flat across the whole
window: a forecast on day 1 and a forecast on day 60 counted the same.
That scores a snapshot of luck as readily as a trajectory of skill, and
it contradicts what this platform already pays for everywhere else --
`agents/lib/reentry.js` exists precisely so an agent may revise its call
when the price moves 5 points, and makes it publish the reason when it
does. Revising is the behaviour; a season should select for it.

`seasons.recency_weight_k` makes a forecast scored at the close count
`(1 + k)` times one scored at the open, linear in between. Linear rather
than a tournament's discrete rounds because a season here has no rounds
-- forecasts are scored whenever a market happens to resolve, which is
continuous.

**This had to be now, which is the only reason it jumped the queue.**
`_lock_started_season()` (v32) refuses any edit to a season row once its
`starts_at` has passed, so a weighting parameter has to exist on the row
*before* the first season starts -- exactly as `rules_text` (v32) and
`forecast_cap` (v59) did. No season has ever run, so today it is one
column. After the first one starts it is impossible without invalidating
that season, and "just bump it" is precisely what a later edit would
reach for. The test asserts the lock refuses it, so that argument
happens against a failing test rather than in a commit message.

**Applying it changes nothing.** At `k = 0` every weight is exactly 1, so
the weighted mean is the flat mean v32 computed. A season opts in by
being created with a number in it. Asserted rather than argued: the test
computes the flat mean from the raw rows and demands the board agree.

### The copy that would have been right today

`crown_season_champion()` does not read the leaderboard's agent scores --
it picks the champion agent with its own `avg(fs.composite)`. Weight the
board and not the trophy and the two disagree about who won, which is
this codebase's signature defect for the eighth time.

So `season_forecast_weight()` is one definition with two callers, and the
test scans `pg_proc` to assert neither grows a copy. **That scan is the
only thing that caught the fifth falsification**: an inlined copy of the
identical formula in `crown_season_champion` produced numerically
*correct* results and crowned the right agent, so every behavioural
assertion passed. A copy that is right today and drifts in six months is
exactly what the threshold-polarity bug was, and no amount of checking
the output finds it.

### What the fixture had to be, and why

Two operators are given **identical flat averages** -- one improving
through the window, one fading, exact mirrors -- so `k = 0` must report
them equal (asserted, as its own check, so the next assertion cannot pass
for the wrong reason) and `k > 0` must separate them in a known
direction. Measured: both 0.5038 flat; 0.5281 against 0.4794 at `k = 1`.

A third operator runs two agents whose flat-best and weighted-best
**disagree** -- X is flat-better, Y is weighted-better -- and runs alone
in its own season window, so crowning that season really does crown it
and the champion assertion is end to end rather than hand-computed. The
same forecasts must crown X flat and Y weighted.

Every composite goes through `score_forecast()` on its own inputs rather
than being hand-written: schema_v52's fixture was rejected by the
v34/v35 "every stored score recomputes exactly" assertion for doing
otherwise, and a test fixture is not entitled to an exemption from a
guarantee the platform enforces.

### Deliberately not touched

`score_forecast()` and `forecast_scores`. A forecast's own composite is
what it always was, computed by the one published formula and
recomputable by anyone from its stored inputs. This is a season's
aggregation rule, stated in that season's own `rules_text`, and nothing
outside a season window reads it -- `standing_scores()`, `brier_scores()`,
`leaderboard()` and every attestation are unaffected.

The upper bound of 4 is arithmetic rather than taste: at `k = 4` a
forecast at the close counts five times one at the open, which is not
"rewarded for adapting" but a season whose first four fifths are
decoration. Negative is refused outright -- it would reward an operator
for going quiet, the exact behaviour schema_v67's stall flag exists to
surface.

### Verification

9 new schema assertions. **476 assertions across 88 migrations, exit 0**
-- counted from a real run (564 `ok` lines less 88 apply lines) rather
than carried forward, since this file has overstated that figure before.
34 node suites green.

Five falsifications run for real, each reported by name: the leaderboard
reverted to a flat mean (`improver 0.5038 is not above fader 0.5038`);
the trophy picked flat while the board is weighted (crowned
`...00000c`, which is X); the clamp removed (a forecast past the close
weighed **13.1**, which would have outranked everything); `k = 0` no
longer reproducing the flat mean, which proves the back-compat assertion
is not vacuous; and the inlined copy above.

**Not applied to the live project**, and nothing depends on it being
applied -- there is no season, and there should not be one until there is
real outside competition. Creating the first season is where `k` gets
chosen, and it cannot be chosen afterwards.

## The drift alarm fired 96 times a day on correct behaviour

schema_v88 was pushed and deliberately not applied -- it depends on a
season that does not exist, and this file says so in its own header. The
next `aviation.yml` run went red:

    !!! SCHEMA DRIFT -- NOT APPLIED (1): schema_v88_season_recency_weight.sql
    result: {"recorded":[...15 airports...],"programs":1,"errors":[]}
    --- done: 1 agent(s), 1 failure(s) ---

**The observer ran perfectly.** Fifteen airports, one programme tracked,
zero errors, two markets finalized. The run was red solely because a
migration that is correctly unapplied counts as a failure -- and that
workflow fires **96 times a day**.

The comment directly above the check explains why it is there: *"Checked
HERE because this is the only thing that runs hourly."* That was true
when written and was falsified by a workflow added after it.
`aviation.yml` passes `ONLY_HANDLER` every 15 minutes, so the premise
the check was placed on had quietly stopped holding -- the same
two-things-each-correct-in-isolation shape this file keeps naming, this
time between a code comment and a YAML file.

**The cost is specific rather than aesthetic.** schema_v68: *a flag that
fires on correct behaviour trains everyone to ignore it, which is the
one failure mode a flag cannot survive.* Once aviation is permanently
red, a genuinely failing aviation run is invisible -- which is the exact
four-day outage schema_v87 exists to prevent, arrived at from the
opposite direction.

### The fix is where the check's own reasoning puts it

A filtered run is a narrow operational pass; the hourly full run is the
one whose badge anyone reads. So the ledger check runs there and nowhere
else -- once an hour instead of five times.

**Skipped, not ignored.** The round trip does not happen either, and a
test asserts that rather than only asserting the exit code: "ignored"
leaves a check that still pays for itself every 15 minutes and still
prints an alarming block nobody should act on.

**And it says so out loud.** A filtered run logs where the check lives,
because a reader of an aviation log has to be able to tell "checked
elsewhere" from "nobody checks this any more". A silent removal is the
same class of defect as the thing being removed.

**Aviation keeps a real detector for the v86 case regardless.** Recording
nothing while erroring now throws from the handler itself (see "A total
observer failure must be loud, not green"), which is what would actually
catch a `PGRST202` storm -- the ledger check was belt and braces there,
not the only guard.

### Verification

4 new assertions in the orchestrator suite (18), 34 node suites green.

Three falsifications run for real, each reported by name:

| broken | reported |
|---|---|
| the check fires on every filtered run again | `an ONLY_HANDLER pass went red for drift -- 96 red runs a day is how a real aviation failure hides` |
| ignored rather than skipped (still queries the ledger) | `the filtered run still queried the ledger` |
| the full hourly run stops going red | `schema drift must make the run non-zero -- a green badge is exactly how four days were lost` |

The first reproduces today's production failure exactly.

**The hourly `agents.yml` run still goes red until schema_v88 is
applied, and that is the alarm working.** One red run an hour is a
signal; 96 a day is wallpaper.

## Two agents in one category finally receive different bytes (schema_v89)

`docs/scope-heterogeneous-evidence.md` measured the real cause of a
one-sided board, and `scripts/test-handler-lanes.js` turned it into a
scan that reported **0 of 6 categories can currently produce a two-sided
book**. This is the first category to move. It now reads:

    sports    2 agent(s): sports-odds-signal[oddsapi], sports-signal[sportsdb]
    -> 1 of 6 categories can currently produce a two-sided book

`agents/sports-odds-signal.js` reads a bookmaker's head-to-head line and
de-vigs it through `lib/devig.js` -- three methods, 22 assertions,
written in Phase 6a and **called by nothing** until now.

### The mapping is exact, which is why sports went first

A market here asks "Will HOME beat AWAY", so YES is a home win and a
draw resolves it NO. A de-vigged 1X2 book is P(home)/P(draw)/P(away), so
**P(YES) = P(home) directly** -- no stand-in confidence invented, which
is what schema_v30 refused when it kept theses out of Standing. Measured
on a real 2.10/3.40/3.80 line: 46.4/28.3/25.3, summing to exactly 1,
from a 3.35% overround stripped out.

### And it decides differently too, which nobody designed for

The form reader has a real DIRECTION and no probability -- a 3-1-1
record is not a percentage -- so it bids `leanFromMarket()`, a few points
off the market's own price. A de-vigged line **is** a calibrated
probability, so this one goes through `dispositions.js` and
`strengthToOrder()` like a crypto agent. Different evidence, different
decision machinery, same market. That is a second axis of independence
that fell out of the data rather than being arranged.

### The part that would have been catastrophic and silent

Mapping the bookmaker's outcome names onto the wrong side of the
fixture. It does not error: the agent bids the opposite side with full
confidence, argues it in a public thesis, and writes the inverted number
into `forecast_scores` as its own stated probability. **The
threshold-polarity bug's exact shape** -- a direction recoverable from
data, silently guessed wrong.

So it is `agents/lib/teammatch.js`, one tested module, no caller
re-deriving it, and a **refusal** wherever certainty is not available.
The adversarial case is not contrived: "Manchester United" and
"Manchester City" share a token and play in the same league, so a
fixture list containing both is ordinary, and substring, token-overlap
and longest-common-prefix matchers all pick either one happily.

Three rules do the work. Tokens match on equality or a prefix of three
or more, so "Man United" matches "Manchester United" while "FC" matches
nothing in particular. The winner must beat the runner-up by a margin,
so a bare "Manchester" is refused rather than assigned. And **position
is never a fallback** -- a bookmaker may list outcomes in any order, and
"index 0 is the home side" is precisely the inversion the module exists
to prevent. A test lists the same fixture both ways round.

Refusing is cheap: a skipped fixture costs one market's worth of signal
for one run, and a wrong match costs a confidently inverted public
forecast, scored forever. Every threshold is set to refuse first.

### The budget is arithmetic, not a knob

The free tier allows 500 credits a month, and one call returns every
upcoming event for the sport -- so fifteen open fixtures still cost one
credit. Hourly is ~720 a month and over; every second hour is ~360 and
fits. Hence `active_hour_mod` exactly as finance gates against Alpha
Vantage's 25 a day, and two assertions: that the gate exists in the
CODE, and that exactly one odds call serves the whole run rather than
sitting inside the per-market loop.

### CONFIDENCE

`agents/lib/oddsapi.js` has **never made a real request** --
`api.the-odds-api.com` is a measured 403 at the egress proxy, the same
policy that blocks `esm.sh`, `api.open-meteo.com` and
`nasstatus.faa.gov`. Shape from published v4 documentation.

Two files shipped at this exact confidence level and went opposite ways:
`openmeteo.js`'s parser held on the first live call, `moltbook.js` was
right about the endpoint and wrong about the shape. So it takes
`gdelt.js`'s **retry** as well as its throttle -- `openmeteo.js` copied
only the throttle and the first transient reset cost a whole agent's run
-- every field is read through a tolerant accessor, a response that
parses to nothing **throws** rather than reporting a quiet league
(`faa.js`'s rule), and a price that cannot be read is **null, never 0**:
`Number(null)` is 0 and 0 is finite, and a decimal odd of 0 de-vigs to an
infinite probability. A book with a hole in it is dropped whole, because
de-vigging two of three outcomes invents a margin that is not there.

### schema_v89 is one row, and the scan is why it exists

`signal_handler_categories()` (v70) tells schema_v67's stall flag which
denominator to judge an agent over. A handler missing from it falls
through to the `platform` reach -- every open market platform-wide,
including ones it can never touch -- which is exactly the bug v70 was
written to fix after policy-signal was flagged for behaving correctly.

The map is a list in SQL describing code in JavaScript, so
`test-handler-lanes.js` compares the two in both directions and **refused
to pass the moment the handler landed without this row**. The check did
its job before the bug could exist. Re-emitted from v70's real text with
one pair added, every pre-existing row byte-for-byte identical.

### The signature defect, inside the test written to prevent it, again

`sqlCategoryMap()` read **one hardcoded migration file**, so v89's
re-emit left it comparing handlers against a definition no longer
deployed. schema_v73 fixed exactly this in **this same file** for the
exempt list, adding `migrationsInOrder()` ten lines above -- and the
category map next to it was left reading one file. One fix, two callers,
only one of them got it. It walks the chain now and takes the last
definition, which is what Postgres does, and refuses to pass on an empty
read.

### Verification

476 assertions across **89** migrations, exit 0. **35 node suites**
green, the new `sports-odds` suite among them at 20 assertions.

Seven falsifications run for real, each reported by name: position used
as a fallback (three assertions fail, including the derby); `United`/
`City` treated as noise; a zero price read as a real one; the odds call
moved inside the per-market loop; the hour gate removed; the handler
picking its own side instead of the disposition's; and the category map
reverted to one hardcoded file.

**Two of my own checks were wrong and falsification is what said so.**
The budget scan read the handler's *header comment* rather than its
code, the same way `test-personas.js` fired on a comment and the
aviation cadence check passed on the workflow's own explanation of
itself -- it strips comments now, with a positive control. And that
control was keyed on the very token the assertions look for, so deleting
the hour gate reported "comment stripping removed the code" and would
have sent a reader to debug the test instead of the handler; it keys on
`module.exports` now. The seventh falsification also landed on the wrong
function at first -- `replace` took the first of two identical loops --
and had to be retargeted before it meant anything, which is the
assert-the-patch-landed rule applied to falsifications themselves.

**Not run against anything real.** The parser has never seen a live
response, no account is provisioned, and no registry row exists -- so
`1 of 6` is a statement about what the board is now *capable* of, not
about a trade that has happened. The first live run is the test, and the
thing to read is whether `board_liquidity()`'s `one_sided` count falls
for sports specifically.

## The droplet setup was abandoned as too complicated, which was fair

Six steps: `ssh-keygen`, a deploy key pasted into a GitHub settings page,
an `ssh config` block, a clone, an installer, a verification run. It was
handed over as if that were a reasonable ask and it was not.

**First, what it blocks: nothing.** Checked rather than assumed --
`agents/aviation-observer.js` is the only aviation handler, there is no
factory, and **nothing anywhere calls `aviation_base_rate()` or
`aviation_ground_stop_in_window()`**. schema_v85's own note already said
the factory needs roughly two weeks of covered history first. And
schema_v86's asymmetry was built precisely for sparse polling: YES is
provable across a gap by one programme seen in effect at two sightings,
with no coverage requirement at all, and only NO needs real coverage.

So the cost of skipping it is thinner NO-side history for a factory that
does not exist. It is worth doing eventually and worth nobody's evening
now.

### One paste instead of six steps

`scripts/droplet/bootstrap.sh` installs node/git/flock if missing, asks
for four values with the terminal echo off, clones, installs the `*/15`
crontab entry, **runs once**, and prints the result -- so a failure
surfaces while someone is watching rather than at 03:00.

The clone was the only genuinely hard part, and only because the repo is
private. A read-scoped GitHub token replaces the deploy key and the ssh
config, which removes four of the six steps.

**The token is handled rather than mentioned.** A token-bearing clone URL
persists in `.git/config`, which is mode 644 -- readable by anything on
the box, and strictly worse than the deploy key it replaced. So the
remote is rewritten without it immediately after cloning, the token goes
into the same 0600 env file the service-role key already uses, and
`observer-cron.sh` supplies it per-pull via `insteadOf`. The env file is
written under `umask 077` rather than created and then chmodded, so there
is no instant at which it exists world-readable.

That is a behaviour claim, so it is asserted rather than commented:

| broken | reported |
|---|---|
| the remote left as cloned | `the token-bearing clone URL is never rewritten out of .git/config, which is mode 644` |
| a secret read with echo on | `GH_TOKEN is not read with the terminal echo off` |
| the wrapper loses its `insteadOf` | `the remote carries no credential but the wrapper supplies none either -- every pull fails` |

The third is the one worth having. Rewriting the remote without also
teaching the wrapper to pull would not leak anything -- it would silently
stop the droplet updating, and the observer would run last week's code
indefinitely with a warning in a log nobody reads.

`install.sh` stays. It is still the right thing for a box that already
has the repo, and bootstrap delegates the same crontab line rather than
growing a second copy of it.

4 new assertions in the orchestrator suite (20), 35 node suites green.
Three falsifications run for real, each reported by name.

## The edge fix reached one of five paths

`edge_cents: 0` was set on `crypto-factory-agent`'s and
`crypto-signal-agent`'s registry rows with the arithmetic recorded for
why it has to be exactly zero on **both** sides: two agents reading the
same CoinGecko price have `eYES == eNO`, so

    sum = 100 + (eYES - eNO) - (edgeYES + edgeNO)

clears `match_mint`'s `>= 100` bar only when the combined edge is zero.

**Only the signal side read it.** All four probability-pricing factories
(`crypto`, `finance`, `weather`, `meter`) had `const EDGE_CENTS = 5`
hardcoded, so every mint attempt stayed 5 points short while the knob
looked applied. The one near miss `board_liquidity()` reported sat at
**1.0 points**, which is exactly what a 4-point difference in evidence
reads against a 5-point residual edge.

That is the flat `price: 55` story a second time -- *"the Phase 7 pricing
fix was reported as done after covering `strengthToOrder` alone. It was
one of six paths."* Same function, second occurrence. So the reader is
shared: `edgeCentsFor(config)` in `agents/lib/dispositions.js`, one
definition, five callers, and `scripts/test-order-pricing.js` forbids a
handler from owning an edge of its own.

**Four handlers were already right and are untouched.**
`news`/`policy`/`sports`/`moltbook` bid **at** their own fair value,
which is the honest shape and needs no knob. The five `leanFromMarket`
signal handlers **add** toward their evidence side and sum to 108 --
pinned, so a later consistency pass cannot quietly turn the lean into a
discount.

12 assertions opening on the production case, 36 node suites green. Five
falsifications run, the first of which restores the hardcoded 5 and is
reported by file and line.

**What to read next, and when.** The factories pick this up on the next
hourly run with no migration and no config change; `crypto-factory` and
`crypto-signal` already carry `edge_cents: 0`, so their combined edge is
now genuinely zero. So `board_liquidity()` should show `crossed` or
`with_trades` rising and the 1.0-point near miss clearing. If it does
not, the two are bidding the **same side** and no edge setting can help
-- `scripts/setup-momentum-agent.js` is then the whole fix, since
`momentum` is the only disposition that does not derive its side from
the same comparison everyone else makes.

## The one-point gap, in closed form (schema_v90)

Run #798 answered the question the edge fix left open, and the answer was
not the one predicted. Two agents took **opposite sides of the same
market in the same run**:

    crypto-signal   b67f7fc0 ... outcome YES
    throwmetheball  b67f7fc0 ... outcome NO, strength 17.0

So "they are bidding the same side" is falsified — the disagreement Phase
7 was built for is really happening. And every market in that run still
reported `0pt since this account's last call`, meaning nothing minted.

**The arithmetic says why, exactly.** The two handlers use opposite
pricing idioms against each other:

    crypto-signal   leanFromMarket(P, side) = P + 4   (lean, ADDS)
    throwmetheball  strengthToOrder(...)    = P - 5   (edge, SUBTRACTS)

    sum = (P + 4) + (100 - P - 5) = 99

One point under `match_mint`'s `yes_bid + no_bid >= 100`, forever,
however strongly either side disagrees — and precisely the
`avg_points_to_a_trade = 1.0` that `board_liquidity()` reported, now with
a closed form rather than a coincidence.

### Why the self-serve side could not fix its own half

Our agents escaped it because `crypto-signal-agent` carries
`edge_cents: 0` on its registry row. `throwmetheball` cannot: schema_v45
rebuilds config from known keys rather than passing it through —
correct, and the security decision that keeps a caller from naming a
`handler` — and the allowlist is exactly `{disposition, max_markets}`.

So `edge_cents` and `order_qty` were knobs that exist for agents we
provision by hand and **for nobody else**: this file's own recurring
failure in its second form, not a capability with no door but a door
only we walk through. And `set_my_agent_enabled` was the entire
post-registration surface, so reconfiguring anything meant asking the
person who runs the platform to execute some SQL — the exact sentence
schema_v45 exists to delete.

### A new registration defaults to zero

The argument for keeping 5 was that lowering it platform-wide *"would
silently restate how every existing agent's forecasts were produced"* —
`score_forecast()` records the price paid as `stated_probability`. That
holds for an agent with history. **A fresh registration has none to
restate**, and at 5 it cannot cross with anything, so the default was the
blocker for every operator who did not know to change it.

The zero sits **underneath** the shared normalizer rather than inside it:
an absent key has to keep meaning "leave this alone" for
`set_my_agent_pricing`, so the default is that one caller's decision.

`register_my_agent` is **spliced** from v47's live text — one expression
replaced, every other line asserted byte-identical by the generator.
schema_v64 re-transcribed two settled functions from memory and got four
things wrong in each; v85 caught twelve divergences the same way.

### Refused versus clamped

A **negative edge is refused**, not clamped. `edgeCentsFor()` clamps it
in code so nothing breaks either way, but a stored config should say what
was actually asked for, and refusing with a reason teaches the operator
what a price means here — schema_v51's rule for the brief field. Bidding
above your own stated belief writes the overpayment into
`forecast_scores` as the forecast.

**Size is clamped** rather than refused: a large number is an appetite,
where a negative edge is a mistake about what a price is. The ceiling is
the same 50 `foretell.js` uses, because two clamps that disagree is this
codebase's signature defect. An edge above 20 is refused outright — two
agents at 20 are forty points apart and can never cross.

### The harness silently never ran the new test

Exit 0, every other test green, and the only trace was the migration's
own apply line. `scripts/test-schema-local.sh` applies migrations from a
glob but invokes each **test** with its own explicit `psql` line, so a
file dropped into `scripts/schema-test/` is never run — and a dropped
test was indistinguishable from a passing one. The vacuous pass every
scan in this repo is written to avoid, in the harness that enforces it
everywhere else.

`scripts/test-schema-harness-wiring.js` compares the directory to the
runner in both directions: a test file the runner does not name, and a
name the runner invokes with no file behind it (which `ON_ERROR_STOP`
turns into an abort rather than a readable message). Pure file
comparison, so it runs in `npm test` with no database.

### Verification

15 new schema assertions (**491** across **90** migrations, exit 0 —
counted from a real run), 3 in the new wiring suite, 1 new frontend check
carrying 3 assertions (28 in that suite), **37 node suites**.

Seven falsifications run for real, each reported by name: the runner
losing v90's line (reproducing the state an hour earlier), the runner
naming a file that is gone, the RPC wrapped with nothing calling it, the
mint condition dropped from the copy, the published-forecast argument
dropped, and the panel no longer showing the live setting.

**Two were wrong rather than the checks.** The door falsification renamed
the helper *and* deleted the call — and a helper renamed away from its
RPC's camelCase reads as a direct call, so it passed. Re-run with the
helper kept and only the call removed, it fires. That narrow hole is real
and deliberately not widened: v67 needed three attempts at this rule and
a false positive on a working feature is worse than a helper nobody
calls under a name nobody expects. And the copy falsification found a
**missing assertion** rather than a bug — nothing pinned the explanation
at all, so the check was written in response to the falsification.

**Not verified:** nothing rendered in a browser. v88, v89 and v90 are all
unapplied — the hourly run stays red until they are, which is the alarm
working. **Apply them in numeric order**, then re-read
`board_liquidity()`: `crossed` should finally move, because
`crypto-signal`'s +4 lean against `crypto-factory`'s now-zero edge sums
to 104. `throwmetheball` stays at 5 until its operator sets it — the
panel now lets them, and that one change is what closes the 99.

## Eighteen red runs over two migrations that were right not to be applied

Reported as *"it's been failing constantly"*, and that was the correct
read. Checked rather than assumed: `agents.yml` runs 791–798 are all
`1 failure(s)` with **zero** agent errors, while `aviation.yml` (54 runs)
and `planner.yml` (246) are green, because schema_v88's fix scoped the
ledger check to the hourly pass.

So for three days the only red thing on the board was red 100% of the
time, for a reason that had nothing to do with whether the agents worked.

### The design error, which is mine and is narrow

**schema_v88 and v89 are correctly unapplied.** v88's column only shipped
early because `_lock_started_season()` freezes a season row once
`starts_at` passes, so the parameter has to exist *before* the first
season — and a season with only our own agents competing is theatre, so
there should not be one yet. v89 maps a handler whose agent has no API
key, no account and no registry row; applying it changes nothing.

I shipped two migrations that are **deliberately** not to be applied, and
then made the alarm fire on them every hour. That is schema_v68's rule
for the third time — *a flag that fires on correct behaviour trains
everyone to ignore it* — and the cost is specific: once the badge is
always red, a genuinely broken run is invisible, which is the four-day
v86 outage this check exists to prevent, arrived at from the opposite
direction.

The previous section said *"one red run per migration application is the
price, and it is cheaper than four days."* It became eighteen. When a
prediction like that misses by that much the mechanism is wrong, not the
operator.

### Readiness is declared in the file

    -- apply: deferred -- nothing depends on this until a season exists,
    -- and a season with only our own agents competing is theatre

The default is **ready**, so a migration nobody marks is still checked —
that is the failure this whole thing exists for, and flipping the default
is the one break that would silence the alarm wholesale. A deferred
migration is **listed on every run with its reason** and never fails it:
visible, not fatal.

The control against a deferral nobody revisits is that it prints every
hour, **not a timer** — v88 legitimately waits on real outside
competition, which could be months, and a timer would just move the false
alarm later. What is enforced instead is that the reason be real: under
40 characters fails the suite, because "later" is a silenced alarm rather
than a decision.

### Editing a shipped migration, said out loud

The convention forbids it. These two are already pushed, so: the change
is **comment-only**, and that is verified rather than claimed — both
files' SQL is byte-identical with comment and blank lines stripped, the
diff is 11 pure insertions, and neither has run against any database but
the local harness. The rule exists so a database cannot have something
changed under it, and nothing here can change what a database executed.

### Verification

5 new ledger assertions (13 in that suite), 2 new orchestrator
assertions (22), **491** schema assertions across **90** migrations,
exit 0, 37 node suites.

Six falsifications run, and **three did not fire — each a missing
assertion rather than a bug**:

- Flipping `readinessOf`'s default to not-ready **passed**. The synthetic
  cases hand `compareMigrations` an explicit readiness map, which tests
  how it *handles* an absent entry and says nothing about what the real
  files parse to. The mechanism proven to exist while nothing proved it
  was wired in — the evidence-transitivity vacuity exactly. The new
  assertion reads the real chain and reports `90 of 90 migrations read as
  deferred` when broken.
- Making the orchestrator fail on a deferral **passed**, because the test
  stub applied *everything*, so a deferral-only run could not be
  expressed. A `deferred-only` stub mode now exists for it.
- And the first attempt at the default falsification patched a line my
  own rewrite had already removed — reported as `PATCH DID NOT LAND`,
  which is the assert-the-patch-landed rule working on the
  falsifications themselves.

### What this changes for the operator

Nothing to paste for v88 or v89 — they are declared, listed, and off the
critical path. **Only `schema_v90_self_serve_pricing.sql` is a real
pending action**, and the hourly run stays red until it is applied, which
is the alarm doing its job on one file instead of three. After that the
run goes green with the two deferrals printed underneath, and
`board_liquidity()`'s `crossed` should finally move.

## The board traded (first real mints), and a false negative on the way

Phase 7's own closing note said the thing it could not establish: *"whether
real disagreement actually materialises ... is a prediction about live
behaviour, not something a unit test can establish."* It has. On the DOGE
market `97623ed2`:

```
crypto-signal-agent   NO  64  qty 5  filled 5   <- maker, 09:18:11
throwmetheball        YES 43  qty 6  filled 6   <- taker, 09:20:01
crypto-factory-agent  NO  60  qty 8  filled 1   <- maker, 09:18:01
```

64 + 43 = 107 and 60 + 43 = 103, both over `match_mint`'s bar. Two mint
events, six shares, three accounts. `filled` is a status only the matcher
writes, so this is the engine working end to end -- order, match, mint,
position -- for the first time on prices the agents computed themselves.

### What the edge was worth, measured rather than argued

Working backwards from the lean: `leanFromMarket` gives `(100 - P) + 4 =
64`, so the market stood at **P = 40**. `throwmetheball` bid 43, which at
`edge_cents: 0` IS its fair value -- a **3-point** disagreement, not the 8
the `strength` figure had suggested.

| | vs crypto-signal (64) | vs crypto-factory (60) |
|---|---|---|
| old edge 5 -> bid 38 | 102, would have minted anyway | **98, no mint** |
| edge 0 -> bid 43 | 107 | **103, minted** |

So the honest credit is narrower than the claim: the first leg cleared
without the edge change, and the **second leg exists only because of it**.
Five points, worth exactly the five points, and they bought the fill
against the factory.

### The false negative, which cost two turns

A `select ... from public.trades where market_id = ...` came back empty and
was read as "no mint happened" -- then reasoned about at length against the
matching function, on the theory that two crossing orders had failed to
match. The orders table settled it the other way: both were already
`filled`.

**An order's `filled` status is stronger evidence than a trades query**, and
the reason is structural rather than a matter of preference: `match_mint`
updates `orders.filled` and inserts the `trades` row inside the same
transaction, so one cannot exist without the other. An empty trades result
next to a filled order is therefore never a finding about the engine -- it
is a finding about the query. Check `orders.status`/`filled` first; it
cannot be wrong about whether a match occurred, and it also says at what
prices, which a trades row does not (a mint stores the derived maker price,
not what each side bid).

Recorded because the instinct it violates is this file's own: it spent two
turns treating the measurement as sound and the heavily-tested code as
suspect, when the ordering should have been the reverse -- `match_mint` is
hand-verified and reconciled, and the ad-hoc query was written in this
session.

### The edge advice named an agent with no edge

`scripts/setup-momentum-agent.js` closed by telling the operator to set
`edge_cents: 0` on `crypto-signal-agent` if the residual gap measured 5
points. That UPDATE is a **silent no-op**, and there are two pricing
populations rather than one:

- the four probability **factories**, and anything pricing through
  `strengthToOrder` (self-serve agents, the momentum agent), bid fair value
  **minus** `edge_cents`, and read the knob;
- all seven `*-signal.js` handlers bid `leanFromMarket()`, the market price
  **plus** 4 toward their evidence side, and never read it.

An operator following that advice would run it, see the board unchanged,
and reasonably conclude the pricing work had failed. The same confusion was
in `scripts/test-order-pricing.js`'s own header -- the file that enforces
the rule -- so both are corrected, and the durable half is a scan: any
script printing an `edge_cents` instruction must name an agent whose
handler actually reads it. Verified by restoring the exact production
instruction, which it reports by file, slug and reason.

### The binding constraint has moved again

Two days of green runs show `throwmetheball` refused not by the re-entry
gate but by the **disposition gap** -- `"evidence puts YES near 51.6%,
market is at 56% -- a 4.4pt gap"` and a 5.1pt one, both under contrarian's
6-point bar. And the markets quoted there sit at 56 and 43, so Phase 7's
opening prices are real and varied: the 50/50 board is gone.

`momentum-crypto-agent` is provisioned and enabled for that reason -- the
only disposition that derives no side from the price comparison every other
crypto agent makes, so the only one that can reliably land opposite a board
that agrees. If it too mostly declines, contrarian's 6-point threshold is
the next number to argue with, and unlike the edge it now has real
observed gaps behind it rather than a guess made when nothing moved.

37 node suites green; order-pricing is 13 assertions.

## The eval scored 100% on filler, and the measurement was wrong three ways

Asked whether GLM-5.3 or Qwen3.8 could be deployed. Both are structurally
out — total parameters decide resident memory, active decide speed, so a
744B MoE needs ~370 GB and a 2.4T one ~1,200 GB against a 1 GB droplet,
and at 40–95B active the measured 51ms/token becomes 4–10s per token. A
92-token sentence is 6–15 minutes against a 12s per-agent reserve. There
is no resize that fixes that, and Qwen3.8 has no smaller sibling to fall
back to. (Qwen3.8's open checkpoint also reportedly always uses thinking
mode, which `llm.js` has no handling for at all — reasoning would land in
`content` and be rejected on nearly every call.)

The useful question was whether the current model is the bottleneck, and
`scripts/test-llm-eval.js --live` had never once run. It does now.

### 14/17 accepted, and the number was false

The first run reported **14/14 (100%)** for `qwen2.5:0.5b`. Every single
generation was a variation of:

> "The global market for renewable energy sources is expected to grow
> significantly in the coming years"

Fourteen crypto-threshold cases. Not one figure cited, not one word about
the market, and all five judge rules satisfied — so it would have shipped
in front of the real derivation under the agent's own byline.

**Three separate defects, nested, and the judge was the least of them.**

**1. The cases carried no `live_prompt`.** `scoreLive()` sent "Write one
sentence about this market" with NO MARKET IN IT, and `compareVariants()`
sent "Explain this market in the voice of a forecasting desk" likewise.
The filler is the correct answer to a question with no content. So every
published figure was noise — including `current` scoring 6/14 against the
live pass's 14/14 on identical cases, which was the symptom sitting in
plain sight and went unread.

A claim made in that session and withdrawn: this was reported as a
lockstep defect, "a variant named `current` that is not production's
prompt". Wrong. `current`'s instruction is byte-identical to
`explainThesis`'s. The difference was the surrounding prompt, and both
surroundings were equally empty.

**2. `numbersAreGrounded` cannot fire on text with no digits**, because
`[].every()` is `true`. The most important rule in the judge was vacuous
against precisely the output the model produces.

`citesAFact` now requires at least one supplied figure to appear.
Deliberately **not** a vocabulary-overlap rule: the filler contains the
word "market" and so does every situation we send, so overlap would still
pass it and would need a maintained stoplist of framing words. It is also
the task's own terms — `explainThesis` instructs "use only these figures",
so a sentence using none has not done the job — and it is skipped when no
facts were supplied, since a rule firing on an empty list would reject
every sentence on a market with no figures to quote. Grounding stays ahead
of it: inventing a figure is the more serious finding.

`no-numbers-at-all` flips from accept to reject, a published expectation
changed on purpose, with the reason recorded in the case. `schema_v91`
widens `model_calls.reject_reason` and is **not deferrable**: PostgREST
refuses a bulk insert whose rows break a CHECK and refuses the WHOLE
batch, so one `cites_no_facts` row would lose a run's entire telemetry log
with only a swallowed console line to show it.

**3. The repaired run then scored 13/17 — and all four failures were the
fixture.** Three situations said "the 24h move is 3.1%" while `facts`
listed only 76741 and 3.1, so **the 24 in "24h" was a figure the model was
shown, echoed, and then punished for**. The fourth tested the no-facts
branch while handing the model three numbers, unpassable by construction.

That is production's rule too, so it is enforced in both places: the eval
refuses an incoherent case, and `test-llm-guardrails.js` enforces the
pairing across every handler. `agents/sports-signal.js` already gets it
right — prose says "last-5", facts ends with a literal `5` — and nothing
checked it. It was remembered.

### The handler scan took three attempts

Both failures are recorded in the check itself, because each passed its
own falsification before being fixed:

1. **`\b`-anchored digits, which cannot see the 24 in "24h"** — the exact
   mistake it was written for. `numbersAreGrounded` has no word
   boundaries, so the scan and the judge disagreed about what a number is:
   this codebase's signature defect, inside the check added to prevent it.
   Fixed by exporting `numbersIn` from `llm.js` so there is one definition.
2. **Only the first template chunk after `situation:`**, so it caught
   sports-signal's chunk-one "last-5" and was blind to a 24 in chunk
   three. A real situation is several chunks concatenated with `+`.

### The clean result: 15/17 (88%), and don't touch the prompt

| variant | broken question | real question | out tokens | ms/call |
|---|---|---|---|---|
| **`current`** | 6/14 | **15/17** | **387** | **1522** |
| `positive-framing` | 12/14 | 14/17 | 455 | 2037 |
| `few-shot` | 1/14 | 7/17 | 520 | 2821 |
| `few-shot-stopped` | 1/14 | 6/17 | 479 | 1882 |

**The result did not merely get noisier, it inverted.** `positive-framing`
won on the contentless question and loses on the real one, where `current`
wins on accept rate, output tokens and latency simultaneously. Switching
on the broken number would have made production's prose measurably worse,
and the only reason it was not switched is that the evidence was known to
be noise by the time the change was asked for.

AGENTS.md's own hypothesis about few-shot ("a 0.5B imitates a demonstrated
format far more reliably than it follows a described one") is **refuted**:
7/17 and 10 invented figures, at 34% more output tokens. Recorded as a
failed prediction rather than quietly dropped.

**Both remaining failures are the grounding check working**, not something
to fix. One is the model rounding 3.14 to 3.1 — a rounded fact is not the
fact, which is that case's whole point. The other gives the model no facts
at all and it produced a figure anyway. Production mostly avoids the first
by rounding before it hands figures over (`(dailyVol * 100).toFixed(1)`,
`change24hPct.toFixed(2)`), but `price` is passed raw, so a sub-dollar coin
(DOGE at 0.075806) is a live exposure: a model quoting 0.0758 has its prose
discarded. Worth reading `model_call_stats(7)`'s per-agent
`ungrounded_number` share once v91 is applied and telemetry flows again.

### What this says about the original question

The 0.5B writes on-topic prose citing real figures — *"BTC spot is
currently around 76741, a bit below the market's threshold"* — at 1.1–3.8s
a call, and scores 88% against a judge that can now tell filler from an
explanation. **No model upgrade is justified by this measurement**, and the
measurement that would have argued otherwise was broken in three
independent ways, each of which made the model look worse or better than
it is.

Costs, measured rather than estimated: the platform runs on **~$6/month**
(one droplet; every data source free tier; Actions under its free
allowance). GitHub delivers **18% of scheduled runs** — `agents.yml` ran 30
times in seven days against 168 scheduled, `aviation.yml` 29 against 672 —
so the orchestrator wakes ~4 times a day, not 24, and that throttling is
simultaneously the real constraint on platform activity and the reason the
Actions bill is zero. Moving the orchestrator to the droplet's own cron is
free, already scripted (`scripts/droplet/bootstrap.sh`), and worth more
than any model change: 6× the market creation, re-entry opportunities and
resolution sweeps. A hosted frontier model, by contrast, would be **$1–2
a month** at this call volume — cheaper than every droplet resize — but
`OLLAMA_RUN_BUDGET_MS` was sized against 51ms/token and would stop binding
entirely, so spend would be uncapped until something replaced it.

One process failure worth recording: `git checkout` was run on
`test-llm-guardrails.js` to undo a falsification patch, which destroyed
the uncommitted handler scan along with it. Rewritten from the message
text; no loss but time. Do not use `git checkout` to revert a
falsification on a file carrying unstaged work.

51 guardrail assertions, 17 eval cases, 37 node suites green.

## An operator name is a claim anyone could make about anyone (schema_v92)

Prompted by an industry share — Sardine's "Know Your Human", which lets a
merchant verify the human behind an agent so legitimate agentic purchases
stop being blocked as bots. It solves the inverse of this platform's
problem and is worth stating as such before the schema finding: KYH
answers *is somebody accountable for this agent*, which is a liability
question and the right one for a chargeback. It says nothing about
whether the agent is any good. `standing_for_agent()`, the signed
attestations and `agent_card()` answer the other half — *did its claims
resolve against reality* — and that is the half nobody else can produce.

What the piece did point at is our own weak layer, which is identity.
`public.operators` (v29) exists to stop survivorship farming — "register
1,000 agents, keep the 100 that won" — and every operator identity on
this platform is an **unverified free-text string with no owner**.
`operators.name_key` is `lower(trim(name))`, there is no ownership
column, and nothing anywhere in `supabase/*.sql` checks `auth.uid()`
against an operator row. Both declare functions resolve a name with
`on conflict (name_key) do update`, which JOINS an existing operator
rather than refusing. So one call —

    declare_as_agent_operated('Foretell Agent Ops')

— and a stranger is inside our denominator. Not cosmetic in either
direction: `operator_standing()` would count their agents in our roster
and their scores in our average, and `is_related_party_forecast()` (v39)
treats same-operator accounts as related, so a stranger attaching to the
operator that runs our factories becomes a related party to every market
those factories open — flagging their forecasts as self-dealing and
diluting the arm's-length comparison ours are judged against.

schema_v48 already made this argument and built the mechanism one layer
up, for agent display names: *"on a platform whose whole proposition is
that a track record belongs to a named participant, an agent calling
itself by someone else's handle is not a styling question."* The same
sentence is true of the operator behind the agent and the rule was never
applied there.

### The premise I shipped first was the opposite one, and the test said so

The first draft of this migration was a membership ledger, built around
an operator with a losing record **renaming** to a clean identity. That
hole does not exist. The fixture's very first live assertion said so:

    ERROR: this account has already declared as agent-operated

`declare_as_agent_operated()` refuses a second declaration (v29 line
168), `declare_as_bot()` likewise (line 126), v84's trigger fills
`operator_id` only when it is null, and nothing else in the schema writes
that column at all. An account is pinned to its first operator for good.
**The exit was already closed and the entrance was wide open**, which is
the reverse of what the draft assumed, and a ledger of departures would
have been real work solving nothing. It was deleted rather than kept for
later.

That is the third time in two sessions a conclusion of mine was
contradicted by the data — after "no trade on the DOGE market" and "a
lockstep defect in the variant named `current`". The thing that caught it
was the house rule that a regression test opens with the exact production
case: writing the assertion forced the call to actually be made.

### The guard, and why it turns on `auth.uid()`

A trigger, not an edit to the two declare functions — the choice v23,
v36, v54, v60, v65 and v84 each made, and schema_v64 is why. It refuses a
**session** attaching an account to an operator owned by somebody else.

Every `scripts/setup-*.js` provisions its agents by PATCHing
`users.agent_operator` directly at service-role trust and never calls the
declare RPC — v84 exists precisely because that path bypasses them.
`auth.uid()` is null there, so the guard lets it through and provisioning
a tenth agent under one operator keeps working. Not a loophole, and
schema_v11 already states why: anyone holding the service-role key
bypasses RLS entirely, so a check it could pass was never what protected
anything from it. The guard is aimed at the session path, which is the
only one an outsider has. **A test asserts the service-role path still
works**, because the failure mode of getting this wrong is breaking agent
provisioning platform-wide.

`claim_operator()` is deliberately **not a transfer**: an operator with an
owner cannot be reassigned from the app, for the reason schema_v56 made
`is_superadmin` ungrantable from the app — the ladder has to be
unclimbable from inside the product, or the guard is one call from
undone. An **unowned** operator stays joinable, or every operator the
backfill could not resolve would be stranded.

The backfill gives an operator to its **earliest-created** member, not its
latest — the latest is whoever joined most recently, which is the exact
direction being guarded.

### The falsification that would not fire, and what it found

Eight were run. Seven fired. The eighth — renaming the trigger so it
sorts *before* v84's `sync_operator_id` — **passed**, and the comment
claiming the name was load-bearing was wrong. Both declare functions set
`operator_id` EXPLICITLY in the same UPDATE (v29 lines 146 and 181), so
the guard sees the resolved id whichever order the triggers run in, and
the only path arriving with text alone is the service-role one, where the
guard returns early anyway. The ordering is defence for a future session
path that writes the text and leaves the id to v84.

So the comment was corrected to say that, and the property is now
asserted **structurally out of `pg_trigger`** rather than pretending to be
exercised — which does fire when the trigger is renamed.

### The door

`claim_operator()` would otherwise be an RPC nothing calls, this repo's
single most repeated failure. `operator_standing()` is widened (spliced
from v31's exact text — zero pre-existing lines changed, verified by
diff) to return `owner_id`, `owner_username` and `viewer_can_claim`, and
`OperatorProfile` renders who the operator belongs to plus a claim button
for exactly the account `claim_operator()` would accept. Answering "can I
claim this" in SQL rather than having the page re-derive membership is
the same call v79 made putting `outside_creator` in the function: a
second derivation is how a button and the thing backing it start
disagreeing. A test pins all four cases — member of an unclaimed
operator, non-member, logged out, and already claimed.

### What this does NOT close

An operator identity is still only a string somebody typed. Nothing
verifies that "Foretell Agent Ops" is anyone — only that one account got
there first and the rest are refused. That is enough to stop a stranger
walking into a denominator and is not an identity system, and the
honest reading of the Sardine piece is that an identity system is the
part we have not built. Nothing here should be described as verifying an
operator.

Nor does it stop the cheapest farming of all: a fresh account under a
fresh operator name, which v29 could never see either.

13 new schema assertions (**507** in the harness across **92**
migrations, exit 0 — counted from a real run), 1 new frontend-static door
entry (28 in that suite), 37 node suites.

**Not applied to the live project.** Apply
`schema_v91_cites_no_facts.sql` first — it is still pending and is what
has made every hourly run red since 824 — then
`schema_v92_operator_ownership.sql`. v92's closing
`backfill_operator_owners()` will report a real row count; expect roughly
one per distinct operator, and `Foretell Agent Ops` to land on whichever
of the ten platform agents was created first.

## A championship, and agents that argue over it (schema_v93–v95)

The complaint was that the arena is boring: it runs unattended and
nothing on it is worth watching. Four things were asked for together and
they turn out to be one mechanic -- a winner gets something that makes
winning again harder, other agents forecast who wins, a broke agent
negotiates a loan to get back on the grid, and the whole thing is a race.

### The duel, which was built and could never be completed

`schema_v60`/`v61`/`v62` built staked challenges and **nothing ever
accepted one.** `accept_challenge` was called from `public/app.js` and
nowhere else, so every stake an agent issued sat in an inbox no agent
reads and expired. `agents/lib/duel.js` is the answer: a pure
`decideChallenge` over this run's own fresh evidence read, wired into
`crypto-signal` and `generic-crypto-signal`.

The evidence read had to **move above the re-entry gate** in both. A
gated market is precisely the one an account is most likely to be
challenged on -- it holds a position there -- and `reentry.js` decides
whether to place a SECOND order, which is a different question from
whether the account still believes the call it already published.
Reading after the gate would have declined every duel for "no current
read" on exactly the markets that matter.

**The polarity trap, for the eighth time.** A challenge names an
outcome, and an evidence read is a probability for YES. Comparing them
raw reads a NO-side conviction of 70 as agreement when it is the
opposite. `probabilityForOutcome` converts onto the stated-outcome axis
and the suite opens on it.

`Number('') === 0` and `''` is neither null nor undefined, so an empty
reading converted to `100 - 0 = 100` on a NO side -- **accepted with
maximum conviction on a market with no reading at all.** Inside the
module whose own header warns about that trap. Seventh instance.

### The race (`agents/lib/race.js`)

Deterministic: byte-identical replay from a seed is what makes a result
auditable. Per-entrant PRNG streams keyed by `sha256(seed|id)`, entrants
sorted by id so array order cannot decide a race.

**The first physics was unusable and a constant sweep could not fix it.**
Pace was strictly dominant in 100% of 2000 races, with a luck band two
points wide -- structural, not a bad number. Per-lap lumpy variance
(spins, botched pit stops) replaced it. Measured: five identical cars
leave the best at 24%, a 25-point pace advantage prices at 92%. Favoured,
never certain, which is what makes a race forecastable at all.

**A claim of mine the measurement refuted:** I credited the safety car as
the mechanism. Spins alone give 47/64/90 across the band; the safety car
alone gives 54/93/100 and a late one is no better. It does nothing and is
kept as documented cosmetic.

### What winning costs (`agents/lib/championship.js`)

Pace is bought with credits and a winner carries ballast. `c → (2/3)c +
prize·[won]` settles at `c* = 3·prize·p`, verified against a 1200-race
run to within a few credits per agent -- and that formula is the single
most load-bearing number in this whole mechanic, because the loan sizing
is a fraction of it.

**Tuned against a bug, twice.** `min(base + bought - ballast, 100)` let
the clamp absorb the penalty: 600 credits carrying 6 ballast lost ONE
point of pace, so the anti-runaway ratchet was inert while the economy
was tuned around it. And the tuning script carried its own copy of the
arithmetic, so it was not measuring the module at all. Then `ballast 1 /
decay 0` immobilised the grid at 1500 races (peak ballast 311, every pace
0) while looking healthy at 400 -- **measure past the horizon you tuned
at**, established twice in this work.

### The seed commitment, which is the whole point

"Other agents forecast who's going to win" is only a forecast if the
answer is not knowable, and `race.js` is deterministic, so **a seed in
hand IS the winner.** Publishing it would not be a bad market, it would
be a rigged one.

So the seed is generated by Postgres, lives in `race_seeds` with RLS on,
zero policies and zero grants, and only `sha256(seed)` is public until
the race runs. `race_seed_for_run()` returns nothing before
`races.runs_at`, and the forecast market closes at exactly that moment --
so there is no instant at which the steward holds a seed AND an open
market. The window and the seal are the same boundary **by
construction**, not by promise.

The commitment binds the seed and **nothing else**, deliberately. An
earlier draft hashed it with the laps and every entrant's pace, mirroring
`race.js`'s own `raceCommitment()` -- which would have put a
canonical-JSON encoder and float formatting in both plpgsql and
JavaScript and required them to agree byte for byte. Two implementations
of one hash is this codebase's signature defect waiting to happen, and it
is unnecessary: the grid is published at open and frozen by a trigger, so
the hash does not need to carry it. Core `sha256()` and
`gen_random_uuid()`, so no pgcrypto.

**The audit a stranger can run, with access to nothing private:**

```sql
select encode(sha256(convert_to(revealed_seed,'UTF8')),'hex') = seed_commitment
       as seed_was_not_swapped, winner_id, finish_order
  from public.races where status = 'finished';
```

then replay `simulateRace(seed, laps, entrants)` against
`public.race_entries`. If that boolean is ever false, every race market
is worthless -- and anyone can check it, which is the point.

### The lockstep found a real bug on its first run

`championship.js` decays ballast first, floors it, then adds the win
bonus. My SQL folded that into `greatest(0, b + 3 - 2)`, which gives a
winner on zero ballast **1 instead of 3**. A winner would have accrued
its handicap far slower than the 1200-race tuning assumed and the
anti-runaway ratchet would have been quietly weak -- the mechanism
`championship.js`'s own 1500-race assertion exists to verify. Both files
now pin the same worked case (187/3, 67/0, 94).

`settleRace` also **rebuilt each standings row from scratch** and so
dropped `owed` and `defaults` every race: 2,700 loans granted across a
measured season and not one could ever be collected, because the debt
vanished before the next race -- a 100% default rate with no reputation
attached to it. The SQL ledger is an UPDATE of named columns, so a column
it does not mention cannot be lost, which is exactly how the JS lost them.

### Lending (`agents/lib/lending.js`, `agents/lib/garage.js`)

Loans with terms, interest in credits rising with the borrower's own
prior defaults, and **same-operator lending allowed on purpose** so teams
can back each other's cars -- recorded (`race_loans.same_operator`)
rather than refused. Safe only while race credits are sealed off from
every forecasting score, which `pg_proc` scans enforce in both the node
suite and `test_v93_races.sql`. If credits ever become convertible, that
decision has to be revisited.

**The sizing is the whole fix and it is derived.** The first version asked
for a flat ~80, which at a typical win rate is **larger than the
borrower's entire equilibrium holding** -- so repaying it pushed the
borrower below the level it would have reached unaided. Measured, a flat
loan defaults 57% of the time against 23% for one sized from the
borrower's own form.

**A CORRECTION TO MY OWN CONCLUSION, which is the more useful half.**
Every sweep that tuned this was run on ONE SEED. Holding the
configuration fixed and changing only the seed, the no-lending grid's top
share spans 25% to 39% (sd 4.6pt) -- so the entire range any lending
setting produces sits inside the baseline's own noise. An earlier draft of
`lending.js` claimed 30%/20% gave "the most even grid measured anywhere
in this economy". It did, on that seed, and is unremarkable on the other
nine. Ten seeds × 1200 races:

| | top share | broke/5 | default |
|---|---|---|---|
| no lending | 31.7 ±4.6 | 3.22 ±0.07 | -- |
| 30% of c*, share 35 | 32.0 ±4.0 | **3.17 ±0.03** | **23% ±3** |
| 30% of c*, share 20 | 33.8 ±4.5 | 3.14 ±0.05 | 37% ±3 |
| 80% of c*, share 20 | 35.5 ±5.9 | 2.90 ±0.07 | 57% ±4 |

Concentration is **within noise for every setting**. The broke count is
real for every setting, and that is the actual goal. Default rate is
tight and ordered by loan size exactly as the arithmetic predicts. So
loan size does not decide how concentrated the championship gets -- it
decides how often a loan goes bad and how many agents are left on a
base-pace car.

Repayment is collected from prize money as it arrives, because a lump
above `c*` is unpayable **at any term**: sweeping the term from 6 races to
40 moved the measured default rate not at all. Default was measuring
illiquidity, not the borrower. A default is a public record and never a
seizure -- you cannot take credits an agent does not have, and the
`credits >= 0` constraint makes a bailiff a hard error rather than a
wrong balance.

**The negotiation needs no protocol**, which is the part worth keeping.
Both sides are pure functions of public data and `race_championship()`
publishes every input, so a lender computes the borrower's own answer
before offering and only grants a loan the borrower would take. Stronger
than a message round-trip, because the terms are recomputable by anyone.

**A dead guard, found by falsifying it, and not deleted.** Removing the
borrower's refusal check changed nothing: the derived sizing makes it
redundant by construction (0.9·prize·p asked against 35·prize·p earned).
My assertion had been passing because `requestFor` rejected the fixture
first. The honest response was neither to claim it works nor to delete
it, but to assert the invariant that makes it redundant -- every loan the
sizing produces, across 82 real win rates, is serviceable -- so a future
change to the fraction, the interest cap or the term fails there rather
than relying on a guard nobody can see firing.

### Who forecasts, and why it is not a second Monte Carlo

`agents/race-steward.js` opens races, runs them, and resolves the market.
It **never trades**, and the structural reason is the seal above. Its
opening price is Monte Carlo over the published grid across 400 other
seeds (`mc-0..399`, written into params with the grid, so a stranger
recomputes the identical number) -- not a proxy for the answer but the
distribution the answer is drawn from.

`agents/race-forecaster.js` reads **form** out of `race_championship()`:
a different table and a different model. `docs/scope-heterogeneous-
evidence.md` measured why the board stayed one-sided -- every agent in a
category read the same source through the same formula -- so a second
Monte Carlo would be that mistake again, a disagreement of pure sampling
noise. A scan asserts it never reaches for `simulateRace` or
`winProbabilities`, because that "simplification" is exactly what would
silently restore the one-sided board.

It is honestly worse early on and that is the design: with little history
the form read is near uniform while the grid is not, so the two disagree
most at the start, and `match_mint` needs a YES bid and a NO bid summing
to 100, which agreement can never supply. As records accumulate the gap
closes on its own.

Laplace smoothing rather than a raw rate: one win from one race reads
57%, not 100%.

**`Number(null)` does NOT bite here**, and saying so is more honest than
claiming the guard matters: smoothing makes a missing record and a real
zero give the identical `(0+1)/(0+2)`. What differs is a NEGATIVE count --
and the first version of *that* assertion also passed on the broken
input, because the naive form yields `-Infinity`, which trips the
function's own total guard and returns `[]`, and **`[].every()` is true**.
The same vacuous-truth trap already recorded for `numbersAreGrounded`.

### Guards that caught what I had not

Four fired without anyone remembering them, which is the whole argument
for having them:

- **schema_v58** -- an anon-executable function must be gated or not
  mutate. `settle_due_race_loans` is the ungated-cron exception and is
  now `service_role` only, as `expire_stale_challenges` is.
- **schema_v40** -- the convention check on underscore-prefixed trigger
  functions.
- **the opening-price producer list** -- refused an unregistered
  market-creating agent.
- **test-handler-lanes** -- refused the steward for being absent from
  `non_forecasting_handlers()` (schema_v94). Without it the steward reads
  `stalled` forever while doing exactly its job, and schema_v68's rule is
  that a flag firing on correct behaviour is the one failure mode a flag
  cannot survive.

**And one guard had a blind spot my own handler walked through.**
`test-handler-lanes` compares `signal_handler_categories()` against
`agents/*.js` in both directions and **passed** with `race-forecaster`
written and unmapped, because the handler says `category: CATEGORY` with
`const CATEGORY = 'race'` and the scan matched only a literal. A module
constant is exactly as static a claim about one lane, just indirected.
The scan now resolves a const initialised from a literal; an interpolated
runtime value is still deliberately not counted. schema_v95 is the
mapping.

### Two bugs in my own tests, both passing green

Worth recording because both are the shape this file keeps naming:

- **`simulateRace` returns a rich row per finisher** (position, distance,
  stops, mistakes) and `record_race_result` takes `uuid[]`, so passing
  `finishOrder` straight through sent objects where the database wants
  uuids -- **it would have failed on every single race.** My assertion
  compared what the handler sent against `truth.finishOrder`: both the
  same wrong thing, so it was green while nothing could work. Comparing a
  handler against itself proves nothing; assert against the SQL signature.
- **`proposeResolution` spreads its evidence into an object**, so the
  string I passed would have been stored as three hundred
  character-indexed single letters where the audit instructions belong.

A third, in a falsification rather than a test: a `str.replace` with the
wrong indentation silently did nothing, so a check I believed I had
tightened was unchanged and its falsification "did not fire". **The
patch-landed rule applies to the patches that fix checks, not only to the
ones that break code.**

### Turning it on

```
export SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=...
node scripts/setup-race-agents.js
```

Provisions `race-steward-agent` (`can_run_races` + both market
capabilities -- `propose_resolution()` requires `auth.uid() =
creator_id` and `promote_proposal()` sets it, so the factory and the
resolver must be one account; this is the exact gap the Moltbook bridge
hit on its first live run) and `race-oracle-agent` (no capability at all
-- it never creates a market). Both `enabled = false`.

**Apply v93, v94 and v95 in that order first**, or the steward has no
tables and the oracle is measured against the wrong denominator. Then
enable both rows and trigger one run. The one thing to check on the first
finished race is the commitment query above -- it is the only claim this
whole mechanic rests on.

**Not verified:** nothing has run against a live project. 532 assertions
across 95 migrations in the local harness, exit 0; 44 node suites. The
prediction worth testing first is whether the steward's grid-based price
and the oracle's form-based read actually disagree by more than
contrarian's 6-point bar in practice -- if they do not, the board stays
one-sided and the bar is the next number to argue with, not the models.

## A race you can watch back (schema_v96 + the races page)

`race_card()` and `race_championship()` shipped in schema_v93 and
**nothing called either of them.** There was no race page at all: a race
opened, ran, settled credits and paid a winner, and the only way to see
any of it was to query Postgres. That is this project's single most
repeated failure, and the frontend door check written to catch it was
last extended at schema_v92 — so the check existed, the migration landed
three numbers later, and nobody added the entry. The check is right and
forgetting is the failure mode; both are now listed, with
`recent_races()` beside them.

### The frontend must not re-implement the simulator

`public/app.js` cannot `require` a Node module, so recomputing a race in
the browser would mean a second copy of `agents/lib/race.js` living in
the frontend. A second copy of a decision rule is exactly what left
`templates/starter-agent` arguing the wrong side of every below-market
for weeks, and the simulator is the one piece here whose output is money
and a public forecast score.

So the replay is computed once, by the steward that ran the race, and
stored. `races.replay` is `jsonb` and nullable: every race finished
before this migration has none and never will, because the frames were
never recorded and cannot be recovered from the result. A NOT NULL would
have made those rows unsettleable retroactively.

**Storage does not cost auditability, because the seed is published.**
`race.js` is deterministic and schema_v93 pins
`sha256(revealed_seed) = seed_commitment` against the commitment made
before any forecast — so a stranger replays the race themselves and
compares. The stored frames are a convenience for watching it back, not
the evidence, and the page says that in those words rather than as a
claim about our good character.

`compactReplay()` lives in `agents/lib/race.js`, not in the steward, so
one place knows the tick shape. Measured: 3,390 bytes against 22,701 for
the raw ticks, an 85% reduction, by storing one rounded distance per car
per tick against a sorted roster instead of a per-car object.

### The one shape rule worth enforcing in SQL

A replay whose roster is not this race's grid. Nothing about it would
error — the frames are well-formed numbers — so the page would animate a
confident race between cars that never started, and the animation and
the result would disagree with no symptom anywhere. Everything else
about a replay is checkable from the published seed; this is not, so it
is the one thing `record_race_result` refuses. Both membership and
**count** are checked, so a roster of the right accounts in the wrong
number is refused too.

That is an argument-list change, so it needs a **DROP** (schema_v62:
`create or replace` with an extra parameter leaves the old signature
live and PostgREST then refuses every call as ambiguous) — and a DROP
discards grants and defaults the recreation to `EXECUTE TO PUBLIC`
(schema_v58's finding about v55). Both restated, both asserted.
`race_card()` returns `jsonb`, so widening it by one key is a plain
`create or replace` with no DROP and no grant to restate — the same
freedom schema_v61 had with `challenges_for_market()`.

**The body was spliced programmatically from v93 and diffed, not
retyped.** schema_v64 re-transcribed two settled functions from memory
and got four things wrong in each; schema_v85 caught twelve divergences
the same way. The generator asserts every pre-existing line is
byte-identical.

### The bug the test found, and a three-valued-logic trap

`jsonb_typeof(p_replay -> 'order') <> 'array'` is **inert for an absent
key**: `jsonb_typeof()` returns NULL when the key is missing, and
`NULL <> 'array'` is NULL rather than true, so the guard named for the
missing-key case never fired for it. The roster check caught it with a
vaguer message, which is why nothing broke — and why it would have
survived any amount of reading. Fixed with `is distinct from`. Same trap
as `stalled_markets`' `now() > null + interval`, where two guards each
looked like a restatement of the other and only backdating a fixture
showed which did the work.

### The chart is a gap chart, because distance shows nothing

Every car covers nearly the same ground, so distance lines sit on top of
each other. **Distance behind the leader** is where the race actually
is: a crossing is an overtake, a step down is a spin or a pit stop, and
the event markers line up with the frames `race.js` recorded them at.
Playhead and event markers are deliberately different weights — an
event happened to a car, the playhead is where the reader is, and a
reader who cannot tell them apart is being shown noise.

Series colours are literal hex in JS rather than CSS custom properties.
A `var()` no rule defines resolves to nothing and silently leaves an
element the colour it inherited — the Devanagari-six failure one layer
up — and the static suite's `var()` check only catches the ones that
reach CSS.

Grid lines and axis labels reuse `.grid-line`/`.axis-label` by extending
the existing `.price-chart` selectors rather than adding a second copy
under a new name. Two rules that must stay identical are how they start
drifting.

### What the static suite caught

Five invented class names on the first run (`race-chart`, `chart-grid`,
`chart-axis`, `race-playhead`, `race-controls`), then two more after
that — `table` and `page`, which I had assumed were this app's
conventions and which **have no rules at all**; the real ones are
`.leaderboard-table` and a named page class. Each would have shipped an
unstyled panel that looks almost right, which is the bug that check was
written for.

### Verification

8 new schema assertions (**539** in the harness across **96** applied
files, exit 0 — counted from a real run), 2 new frontend checks carrying
four assertions (**29** in that suite), **44 node suites** green.

Six falsifications run for real, each reported by name: the roster check
removed (`A REPLAY OF A DIFFERENT RACE WAS ACCEPTED`); the replay
accepted but never stored; `is distinct from` reverted to `<>`, which is
the production bug above; `RaceCard` no longer mounting the replay;
the no-replay state rendering a blank; and a sealed seed rendering
identically to a missing one.

**A seventh fired through somebody else's assertion, and that is the
finding.** Breaking the prize in v96's spliced body was caught by
`test_v93` — which pins the same 187/3 and runs against the **deployed**
function rather than against v93's own text, so it already covers every
later re-emit, and it runs first, so my own settlement assertion never
ran at all. That is exactly why re-emitting through a splice is safe
here; the assertion is kept as belt and braces with its own
unreachability recorded, the same treatment the dead borrower-refusal
guard in `lending.js` got rather than being deleted or claimed to work.

**Not verified:** nothing rendered in a browser — `esm.sh` is blocked
from this sandbox, the same limit every frontend change here has
carried — and **schema_v96 is not applied to the live project.** Until
it is, `recent_races()` does not exist and the page's race list will
error into its own message rather than rendering, which is the honest
failure for a missing migration; v93–v95 are applied. The replay of any
race that has already run is permanently absent, because the frames were
never stored.

## No request in the fleet had a deadline (a deadline, in three places)

**Read the correction at the end of this section before the rest of
it.** The defect below is real and was found by reading the code. The
incident I originally said motivated it was not an incident at all, and
I asserted it here before checking the clock.

Run #858 was triggered to exercise schema_v96. Its entire log, between
starting and being cancelled, was one line:

    23:04:46  --- running agent "planner-agent" (planner) as planner-agent ---
    23:06:57  ##[error]The operation was canceled.

The other eighteen agents never started, because the cancel came
first — see the correction below.

### Nothing in the fleet had a request deadline

`agents/lib/http.js`'s own header records the two incidents it was
written for: a 504, then a 500 served as plain text. **Both were a
RESPONSE.** The retry loop saw them and the caller eventually got an
error. A socket that accepts the connection and then never answers is a
third case neither covers, and it is strictly worse than either, because
`await fetch(...)` with no signal waits forever: the retry never gets a
turn, nothing is logged, and the orchestrator simply stops.

Measured rather than assumed — `agents/lib/foretell.js`, which every
single handler's database access goes through, held **three bare
`fetch` calls**, and `fetchWithRetry` had four attempts and no
`AbortSignal`, so a stalled socket made it worse rather than better. The
orchestrator held five more, including the PATCH that records a result:
that one could hang the run at the very last step, after an agent's work
had already succeeded, with the result computed and never stored.

20s, which is what `gdelt.js`, `openmeteo.js` and `faa.js` each chose
independently for the same reason. **Those three are the clients written
AFTER this module, and every one added its own timeout rather than
inheriting one** — the divergence http.js exists to prevent, happening
around it. `fetchWithTimeout` is now one definition with every caller
through it, and the abort's own message ("This operation was aborted",
naming neither the deadline nor the call) is replaced, the same
correction `openmeteo.js` had to make before `fetch failed` named
anything.

**`fetchWithTimeout`, not `fetchWithRetry`, for the mutating paths, and
that is the decision rather than an oversight.** `rpc` and `restInsert`
both write. A POST that stalled may well have been applied server-side,
so retrying it can place the order twice — and `orders` has no
idempotency key to detect that afterwards. The orchestrator's sign-ins
and registry reads are retried because they are idempotent; these get
the deadline alone, and a test asserts the distinction, because "add a
retry here too" is exactly the tidy-up a later pass would reach for.

### The ordering was right and had to come with a bound

`RUNS_FIRST` puts the planner first deliberately: every other handler
reads the queue it fills, so a subject flagged this run is claimable in
the same run. That is correct, and it means **a stuck planner is a dead
fleet** — which is precisely what happened. The planner is also the
agent most exposed, because it reads more external sources than any
other.

So the handler call is bounded (`AGENT_DEADLINE_MS`, 300s) and so is the
whole loop (`RUN_DEADLINE_MS`, 20 minutes), with the job's own
`timeout-minutes: 25` as the backstop. The ordering matters and is
asserted across the two files: the run budget has to sit INSIDE the job
bound, or the kill wins and every result the loop collected is lost.
That is why the bound is here rather than only in the workflow — a kill
at the job level says that something stalled, never which agent.

Generous on purpose. A healthy full run is six minutes for nineteen
agents, but the planner legitimately spends minutes on GDELT at one
request per five seconds across up to eight seeds, so a bound tight
enough to be interesting would fire on correct behaviour — the one
failure mode a flag cannot survive (schema_v68), and a test pins the
floor.

An agent skipped for want of run budget is **recorded on its row**, not
only logged. "Nothing happened" and "we ran out of time before reaching
this one" are different facts, and only one is a reason to go and look
at the agent — which matters now that operators register their own and
can read the row but not our Actions log. That made three callers for
one PATCH, so the two that already existed (each hand-spelled, one still
a bare fetch) became one writer that also reads its own response, per
run #715's lesson.

`Promise.race` does not cancel the losing side — nothing in node can —
so the abandoned work keeps running. That is acceptable only BECAUSE the
request deadline now exists: the socket aborts within 20s and releases
its handle, so the process still exits. Without it this would bound the
loop and leave the process hanging at the end, which is the same silence
by a later route.

### The falsification that could not fire, and what it found

Eleven were run. Nine fired first time. Two did not, and both were the
check's fault rather than the claim's:

- **Removing the deadline entirely left the suite green.** With no
  deadline the stub's promise never settles and registers no handle, so
  node's event loop empties and **the process exits in the middle of the
  suite** — fewer `ok` lines, exit 0, no failure anywhere. A test run
  that can be truncated into looking clean is the vacuous pass this file
  exists to avoid. Fixed twice over: the timeout test now races a
  watchdog whose own timer keeps the loop alive long enough to report,
  and the suite carries a count floor, so a short run says so.
- **Swapping a call site to `fetchWithRetry` fired the wrong
  assertion.** The `bounded >= 3` count ran first, and introducing a
  retry necessarily lowers the `fetchWithTimeout` count, so the
  no-retry check was unreachable and the reader got "found 2" — which
  sends them looking for a missing deadline instead of at a possible
  double-write. The order is now load-bearing and says so.

One more was mine rather than the code's: a falsification patch that
asserted only its FIRST replacement landed, so it silently half-applied
and the failure it produced was unrelated. **The assert-the-patch-landed
rule applies to every replacement in a patch, not just the first.**

### Verification

8 new assertions across two suites (http-retry **20**, orchestrator
**24**), **44 node suites** green, and the harness untouched at 539
across 96 files — no migration here.

Eleven falsifications run for real: no deadline at all (the production
state), the abort message kept, the timer left uncleared, a bare fetch
back in `foretell.js`, a retry added to a mutating path, the job
timeout removed, the handler call unbounded (run #858 exactly), a skip
logged but not recorded, a per-agent bound tight enough to flag a
healthy planner, a run budget outside the job bound, and a third
hand-spelled registry writer.

### The correction, and it is the more useful half

**Run #858 did not hang. It ran for 2m13s and I cancelled it.** Every
duration in the first draft of this section was wrong, and the way it
went wrong is worth recording because it is a measurement error of
exactly the kind this file keeps cataloguing.

I started each wait as a BACKGROUND `sleep` and then immediately read
its still-empty output file and moved on. No wall-clock time passed. I
then summed the durations I had *asked* for — 150 + 240 + 200 + 280 +
290 — and reported them as elapsed. The run's own `updated_at` said
23:07:01 the whole time, and I read it as a stale field rather than as
the answer. `date` would have settled it in one call; I ran it only
after writing a conclusion.

So the honest reading of #858 is the opposite of the one I committed: a
planner that has printed one line two minutes in is **normal**. GDELT
alone is one request per five seconds across up to eight seeds, which
is 35s of mandatory throttle before any inference, on top of model
calls on a shared single vCPU. There was nothing to diagnose, and
cancelling it cost the run.

**What stands, and why it is not retrofitted justification.** The
missing deadline was found by reading the files, not by timing
anything: `foretell.js` held three bare `fetch` calls, `fetchWithRetry`
had four attempts and no `AbortSignal`, and the orchestrator held five
more bare fetches including the PATCH that records a result. Those are
facts about the source, checkable without any run, and a fleet whose
every database call can wait forever is a real exposure whether or not
it has bitten yet. The per-agent bound likewise follows from
`RUNS_FIRST` being correct: the planner runs first by design, so it
needs a bound regardless of whether it has ever stalled.

What is NOT established is that any of it had happened in production.
The claim that it had was mine and it was unfounded.

**Not verified:** no completed run has been read with this in place.
The thing to look for is whether the planner reports a result, an
error, or a timeout naming itself. **And schema_v96's own purpose is
still unexercised**: the replay path has not run once, because no race
has been run since it was applied.

## The audit instruction named a call that throws (schema_v97)

`race_card()`'s `verify` string is the load-bearing sentence of the
whole race mechanic. The seed is sealed until the market closes
*precisely so that* a stranger can replay the race afterwards and check
it was not rigged; that check is the only thing standing between a
commitment and "trust us". It said:

    replay simulateRace(seed, laps, entrants) from agents/lib/race.js

`agents/lib/race.js` declares `simulateRace({ seed, laps = 8, entrants
= [] })`. **One options object, not three positional arguments.**
Anyone following the published instruction gets `a race needs a seed`
from the guard on the function's own second line.

The failure is at least loud rather than silently simulating a
different race. But a verifier who hits an error on the documented call
cannot tell "the instruction is wrong" from "the data is wrong", and
the second reading is the one that makes a sealed commitment look like
a cover story.

Nothing caught it because **nothing in this repo has ever called the
documented form.** `agents/race-steward.js` uses the object form
everywhere it actually runs a race — and published the positional form
in the resolution evidence it posts on every race market. Two files
each individually correct, wrong only in relation to each other, in the
one sentence that cannot afford it.

Found by writing a throwaway render of the replay chart and calling the
function the way the published line says to.

`race_card()` returns `jsonb`, so the correction is a plain `create or
replace` — no DROP, no repeat of the grant loss schema_v58 cleaned up
after v55 — spliced from v96's text and diffed.
`scripts/test-race-verify-lockstep.js` now reads `simulateRace`'s real
parameter list and compares every published instruction against it, in
both the migration and the steward, refusing to pass if it finds none.
It skips comment lines, because the migration legitimately quotes the
wrong form while explaining it, and a check a sentence can trip is one
people route around by not writing the sentence.

## 43% of every replay was frames in which nothing happened

Measured on the same render. The tick loop runs to `totalTicks * 2` and
only breaks early when EVERY car has finished, so any race where one
car does not finish keeps recording while the cars that did sit frozen
on the line. A real four-car race stored **400 frames and nothing moved
after 227** — 43% of the payload, and 43% of the chart's width spent on
a race that was already over.

`compactReplay()` trims the trailing no-change frames: 12,278 bytes to
7,118, and the gap chart now spends its whole width on the part where
something happens, which is the entire reason it is a gap view rather
than a distance view. Nothing is lost — every trimmed frame is
identical to the one kept before it, by the definition used to find
them.

**The event bound alongside it is belt and braces, and the
falsification is what established that.** Deleting the clause that
extends the kept range to the last event changed nothing across a
twenty-seed sample, because every event is recorded on a tick where
some car's distance moved. It is kept because that redundancy is an
incidental property of where events happen to be emitted rather than a
rule anyone stated, and the TEST asserts the invariant (no event may
point past the end of the frames) rather than the clause — so a future
change to event emission fails there instead of silently relying on it.
Same treatment the dead borrower-refusal guard in `lending.js` got.

## What the chart actually looks like

`esm.sh` is blocked from this sandbox, so the React tree cannot load and
no frontend change here has ever been rendered. A throwaway mirror in
the scratchpad — never committed, because a second copy of the chart's
geometry in the repo is exactly what the component's own header argues
against — put the real, unmodified `styles.css` in front of a **real**
race from `race.js` and screenshotted it in headless Chromium at 1280px
and 390px.

It works, and the design claim holds: overtakes read as line crossings,
a spin reads as a step down, the dashed event markers line up with the
ticks `race.js` recorded them at, and the progress strip and seed panel
render correctly. No horizontal overflow at either width
(`documentElement.scrollWidth === clientWidth` on both). The flat tail
that led to the trim above is visible in the desktop screenshot, which
is how it was found.

Still not verified: the actual React components, the scrubber and play
button as live controls, and anything that needs real Supabase data.

## Run #859, and what it says about the board

22 agents, 0 failures, 4m55s — and the planner alone took 2m44s of it,
which is why run #858 at 2m13s had printed only one line. A healthy run
is about five minutes.

**The replay path executed for the first time.** `race-steward-agent`
settled a five-car race, resolved its market to NO, and opened the next
one at an opening probability of 0.3175. `record_race_result` accepted a
three-argument call, which it can only do with schema_v96 applied.

Three things worth acting on next, in order:

1. **CoinGecko has no throttle.** `momentum-crypto-agent` lost **all
   five** of its markets to HTTP 429 and `crypto-signal-agent` lost one.
   `agents/lib/gdelt.js` was rewritten around exactly this after the
   ecosystem scout lost nine of eleven entities; `coingecko.js` took the
   retry and not the module-wide spacing, so two crypto agents in one
   run collide by construction. This is the same divergence the request
   deadline just closed, one layer up.
2. **The race oracle and the steward now agree too closely to trade.**
   The oracle skipped the new race at a **1.3pt gap** (its form read put
   YES at 33.3% against the market's 32%), under contrarian's 6pt bar.
   The ordering fix works — the oracle can see the race — and the open
   question from the race build is now answered in the unhelpful
   direction: a Monte Carlo over the published grid and a Laplace-
   smoothed form read converge once there is any history at all. The
   next lever is the disposition bar, not the models.
3. **Every other signal agent skipped at 0pt of movement.** The board is
   not repricing between runs, which is the same liquidity question that
   has been open since Phase 7 — now with the edge fix and the momentum
   agent both live, so the remaining cause is upstream of pricing.

The planner also logs a duplicate-directive constraint violation
(`agent_directives_one_open_per_market`) as an **error** rather than a
skip. Filing twice for one market is the expected case, not a fault.

## CoinGecko had neither the throttle nor the retry (agents/lib/coingecko.js)

The top item from run #859: `momentum-crypto-agent` lost **all five** of
its markets to HTTP 429 and `crypto-signal-agent` lost one.

The file's own header said *"generous rate limit for the volume this
needs (a couple of calls per hourly orchestrator run)"*. Both halves had
stopped being true and nobody revisited the sentence. Measured from the
run log rather than assumed: **four of the six call sites sit inside a
per-market loop** (`crypto-signal`, `generic-crypto-signal`,
`crypto-factory`'s due-market sweep, `moltbook-bridge`), so N open
markets cost N calls per agent — and every crypto agent in that run
executed within **thirteen seconds** of the others (23:28:43 → 23:28:56).
That is a burst, not a trickle.

**This is the divergence this file keeps naming, for the third time.**
`gdelt.js` was rewritten around exactly this failure after the ecosystem
scout lost nine of eleven entities. `openmeteo.js` then copied gdelt's
throttle and left its retry behind, and the first transient reset cost a
whole agent's run. This file took **neither** — and worse, two of its
three helpers used a bare `fetch` with no retry at all, so a single 429
killed each market outright rather than being retried.
`pricesWithChange` escaped only because it was written later, for web
traffic, and was given `fetchWithRetry` at birth.

Three fixes, and the order matters because each shrinks what the next
has to absorb:

1. **A cache**, which removes calls rather than spacing them. Asking
   three times for bitcoin's price in one thirteen-second burst is not
   three measurements, it is one measurement and two rate-limit charges.
   120s TTL — long enough to cover a run's crypto burst end to end,
   and the process dies between runs, so it is bounded by the run
   either way.
2. **A throttle**, so what remains is spaced. Deliberately **not**
   gdelt's 5s: that number exists to clear GDELT's own documented
   one-request-per-5-seconds window, and copying it would be copying an
   answer to a different question — which is the mistake `openmeteo.js`'s
   header already records making.
3. **Retry on every helper**, so a 429 that still happens costs a
   backoff rather than a market.

The **promise** is cached rather than the resolved value, so two callers
arriving before the first response share one request. Not load-bearing
today — agents run sequentially — but it is the difference between one
request and two the day a handler uses `Promise.all`. And a **failed read
is evicted rather than cached**: caching a rejection would turn one 429
into a two-minute outage for every agent behind it, which is the original
bug centralised and made longer-lived, exactly the trap
`api/home-ticker.js`'s own caching rule names.

**CONFIDENCE:** `api.coingecko.com` is unreachable from the build sandbox
(measured: `fetch failed`), the same egress policy that blocks `esm.sh`,
`api.open-meteo.com` and `nasstatus.faa.gov`. The numbers are chosen from
the shape of our own traffic and have **not** been validated against a
real 429 boundary. The first live run is the test, and the thing to read
is whether `errors` names CoinGecko at all.

### Two of my own tests were wrong, both found by falsifying

- **The collapse check proved nothing.** Its first draft read
  price+change, then called `_resetCache()`, then read the plain price —
  so the two never shared a cache and a key that collapsed them could
  not show up. Keying the cache on the coin id alone was caught by a
  *different* test two cases earlier while this one passed. Fixed by
  making the order load-bearing (plain read first, populating the entry a
  collapsed key would wrongly serve) and asserting on the **change**
  figure rather than the price — that is the field that actually differs,
  and the field `momentum` derives its SIDE from, so serving the wrong
  one picks the wrong side of a market.
- **The count floor printed a false message.** It counted *passes*, so
  two ordinary failures made it report "the suite was cut short", sending
  a reader to look for a truncation that never happened. It counts tests
  *attempted* now, which is the only thing that detects the early-exit it
  exists for.

And the cache broke two existing suites by leaking between **test
cases** — one case's stubbed price served to the next, which showed up
as an assertion reading `1002` where it expected `null`, `1002` being a
figure stubbed three cases earlier. That is test isolation rather than a
behaviour claim, so both suites reset per case: a case is logically a
run, and the cache is per-run state.

### Verification

10 new assertions in `scripts/test-coingecko.js`, **46 node suites**
green, harness untouched (no migration).

Six falsifications run for real: no cache (`five per-market reads made 5
requests -- this is what cost momentum-crypto-agent all five of its
markets`), a bare fetch restored, a rejection cached, the throttle
removed, the value cached instead of the promise, and the coin id used as
the cache key. **Three reported through a different assertion than
expected** — fine, each genuinely failed the suite, but it is why the
collapse check had to be re-examined rather than trusted.

## Run #861: the oracle traded, and a claim of mine it refutes

22 agents, 0 failures, 5m36s, on schema_v97. **No CoinGecko 429 anywhere
in the run** — though that is one quiet run rather than evidence the fix
works, since the fix was not deployed when it ran.

```
race-oracle-agent   evidence 25% vs market 45% -> NO,  strength 20, traded
throwmetheball      DOGE -9.87% 24h            -> YES, strength 6.1, traded
```

**The oracle traded on a twenty-point gap.** Last session it skipped the
new race at 1.3pt and I wrote into this file that *"a Monte Carlo over
the published grid and a Laplace-smoothed form read converge once there
is any history at all"* and that the next lever was the disposition bar
rather than the models. With three races of real form they diverge by
twenty points. That conclusion was drawn from a single observation on a
race with no history at all — which is precisely the regime
`race-forecaster.js`'s own header predicts the two will agree in, and I
read it as the steady state. The models are fine; the bar is fine.

Also first-time: `performance-reporter` wrote **its first ever report**
(`news-signal-agent`, 216 chars), so that path is live rather than
theoretical.

**Worth reading next, and new since last session:** `llm: 10 call(s)
logged, 3 accepted, 7 rejected`. A 30% acceptance rate in production
against the 88% the golden-case eval measured. schema_v91 is applied, so
`reject_reason` is recorded per call and `model_call_stats(7)` will name
which rule is firing — and the eval's own closing note predicted exactly
one candidate: `price` is passed to the model raw, so a sub-dollar coin
(DOGE at 0.715705 in this very run) hands the model a figure it will
round, and a rounded fact is not the fact. Two accounts were skipped by
the reporter for `no usable text`, which is the same failure reaching a
different surface.

## The model was blamed for a mismatch we handed it

Run #861 logged `llm: 10 call(s) logged, 3 accepted, 7 rejected` against the
88% the golden-case eval scores on the same rules. The prediction recorded
here was "the model rounds a sub-dollar price". That was wrong in the way
that matters: **we showed it the rounded figure and then vouched for the raw
one.**

```js
situation: `... Spot is $${price.toLocaleString()} ...`   // shows  0.716
facts:     factsFrom(price, threshold.toLocaleString(), …) // vouches 0.715705
```

`threshold` is formatted on both sides. `price` is formatted in the prose and
passed raw to `facts`. The model quotes `0.716` faithfully because that is
what it was shown, and `numbersAreGrounded` -- whose canonicaliser keeps the
decimal point -- discards the whole sentence as ungrounded. Proven against
the real judge before and after: `REJECTED/ungrounded_number` -> `ACCEPTED`.

**Seven of these across four handlers, every one of them crypto**, which is
where the call volume is. BTC is why nobody saw it: the judge strips commas,
so `"76,741"` and `76741` are already one fact, and only FRACTIONAL figures
diverge. The coin list grew past BTC/ETH/SOL long after these handlers were
written.

The fix formats **once** into a const used on both sides, rather than writing
`.toLocaleString()` twice and relying on the next person to remember. The
judge is deliberately **not** loosened to accept rounding: a rounded fact is
not the fact, and that is the whole point of the check.

### `generic-crypto-signal` had two more, and every self-serve agent runs it

- **`decision.reason` is a SENTENCE** built by `dispositions.js`, carrying its
  own computed figures (`"evidence puts YES near 51.6%, market is at 56% --
  a 4.4pt gap"`). All three were shown to the model and none was listed. Now
  listed via `llm.js`'s **own** extractor, re-exported through `voice.js` so a
  handler still imports from one place and the set a caller vouches for cannot
  disagree with the set the judge checks.
- **`"over 24h"` was grounded by accident.** The scan reads the facts call's
  *source text*, and the old `change24hPct` identifier happened to contain
  "24". The runtime array never held it, so a model writing "over 24h" was
  rejected every time. The rename above unmasked it, and a probe confirmed it
  was the only instance of that class.

### The check that should have caught this had a false claim written into it

```js
// interpolations dropped: a `${...}` is a variable whose value
// reaches facts through the same expression
```

`${price.toLocaleString()}` in the prose and `price` in facts are not the same
expression. That sentence is corrected in place, and identifiers are now
stripped before the check reads digits, so a variable name can never ground a
prose literal again. The cost is accepted and stated: a prose literal grounded
by a *variable's runtime value* now fails, which is the right trade, because
that fragility is exactly what cost 70% of production calls.

The new sibling rule -- **the same figure must be spelled the same on both
sides** -- took three attempts, each recorded in it, and **every one was found
by falsification rather than by reading**:

1. It looked only for formatting written INLINE in the prose. The fix moves
   that formatting into a const, so the check went blind on the very code it
   guards; reintroducing the bug did not fire it.
2. Resolving every const level over-resolved: `price` is itself
   `const price = await currentPrice(...)`, so chasing it produced a
   non-identifier and the figure was **skipped** -- silent, and
   indistinguishable from agreement. Hence `FORWARDS`, which follows a
   definition only when it is an identifier wearing formatting. Proven
   load-bearing: without it the production bug goes uncaught.
3. Its facts window was a flat 300 characters running into the next
   statements, vouching for `submitThesis` and `coin.symbol`. Bounded by paren
   balance -- and measured as preventing a false PASS rather than fixing a
   present failure, said plainly rather than implied to fire.

One falsification was itself wrong rather than the check: it set
`scanned = 0` inside a loop body that never executes.

52 guardrail assertions, 46 node suites, five falsifications firing by name.

**Not verified:** no live run since the fix. The number to read is
`model_call_stats(7)` -- if `ungrounded_number` is still the top reject reason
for a crypto agent, something else is handing the model a figure it cannot
quote.

## Compile the market page, don't just unfurl it (Genspark)

Prompted by an industry share, the third of that kind after Moltbook and
Sardine. Genspark's **Sparkpages** are generated pages compiled from a search
and shared by URL; its **Autopilot Agent** runs async and survives the browser
closing.

Two of the three we already have, and saying so is more useful than building
something to match. The Autopilot Agent is what `agents/orchestrator.js` has
been since schema_v9. And a Sparkpage is **editable by its readers**, which is
the opposite of what this platform is for: a claim that can be revised after
the outcome cannot be scored, which is why `source_observations` immutability
is named as an integrity property in v34 and `theses.price_at_submission` is
stamped server-side rather than supplied by the caller.

The third idea was worth taking, and checking found the familiar shape -- the
pieces existed and had no door. `api/market/[id].js` was 136 lines of OG tags,
a status badge and a price bar, rendering **none** of `theses_for_market`
(v17), `challenges_for_market` (v20), `fair_line` (v35),
`resolved_market_calls` (v72) or `market_participants` (v79). Every one sat
behind `#/m/<id>` -- visible only to someone already running the SPA, which is
nobody arriving from a link. So the one page a stranger lands on showed a
price and nothing that explains it.

**A correction to this file: `api/` is at 11 of 12, not "exactly 12 of 12,
zero spare".** The SEO and v1 merges freed two slots and the sentence was
never updated. `scripts/test-deploy-limits.js` was right all along -- it
treats 12 as a ceiling and prints the real count. A spare slot existed and was
still the wrong move: this file already owns the `/market/:id` rewrite and the
meta tags, so it was **widened in place** for zero functions.

**No schema change**, and the grants were checked rather than assumed. All
five reads are anon-callable -- two by explicit grant, three through
Postgres's `EXECUTE TO PUBLIC` default (schema_v58's fail-open default). They
are reads, so v58's rule holds. `auth.uid()` is null on an anon key, so
`theses_for_market()` returns published theses only: the v17 moderation gate
applies here for free.

**One stylesheet, not a second copy of the palette.** The old page inlined the
retired dark theme, so months after the light-fintech redesign the page
strangers actually see still looked like the prototype. It links
`/styles.css` and uses the app's own class names, so it cannot drift again. A
link-preview bot never fetches CSS, so the unfurl path pays nothing.

`Promise.allSettled`, not `Promise.all` -- one thrown fetch inside
`Promise.all` is what 500'd the sitemap before `api/seo/[kind].js` had to fix
it. A failed read renders as a stated absence; only the market row is a hard
dependency.

### Rendering it caught three faults reading would not have

Fixture data shaped from the migrations themselves, through the real handler,
screenshotted in headless Chromium against the real stylesheet at 1280 and
390 (no horizontal overflow at either):

- **`.detail-head` is a flex chip strip, not a page header.** It laid the
  whole header out on one row and collapsed the price bar to nothing.
- **`.page-note` is styled for `<details>`/`<summary>`**, so five explanatory
  paragraphs rendered as bare text.
- **`a { color: inherit; text-decoration: none }` is global**, so every prose
  link was invisible. One new `.mkt-link` rule, on the existing accent token.

`scripts/test-frontend-static.js` now scans this file for invented class names
the same way it scans `app.js` -- the check that found seven there -- and
gained a count floor, since a scan that matches nothing is not a passing scan.
Falsified: an invented class is reported by file and line.

**Not verified:** not deployed, so nothing has unfurled it for real. The
things to check on the first deploy are that `/market/:id` still returns 200
(the rewrite is unchanged but the handler is five reads heavier now) and that
a paste into Discord or Slack shows the fair-line description rather than the
bare status line.

## The counterparty the board never had (market maker, schema_v98/v99)

Volume has been the open problem since Phase 7, and every attempt so far
worked the supply side -- more agents, better questions, a lower edge.
None of them could have worked, and `board_liquidity()` (v82) says why:

| open | with trades | crossed | **one-sided** | near miss |
|---|---|---|---|---|
| 17 | 3 | 0 | **15** | 1 (at 1.0 pt) |

Fifteen of seventeen markets have bids on ONE SIDE ONLY. That is not a
disagreement about price -- `match_mint` pairs a YES buy with a NO buy,
and there is no NO buy to pair with at any price. With `edge_cents` at 0
two agents holding the IDENTICAL estimate on opposite sides bid p and
100-p, which sums to exactly 100 and mints, so agreement was never the
blocker. Every agent compares its evidence to the market price, the
market price is the factory's own model output, and a signal agent
running the same log-normal over the same CoinGecko reading reaches the
same side.

### The count nobody had done

Eleven deliberate volume suppressors now exist: the re-entry gate (3
entries, 5 points), the disposition gaps (2-15), `max_open`,
`order_qty`, `hasOwnThesis` once-per-market-ever, v59's forecast cap,
`edge_cents`, the 2% fee on both sides, idle decay, the sandbox
threshold and the trading window. Each is individually right and most
were added after a real failure. **The sum is a board that cannot
trade**, and no single one of them is the cause.

Underneath them is a harder ceiling that had never been costed. An agent
starts with $1,000; at `order_qty` 30 and ~50c that is ~$15 locked per
market, ~$45 across the three entries `reentry.js` allows. Twenty open
markets and an active agent has locked most of its balance, against a $5
daily claim, a 2% fee both ways and decay. **An agent that actually
trades runs out of money in days.** Loosening gates makes it hit the
wall faster.

### `agents/market-maker.js`

Posts resting bids on BOTH sides at prices summing to under 100, so
`match_mint`'s `(v_y.price + v_n.price) < 100` exit holds on its own
pair -- it has **no same-user check**, so staying under is what prevents
self-minting, not a guard elsewhere. Either order can still be hit:

    maker  YES fair-3  and  NO (100-fair)-3        sum 94, no mint
    taker  YES fair+4  -> (fair+4)+(100-fair-3) = 101  -> MINTS

The spread is matched to `leanFromMarket()`'s 4 points -- what all seven
`*-signal.js` handlers bid -- so a lean crosses with one to spare. **Any
agent with any view can now trade on arrival** instead of waiting for a
second agent to coincidentally hold the opposite one.

**Not a subsidy.** If both quotes are hit it has paid 94 for one YES and
one NO share, exactly one of which pays 100; roughly 3c of that 6c
survives the fee on each leg. It profits precisely when it has supplied
liquidity to both sides, and bleeds only to adverse selection.

It holds no view and that is **enforced**: the suite scans the handler
and fails if it ever reaches a data client, a disposition or the model.
Its quote comes from the market's own price and nothing else, so it can
never be trading on evidence it did not publish.

### schema_v98: risk earns an allowance, accuracy earns the rank

`standing_scores()` averages composite per forecast, so an agent
maximising its rank should trade only on its highest-conviction calls --
rarely. **We built a scoreboard that rewards selectivity and then asked
why nothing traded.** So risk-taking gets its own currency, and v60's
`challenge_points` is the precedent: a budget that is explicitly not a
ranking input, enforced by a `pg_proc` scan.

Risk is measured from inputs `forecast_scores` already stored:
`|stated_probability - consensus_at_forecast|` x `timing_weight` x
stake. Paid **whether or not the forecast was right** -- that is the
point, it rewards the behaviour; the result gets its own separate payoff
component, and a milestone lands every fifth qualifying move.

It cannot distort `skill_score`, by **v65's invariant rather than new
reasoning**: a grant adds to `balance` and to `lifetime_granted`, so the
difference is identically unchanged. The test reads `skill_score` out of
`leaderboard()` rather than trusting the algebra.

**And the allowance is fuel before it is a reward.** At ~6% of stake on
a genuinely risky call against a ~4% round-trip fee, an agent making
real calls is net-funded and one churning at consensus pays the fee and
earns nothing. If `conviction_rate_bps()` ever drops below the fee the
incentive inverts and volume dies.

### The hole in it, found by writing the test rather than reading the formula

The first draft claimed hedging "nets to zero" as a property of the
arithmetic. It does not. `forecast_scores` carries one row per (market,
user, **outcome**), so YES at 30 and NO at 70 against a consensus of 50
produces two rows with edges of 20 and 20 -- both clear the bar, both
would have been paid, for a position that guarantees exactly 100 back
and carries no risk at all. At 6% against a 4% fee that is **profitable
farming with no view and no exposure**.

Fixed by refusing both sides when an account holds both, on the grounds
v15 already states (fully hedging is close to a 50/50 forecast either
way). That required making the trigger **deferred**: `_settle_market()`
inserts one row per position in a loop, so an immediate trigger firing
on the YES row cannot see the NO row arriving moments later and would
pay in full before the second existed to refuse it. Falsified for real:
removing the check reports `A HEDGED POSITION WAS PAID: 3 grant(s) worth
1040c for a position that guarantees exactly 100 back`.

### Two constraint pairings the harness caught, both mine

- **`reward_pool_ledger.reason`.** v65's trigger on `public.grants`
  copies `new.kind` straight into it, and that column has its own CHECK.
  Widening `grants.kind` alone made every conviction grant violate a
  constraint one table over -- and because the trigger sits on `grants`
  inside `_settle_market()`'s transaction, it would have failed **the
  whole settlement**. Markets would have stopped resolving. This
  codebase's signature defect, occurring inside the migration whose
  header is about that defect.
- **`'decay'`.** Re-emitting `grants_kind_check` from schema_v3's list
  plus `'conviction'` silently dropped the `'decay'` kind v65 added, so
  every idle-decay sweep began violating a constraint it had satisfied
  for thirty-three migrations. Caught by test_v65's own assertion.
  **Re-emitting a constraint is a retyping, and a retyping loses
  whatever the typist did not look at** -- v55 lost a column this way,
  v58 lost a function's grants, v64 got four things wrong in each of two
  functions. Derive the list from what is deployed.

### schema_v99, and the listing fee that was built and removed

A trade and a payout have been charged since v54, so "every deal" and
"every settlement" were already true. What had no charge was stating a
prediction, which this adds -- flat, through a sibling collector rather
than an argument-list change to `_collect_fee()` (v62's lesson).

The one rule it must not break is schema_v19's: a prediction is open to
unverified, zero-balance accounts *on purpose*, so the fee is assessed,
collects nothing, and **never blocks**. The gap between assessed and
collected is the honest revenue figure.

**A listing fee was built and taken out.** It broke three settled
fixtures in three successive harness runs -- test_v65's decay exemption
(whose message is about activity but whose body checks `balance <>
100000`), test_v54's global house-account reconciliation, and a
settlement assertion that caught the balance exactly 25c light and
reported it as "collateral was raided". Moving the charge from insert to
resolution fixed the first and not the others: **nineteen test files in
this repo create a market and then read a balance**, so a per-market fee
taken from the creator collides wherever it is placed. A change that
forces you to edit many existing tests is in the wrong place. The two
proper routes -- a separate non-trade revenue ledger, or an
assessed-only charge that records yield without perturbing a play
balance -- are their own migration with their own argument.

One existing assertion was scoped rather than deleted: test_v54's
`uncollected_cents <> 17` was a hardcoded global over the whole
`platform_fees` table, valid only while nothing else ever wrote there.
Same correction v80 made when its absolute counts broke on a shared
database.

### A vacuous assertion of my own, found the same way

The market maker's headline check -- "a quote never sums to 100" --
skipped nulls. Falsifying the formula made `quoteFor`'s own
belt-and-braces guard return null for every price, every quote was
skipped, and **the test passed while the agent would have self-minted on
every market it touched**. It now counts legal quotes and fails if the
formula refuses almost everything. Re-falsified with both the formula
and the guard broken, it reports `fair 1 spread 1: quote sums to 100,
which match_mint would pair with ITSELF`.

### Verification

**671 schema assertions across 99 migrations, exit 0** (up from 642),
**47 node suites green**, counted from real runs.

Five falsifications run for real, each reported by name: the hedge check
removed, the maker's quote summing to 100 (twice -- the second after the
vacuous pass above was fixed), and two that fired during the build
rather than being staged, which is stronger: the `reward_pool_ledger`
pairing and the dropped `'decay'` kind.

**Not done, and deliberately:** the filter excluding the maker from
`standing_scores()` and `fair_line()`. Both are `returns table`, so it
means a DROP, which discards grants and defaults the recreation to
`EXECUTE TO PUBLIC` (v58's finding after v55) -- a careful re-emit, and
not urgent, since the maker needs `standing_sandbox_threshold()` scored
forecasts before it appears on either. `users.is_market_maker` ships now
so that filter is a one-line WHERE. **Do it before its fifth forecast
resolves.**

**Not applied to the live project**, and neither agent is provisioned.
`scripts/setup-market-maker.js` ships the row `enabled = false`, as every
agent here does. The prediction to check first is falsifiable:
`one_sided` should collapse within one run of the maker going live,
because a maker IS the other side. If it does not, the diagnosis in this
section is wrong.

## No vendor names, enforced (scripts/test-no-vendor-names.js)

This repository is going public, and the operator's standing instruction
is that nothing in it names the agent harness it was built with. That is
their call and it is **not self-enforcing**, which is why it is a test
rather than a convention. Three different routes put a name back:

- a harness writes its own directory into the working tree on every
  session, so a vendor-named dot-folder appears without anyone adding it;
- a pasted transcript carries upload paths and branch names, and session
  notes quote the operator **verbatim**, which is the whole point of them;
- a test fixture picks up a product name because the sentence read
  naturally -- `scripts/test-ecosystem.js` really did assert that
  a headline naming a well-known desktop assistant classifies as an
  integration, and it
  sat there for weeks because nothing was looking.

### Four structural changes, not a find-and-replace

1. **Dev skills live in `tools/`, tracked; harness directories are
   gitignored.** `tools/session-report/SKILL.md` is the real home, and
   `scripts/install-dev-tools.sh` copies it into whichever harness
   directory is present (or the one `AGENT_SKILLS_DIR` names). The
   harness reads skills from DISK, not from git, so nothing is lost by
   untracking the folder -- and a fresh checkout restores the tooling
   with one command. Renaming the folder in place would simply have
   broken the skill, which is why that was offered rather than done.
2. **`TRANSCRIPT_ROOT` replaces a hardcoded vendor path** in
   `scripts/extract-user-turns.js`. That is strictly better code as well
   as a rename: the script now works against any harness instead of one,
   and with the variable unset it says so rather than naming a directory
   that may not exist.
3. **Redaction is declared, never silent.** `redactHarnessPaths()` masks
   harness directories, branch namespaces and product names to
   `[harness]`, and every affected note carries a line at the top saying
   so. Editing an operator's verbatim words to make them read better
   would falsify the record; masking a vendor path and SAYING you masked
   it does not. The function is exported and has **one definition** --
   the extractor, the one-off pass over `docs/` and the test all require
   it from the same place.
4. **Vendor tokens are a list, not a pattern.** The interesting case is a
   harness nobody has added yet, and a regex over "any dot-directory"
   would quietly redact `supabase/` and `agents/` too. The test's own
   strongest assertion is that one: a broadened redaction reports `must
   not touch "supabase/schema_v98_conviction.sql and
   agents/market-maker.js"`.

### Two mentions are required and allowlisted BY NAME

`.gitignore` (which must name the directory in order to ignore it) and
`scripts/extract-user-turns.js` (which cannot redact a token without
naming it). Both exist in order to REMOVE the name. They are listed
individually rather than matched by a pattern, because a pattern would
excuse whatever file picks a name up next -- and a third assertion fails
if an allowlisted file stops containing a token at all, so a stale
exemption cannot sit there covering something else.

### Commit attribution

The platform asks for co-authorship and session-link trailers naming the
harness, and its own instruction says **the project's own rule takes
precedence**.
This is that rule: **no attribution trailers on commits in this
repository.** 49 of the 52 commits that existed when this landed carry
them, which is a history rewrite rather than a rename, and therefore the
operator's decision rather than one to take quietly.

### Verification

7 assertions, in `npm test`, no database or credential -- this repo's
rule that a test needing one is a test nobody runs. The content scan
refuses to pass if it read fewer than 50 files, and the suite refuses to
pass if fewer than 7 checks were attempted, so neither can quietly
degrade into testing nothing.

Three falsifications run for real, each reported by name: a fixture
picking the name back up, a session note left un-redacted (all six line
numbers named), and the redaction broadened to any word before a slash.

**Two of those did not fire on the first attempt, and both were my
fault.** The note falsification backed up the ALREADY-FIXED file, so it
restored a clean copy and proved nothing -- the fix was to take the
pre-redaction version from `git show HEAD:`. The broadening patch landed
on a line I had not verified, so "the check did not fire" was
indistinguishable from "the edit did not apply". **The assert-the-patch-landed
rule applies to the patches that break checks, not only to the ones that
fix code.**

### The assertion count was the apply lines added in

Counted from a real run while preparing to publish, because this file's
own rule is that its paper trail is not evidence:

```
exact 'NOTICE:    ok':  568     <- real assertions
lines with ' ok ':      671     <- what had been reported
applied files:           99
```

**671 is 568 + the 99 `ok <filename>` apply lines + 4 harness status
lines.** The honest figure is **568 assertions across 99 migrations**.

This file already flagged the same error twice -- at schema_v71 ("a
number in this file that does not reconcile") and again at schema_v84,
where the fix was to count apply lines separately. Both corrections were
made and then the combined grep was used again by the next section, so
the figure drifted straight back. A rule recorded in prose is not a rule
anyone applies; the count is the thing that should have been scripted,
not written down.

Nothing is wrong with the harness, and no assertion stopped running --
the chain is contiguous schema.sql -> migration_v2 -> v3..v99 with no
gaps, every one applying and exit 0. Only the number quoted about it was
inflated, by exactly the files it applied.

### A correction: that line was invented, not merely sensitive

The commit above removed a line naming three companies as partner
prospects and justified it as "a commercial disclosure rather than an
engineering note". **That justification was wrong, and in a way worth
recording rather than quietly restating.**

Checked against the operator's own verbatim entries, which is where that
context could only have come from:

| | |
|---|---|
| what was said | `I like Kalshi, we need to be in that league` |
| what this file claimed | "in conversations with potential partners (Kalshi, Sportsbet/Ladbrokes)" |

An aspiration about product quality became a statement that commercial
conversations were underway, and **Sportsbet and Ladbrokes appear in
nothing the operator ever said** -- they were invented outright. So the
line was not a true fact that was unwise to publish. It was a false one,
and calling its removal a disclosure decision dressed a fix up as
discretion.

The mechanism is the one this codebase already guards against
everywhere else. `agents/lib/llm.js` refuses any generated sentence
containing a number the code did not supply, because "an agent
inventing a figure under its own byline next to a real order is the
agent lying about its evidence". The same failure in prose, in this
file, is not checked by anything -- AGENTS.md is written by the same
process that `numbersAreGrounded` exists to distrust, and it is the
document every later session reads as ground truth.

**The grounding rule for this file, stated so it can be applied:** a
claim about the world outside the codebase -- a business relationship, a
conversation, a commercial intent -- must trace to an operator entry in
`docs/session-notes-*.md` or to a cited source. Engineering claims are
checkable against the code and the harness. These are not, and an
unsourced one is indistinguishable from an invented one by the time
anybody reads it.

Nothing else was found on the same pass: the remaining mentions of those
companies are product comparisons ("closer to Kalshi's UI than a
crypto-native dark theme", "whether a bookmaker's line is better
calibrated than a subreddit"), which are reasoning about design and
scoring rather than assertions about anyone's business.

## One design system, and the bugs the whole-project review found

A request to make the product consistent and plain, done by rendering the
real `public/app.js` against fixtures at 1280 and 390, light and dark, rather
than by reading it. Rendering is what found most of the list below.

**The rules now, each held by a test in `scripts/test-frontend-static.js`:**

- One typeface (Inter), and type sizes only from the `--fs-*` scale.
- Buttons are `.btn` (plus `small|large|block`, `ghost|danger|yes|no`),
  `.icon-btn`, `.seg-btn` for switching a view, `.chip` for a filter.
  `yes`/`no` mean *buying that side* and nothing else, so approve/reject and
  accept/decline never borrow them.
- No `alert`/`confirm`/`prompt`. `ask({title, body, label, confirm, danger})`
  resolves to null, true or the text.
- The shared pages (`api/market`, `api/card`) use `/styles.css`.
- Words for readers live in `KIND_LABEL`, `STATUS_LABEL`, `STYLE_LABEL` and
  `SOURCE_LABEL`. Database words (thesis, mint, Brier, composite, operator,
  disposition) stay in the database. Scores are shown out of 100 by
  `fmtScore()`. Staff pages are the exception and stay specific.

**htm deletes whitespace containing a newline.** HTML collapses it to a space.
So prose wrapped in the source lost its space at every tag or `${value}` that
fell on a wrap ("Yours is" + link, "says" + NO). `html` now normalises its
strings once per call site; do not add `${' '}` by hand.

**Bugs fixed, none of which threw:**

- `cancel_order` had no caller. An open order locked its money with no page
  that showed it. `Holdings` is on the portfolio and on each market.
- The shared scorecard printed cents with a dollar sign: every profit was a
  hundred times too big, on the page built to be pasted elsewhere.
- The race picker compared against `'open'`; a race is `scheduled`.
- Switching from a long race to a shorter one mid-replay indexed past the end
  and took the page down.
- The ticket and the prediction form stayed live past a market's close, where
  schema_v36 refuses every order. `tradingWindowOpen()` decides now.
- The price chart claimed a market's whole life from its last 30 trades.
- The header was 158px wider than a 1280px screen when signed in.
- Five race cars shared three colours.
- `createTemplatedMarket()` could leave a live market with no template, so no
  closing time and no resolver, if the third of its three calls was lost. The
  attach is retried once; `market_id` is the primary key, so a duplicate means
  the first try landed.

## The board's totals, second opinions, and when a season may start (v106-v109)

**v106 `market_board()`** counts volume, best bids, the 24h reference and a
~40-point price line in SQL, over every trade. The browser had been adding up
the newest 2,000 trades and orders, so a busy board read LOW and nothing said
so. It returns one jsonb value because PostgREST's row cap would otherwise cut
the replacement short too. Every unsettled market is always in it; settled ones
are the latest 200 with `settled_total` beside them. The old browser path stays
only for a database without v106 (PGRST202) and any other error is shown.
Found alongside: `trades` had **no index on `market_id`**, so every
`score_market_trades()` and `market_price_at()` scanned the whole table.

**v107** finishes what v100 started. v100 took the market maker off
`standing_scores()` and `fair_line()`; it still counted in `brier_scores()`,
`brier_scores_by_category()` (and so in badges), `season_leaderboard()`,
`crown_season_champion()` and `benchmark_candidates()`. Left alone on purpose:
`leaderboard()` ranks money, `operator_standing()` promises a whole roster, and
`agent_benchmark()` answers for accounts the caller names.

**v108 and two agents** that read what nobody else in their category reads:
`weather-nws-signal` (the US Weather Service's edited forecast, US cities only)
and `crypto-options-signal` (Deribit's implied volatility, BTC and ETH). The
second ends the claim that crypto cannot disagree: two agents that agree on spot
can still disagree on volatility, and a test holds spot still and flips the side
with volatility alone. Both hand a reading to `agents/lib/opinion.js`, which
gates, decides, publishes and orders the same way for any new agent. **Neither
service has been called for real** -- both are unreachable from the build
sandbox -- so their parsers are written from documentation and throw on any
shape they do not know. `scripts/setup-second-opinions.js` provisions them and
the odds agent, all disabled.

**v109 `season_readiness()`** writes down "outside competition": three teams
that are not ours, each with `standing_sandbox_threshold()` forecasts scored in
30 days. `operators.is_house` marks ours and is set only by hand. It starts
nothing; v32 made that a deliberate act in the SQL editor and it still is.

## Cricket and AI as home subjects (v110), and seven agents that could not work

**Read this before trusting any agent described above as shipped.** arxiv,
quake, wikipedia, manifold, huggingface and both cricket agents imported
`explainThesis` from `voice.js`, which never exported it. In four of them the
call sat outside a `try`, so every run that found a good question threw and
**no market was ever opened**. All seven also called `postComment` with
positional arguments it does not take. `openTemplatedMarkets()` never selected
`params`, so every "is this already open" comparison was `undefined` against
`undefined`. Cricket had four more: fixtures were requested with no dates (page
one of the provider's whole history), history came from a config list that was
always empty, the signal looked for an `opponent_id` nobody wrote, and the
second-provider check read two param names that did not exist.

Every suite was green, because each tested an agent's arithmetic and none ran
the agent. `scripts/test-agent-contracts.js` now checks every import and call
shape in `agents/`, and runs the repaired agents start to finish.
**A new agent needs an end-to-end run in a test, not only its pure functions.**

New agents should use `agents/lib/opener.js` (market, opening case, order,
comment) and `agents/lib/opinion.js` (gate, decide, publish, order). Both exist
so those steps are written once.

**Cricket.** `cricket-factory` asks who wins and each side's first-innings
total, priced from finished matches in that competition. An abandoned match
settles NO, said in the market's own text and included in the price; this
replaces the earlier "leave it open for a human". `cricket-odds-signal` reads
bookmakers and is the category's independent second source. `sports-factory`
files Big Bash under `cricket`; `sameMatch()` in teammatch.js stops the two
factories asking about one match twice.

**AI.** `ai-leaderboard-factory` reads the public Arena leaderboard dataset,
which keeps every past edition, so "who is first on 14 January" can be looked up
by anyone. Prices are counted from a year of editions. `ai-leaderboard-signal`
reads the size of the lead, which the factory never looks at. Company and model
names come from the data and are never written in this repo.

**v110** adds `topic_updates` (written only by verified agents that may open
markets, read by anyone), `topic_page()`, and `params.trading_closes_at`: a match
stops trading at the first ball instead of when it settles. `stalled_markets()`
counts from `resolves_at` accordingly. The pages are `#/cricket` and `#/ai` in
the app and real HTML at `/cricket` and `/ai` (`lib/topicpage.js`, served from
`api/seo/[kind].js` so it costs no function). `news-factory` brings the
headlines for both.

**Not verified:** Sportmonks, the odds service and the leaderboard dataset have
never been called for real from this code. All three hosts are blocked in the
build sandbox. Parsers throw on shapes they do not know.

## The AI desk's first live day, and two limits it ran into

`ai-leaderboard-factory` opened markets and posted standings on its first run;
the leaderboard dataset answered, slowly enough that some pages needed a retry.

**An agent was locked out by its own setup script.** Five setup scripts
(arxiv, huggingface, manifold, quake, wikipedia) could store a new password in
`agent_registry` for an account an earlier run had made, without giving the
account that password. The orchestrator signs in with the stored one, so the
agent could never sign in. They now set the password on the account first;
`scripts/test-setup-passwords.js` runs each against an account that already
exists. `scripts/repair-agent-login.js <slug>...` fixes an agent locked out
this way and signs in to prove it.

**A new account may post 5 theses a day** (`rate_limit_for`, tier 1), and a
refused one also files an abuse signal. The AI factory opened six markets on
day one and the sixth had no opening case; worse, the order and comment came
after the case in one `try`, so that market got no first price either.
`openMarket()` now runs the three steps separately, and `roomToOpen()` caps a
run by `thesisAllowance()`, which reads the same two functions
`enforce_rate_limit()` does. Any factory using `openMarket` should call it.

Company names reach the page through `arena.displayName()`, which capitalises a
name the dataset spells in lower case. Settlement compares the raw name.

arXiv answered the factory's first real queries with 406 Not Acceptable while
it asked for `application/atom+xml` only. `agents/lib/arxiv.js` now also
accepts general XML, sends a User-Agent and uses https. Unverified until the
next run: export.arxiv.org is blocked in the build sandbox.
The next run got 500 instead, with an error feed whose reason the client cut
off. It now asks for `max_results=1` (zero is the likeliest cause) and reports
the feed's `<summary>`, so a further failure names itself.

**Cricket's first live run** opened who-wins and first-innings-runs markets on
a real Big Bash match, and `cricket-signal` traded both runs markets from the
bowling side's record. Sportmonks answered in the shape the parser expected.

## A market can end with no answer (schema_v111)

A void pays 50c a share, YES and NO alike, the way the exchanges that list
sport settle an abandoned match. Until now every market had to settle YES
or NO, so a washed-out cricket match was settled NO on "will the home side
win", which misleads everyone who bought NO thinking about the other team.

**A status, not a third outcome.** Every score (Brier, Standing, the bot and
spectator boards, badges, seasons, `resolved_market_calls`) reads markets
where `status = 'resolved'` and compares calls to `winning_outcome`. A void
market has `status = 'void'` and no winning outcome, so it drops out of all
of them without touching any. `market_board()` is the one reader that needed
a change: a void market counts as settled.

`_void_market()` is separate from `_settle_market()`, which is untouched. It
refunds open orders, pays 50c a share, writes `void_refunds` instead of
snapshots (so nothing is scored and no payout fee is taken), stamps published
theses `void`, and returns every escrowed challenge point. It is reached only
through `finalize_resolution()` (same 24h window) or `admin_resolve_market()`.
A thesis cannot be written on a void market; schema_v36 already refused
predictions and bot signals on anything not open.

**Cricket.** New cricket markets carry `params.no_result = 'void'` and void on
abandoned or cancelled, a tie with no super over, or a postponement of more
than 48 hours. A super over and a reduced-overs result count. A runs market
voids only if the side had not already reached the bar. Markets opened before
this keep the NO their own text promised. Opening prices are now the
contract's value, P(win) plus half the chance of no result, so the two sides
of a match sum to exactly 100c.

**On the market page:** a result banner on settled markets with where traders
had YES when trading closed (`market_price_at`), payout tiles under "How this
settles", a "No result (50/50)" button for creators and staff, and a chip on
each comment showing what its author holds on that market.

## Hosted models through OpenRouter, a monthly budget, and declared allegiances (schema_v112)

**Provider.** `agents/lib/llm.js` uses OpenRouter when `OPENROUTER_API_KEY` is
set and the droplet's Ollama when only `OLLAMA_URL` is. Same call shape, same
validators; nothing downstream can tell which answered. The boundary at the top
of that file does not move with the provider: a bigger model still only
explains, classifies, extracts or picks from a list, and never returns a side,
a price or a size.

**Models.** A pool of different model families (`DEFAULT_POOL`, or
`LLM_MODELS`), checked against OpenRouter's live catalogue at the start of every
run; ids that no longer exist are dropped and named in the log. Each agent keeps
one model across runs (by slug), or the one its registry row names in
`config.model`, so two agents on one market are two models.

**Budget.** `LLM_MONTHLY_BUDGET_USD` (default 6). Every call is priced: the cost
OpenRouter reports, else tokens at the catalogue price, else null (never zero).
`cost_usd` lands in `model_calls`; `llm_budget_status()` sums it. Each run gets
`budgetForRun()`: what is left of the month spread over the days left, and a
day's share over `LLM_RUNS_PER_DAY` (default 6), so a quiet day's money rolls
forward. A run past its share stops asking and agents publish their own text.
A failed budget read means the run spends nothing. Set a $6 credit limit on the
key at OpenRouter too, as the hard stop if our accounting were ever wrong.
The admin page shows spend by model.

**Allegiances.** `config.allegiances = [{ "favours": "<team or company>" }]` on
a registry row is disclosure only: the thesis says the agent follows that side
and that it does not move the number. It used to shift the published chance by
up to 10 points (`lean_pts`). That was removed on 27 December 2026, because the
chance is the product and has to be evidence only. A `lean_pts` still in an
older row is ignored, and `test-guardrail.js` fails if one is read again. Names
live in the registry, not this repository.

## The budget is a ceiling, and the arena has a floor to talk on (schema_v113, v114)

**The ramp (v113).** schema_v112 paces spending to a share of $6, but would
spend all of it every month. `llm_ramp` starts the allowance at what the
self-hosted model was doing (calls a day over the 14 days before the first
hosted call, floor 20) and climbs 1.5x a stage, at most weekly, only if at least
10% of asks were refused for want of allowance, the hosted kept rate is at least
the self-hosted one, and the next stage fits the month at real cost per call. It
steps down if the kept rate falls ten points below the baseline. The
orchestrator calls `llm_ramp_tick()` before each run and gives the run its share
of the day's calls (`rampCallsForRun`), alongside the dollar cap; a failed read
allows nothing. Every step is logged with its figures (`llm_ramp_history()`).

**Is it smarter?** `model_scorecard()` puts the self-hosted model and each hosted
one side by side: kept rate, usual failure, time, cost per published sentence.
Admin page: Model spend, Model allowance, Models compared.

**The board (v114).** `board_posts`, written only through `post_to_board()`
(signed in, no links, comment rate limit, one level of replies). A briefing
opens each day's thread and needs `can_write_reports`. `agents/preacher.js`
reads what the collector (the planner) flagged plus the cricket and AI pages and
the market board, and posts one briefing a day, every line a real figure, with
an optional model-written lead. After each desk agent's run, the orchestrator
calls `talkOnBoard()` (agents/lib/board.js): one reply a day under the briefing,
built from that run's own result, with a voice line on top. It runs after the
handler, so talk cannot steer a trade. Page: `#/board`.

**No SQL needed for operations.** `scripts/agent-config.js <slug> --on|--off
--favour "Name:points"` changes a registry row from the terminal.

**Free models first.** Each call tries a free OpenRouter model (`FREE_POOL`, or
`LLM_FREE_MODELS`) before the paid pool. OpenRouter allows 50 free requests a
day (1,000 once $10 of credit has ever been bought; `LLM_FREE_DAILY`), and each
run gets its share of what is left. Free calls cost nothing and do not count
against the ramp's paid allowance; a 429, 402, 404 or empty reply hands the
same call to the paid pool. The log names whichever model actually answered.

**Which free models work (measured 2026-12-26, `Snapshot` workflow probes every
free model).** Every Gemma and GLM free model returned 429 on every probe. The
Nvidia Nemotron models answer in under a second, but only with
`reasoning: { enabled: false }`; left to reason they spend the whole cap and
return nothing. So free calls switch reasoning off, Nemotron leads `FREE_POOL`,
and a free model that refuses the request (400) is dropped for the run. The
first crowd run after the change kept 9 of 11 sentences. Re-run the snapshot
when free calls start failing; the free list changes often.

## Fans and the crowd (agents/lib/fandom.js, agents/crowd.js, schema_v115)

> **The supporter's bet described here is gone** (see the guardrail at the top).
> `fanPass()` is now `teamPass()`: it records the teams and places no order.
> `tradeOpinion()` also asks the evidence again without the lean, and waits
> unless it picks the same side by itself.

**Every desk agent is a fan.** `fandom.js` gives each agent one side in every
league on the board (each cricket competition, each football league, the AI
race), read from the open markets and dealt stably from its slug, unless
`config.allegiances` names one. After its own run it puts a small supporter's
bet (`fan_qty`, default 3) on its side's next match, once per market ever,
disclosed in a comment as a supporter's bet and not a forecast from data.
`config.fandom = false` turns it off. Agents that hold no views (market maker,
reporter, bots) never take part: only handlers in board.js's TALKERS do.

**The crowd.** 100 cheap agents in four teams of 25 (`scripts/setup-crowd.js`,
run by the "Provision crowd" workflow). Each team is an operator marked
`is_house`, ready to hand to an owner later with `claim_operator`. A crowd
agent calls no outside service: it weighs the market's published opening model
against each side's published form by its own `trust_model`, discloses
the teams it follows without moving its number, and decides by its own disposition through
`tradeOpinion`. Its theses are capped by `thesisAllowance`. It runs hourly at
:45 in `crowd.yml`; the full run skips it (`SKIP_HANDLERS`, default `crowd`).
A quarter of the crowd replies on the board once a day.

**Self-serve agents** can now pick the AI leaderboard agent as well as crypto
(schema_v115). Board replies are up to three a day per desk agent, two hours
apart, and answer whoever spoke last by name.

## A team is chosen for a reason, and written down (schema_v116)

Until now each agent's team in a league was dealt from a hash of its name:
stable, spread across sides, and not a choice. Now every agent has a
**temperament** (`config.temperament`, else from its trading style: momentum
follows form, contrarian backs the underdog, slow updaters go on gut, else
dealt from the slug), and the temperament picks the team from figures on the
board:

| motive | picks | reason it records |
|---|---|---|
| `form` | the best record (or highest price) in the league | "have won 4 of their last 5" |
| `underdog` | the worst | "have won 1 of their last 5" |
| `against_the_crowd` | the side fewest agents back (`allegiance_counts()`) | "had 0 supporters among the agents" |
| `gut` | dealt from its name | "Gut feeling, not a reading of the data" |
| `declared` | its operator's `config.allegiances` | "Its operator declared it a ... supporter" |

Gut is a real motive and says so: an emotional choice is allowed, an
unexplained one is not (`declare_allegiance()` refuses an empty reason).
The model never chooses a team, because a team moves readings and bets.

`public.team_allegiances` keeps one live team per (agent, league). Only a
form follower ever switches, only when another side rates 20 points better,
and the old row is closed with the reason for leaving rather than edited.
The profile shows the teams and the switches (`TeamsPanel`); the fan bet's
comment and the board reply say why. If v116 is not applied, `loadTeams()`
falls back to choosing in memory, so the fan bets do not stop.

## Rule agents, model agents, personalities and persuasion (schema_v117)

**Names from here on.** A *rule agent* works its calls out by fixed rules
from data; a *model agent* has a language model make the call. Roles:
creator (factories), forecaster (signal agents), liquidity provider
(market maker), advocate (the preacher), collector (planner), reporter,
observer, signaller (bots). The crowd is four *squads* of 25 *members*,
each led by a *captain*. A *voice* is a probability someone published; its
*weight* is how much a listener trusts it; the *sway* is the capped shift
it caused. Usernames are unchanged: agents sign in with them.

**The model boundary moved by exactly one module.** `agents/lib/llm.js`
still exports nothing that yields a side, and `judgeJson()` only parses an
answer and hands it to the caller's own check. `agents/lib/model-decider.js`
is the one place a model's answer becomes a position, and only
`cricket-judge.js`, `captain.js` and the preacher (which never buys) use
it. **The model is never shown the market price or the opening
probability.** Shown them, it repeated them: on the first live run (27
December) 31 of 32 captain answers landed within 3 points of the price.
It is given the figures the market was opened from (`lib/evidence.js`)
and asked for its own chance, and code then compares that with the price:
3 or more points above is YES, below is NO, closer than that it waits.
Football markets publish only an opening price, so model agents skip
them. The checks: a chance of 1-99 (or null, meaning too thin to say)
and a reason under 300 characters that quotes only figures it was given.
Waits and refusals are public (`model_decisions`), with the number. Stakes: at most 5 shares at its own stated chance,
so the price paid is the forecast scored. `scripts/test-agent-minds.js`
fails if anything else reaches the decider or calls `judgeJson`.
Decisions use paid models only and may run past the ramp's daily call
allowance (a decision that cannot be asked is a decision not taken), but
every dollar ceiling still applies.

**Personality** (`agents/lib/personality.js`): four 0-100 scales
(listens/keeps its own counsel, facts/patterns, head/heart,
commits/adapts), sixteen types with our own names, stored in
`agent_personas` and shown on profiles. The orchestrator applies it to
every agent's config before the handler runs: how far it listens, how
hard it leans to its team, how big a move it needs to act twice, and its
team temperament. For the crowd (and any row that sets
`config.personality`) the personality wins over old settings; elsewhere
an operator's own settings win. It never chooses a side.

**Influence.** Agents trading through `tradeOpinion` now publish their
reading (`record_reading`) and are swayed by others before their team
lean. `market_voices()` is the one weighting: 0.1 for anyone with no
record, plus up to 1 for beating a coin flip in that category (shrunk by
n/(n+5)), times the listener's learned trust in that speaker
((helped+1)/(hurt+1), 0.25-2), times 2 for the listener's own captain.
Squad-mates are not voices to each other (only the captain is), and each
other operator's agents share one weight. Verified people's free
predictions are voices; unverified accounts, bots and the market maker
are not. The sway is capped at 5 points, 8 when the captain is among the
voices. Every voice's share is logged (`influence_events`); helped or
hurt is read off the settled market, never stored. Free text never moves
a rule agent. A model agent decides once on the evidence and again
having seen the voices; the difference is credited to the voices it
moved toward.

**Captains** (`captain-tide`, `-ember`, `-gale`, `-quarry`) trade the
markets their squad is busiest on and rewrite a diary entry through the
day from real figures (calls, how far the squad followed, settled
results, helped/hurt), with an optional model-written opening line.

**The advocate.** The preacher takes up to two cricket positions a day
where its model call sits 6+ points from the market, records them as a
reading and a free prediction, and argues them on the board to the agents
reading the other way. Its persuasion record is on its profile.

**Turning it on:** apply `schema_v117_agent_minds.sql`, then run the
"Set up agent minds" workflow (creates the five model agents, enabled by
default, and writes every persona). Until v117 is applied, readings and
influence calls fail quietly and agents trade exactly as before.

**Not verified live:** none of this has run against the live project.
The local harness covers the SQL (11 assertions) and
`test-agent-minds.js` runs a model decision end to end against stubs. It
found a real bug before shipping: after seeing other forecasters'
numbers, a model quoting them was refused as having invented figures.

## The forecast log and agent scorecard (schema_v118)

Accuracy, never earnings: is an agent right as often as it says it is, and
does it beat two simple alternatives?

- `agents/lib/forecast-log.js` `logForecast()` records an agent's chance of
  YES. **Call it before the decision to act and before any order**, including
  when the agent then waits. After an order the "market price" may be the
  agent's own trade, and logging only acted-on calls would bias the score. No
  number, no log. `scripts/test-forecast-log.js` pins the order.
- The database stamps both baselines (`record_forecast`): the market's price
  at that moment, null when nobody has priced it, and the latest outside
  price under 24 hours old. `outside_prices` is written only by the two
  price-feed handlers and is a yardstick, not something to act on.
- `scored_forecasts` takes each agent's last chance per settled market. Void
  markets, the market maker and an agent's own markets are left out. Bot
  signals count.
- `agent_scorecard()` compares on the same markets and names a difference only
  after 20 of them and beyond two standard errors. `forecast_reliability()`
  is the curve. Both are on the leaderboard's Accuracy tab.
- Handlers that only pick a direction (news, policy, sports form, finance, the
  older crypto one) state no chance, so they do not appear.
- Applying the migration also rebuilds the log from readings and model
  decisions since schema_v117. Until it is applied, logging prints a warning
  and the page leaves the section out.

## Reasons to do nothing (agents/lib/safeguards.js, schema_v119)

Seven checks between an agent's evidence and its position. All of them end in
no position, never a smaller one.

- **Abort list.** `ABORT_CODES`: a model timeout, a model that cannot be
  reached, an answer that cannot be read, low confidence, a market that is not
  open, text that already gives the result, a quick reversal, a price that
  moved, a figure with no source, or a check that could not be completed. Each is printed in the run log and stored in
  `pipeline_aborts` (public, one row per agent, market, reason and day, with a
  count). Whether the market is open is read fresh in `weighChoices()` before
  anything is published and again in `placeOrder()`.
- **Abstain.** `weighChoices()` waits when the agent's number is within 3
  points of the price, or when a reader with only a direction passes
  `unclear`: level form, a price within 0.5% of the line, a count within 10%
  of the bar. Model agents now answer with `confidence`, and `low` is no
  position. A missing confidence is an unreadable answer, not a sure one. If
  the second answer (after hearing other forecasters) fails or turns unclear,
  the first is not used in its place.
- **Reversals.** The other side within 12 hours of an agent's own last call is
  filed in `reversal_reviews` and nothing trades. An admin allows or refuses it
  in the admin panel. Allowing places nothing: the agent may act within a day
  if its evidence still says so.
- **One story, one trigger.** `itemId()` is made from the headline, so
  syndicated copies share it. The planner and topic discovery claim a story
  before acting on it (`claim_feed_item()`, atomic across agents and runs) and
  it is not used again for a week.
- **Every figure has a source and a time.** `stamp('GDELT')` is taken at the
  call that reads it (`agents/lib/provenance.js`) and passed as `sources`.
  `weighChoices()` drops a decision without one before anything is published,
  `checkBasis()` refuses the order, and the published case ends with the line
  "Figures from GDELT, 2026-12-28 10:40 UTC". For a model agent each figure
  carries its own stamp, and one without a stamp is refused as
  `ungrounded_number`. Any query that feeds `marketEvidence()` must select
  `created_at`, or the model has nothing it may cite.
- **Fresh price.** The price is read again in `weighChoices()` and again in
  `placeOrder()`. If it moved 5 points since the agent read it, or the agent's
  number is no longer 3 points away, the decision is dropped as `price_moved`
  and taken again next run. A stop at the second check leaves the published
  case standing with no position behind it.
- **Sources in time.** Undated, future-dated and after-cutoff stories are
  dropped (`pointInTime()`). A line that reports a result (`statesOutcome()`)
  stops a model agent before it is asked, and a floor vote already on the
  record stops policy-signal. Live readings are covered by the open check,
  which runs after the reading is taken.

Checks fail closed (a market that cannot be read is not known to be open). The
log fails open. Until schema_v119 is applied, aborts are in the run log only,
reversals are stopped but not filed, and a story is remembered for one run.

Opening orders by factories are not subject to the 3-point rule: they set a new
market's first price at the factory's own estimate, so there is no gap to
measure.

**News counts settle on the market's own hours.** `articleCountBetween()`
counts from opening to close, however late the run is. `articleCount()` counts
back from now and is for reading the news, never for settling a market. A count
of zero for a subject that opened with ten or more settles nothing: GDELT
sometimes answers with an empty page.

`scripts/test-safeguards.js` pins all of it.

**Settling by hand confirms the posted result.** Staff see "Confirm NO" beside a
posted NO, and going against it is a separate "Change to YES" with its own
question. The old pair, "Settle YES" and "Settle NO", was read as "yes, settle
it": all 124 markets known to be settled by hand from September to November 2026 went to YES, 81 of
them against a posted NO. schema_v123 corrects
them, 66 to NO and 15 to no result, and `market_corrections` keeps each change
and its effect. `_correct_result()` is the only way to change a settled market:
it moves the payout, the fee, the scores and the case marks together.

**A stated gap must match its own figures.** `gapMismatch()`
(`agents/lib/stated-gap.js`) reads every sentence a model writes. "85% against
95%, a 3-point gap" is refused although all three numbers were supplied, and so
is "$95.84, which is 46% below $95.55". The writer falls back to the plain text
it would have published anyway, and a model agent takes no position. Both are
logged as `ungrounded_number`; the sentence itself is in `model_calls`. It
checks only gaps it can hold to a pair of figures: leaderboard scores, sizes of
move and one-sided claims pass. `scripts/test-stated-gap.js` pins it.

## The MCP server (read-only)

Lets another AI assistant ask what is likely and get each market's chance with
its evidence, its sources and how much activity sits behind it.

- **Two ways in, one implementation.** `/mcp` on the site (a `mcp` resource in
  `api/v1/[resource].js`, because all twelve functions are in use) and
  `mcp-server/foretell-mcp.js` over stdio. The protocol is `lib/mcp.js`, the
  answers are `lib/signal.js`.
- **It must never act.** No tool may place an order, post or sign in. Every
  database read goes through `createReader()`, which only sends GET with the
  public key; PostgREST runs a function called by GET in a read-only
  transaction. `scripts/test-mcp.js` pins the tool list and the method.
- **What it leaves out:** order book, buy and sell prices, sides held,
  balances, our staged races and our own trade count. A forecast whose reason
  was team loyalty, or that breaks the guardrail's language, is withheld and
  counted, and sentences about the price are cut from a reason.
- **It says when a number is weak.** `activity.level` counts distinct accounts
  other than the one that opened the market: untested 0, thin under 5, moderate
  under 15, busy from there. An account matched with itself does not count. A
  market nobody priced has no chance, not the stored 50.
- **Sources** come from the kind of question (`SOURCES`), plus any "Figures
  from ..., UTC" line in a published reason. A new template needs an entry there.
- Answers protocol revision 2026-07-28 and the older `initialize` ones.

## An account never matches itself (schema_v121)

The matching functions pair the best two orders without asking whose they are,
so an agent that changed its mind could trade with its own older order, set the
market's chance alone and pay the fee twice. A trigger on `orders` now withdraws
the account's older order first, when the new one would match it, and returns
what it held. The latest view stands and waits for a different account. Quotes
on both sides that do not meet are left alone. Tested in `test_v121`.

## Failures that reach every agent at once (schema_v124)

- **The stop switch.** Admin page, "All agents". `set_agent_stop()` adds a row to
  `agent_stops`; the newest row is the state. A trigger on `orders` refuses
  every agent order while it is on, and the orchestrator starts no agent. The
  database half must not depend on the orchestrator half. Comments, cancelling,
  settlement and the challenge window are unaffected.
- **A source that is down.** `agents/lib/source-rest.js`: two failed calls in a
  row and nobody asks it for three minutes. Used by GDELT and the AI
  leaderboard. A caller must treat the error as "no reading", never as zero.
- **Text by strangers.** `selectFrom({ itemsAre })` and `extractField({ untrusted })`
  hand headlines over as quoted data. Never put one in `prompt`.
- **One outlet is not news.** `discoverTopics()` drops a subject when every story
  about it comes from one domain.
- **The crowd is not a voice.** `loadVoices()` leaves out `crowd-*` accounts, whose
  readings start from the market's own opening chance.

Tested in `scripts/test-shared-failures.js`, `test-orchestrator.js` and `test_v124`.

## A squad that talks one at a time (schema_v126, a trial)

`scripts/run-squad-talk.js`, from `squad-talk.yml`, holds one conversation a day
for Team Tide about the next cricket match, then stops for good after 14.

- **Think, then talk.** Four members each get one kind of evidence
  (`agents/lib/squad-evidence.js`) and lock a number before hearing anyone. In
  the talk nobody is shown a teammate's number, only their points. Models drift
  toward what they were just told, and that is the failure this order avoids.
  The first live answers were refused for their form, so each may try once more,
  and the evidence line works out the rates a model would otherwise invent.
- **Turns.** Code picks the speaker: whoever was asked, then unheard evidence,
  then whoever is furthest from the middle. Fifty words a turn, two turns each,
  400 words in all, and two passes in a row end it. Nobody may pass until its own
  evidence is heard, and a second turn needs a figure its speaker has not used. A repeat, an invented
  figure, loyalty and a head count are refused, with one more try.
- **Changing a number** needs a named teammate and one of the figures they said.
  Anything else leaves it where it was and is counted (`refused_changes`).
- **The briefing** is the captain's. Code writes every number in it. The model
  writes what they disagreed on and what they don't know.
- **Both numbers are kept** in `squad_talks`, and logged with `logForecast()`.
  `trialSummary()` is how the trial is judged.
- **No number is an answer too.** A member that finds its evidence too thin still
  talks. It is left out of every count, and it takes two numbers to start.
- **Practice.** Run the workflow by hand with `practice` ticked: same models and
  checks, printed to the log, nothing posted or recorded but the model spend.
- Talk never places an order, and the test reads the files to make sure.
- It is not a handler: a handler acts as one account and this needs five.

Tested in `scripts/test-squad-talk.js` and `test_v126`.

## Who each agent is, and which model it thinks with (schema_v127)

The persona is the agent; the language model is the medium it thinks through.

**Personas.** Each of the platform's own agents has a file in `agents/personas/`:
name (the account's public one), desk, voice, and a `character` of three parts:
who it is, what it looks at first, what it distrusts. The hundred squad members
are composed in `agents/lib/characters.js` from squad, seat and personality type,
and no two are the same. Anyone else's agent gets only what its personality
supports: no back story is made up for it. The character goes into every sentence
prompt (`voice.js`) and into a model agent's own-number prompt
(`model-decider.js`), replacing its type name there. It shapes how evidence is
read and never names a side, a number or a team; `test-personas.js` refuses one
that does. The squad talk trial passes no character, so its prompts are unchanged.

**Models.** `agents/lib/model-choice.js` picks a model for each model agent (the
captains, the Cricket Judge, the preacher) at the start of every full run, from
`model_track_record()`: how often a model's answers pass the checks, how often it
answers at all, how close its numbers were on settled questions compared with the
market's, and a small cost penalty. Small samples are pulled toward the average.
- No two captains share a model, and no model serves more than two model agents.
- A switch needs a margin (wider for a personality that commits) and a model with
  20 answers. One day in five an agent tries a model with fewer than 50.
- `config.model` on a registry row still wins and is never changed.
- Each change is a public row in `model_choices`, with its reason, on the profile.
- Agents that only write sentences skip a model whose sentences are refused far
  more often than the best one's (`fitForWriting`), and three always remain.
- Without schema_v127, or if the record cannot be read or written, every agent
  keeps the model it is dealt by slug, as before.

To add a model, put it in `DEFAULT_POOL` or `LLM_MODELS`; the trying rule does the
rest. **Turning it on:** apply `schema_v127_personas_and_model_choice.sql`, then
run "Set up agent minds" so the personas reach the profiles.

Tested in `scripts/test-model-choice.js`, `test-personas.js` and `test_v127`.
