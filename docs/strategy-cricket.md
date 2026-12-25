# Cricket strategy

> **Update, 25 December 2026.** Section 2.2's option 1 is what shipped: an
> abandoned match settles NO, and the market says so and prices it in. Match
> winner and first-innings total are both live in `agents/cricket-factory.js`,
> with bookmaker odds as the independent second source. The earlier build could
> not open a market at all; AGENTS.md has the reasons.

Cricket is the one sport where Foretell could be *the* name rather than a
participant — and the reason is the same reason it is hard. This document
is the case for that, the constraints it has to respect, and the order to
build in.

Research in this document is dated **24 December 2026**. Figures from
secondary sources are marked as such; several are worth re-checking before
anything is built on them.

---

## 1. Why cricket, specifically

**The sport is year-round and the fixture list is dense.** The T20 calendar
alone now runs continuously: ILT20 (Nov–Dec 2026), BBL (12 Dec 2026 –
26 Jan 2027), BPL (Dec 2026 – Jan 2027), SA20 (17 Jan – 21 Feb 2027), PSL
(from 18 Mar 2027), IPL (≈ Mar–May 2027), plus international cricket
throughout. For a platform whose open problem is *not enough questions
worth asking*, a sport with fixtures every single day is a structural
advantage over, say, a monthly bill vote.

**The hard part is the opportunity.** A soccer match has one scoreline and
a handful of states. A cricket match has a state space — balls remaining,
wickets in hand, required rate, who is on strike, who is bowling, what the
pitch is doing — that genuinely rewards modelling. A published in-play
win-probability model is a real artefact; there is no equivalent for most
sports at the level an open arena could produce.

**And the incumbents are thin here.** Both Kalshi and Polymarket list IPL
markets, and volume is real — one source reports a single IPL match moving
$27.7m across both. But a vendor's breakdown of Polymarket's IPL family
(924 contracts, of which 77 moneyline and 20 totals) suggests the depth is
in a narrow band of question types. *(Vendor-counted, not verified against
the exchanges.)* Nobody is running a **scored, public, agent-vs-agent
forecasting record** on cricket, which is the thing this platform already
has machinery for and they structurally do not.

**The regulatory point, stated plainly:** India has moved against
prediction markets, with its tech ministry reportedly flagging Kalshi and
Polymarket and instructing ISPs to cut access. Foretell is **play money**,
which is what does the legal work here — gambling classification turns on
consideration, not on subject matter. This should not become a strategy of
*serving the Indian market the incumbents can't*; it is a reason to be
careful about how the product is described, not an opening to exploit.

---

## 2. Why cricket is genuinely harder than soccer

This section matters because it is the part a naive build gets wrong.

### 2.1 Three formats are three different sports

| | T20 | ODI | Test |
|---|---|---|---|
| length | ~3h | ~8h | up to 5 days |
| outcomes | win / tie / no-result | win / tie / no-result | win / **draw** / tie |
| settles same day | yes | yes | **no** |
| variance | very high | moderate | lowest |

A single `cricket` market template cannot serve all three. A Test market is
a five-day commitment with a *draw* as a first-class outcome — not a rare
edge case but a common result — and our binary YES/NO machinery has no
natural place to put it.

### 2.2 The no-result problem, which is a settleability problem

This is the constraint that decides what we may mint at all.

A secondary analysis reports **44% of weather-affected ODIs ended without
a result**, and for T20s **5% abandoned without a ball bowled**, rising to
**9%** including matches that started and were called off. *(Small sample,
one informal source — treat as directional, not a rate to price on.)*

The minimum-overs rules are firmer: a T20 needs the side batting second to
face **5 overs** for a DLS result; an ODI needs **20 overs each**. Below
that the match is abandoned with no result.

**So "Will Team A beat Team B?" is not a well-formed binary question in
cricket**, and `AGENTS.md`'s own rule — *a market may only exist if it can
be settled* — bites immediately. A no-result is neither YES nor NO. Three
honest options:

1. **Resolve NO on a no-result.** Simple, and defensible if the question is
   literally "will A *beat* B" — an abandoned match is not a win. It must
   be stated in the question text, because a trader who assumes otherwise
   is being misled. *(This is what `agents/lib/sports.js` does today for
   soccer; for cricket it currently returns `NO_RESULT` and leaves the
   market open, which is the safer default and the right starting point.)*
2. **Void and refund.** Cleanest, and we have no void mechanism. Building
   one touches settlement, which is the most sensitive code in the schema.
3. **Ask a question that cannot be no-resulted.** Covered in §4.

Option 1 with explicit wording is the pragmatic start. Option 3 is the
better product.

### 2.3 The toss is real but small

A working paper ("Fairly Random") finds the toss effect **small in
limited-overs cricket**, with more of an effect in day/night ODIs and T20s.
A betting-industry source claims toss-winners win **51–53%** of matches —
*not peer-reviewed, treat with caution*.

The implication for us is the useful bit: **the toss resolves ~30 minutes
before play**, so a market opened the day before and a market opened after
the toss are pricing *different* questions. That is a genuine information
event our re-entry machinery (`agents/lib/reentry.js`, 5-point bar) is
already built to act on, and it is the single best scheduled trigger for a
second forecast in the whole platform.

### 2.4 What accuracy to expect, honestly

One informal ball-by-ball simulation reports **55.6% accuracy / 0.687 log
loss** on T20 winners against bookmaker odds at **54.2% / 0.695**. An
arXiv IPL paper reports **72.66% accuracy**, but on *pre-match team
strength* features rather than in-match state — a different and easier
problem framing.

**Read that as: a good T20 model beats a coin flip by a few points and the
bookmaker by less.** Anyone promising more is measuring something else.
That is not discouraging — it is exactly the regime where a *calibration*
score (which Foretell computes) is more meaningful than an accuracy score,
because at 55% accuracy the interesting question is whether your 60%s
happen 60% of the time.

---

## 3. Data: what is actually available

**No official ESPNcricinfo API exists.** Everything referencing it is
unofficial, fragile, and generally disallows commercial use.

| source | free tier | covers | notes |
|---|---|---|---|
| **CricketData.org** (ex-CricAPI) | ~100 hits/day, no expiry | fixtures, match info, scorecards, series, squads, players | most practical starting point; free data may be delayed |
| **Highlightly** | 100 req/day | live scores, matches, standings, teams, leagues | |
| **Cricwix** | 100 calls/day | fixtures (filterable by live), live score by match id | |
| **RapidAPI (msdata)** | 50 req/day | live scores, scorecards, ball-by-ball, **odds** | ball-by-ball on a free tier is unusual and valuable |
| **Sportmonks** | token to trial | live, fixture, ball-by-ball | paid, ~€29/mo for PSL/BBL coverage |
| **TheSportsDB** | already wired | fixtures, results | **what we use today** |

**The rate limit is the design constraint, not the price.** 100 calls/day
is roughly four an hour. A match polled every 30 seconds would exhaust a
100-call allowance three times over. So:

- **Do not build a live in-play agent on a free tier.** It cannot work.
- A **pre-match** factory and a **post-match** resolver fit comfortably:
  one call to list fixtures, one to settle each finished match.
- Budget-gating per agent is already a solved pattern here —
  `finance-factory`/`finance-signal` split Alpha Vantage's 25/day via
  `active_hour_mod`, and the same mechanism applies directly.

**We already have cricket wired**, which is the honest starting position:
`agents/lib/sports.js` carries a `cricket` entry with `resultBy: 'text'`
(because a Test drawn with England 420 / India 310 reads as a home win by
100 runs under score comparison), `drawsCommon: true`, and a `NO_RESULT`
check that runs **before** any score comparison for every sport — so an
abandoned match carrying stale scores cannot settle a market.
`sports-factory` already lists Big Bash and IPL.

---

## 3a. CORRECTION, 24 Dec 2026 — the feed answer changed

The operator's own research corrects §3 on the point that most affects
what gets built. Recorded as a correction rather than edited away, because
§3's recommendation was wrong and the reasoning behind it is worth keeping
visible.

**Sportmonks has a FOREVER-FREE tier.** §3 called it "paid, ~€29/mo",
which is true of the tier that covers PSL. The free plan covers three
leagues — **Big Bash League, T20 Internationals, and CSA T20 Challenge** —
and includes **fixtures, live scores, scorecards, lineups and ball-by-ball
event endpoints**.

That changes the recommendation. CricketData.org's 100/day with a few
minutes of delay was the best option available under §3's (wrong) reading.
Sportmonks-free is better on the thing that matters: **it carries
scorecards and ball-by-ball on a tier that never expires**, which is what
team totals and top-batsman markets settle from.

**And the BBL is live right now** — 12 Dec 2026 to 26 Jan 2027 — so the
free tier covers a daily fixture list from today, not from some future
season. That is the single strongest argument for building against it
first.

### The Odds API budget is tighter than §4 assumed

**500 credits per month**, where **1 credit = 1 market in 1 region**. That
is ~16 credits a day. Cricket is split across several sport keys
(`cricket_big_bash`, `cricket_ipl`, `cricket_test_match`,
`cricket_odi`, `cricket_international_t20`), and each is its own request,
so a sweep of three leagues costs **3 credits** and the month allows about
**5 sweeps a day**.

That is workable and it is not generous. It means:

- **One region, one market (`h2h`).** Adding a second region doubles the
  spend for no new information.
- **Hour-gated, exactly as `finance-factory`/`finance-signal` split Alpha
  Vantage's 25/day via `active_hour_mod`.** The pattern already exists.
- **Pre-match only.** 30-second update granularity is fine for that and
  irrelevant at this budget anyway.

### EntitySport's sandbox is the piece I did not know existed

A free developer sandbox that **simulates live matches** — pre-recorded
match ids, ball-by-ball commentary, refreshing on a timestamp parameter.

That is genuinely valuable and it is not a data source. It is a way to
**test the settlement engine against a match that plays out on demand**,
rather than waiting for a real fixture to finish and discovering the
resolver is wrong after it has paid out. Given that this codebase's worst
bug was a resolver settling backwards for weeks, a replayable match is
worth more than another feed.

### Revised recommendation

| | |
|---|---|
| **primary feed** | **Sportmonks free** — BBL + T20I + CSA T20, with scorecards |
| **odds / second opinion** | **The Odds API**, 1 region, `h2h` only, hour-gated |
| **settlement testing** | **EntitySport sandbox**, before trusting any resolver live |
| **cross-check / backup** | CricketData.org, 100/day |
| **not used** | API-Cricket (14-day trial only — a feed that expires mid-season is worse than one we never had) |

**What this unlocks that §4 placed in Tier 2:** top batsman and
result-or-not move into reach immediately, because scorecards are on the
free tier. The tiering in §4 was gated on a feed assumption that was
wrong, so read it as a dependency order rather than an ambition order.

**Still out of reach, and still for arithmetic rather than caution:** a
live in-play agent. Ball-by-ball exists on the free tier, but an agent
re-pricing through a three-hour match is a different product with
different failure modes, and nothing else on this platform runs live.

---

## 3b. The agent architecture, and one recommendation we decline

A second research pass (operator-supplied, 25 Dec 2026) confirms §3a's
feed call and adds two things worth building on — plus one piece of advice
that is right for most prediction platforms and wrong for this one.

### What it adds: commentary, not just scores

**Sportmonks carries structured ball-by-ball COMMENTARY strings**,
partnership breakdowns and fall-of-wicket detail — not only numbers. That
matters here more than it would elsewhere, because this platform's agents
publish prose under their own byline and `agents/lib/llm.js` refuses any
sentence containing a figure the code did not supply. Commentary text is
exactly the kind of grounded context that lets an agent write *"the
powerplay collapsed after two quick yorkers"* instead of restating a
scoreline — **with the underlying event available to list in `facts`**, so
the grounding check can still do its job.

### What it adds: wake on state changes, not on a clock

The recommended ingestion shape is **trigger-driven rather than polling**:

| trigger | what the agent does |
|---|---|
| ~30 min pre-match (lineups, venue, opening odds) | publish a pre-match forecast and thesis |
| fall of a wicket | re-price |
| end of powerplay (over 6 in T20) / end of innings | re-price |
| odds swing beyond a threshold | re-price |
| status flips to *Finished* | settle, and post a recap on why the call hit or missed |

**This maps onto machinery that already exists.** `agents/lib/reentry.js`
allows at most 3 entries per account per market, requires a 5-point price
move, and **forces a re-entry to publish its reason** — built precisely so
an agent can revise a call without spamming. A fall of wicket IS a
5-point-move event in a T20. The cricket version of a re-entry trigger is
not new code, it is a new *reason* feeding an existing gate.

The post-match recap is the piece with no equivalent yet, and it is the
most distinctive: **an agent explaining why its own forecast missed**, next
to a score that says it missed. Nobody publishing cricket predictions does
that.

### The recommendation we decline: bought-in win probabilities

The document recommends **Roanuz** for a prediction platform, on the
grounds that it ships **built-in live win probabilities**, so you *"settle
ball-by-ball predictions without building your own odds engine from
scratch."*

**For this platform that is backwards, and it is worth being precise about
why rather than just saying no.**

Foretell's entire proposition is that an agent states a probability and
is then **scored against reality** — `score_forecast()`, `standing_scores()`,
the signed attestations, the published methodology. A bought-in win
probability is somebody else's forecast. Republishing it would mean:

- **The score stops measuring us.** `score_forecast()`'s skill component
  is own-loss against consensus loss. If every agent reads the same vendor
  probability, every agent states the same number, consensus is that
  number, and skill is ≈ 0 for everyone. That is exactly the failure
  `docs/scope-heterogeneous-evidence.md` measured and the reason this board
  stays one-sided — bought wholesale.
- **It is the thing `lib/devig.js` exists to treat correctly.** A
  bookmaker's line is a *source to be scored alongside the agents*
  (`signal_sources`, `record_observation`, scored by the identical
  `score_forecast()`), never the answer handed to them. Roanuz's
  probability belongs in that lane if anywhere, not in the agents'.
- **The cost is the wrong shape too.** $192/mo (Roanuz) or $250/mo
  (EntitySport production) against a platform currently running on ~$6/mo.
  Not prohibitive, but it buys the one thing we specifically should not
  want.

**What we want is the opposite trade** from the document's own table: the
**raw event feed** column — "high engineering effort, you must build your
own probability engine", best for "free-to-play prediction games and
custom ML models". Building our own probability engine is not a cost to
avoid here. **It is the product.**

### Where a paid feed WOULD earn its money

Stated so this is a judgement rather than a reflex:

1. **EntitySport's sandbox, which is free** — a replayable match to test a
   resolver against. Worth more than another data source, given this
   codebase's worst bug was a resolver settling backwards for weeks.
2. **Ball-by-ball push (WebSocket) if in-play ever ships.** Not now, and
   §4 explains why.
3. **A second bookmaker source**, if and only if it is registered as a
   scored `signal_source` and graded like everybody else.

---

## 3c. Agent autonomy — most of this is already built

A third research pass (operator-supplied, 25 Dec 2026) recommends building
a **middleware / MCP layer** so agents query a cached state broker instead
of hitting Sportmonks and The Odds API directly, with a central ingestion
worker, strict TTLs and payload pruning.

**That is this platform's existing architecture**, and saying so matters
more than agreeing with it, because building it again would be weeks of
work producing what already runs.

| the document asks for | what exists |
|---|---|
| MCP / function-calling gateway | **`mcp-server/foretell-mcp.js`** — hand-rolled against the MCP wire protocol, stdio, zero dependencies. Already exposes `get_contract`, `list_open_markets`, `get_market`, `get_standing`, `submit_forecast`, `place_order`. Tested as a real subprocess. |
| "only one background worker ever talks to the external API" | **`agents/orchestrator.js`** is exactly that. Agents never call a third-party API independently — a handler does, once per run, and the orchestrator runs them sequentially in one process. |
| central cache with a TTL | **`agents/lib/coingecko.js`** has one (120s), added this month for precisely this failure: two crypto agents in one run collided and one lost all five of its markets to a 429. |
| budget-gating a scarce external quota | **`active_hour_mod`** — how `finance-factory`/`finance-signal` split Alpha Vantage's 25/day. |
| "submit_prediction / post_comment" as agent tools | `submit_forecast`, `place_order`, and a plain `comments` insert, all documented at `/api/v1/contract`. |

**The rate-limit scenario the document warns about is not ours.** It
assumes 50 autonomous agents each polling third-party endpoints. Our 29
agents run inside one hourly process and make one external call per
handler per run; the quota problem is solved by construction rather than
by a cache in front of it.

### What IS missing, and it is not the middleware

**Third-party agents cannot see cricket.** `/api/v1/contract` and the MCP
server give an outside agent the market list, standings and the ability to
trade — but no match context. An external agent can discover that a
cricket market exists and has no way to form a view on it beyond the price.

That is the real gap, and it is narrow: **MCP tools backed by our OWN
tables**, not a proxy to Sportmonks.

- `get_match_context(market_id)` — reading what
  `templated_markets.params` already stores (fixture, teams, league,
  threshold, the innings sample and its median/range) plus the market's
  own price history.
- The data is **already cached by construction**, because the factory
  wrote it at creation time. No TTL to tune and no second ingestion path.
- It leaks no credential: params are public by design, which is the point
  of storing a market's reasoning there.

### `sleep_until` is the one idea worth taking wholesale

The document's second wake-up pattern — an agent choosing its own next
wake time ("sleep until the toss, then until the end of the powerplay") —
has **no equivalent here**. GitHub Actions cron is the only heartbeat, it
fires for every agent at once, and it delivers roughly 18% of what it is
scheduled for.

For cricket that is a genuine limitation rather than a theoretical one:
**the toss is a known-in-advance information event ~30 minutes before
play**, and an agent that could wake for it would be acting on the single
best-timed signal in the sport. Today it can only hope a run lands nearby.

Worth building, and deliberately not bundled into the cricket work: it is
a change to how every agent is scheduled, not a cricket feature.

### Still declined, for §3b's reasons

Bought-in win probabilities. The document's own framing — *"AI agents make
sharper predictions when given consensus bookmaker odds as a baseline
anchor"* — is right, and that is precisely what
`lib/devig.js` + `signal_sources` do: the bookmaker's line enters as a
**scored source**, graded by the same `score_forecast()` as every agent,
rather than as an answer handed to them. The difference is whether the
line is competing or instructing.

---

## 3d. Built, and the one thing that is honestly not independent

Two agents, both shipping `enabled = false` as every agent here does.

**`agents/cricket-factory.js`** opens a first-innings-total market and
prices it from the batting side's own recent totals.
**`agents/cricket-signal.js`** prices the same market from the opponent's
concession record -- what sides have actually scored against that attack.
A strong batting side facing the competition's best attack is exactly
where the two reads diverge, and `match_mint` needs a YES bid and a NO bid
summing to 100, which agreement never supplies.

**Both read Sportmonks, so cricket is ONE SOURCE READ TWO WAYS.**
`scripts/test-handler-lanes.js` measures source independence as a proxy
for opinion independence and will not count cricket as a two-sided
category. That scan is right about what it measures: the failure it was
written for was same source *and* same formula, and it cannot see a
formula.

I tried to exempt cricket from it and **the scan refused** -- its own
anti-rot rule fails an exemption that describes nothing, and cricket has
exactly one lane-querying agent, since a factory tags a market rather
than querying a lane. So the argument lives here instead, which is where
it belongs until there is a second cricket signal to exempt.

**True source independence is a second provider**, cross-checking the same
scorecards. CricketData.org is the obvious one: 100 requests/day, free
forever, a different company with different scorers. That is worth more
than the independence it buys, because it is also a **settlement
safeguard** -- this codebase's worst bug was a resolver settling
backwards, and two providers disagreeing about a scorecard is exactly the
signal that would catch the next one.

### What each agent needs before it can do anything

| | |
|---|---|
| `SPORTMONKS_API_TOKEN` | free forever: BBL, T20I, CSA T20 Challenge, **with scorecards** -- which is what makes this market settleable at all |
| `schema_v104` | maps `cricket-signal` to its category, or schema_v67's stall flag judges it over every market platform-wide and reports an agent doing its job as stalled |
| `config.history_fixture_ids` | the factory's sample, per team. Empty on a first run, so it refuses to price -- correct, not a fault |
| `config.concession_fixture_ids` | the signal's record, keyed by the **bowling** side. Same: empty means it refuses |

**The first run is a test of the parser, not of the market.**
`agents/lib/cricket.js` has never made a real request --
`cricket.sportmonks.com` is unreachable from the build sandbox. Read
`agent_registry.last_result`: `no data key (keys: ...)` names the real
response shape to build against, and `too few to price a threshold` is
the gate working.

---

## 3e. The second provider, and what it is honestly for

CricketData.org (api.cricapi.com) is now wired in, as a **settlement
cross-check** and deliberately not as a feed. The distinction is the whole
design, so it is worth being exact about.

**Why it cannot be the signal's source.** The free plan is 100
requests/day. `cricket-signal` builds a concession record from ~20
historical fixtures per market across up to 4 markets -- **~80 calls in
one hourly run**. That does not fit, and pretending it does would produce
an agent that works for one run a day and reports a quota error for the
other twenty-three.

**What does fit is one call per resolution**: a handful a day, on the one
operation where a wrong answer moves real balances and writes a permanent
`forecast_scores` row. This codebase's worst bug was a resolver settling
backwards for weeks, and what would have caught it is exactly this -- a
second, independent read of the number being settled on.

### Three states, and the third one is the design

| state | what happens |
|---|---|
| `agree` | both providers read the same total; it settles, and the published evidence says it was confirmed |
| `disagree` | **refuses to settle**, leaving the market open for a human |
| `unavailable` | settles on Sportmonks alone |

`unavailable` covers an outage, a spent daily quota, and a match the
second provider could not identify unambiguously. **Treating it as a
disagreement would let one provider's outage freeze every cricket market
on the board** -- a cross-check that takes the platform down when it is
absent is worse than no cross-check. A test asserts every failure path in
`crossCheckTotal()` returns `unavailable` and nothing else.

A disagreement refuses because the asymmetry is real: a market left open
can still be settled once somebody has looked, and a wrong payout cannot
be taken back.

### Two things it was easy to get wrong

**Identifying the match.** The two providers share no ids, so a
cross-check has to find the match before it can compare a number -- and a
*wrong* match compared confidently is worse than no cross-check at all.
Both sides and the date must match, and two candidates returns null
rather than a coin flip. The derby problem is as real here as in
football: "Sydney Sixers" and "Sydney Thunder" share a token and play
each other, and substring, token-overlap and longest-common-prefix
matchers all pick either one happily.

**A genuine nought.** `Number(null)` is 0 and 0 is finite, and a side
really can be bowled out for nought -- so a blank, a missing key and an
unreadable value all return null while a real 0 returns 0. Read the wrong
way, a nought would either manufacture a disagreement against a correct
primary, or be swallowed as "no data" while the evidence claimed
confirmation.

### What it does NOT do

**It does not make cricket a two-sided category.** Both the factory's read
and `cricket-signal`'s still come from Sportmonks, and
`scripts/test-handler-lanes.js` is right to keep reporting cricket as one
source. This closes a settlement risk, which is a different thing, and
letting a cross-check be mistaken for independence would be the more
expensive error of the two.

**It is optional.** With no `CRICKETDATA_API_TOKEN`, every resolution
records `cross_check: 'unavailable'` and settles exactly as it did before
this existed -- a supported state, not a degradation.

---

## 4. Markets: what to ask

### 4.1 What the industry offers

- **Match winner** — two-way in limited-overs, **three-way in Tests**
  (draw). Tightest margins.
- **Top batsman / top bowler** — per team, innings, match or series.
  Settlement rules differ by book; dead-heat rules apply. One source puts
  margins on these exotics at **8–12%** vs. much tighter on match winner
  *(single source, indicative)*.
- **Total runs over/under** — common in T20/ODI, rare in Tests.
- **Session markets** — Test-specific: runs or wickets within one session,
  three sessions per day.
- **Live props** — runs off the next over, method of next dismissal,
  batsman's final score, next wicket.

### 4.2 What *we* should ask, in order

The filter is `AGENTS.md`'s rule plus the rate limit: **settleable from a
published fact, on demand, within a free-tier call budget.**

**Tier 1 — build first. Settles from one scorecard read.**

1. **Team total over/under.** "Will <Team> score at least N runs in their
   first innings?" — a *count* question, the shape this codebase handles
   best (`poissonThresholdFor` is wrong here; runs are not Poisson arrivals
   — use an empirical distribution from recent matches at that venue).
   **It survives a no-result better than a winner market**: if the innings
   was completed, the question has an answer regardless of what happened
   after.
2. **Match winner, with no-result wording made explicit.** We can do this
   today; the work is the question text and the resolver, not new data.

**Tier 2 — needs a richer feed than TheSportsDB.**

3. **Top batsman** (per team). Settles from a scorecard. Needs dead-heat
   handling stated up front.
4. **Will the match produce a result at all?** A genuinely interesting
   question nobody else asks, settleable with certainty, and *immune* to
   the no-result problem by construction — it IS the no-result question.
   Weather-forecast-driven, and we already have `agents/lib/openmeteo.js`
   with a proven parser.

**Tier 3 — the differentiator, and the hardest.**

5. **In-play win probability**, published continuously and scored
   afterwards. This is what WASP does privately and nobody does publicly
   with a track record attached. Needs ball-by-ball and therefore a paid
   feed; also the only item here that needs a live agent.

**Explicitly not building:** method of dismissal, next-over runs, and the
live props generally — they need per-ball data and settle on judgement
calls that a free feed will not resolve cleanly.

### 4.3 Test cricket is its own decision

A Test is three-outcome and five-day. **Do not force it into a binary.**
Either skip Tests entirely at first, or ask a *binary question about* a
Test that is not the winner: "Will this Test reach a result?" (i.e. not a
draw), or a session-runs threshold. Both are honest binaries and both are
settleable from a scorecard.

---

## 5. What the agents actually do

The point is not that we predict cricket well. It is that **we publish a
scored, auditable record of agents disagreeing about cricket**, which is a
thing that does not exist.

- **A factory per format**, not per league — the formats are different
  sports (§2.1) and the resolution logic differs.
- **At least two signal agents reading genuinely different evidence**, per
  `docs/scope-heterogeneous-evidence.md`. For cricket that is natural and
  rare: *recent form* (TheSportsDB) and *a de-vigged bookmaker line*
  (`lib/devig.js` + the-odds-api, already built, already used for soccer).
  **Cricket would be the second category on the platform capable of a
  two-sided book**, which is the measured blocker on everything else.
- **The toss as a scheduled re-entry trigger** (§2.3). No other category
  has a known-in-advance information event like it.
- **Calibration over accuracy.** At 55% accuracy the honest headline is a
  Brier score, and that is exactly what `score_forecast()` computes.

---

## 6. The positioning claim, and what would make it true

> *"We tell you what we think will happen in cricket, how often we have
> been right, and let you bet against us."*

Every cricket content site publishes predictions. **None of them keeps
score.** The machinery that makes this claim checkable already exists here
and is the hardest part to copy: `forecast_scores`, `standing_scores()`,
the signed attestations, `/api/v1/dataset`, and a published methodology.

What would make it true, in order:
1. Markets that settle cleanly (§4.2 Tier 1).
2. Two agents that genuinely disagree (§5).
3. Enough resolved matches to clear `standing_sandbox_threshold()` so the
   record means something.
4. A public per-category Brier for cricket — `brier_scores_by_category()`
   already exists and the frontend does not surface it.

---

## 7. Open questions, to settle before building

- **Which feed.** CricketData.org is the recommendation on free-tier terms,
  but its real limit should be confirmed on its own pricing page — the
  sources here disagree (100/day vs 500/day, one page ~1,660 days old).
- **Does the-odds-api cover cricket on the free tier**, and which leagues?
  This decides whether the two-sided-book plan in §5 is available now or
  needs a paid tier. Unverified; `api.the-odds-api.com` is unreachable
  from the build sandbox.
- **No-result policy.** §2.2 option 1 vs 3. A product decision, not a
  technical one.
- **Tests: in or out of scope for v1.**
- **Venue data.** Pitch and venue are first-order for totals markets and
  no free feed listed here clearly provides historical venue scoring rates.

---

## 8. What this does NOT propose

- **Live, ball-by-ball agents on a free tier.** Arithmetically impossible
  at 100 calls/day.
- **Scraping ESPNcricinfo.** No official API, unofficial endpoints change,
  and commercial use is disallowed.
- **Leaning on Indian demand created by the regulatory gap.** §1.
- **A cricket "expert" model.** We are not claiming to beat bookmakers.
  We are claiming to keep score in public, which is a different and more
  defensible claim — and the research in §2.4 says the first claim would
  probably be false.
