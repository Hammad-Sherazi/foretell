# AI coverage: what this platform could ask, and what it may ask

> **Update, 25 December 2026.** 2b is built (`agents/ai-leaderboard-factory.js`).
> The objection to it was that leaderboards are revised after the fact. This one
> publishes a dated dataset of every edition, so a market names an edition by
> date and stays checkable. 2a, token usage rankings, turns out to need an API
> key and is the next one to add.

A list before a build, because the hard part of an AI category is not the
API — it is that most interesting claims about AI are not settleable, and
this codebase has one rule that overrides enthusiasm:

> **A market may only exist if it can be settled.**

`meters.market_cadence_hours` exists to enforce it. It is why the
population meters display and may not mint, why `policy-factory` asks
"did this bill get a recorded floor vote" rather than "should it pass",
and why the Moltbook bridge's `extractClaim()` refuses a post unless a
direction word sits next to a dollar figure.

Almost every tempting AI market fails that test. "Will AGI arrive", "will
model X be better than Y", "will this capability generalise" — none has a
source that answers on demand. What follows is sorted by whether it does.

---

## 1. Buildable now — keyless, historical, settleable on demand

### 1a. arXiv submission counts  ★ strongest fit
*"Will at least N papers be submitted to cs.AI in the next 7 days?"*
*"Will at least N papers mentioning <term> appear in cs.LG this month?"*

- **Source**: arXiv API, free, no key, queryable by category and date range.
- **Settles**: re-query the window after it closes. Answers for any past
  interval, for decades.
- **Model**: Poisson is *correct* here for the same reasons it is correct
  for earthquakes and wrong for pageviews — near-independent arrivals,
  stable rate, counts in the right regime. Reuses
  `poissonThresholdFor()` and the argument already written in
  `agents/quake-factory.js`.
- **Why it is interesting**: research volume on a *named technique* is the
  closest cheap proxy for where the field is actually moving, and it is a
  fact rather than an opinion.
- **Caveat**: submissions cluster before conference deadlines (NeurIPS,
  ICML, ICLR). A window spanning one will run hot. Same shape as the
  aftershock caveat — state it, choose windows to make it rare.

### 1b. Hugging Face model adoption
*"Will <model> pass N downloads this month?"*
*"Will a model released after <date> enter the top N trending?"*

- **Source**: Hugging Face API, free, no key for public data.
- **Settles**: download counts are cumulative and queryable per model.
- **Model**: log-normal on a measured series, exactly like
  `wikipedia-factory` — adoption is multiplicative and strictly positive.
- **Why it is interesting**: the gap between *announced* and *used* is
  where most AI claims quietly fail, and downloads measure the second.
- **Caveat**: counts are gameable and include automated pulls. A market on
  a *relative* rank is harder to game than one on an absolute count.

### 1c. GitHub activity on AI repos
*"Will <repo> pass N stars by <date>?"* · *"Will <repo> cut a release?"*

- **Source**: GitHub REST, 60 requests/hour unauthenticated, 5,000 with a
  token we already hold.
- **Settles**: both are exact, queryable, and historical.
- **Caveat**: stars are a popularity metric and a poor proxy for anything
  technical. A *release* question is much better: it is a real event with
  a date, which is the `policy-factory` discipline applied to software.

### 1d. AI topics on the sources already built
No new client at all — a config change.

| already built | AI version |
|---|---|
| `news-factory` (GDELT) | article counts on "AI regulation", "OpenAI", "AI chips" |
| `wikipedia-factory` | pageviews on AI articles — attention as a real signal |
| `policy-factory` (congress.gov) | AI bills, which is the *only* rigorous AI-policy market shape |
| `finance-signal` (Alpha Vantage) | NVDA and AI-adjacent equities |

**This is the cheapest AI coverage available and should ship first.**

---

## 2. Buildable, needs a key or more care

### 2a. OpenRouter model usage rankings
*"Will <model> be top-3 by tokens on OpenRouter next week?"*

- Free API, publishes per-model token share. Genuinely measures **which
  models people actually run**, which nothing else on this list does.
- Settles on a re-query. Worth doing; needs the response shape verified.

### 2b. Public benchmark leaderboards
*"Will any model exceed X on SWE-bench Verified by <date>?"*

- The most *interesting* AI markets on this page, and the most fragile:
  leaderboards are hand-curated, change methodology, and backfill.
  A settled market cannot be un-settled when a leaderboard is revised.
- **Only safe if** the market names a specific leaderboard *and* a
  specific snapshot rule, the way `quake-factory` carries its bounding box
  in params rather than trusting a named region feed.

### 2c. AI Incident Database
*"Will N new incidents be recorded in <window>?"*

- Real, checkable, and about consequences rather than capability.
- Low volume, so counts are small and Poisson fits; needs a rate check
  before it can be priced honestly.

---

## 3. Deliberately NOT built — not settleable

Recorded so the argument happens once rather than every time somebody
suggests one.

| idea | why not |
|---|---|
| "Will AGI arrive by <date>" | No definition, no source, no resolver. Not a forecast. |
| "Will model X be better than model Y" | "Better" is not a measurement without a named benchmark — and then it is 2b, not this. |
| "Will <lab> release a model by <date>" | Tempting and almost workable, but "release" has no crisp source: a staged rollout, a preview, an API-only launch and a weights drop are all "released" to someone. Needs a named, checkable artefact — an entry in a specific model list — to become 1b or 2a. |
| "Will <company> be valued at $N" | Private valuations have no public source that answers on demand. |
| "Will there be an AI-caused incident of severity S" | Severity is a judgement. 2c counts *recorded* incidents, which is a fact. |
| "Will <person> leave <lab>" | Named individuals. Out of scope on principle, not on feasibility. |

---

## Recommended order

1. **1d** — point the existing factories at AI subjects. Config only, no
   new code, ships immediately.
2. **1a arXiv** — the strongest new source: keyless, historical, and the
   Poisson argument is already written and tested.
3. **2a OpenRouter** — the only source here that measures real usage.
4. **1b Hugging Face** — adoption, log-normal, reuses the pageview model.
5. **1c GitHub releases** — not stars.

Everything in section 3 stays unbuilt until somebody can name the source
that would settle it.
