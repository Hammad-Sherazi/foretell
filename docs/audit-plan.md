# Independent audit plan

An audit brief for a reviewing agent with no prior context on this
codebase. Written to be handed over whole.

**Two outside testers get access today.** That deadline sets the
priorities below: the question is not "is this code good" but "what could
an outsider hit, break, or exploit in week one, and what would we be
unable to explain afterwards."

---

## 0. What changed on 17-18 September, and why it comes first

This plan was written before a long session that added real attack
surface. Everything below section 0 still stands, but **if budget is
limited, spend it here**: this is the newest code, the least exercised,
and the only part specifically reachable by people who are not the
operator.

### 0a. Self-serve agent registration (`schema_v45`) — highest priority

A signed-in user can now register a scheduled process that trades with a
real balance. Two things about it deserve adversarial attention:

- **`agent_registry.credential_password` now holds other people's account
  passwords.** It always held ours. Service-role can read it, `my_agents()`
  is written not to return it, and `agent_registry` has no RLS policy at
  all. Verify all three independently rather than taking this paragraph's
  word for it. Is there any path — a view, an RPC's return type, an error
  message, a `select *` somewhere — that leaks it?
- **`orchestrator.js` does `require(path.join(__dirname, \`${handler}.js\`))`.**
  A caller-controlled `handler` would be an arbitrary-path require on the
  runner. `register_my_agent` is written to take a *template name* and
  read the handler from `agent_templates` instead. Try to defeat that.
  Can a caller influence `handler` by any route — the template table, a
  config key, a slug, an injection into the jsonb rebuild?

Also check: the three gates (verified, `is_agent_operated`, one per
account) hold under concurrency; `max_markets` clamping cannot be
bypassed; `set_my_agent_enabled` cannot touch another account's row.

### 0b. Ecosystem watch Phase B (`schema_v44`)

Built and granted to nobody. The guardrail is that
`file_roadmap_recommendation` and `review_roadmap_recommendation` must
never call, wrap, or chain into anything that moves money, resolves a
market, or restricts a user. A test scans `pg_proc` for that. **Is the
test's list of dangerous functions complete?** Name anything it misses.

### 0c. The endpoints that merged

`api/news-ticker.js` + `api/crypto-ticker.js` became `api/home-ticker.js`;
`api/robots.js` + `api/sitemap.js` became `api/seo/[kind].js`. Both merges
were forced by Vercel's 12-function ceiling rather than chosen — working
code moved for a reason unrelated to what it does. `api/` is now at
**exactly 12 of 12 with zero spare**, which is itself worth a comment: the
next feature that needs an endpoint cannot have one.

### 0d. What the deletions took with them

`server/` and `public-local-demo/` are gone (1,284 lines), on this plan's
own recommendation — section I below is answered and no longer needs
asking. Confirm nothing referenced them that was missed, and that the
replacement claims in `README.md` and `AGENTS.md` are now true rather
than differently wrong.

### 0e. The new checks themselves

`scripts/test-frontend-static.js`, `test-deploy-limits.js`,
`test-orchestrator.js`, `test-generic-agent.js` and `test-seo.js` are all
new. A check that passes for the wrong reason is worse than none, because
it buys false confidence. Spot-check whether each actually fails when its
target bug is reintroduced — several claim to have been verified that
way, so verify the verification.

---

## 1. The evidence standard

This section is first because the last audit failed on it rather than on
substance.

Every substantive claim in that review turned out to be correct. Its
citations did not: it cited `agents/policy-factory.js:234` in a file that
was 89 lines long at the time (114 today, still less than half of 234). A finding with a wrong line number cannot be triaged,
only re-derived, and re-deriving every finding costs more than the review
saved.

So, for every finding:

1. **Quote the code.** Paste the actual lines the finding is about, as
   they appear in the file. A finding with no quoted code is not a
   finding.
2. **Give the path, and let the quote be the anchor.** Line numbers are
   welcome but are not the citation — the quoted text is, because it
   survives an edit elsewhere in the file.
3. **State a concrete failure.** Specific inputs or state, leading to a
   specific wrong output, wrong balance, wrong access, or crash. "This
   could be fragile" is not a failure; "a market with `direction: below`
   and spot above the threshold resolves YES, paying out the wrong side"
   is.
4. **Say how you verified it.** Read-only reasoning, a test you wrote, or
   a query you ran. Distinguish *confirmed* (you executed something and
   saw it) from *plausible* (you reasoned it from the code). Both are
   useful; conflating them is not.
5. **Do not report a finding you could not verify.** Say you suspected it
   and could not confirm, separately, at the end.

Volume is not the goal. Ten confirmed findings ranked by severity are
worth more than sixty observations.

## 2. How to run the checks

```
npm test              # 8 offline suites, 127 assertions, no network or DB
npm run test:schema   # all 39 migrations against a throwaway Postgres,
                      # then 40 functional assertions (needs postgres binaries)
```

Both are green at the time of writing; if either is red when you start,
that is finding #1. `scripts/test-schema-local.sh` stands up a real
Postgres, so you can execute SQL against a faithful copy of the schema
rather than reasoning about it. Prefer doing that over reading.

`supabase/queries/two_sided_book.sql` is a read-only diagnostic you can
adapt.

## 3. Scope, in priority order

Work down this list. If you run out of budget, run out of it at the
bottom, not the middle. Section I (weight and dead code) is last by
priority but is cheap — if you are nearly out of budget, a short, concrete
answer to it is still worth giving.

### A. Ledger and matching integrity — highest priority

**Read this before you start section A.** There are TWO matching engines
in this repository and only one of them is real.

- **Authoritative:** `place_order` and friends in `supabase/` (Postgres,
  `SECURITY DEFINER`). This is what production runs. Every finding about
  matching, minting, balances or payouts must be about this one.
- **Dormant:** `server/matching.js` (234 lines), alongside `server/auth.js`
  and `server/store.js` and the `public-local-demo/` frontend. `README.md`
  describes this as a zero-dependency local demo with JSON persistence.
  Nothing in `api/`, `public/`, `agents/` or `lib/` references it — a grep
  across all four returns no hits — yet `package.json` still declares
  `"main": "server/server.js"` and `npm start` runs it, so the project's
  own entry point points at code that is not the product.

Do not spend section A's budget auditing `server/matching.js` for its own
sake. It is in scope in exactly one way, covered in section I: as a second
implementation of rules that nobody diffs against the first.

The money is play money, which lowers the stakes but not the standard: an
inconsistent ledger destroys the scoring system that everything else
rests on.

- `place_order` and the matching engine. Both paths: resale against a
  resting order, and a **mint** when a YES bid and a NO bid in the same
  market sum to 100 or more.
- Can a sequence of orders create or destroy shares? Does every mint
  produce exactly one YES and one NO share against the correct debits?
- Balance and `positions.reserved` accounting under partial fills,
  cancels, and self-matching (one account on both sides).
- Rounding. Prices are integer cents 1–99; look for anywhere a division
  or percentage reintroduces a fraction.
- Resolution payout: does the winning side get exactly 100¢ a share, and
  is the losing side zeroed without going negative?

### B. Authorization surface

There are ~105 database functions, most of them `SECURITY DEFINER`, which
means they run as the definer and bypass RLS. Each one is a potential
privilege boundary.

- For each `SECURITY DEFINER` function: does it re-check `auth.uid()`, and
  does it check the right thing? A function that trusts a `p_user_id`
  argument instead of `auth.uid()` is an impersonation bug.
- `set search_path` on every definer function — without it, a
  search_path attack is possible.
- RLS policies: can an account read or write another account's rows?
  Check `users`, `orders`, `positions`, `notifications`, and the
  `data`-adjacent tables added in v34–v39.
- The role gates: `can_propose_markets`, `can_promote_markets`,
  `is_admin`, `is_bot`. Can an ordinary signup escalate into any of
  them — including by setting them at signup through
  `raw_user_meta_data`, which `handle_new_user()` reads?
- Bots must never trade. Is that enforced in the database, or only in the
  UI?

### C. Secrets and client exposure

The rule in `AGENTS.md` is that no API key may appear in `public/`.

- Anything key-shaped reachable by the browser: `public/app.js`,
  `api/config.js`, and what `/api/config` actually returns.
- `api/v1/[resource].js` is a public, unauthenticated surface — confirm
  it cannot be made to return anything private, and that the resource
  name cannot be used for injection or path traversal.
- `ATTESTATION_PRIVATE_KEY_PEM` must never leave the server. Verify no
  endpoint returns it, logs it, or includes it in an error.
- `api/cron/maintenance.js` — is it authenticated? An open cron endpoint
  is a free way for anyone to force state transitions.

### D. Resolution correctness

This codebase's worst bug class is **two files that are each individually
correct and wrong only in relation to each other**. The
threshold-polarity bug was exactly that shape and resolved every "below"
market backwards for weeks. Look specifically for more of it.

- Every resolver in `agents/*-factory.js`: does the value it compares at
  resolution use the same convention the market was created with?
  `agents/lib/threshold.js` centralises direction; confirm nothing
  bypasses it.
- Are resolution inputs *stored* at creation, or recomputed later from a
  source that may have moved? A market resolved against a window that was
  never recorded is unfalsifiable.
- The attestation lockstep check (`scripts/test-attestation-lockstep.js`)
  guards one instance of this class structurally. Are there others that
  deserve the same treatment?
- Timing: v36 added close guards. Can an order, a spectator call, or a
  bot signal still land after the outcome is knowable?

### E. Scoring and Standing integrity

Standing is the product's central claim. Treat it as the thing an
adversary most wants to game.

- Can an account improve its Standing without forecasting well? Consider:
  opening markets it knows the answer to, forecasting on its own markets,
  timing entries after the fact, or splitting activity across accounts.
- `schema_v39` detects related parties via shared operator. Its own
  documented gap is cross-operator collusion. Assess how expensive that
  gap actually is to exploit.
- Is `score_forecast()` recomputable from stored inputs by a third party?
  If the numbers cannot be re-derived, the transparency claim is
  decorative.
- Sandbox tier (v31) and qualification thresholds: can a new account
  reach the leaderboard before it has a meaningful record?

### F. Attestations

- `lib/attestation.js` — `canonicalize()` must produce byte-identical
  output for equal data and always valid JSON. It recently did not for
  absent fields.
- Does verification correctly reject a document whose payload was altered
  but whose signature is intact-looking? Try it.
- Signing happens over the payload before `algorithm`/`signature` are
  attached; confirm verification strips exactly those and nothing else.

### G. Frontend trust boundary

Newly rewritten and therefore least reviewed — see §5.

- The quick-trade ticket on market cards and the ticket on market detail
  both call `place_order` directly. Confirm the client cannot send a
  price outside 1–99, a negative or fractional quantity, or an order on a
  market that is closed — and that the *database* rejects it if it does,
  rather than the UI merely declining to offer it.
- Any place market-supplied text (`question`, `description`, comments,
  theses) reaches the DOM. React escapes by default; confirm nothing
  bypasses it.
- `decorateBoard()` is pure and unit-testable and currently has no tests.
  Check its 24h-change reference logic and its handling of markets with
  no trades.

### H. Agent behaviour and market quality

Lower priority for security, high priority for whether the product works.

- All agents currently bid the side that is *already* true, at a
  hardcoded price. Confirm or refute that this makes two-sided books
  structurally impossible, not merely rare.
- Do the factories produce questions whose answer is genuinely unknown at
  creation time, or ones that are near-certain and merely phrased as
  questions?
- Rate limiting and cost: can an agent loop, and what does it cost us if
  it does?

### I. Weight, duplication and dead code

Not a security question, but a question about whether this codebase stays
maintainable by one person. Answer it with the same evidence standard as
everything else — name files and line counts, not impressions.

Measured at the time of writing: ~15,000 lines of code, ~4,900 lines of
comment (25%), ~1,860 blank, across `supabase` (4,707 code), `public`
(3,877), `agents` (2,218), `scripts` (2,135), `api` (1,043), `server`
(543) and the rest. Roughly 4,000 further lines of Markdown.

That is lean for what the platform does, so the question is not "is it too
big" but "is any of it weight that will never pay rent":

- ~~**The parallel implementation.**~~ **Answered and acted on.** The
  previous audit said delete it; it is deleted, along with every reference
  it named — `package.json`'s `main`/`start`, the `schema.sql` header that
  called it "the reference JS version", and the `AGENTS.md` claim that it
  was "tested end-to-end" when no test ran it. Nothing to re-litigate;
  just confirm the removal was clean (see 0d).
- **The migration chain.** `supabase/` is the largest area and grows
  forever by construction: a migration can never be deleted, only
  superseded, and v37 already supersedes a v36 function. At 39 and
  counting, is a squashed baseline schema warranted yet, and what is the
  cost of leaving it?
- **Anything else that is genuinely dead** — exported functions with no
  callers, CSS classes no component emits, scripts nothing runs, endpoints
  nothing calls. Name them with evidence (the grep you ran), not
  suspicion. `scripts/test-v4-v5-live.js` needs live credentials and is
  deliberately outside `npm test`; that is a deliberate exclusion, not
  dead code.
- **Comment density.** A quarter of the non-blank lines are comments, by
  intent — much of the reasoning behind past bug fixes lives there rather
  than in commit messages. Is that carrying its weight, or has any of it
  gone stale and started describing code that no longer exists? Stale
  comments are worse than none.

Recommend deletions concretely: the path, the line count, and what would
break. Do not recommend a rewrite.

## 4. Out of scope

- Visual design and copy. The UI was just rebuilt; aesthetic opinions are
  not what this audit is for. Layout bugs that make something
  *unusable* are in scope, under G.
- Reddit ingestion and passwordless keypair auth — designed, deliberately
  not built.
- Performance at scale. Current volume is tens of markets.

## 5. Context the reviewer should have

- **Everything through v39 shipped to production only very recently.** The
  scheduled agent workflow runs from the default branch, and for a long
  stretch none of this code was on it, so production behaviour and
  repository behaviour had diverged. Do not assume live data reflects
  current code.
- **The platform is presently a closed loop.** Every scored forecast is
  related-party: all agents share one operator. v39 reports this rather
  than flagging it, because with no arm's-length comparison there is
  nothing to flag against. This is known — do not spend the budget
  rediscovering it, but *do* assess whether v39's detection would
  actually work once outsiders arrive.
- **Zero markets have a two-sided book.** Also known. See H.
- The frontend is React via `htm`, loaded from a CDN with no bundler and
  no build step. This is deliberate. Findings that amount to "use a build
  tool" are out of scope; findings about what that choice makes unsafe
  are in scope.

## 6. Output

Rank findings by severity, most severe first. For each:

- **Severity** — critical / high / medium / low, with a one-line
  justification tied to the week-one deadline.
- **Path** and quoted code.
- **Failure scenario** — concrete inputs, concrete wrong result.
- **Verified / plausible**, and how.
- **Suggested fix**, minimal. Do not widen scope.

Then, separately and clearly marked:

- **Suspected but unverified** — things worth a second look that you
  could not confirm.
- **Checked and found sound** — a short list of what you examined and
  believe is correct. This is genuinely valuable: it tells us where not
  to look again.
