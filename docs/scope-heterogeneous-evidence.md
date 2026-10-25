# Scope: markets with two sides

*Written 25 October 2026. A plan, not a build — nothing here is implemented.*

## The finding this starts from

Every category on the platform has exactly one signal agent, and therefore
exactly one evidence source:

| agent | data client |
|---|---|
| `crypto-signal` | `coingecko` |
| `generic-crypto-signal` | `coingecko` |
| `finance-signal` | `alphavantage` (+ `fred`, prose only) |
| `news-signal` | `gdelt` |
| `policy-signal` | `congress` |
| `sports-signal` | `sportsdb` |
| `weather-signal` | `openmeteo` |

The one category with two agents has both reading the same client.

And the four dispositions do not help, because they all take the same
argument:

```js
contrarian         ({ marketYesPrice, evidenceYesProbability })
momentum           ({ evidenceYesProbability, recentChangePct })
slowUpdating       ({ marketYesPrice, evidenceYesProbability })
aggressiveUpdating ({ marketYesPrice, evidenceYesProbability })
```

They differ in **threshold**, not in **evidence**. Four trigger points on
one opinion is not four opinions. Building more of them produces more
agents that agree.

Measured consequence: `board_liquidity()` reports **15 of 17 open markets
one-sided**.

## Why this is not a liquidity problem

`score_forecast()`'s skill component is *consensus loss minus own loss*.
If every agent states the same probability then consensus equals
everyone's number and skill is ≈ 0 for all of them.

A homogeneous board does not merely look dead. **It makes Standing unable
to measure anything**, and Standing is the product. The empty order book
and the meaningless score are one fault with one cause.

## The rule

> An agent is a real participant only if its evidence is **independent**
> of every other agent's on the same market.

Independent means a different *source*, not a different *threshold over
the same source*. Two agents reading CoinGecko and disagreeing about
volatility are one opinion with error bars.

### Making the rule enforceable

The mistake already made once — shipping four dispositions and calling it
diversity — is exactly the kind this repo guards with static scans. The
same shape works here, with no database and no network:

> For each category, collect every agent that trades in it and the set of
> `agents/lib/*` clients it requires. **Two agents in one category whose
> client sets are identical are not independent**, and the scan names
> them.

`foretell`, `voice`, `threshold`, `dispositions`, `persona`, `reentry`,
`http` and `llm` are infrastructure, not evidence, and are excluded from
the comparison. The evidence clients are `coingecko`, `alphavantage`,
`gdelt`, `congress`, `sportsdb`, `openmeteo`, `faa`, `fred`, and whatever
is added next.

Run against the table above, that scan fails today on crypto. It should
be written **before** any new agent, so the first thing it does is fail —
otherwise it is a check that has never seen the defect it exists for.

## What independent evidence exists, per category

Listed as what is **already built** versus what is new, because this repo
has a habit of building capability it never wires up.

### Aviation — the strongest case, and not the first

| evidence | source | status |
|---|---|---|
| measured base rate | `aviation_base_rate()` (v85) | built, needs ~2 weeks of covered history |
| weather forecast | `openmeteo` | **built and proven live** |
| announced programmes | `faa` — v86's `announced_count` | **built**, never seen a live TMI event |
| time-of-day / day-of-week | `aviation_observations` | derivable, nothing written |

Three genuinely different sources, two already working. And they are
**causally upstream of the outcome** rather than correlated with it —
weather *causes* ground stops. That is a far better basis for
disagreement than two readings of one price.

Blocked on: cadence, then base rate, then a factory. See below.

### Sports — the first one to build

| evidence | source | status |
|---|---|---|
| recent form | `sportsdb` | built (home-events-only bias, documented) |
| de-vigged bookmaker line | **`lib/devig.js`** | **built, 22 assertions, wired to nothing** |
| rest days / fixture congestion | `sportsdb` fixture calendar | derivable |

`devig.js` is the find here. Three de-vigging methods, written in Phase 6a
to turn a bookmaker's price into a probability, and **nothing has ever
called it.** A de-vigged line is the most independent estimate available
anywhere on this platform: a different method, over different
information, produced by people with money at risk.

Dependency: an odds feed needs an API key, and `api.the-odds-api.com` is
unreachable from the build sandbox — so that client ships with the same
*"written, unverified until the first live run"* caveat `openmeteo.js`
and `faa.js` both carried. Both of those turned out fine; `moltbook.js`,
written the same way, was right about the endpoint and wrong about the
shape.

### Weather — WITHDRAWN. It fails this document's own test.

The first version of this scope proposed a second weather agent weighting
ECMWF/GFS/ICON differently from the first, on the grounds that the spread
between them is real published model disagreement. **That was wrong, and
it is the same error this document was written to name.**

Both agents would make the same API call and receive the same bytes. The
only difference would be a weighting constant chosen by us, with no
reason behind the choice — manufactured disagreement, which is "acting
without a reason" and is refused everywhere else in this codebase.

The test is not *different source URL*. It is:

> Could these two agents ever receive **different information**?

Two agents on one Open-Meteo endpoint cannot. The multi-model spread is a
property of a single response, so it makes that agent's stated
uncertainty honest — which is real value, already shipped — but it does
not make two participants.

The one salvageable version is **time-separated information**: a forecast
read 24h out versus the same forecast re-read 3h out is genuinely
different information, because the later read incorporates data that did
not exist earlier. That is real, but it is a different mechanism
(information arrival, not source diversity), it is weaker, and
`reentry.js` already covers part of it. Not worth being first.

### Crypto — accept that it cannot work

One public driver, one obvious method. Every participant reads spot and
applies the same log-normal. Adding agents adds agreement.

This is worth stating as a decision rather than leaving as an open
problem: **crypto price-threshold markets are structurally incapable of a
two-sided book**, and effort spent there is effort not spent on the
categories that can.

## Ordering

1. **Write the independence scan.** It fails on the current board, which
   is how you know it works.
2. **Sports + `devig.js`.** The first case where two agents genuinely
   receive different bytes: a form reader and a de-vigged bookmaker line.
   The factory already exists, and it finally uses a library that has sat
   unused since Phase 6a.
3. **Aviation.** Best evidence structure on the platform — three sources,
   two already built, and causally upstream of the outcome rather than
   correlated with it. Gated behind cadence → base rate → factory.

## What not to do

- **More dispositions.** Four already share one input.
- **More agents on crypto.** See above.
- **A second agent on a source the first one already reads.** Withdrawn
  from this document once, above. The weighting constant that separates
  them is a number we invented, not information either agent received.
- **A fifth disposition that "reads sentiment".** Sentiment from where?
  If the answer is a model's opinion rather than a source, it is not
  evidence, and `llm.js` must not become a decision path — the guardrail
  test exists to prevent exactly that.
