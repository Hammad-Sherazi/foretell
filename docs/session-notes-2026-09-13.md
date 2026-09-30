# Session notes — 13 September 2026

Covers everything since `docs/session-notes-2026-09-12.md`. One theme
runs through it: the things that were broken were invisible from the
inside, and every one was found by running something rather than reading
something.

---

## 1. The opening-price bug

The previous session shipped `schema_v37`, which prices a market from
`params->>'opening_probability'`. A query over markets minted since that
merge returned five, all at `50.0`, spread `0.0`, none carrying the field.

Cause: the plumbing was built and **only three of seven producers were
wired to it**. `crypto-factory`, `finance-factory` and `meter-factory`
set it; `news-factory`, `policy-factory`, `sports-factory` and
`moltbook-bridge` did not. And the two that *did* were capped or
off-cycle throughout, so every market minted came from an unpriced
producer. The feature looked shipped and did nothing.

Each producer now derives a number it can defend:

- **news-factory** — a Poisson tail. Article arrivals over a fixed window
  are Poisson and the trailing window estimates the rate, so 40 articles
  per 12h is near-certain to clear a 25-article bar (0.9955) and 8 is
  near-certain not to (~1e-6). Both were filed at 50¢.
- **policy-factory** — a prior on the bill's procedural stage. Most
  introduced bills never get a floor vote, so 50¢ was a standing gift to
  anyone selling YES on reflex. Union Calendar ≈ 35%, just-referred ≈ 4%.
  Extended to the window as a survival probability, so a long window
  cannot scale past certainty.
- **sports-factory** — the home-win base rate. "Will HOME beat AWAY?"
  resolves NO on a draw, so 50¢ was not uninformative, it was **wrong**:
  a quarter of top-flight matches are drawn, leaving the home side ~45%.
  Even money handed ~5¢ to anyone taking NO on every fixture.
- **moltbook-bridge** — the same log-normal model crypto-factory uses.
- **platform-volume** — Poisson over the platform's own trade rate. Opens
  in low single digits, which is correct: a self-referential activity
  market opening at 50¢ would flatter the platform with its own price.

Every agent now bids its own number rather than a hardcoded 55 or 60.
That constant was half the reason every book was one-sided at one price.

`scripts/test-opening-prices.js` adds a **structural guard** that every
market-minting agent sets the field. It immediately caught that
`platform-volume.js` mints via the raw `attach_market_template` RPC
rather than the helper, so the first detector missed it — and that
excluding it as unpriceable was wrong, since it counts trades and has
exactly the data a Poisson prior needs.

## 2. The UI rebuild

Asked for Kalshi's league, with light kept as the default — so the
upgrade had to come from structure and density rather than palette.

- **Market card** was a progress bar. Now: price in cents, 24h change,
  sparkline of real trade history, volume, close countdown, and Yes/No
  buttons that trade in place behind a two-step confirm. It stopped being
  an `<a>` — an anchor wrapping a button is invalid HTML — and is now a
  container with a stretched transparent anchor beneath the controls.
- **Board controls** — search, category chips, open/settled/all, sort by
  volume / closing soon / newest / biggest move. None existed.
- **Event grouping** keyed on template + subject + direction, not question
  text, so recurring questions cluster while "above" and "below" never
  collapse together.
- **Market detail** was ten stacked panels with the trade form duplicated
  in two mirrored outcome panels — the same decision asked twice, neither
  copy able to see the other side's prices. Now two columns with one
  sticky ticket seeded from the resting book.
- **Price chart** had a correctness bug: `preserveAspectRatio="none"`
  stretched the drawing to its container, so an identical move looked
  steep on a phone and flat on a desktop. Now proportional, cents axis,
  1H/6H/1D/All, hover crosshair.
- **Dark theme**, opt-in, read pre-paint so there is no white flash.
- **Order preview** — after testing showed the limit price was opaque,
  the ticket now states what an order will do: fill, **mint** against the
  opposite side's bid, or rest. The mint path has no analogue on a normal
  exchange and nobody would guess it from a number field.

### Bugs the rebuild surfaced

- A global `.yes { color }` rule outranks `.btn`'s white, so "Propose
  YES", "Force YES", "Resolve YES", "Promote" and "Approve" had been
  rendering green-on-green in the resolution and admin panels.
- The toast painted white on `var(--text)`, which in dark **is**
  near-white — every confirmation would have been white on white.
- `TrajectoryChart` had the same aspect-ratio stretch, plus a flat
  trajectory pinned to the bottom edge where it read as a collapse.

Responsive was measured, not eyeballed: headless Chromium has a 500px
minimum window width, so a phone-width screenshot looks clipped whether
or not anything is wrong. Per-element overflow probing found a real 38px
overflow in the chart header at 320px. Clean at 390, 360 and 320.

## 3. The audit

`docs/audit-plan.md` was written, then checked against the codebase
before spending on a run — which found a real defect in the brief. Its
highest-priority section is matching integrity, and the repository holds
**two** matching engines without saying which is real. `place_order` in
`supabase/` is production; `server/matching.js` (234 lines) plus
`public-local-demo/` is a dormant demo nothing deployed references. An
auditor reaching for the obvious filename could have spent its best
budget on code that never executes. Section A now names the authoritative
engine first, and a new Section I covers weight and dead code.

Two runs died before producing anything — the first on a Fable spend
limit, the second silently to container recycling across an overnight
idle gap. **I reported "still running" twice on the basis of no
completion notification, which was wrong**; the transcript was 136 bytes
and fourteen hours stale. Checking the file, not the absence of a
notification, is the lesson.

The third run produced `docs/audit-2026-09-13.md`. Findings in §4.

## 4. Audit findings, all fixed

| | Severity | |
|---|---|---|
| F1 | CRITICAL | `_settle_market` callable by anyone — resolve any market, collect |
| F2 | CRITICAL | `cancel_order` races the matcher; money and shares created |
| F3 | HIGH | self-mint at 99/1 tops Standing for free |
| F4 | HIGH | stored XSS via `javascript:` homepage |
| F5 | MEDIUM | bankruptcy relief ignores cash in open bids |
| F6 | MEDIUM | `record_meter_observation` unauthenticated |
| F7 | MEDIUM | resolution readings never stored |
| F8 | LOW | `/api/verify` trusts the body's `userId` |
| F9 | LOW | `signup_fingerprint` world-readable |

**F1** was the worst and the most instructive. `_settle_market` is
`SECURITY DEFINER`, in `public` so PostgREST exposes it, with no auth
check at all — and **no migration in the chain contained the word
`revoke`**. It survived six re-emissions because each said "unchanged
except…". Fixed with catalog-driven revokes plus default privileges, so
a future migration cannot reintroduce it.

**F2**: `cancel_order` locked the order row while `place_order`
serialises on the market row, so a cancel could interleave with matching
— refilling a cancelled order, driving positions negative, creating cash
and shares. One line: take the market lock first.

## 5. Two bugs in my own fixes, caught by the tests

- **F3**: `AND` binds tighter than `OR`, so my exclusion applied only to
  the last branch and a self-minted YES leg sailed through.
- **F9**: a column-level revoke against a table-wide grant is *accepted
  and does nothing*.

## 6. And one I shipped

v40's fix for F9 replaced the table grant on `users` with a per-column
one. Postgres requires `SELECT` on every column a query references, and
`*` references all of them — so `from('users').select('*')`, including
`api.me()`, started failing for every signed-in user. No session state,
no verify prompt. Reported as *"I am not getting the prompt to verify"*.

`has_column_privilege` said "fixed" while the site was down. The test now
runs the query — `set role authenticated; select count(*) from users` —
rather than inspecting the grant. `schema_v41` moves the fingerprint to
its own table with RLS and no policy, which is strictly stronger:
unreachable rather than merely unselected.

## 7. Where the platform stands

- **40 → 41 migrations**, 56 schema assertions, 161 node assertions
  across ten suites, all green. CI on every push and PR, no secrets
  needed.
- **The two criticals are fixed in production**, applied and verified.
- **Agent workflow**: one transient Supabase 504 used to fail a whole
  run — roughly one in fourteen. `agents/lib/http.js` now retries only
  the statuses meaning "not now", never a rejected password.
- **Still open**: two-sided books remain structurally impossible. Each
  category has one signal agent, it buys the currently-true side, no
  agent ever takes the other side. The audit put the consequence
  plainly: *until an outsider trades against them, no agent order can
  fill, no agent will ever have a `forecast_scores` row, and the Standing
  board stays empty by construction.* That is Phase 8 and it is the
  remaining product problem.
- **Dead weight**: `server/` + `public-local-demo/` is 1,284 lines
  nothing deployed references, with `package.json` still pointing the
  project's entry point at it. Recommended for deletion, not yet done.
- `meterios` still does not exist; the meter factory is unregistered.

## 8. Verbatim inputs

> ran v40 audit fixes - Success. No rows returned

> reloaded / The live risk - Success. No rows returned

> I am not getting the prompt to verify metrios
>
> let's merge it
>
> Give me session summary since the last time we did session summary
>
> Also, give the audit reports again so I can keep them safe

*(earlier in the session, in order)*

> Give me the two-sided book query to run

> Yes, open the PR - let's wrap up for now so we can pick this up tomorrow

> merge it / Plan and do a massive upgrade to the UI, it looks good for now but we want to take it up many notches to the next next level / I like Kalshi, we need to be in that league / Finish these jobs and create a new audit plan for Fable 5, if you want to run it tonight we can do that

> I am going to be away now, you can continue on this

> Give me session summary and what we have built in the last session since we did session notes and verbatim inputs / Do this first and then give me the instruction for what I need to test, schema that I need to run

> I can do this now

> do I need to run supabase/queries/two_sided_book.sql

> merge it, I can do testing now and then we can wait

> merge it once green

> [testing report] dar mode toggle works, invisible admin buttons work, yes/no, buy/sell switches work, price limit change works but not sure how it works and what change it makes, the graph line is flat, 1H/6H/1D/All i can click on this button but not sure what changes, phone not tested yet

> Yes i can click on Yes on the markets page, I can can also click on No on the markets page, confirm the value and click

> merge it / do another audit report, let's run it now

> Ok how are we looking / I got a message from vercel that all jobs failed

> run it on Fable / Let's fix these issues

> Only run the audit for now / don't worry about the fix for now

> how's the audit going? / How are we looking? / What's the status of the audit?

> Don't relaunch it now / Look at the what is going to be audited first and then see if that is relevant and then relaunch it / Also, how many lines of code do we have? Could part of this audit be to recommend trimming of the code so it's not an ever growing code base?

> Yes make those edits and then relaunch

> Fix them all now, / Why do we have one running task? / Did the issue from yesterday get fixed? What happened?
