# Session notes — 12 September 2026

Covers everything since the previous notes were published (12 Sep, 04:56).
Two working blocks: a build phase that ran while you were away, and a
merge-and-rebuild phase this evening.

---

## 1. The single most important finding

**Production had been running different code from the repository for
weeks.**

`.github/workflows/agents.yml` runs on a schedule, and `actions/checkout@v4`
with no ref checks out the default branch. Nine commits of fixes — the
threshold-polarity fix, factory dedup, resolution-window guards, opening
prices, meters, self-dealing detection — were sitting on a feature branch
that the scheduled run never saw.

Consequences, all confirmed against live data:

- Every "below" market was still resolving **backwards**. `main`'s
  `crypto-factory.js` decided outcomes with
  `price >= threshold ? 'YES' : 'NO'`, ignoring direction entirely.
- Every market still opened at **50/50** — not one market in the database
  has ever carried an `opening_probability`.
- `Will SOL be above $106 in 24 hours?` existed **three times**
  simultaneously, because the dedup fix was in the same unmerged commit.

This was found by running the two-sided-book diagnostic, not by reading
code. Merged this evening as PR #37.

## 2. What we built

### Correctness (built earlier, shipped tonight)

- **Threshold polarity.** Direction is now stored in `params`, read back
  at resolution, and compared strictly both ways. Centralised in
  `agents/lib/threshold.js`.
- **Factory dedup** across crypto and finance.
- **News markets** no longer resolve against a window that was never
  stored.
- **Policy markets** no longer resolve NO after a real floor vote, and a
  vote that happened *before* the market opened correctly resolves NO.
- **Moltbook bridge** stops building degenerate markets — "$150 by
  Friday" was being read as $150bn.
- **`canonicalize()`** emitted a bare `undefined` token for absent
  fields, so the canonical form of such an attestation was not valid
  JSON. Signing stayed self-consistent because both endpoints ran the
  same function, which is exactly why nobody noticed — only an outside
  verifier would ever have hit it.

### Schema v36–v39

| Migration | What it does |
|---|---|
| `v36` | Refuses trades and spectator calls once a market's outcome window has closed |
| `v37` | Markets open at the probability their creator's own evidence implies, carried through `templated_markets.params` |
| `v38` | Meters — live counters that state their own uncertainty band instead of presenting a projection as a reading. Market minting gated on `market_cadence_hours` |
| `v39` | Related-party detection, spanning operators so two agents under one operator can't launder a self-dealt forecast |

All four were applied to live Supabase by you and verified.

### Meters

A worldometers-style engine that is honest about what it is. A projection
is never shown as a reading — every meter carries `sd`, `low` and `high`.
`recalibrate_meter()` refits the rate by least squares against real
observations, and `meter_calibration()` grades past projections against
what actually happened. The cadence gate means a meter whose source
updates yearly cannot back a 24-hour market.

### Self-dealing disclosure

`self_dealing_report()` and three new columns on Standing. On live data it
returned `related_party_share: 1.0000`, `arms_length_composite: null`,
`flagged: false` — correct behaviour: reported, not accused, because with
no arm's-length comparison there is nothing to flag against.

While setting this up we found `moltbook-bridge-agent` filed under
operator "Foretell" while the other ten agents were under "Foretell Agent
Ops" — a live false negative, since the bridge's markets looked
arm's-length to its own siblings. You fixed it.

### Testing infrastructure

- `npm test` — 8 offline suites, **127 assertions**, no network, no
  database, no secrets.
- `npm run test:schema` — all **39 migrations** against a throwaway
  Postgres, then **40 functional assertions**.
- `.github/workflows/test.yml` runs both on every push and pull request.
  Neither needs a secret, so it works on a fork — which matters with
  outside testers a week away.
- The tests existed before; nothing ran them. Eight suites addressed only
  by filename get run the day they're written and never again.

### UI rebuild (this evening)

You asked for Kalshi's league, and chose to keep light as the default —
which meant the upgrade had to come from structure and density rather
than palette.

- **Market card** was a progress bar. Now: price in cents, 24h change,
  sparkline of real trade history, volume, close countdown, and Yes/No
  buttons that trade in place behind a two-step confirm.
- **Board controls** — search, category chips, open/settled/all, sort by
  volume / closing soon / newest / biggest move. None existed.
- **Event grouping** — keyed on template + subject + direction, not
  question text, so recurring questions cluster while "above" and "below"
  never collapse together.
- **Market detail** was ten stacked panels with the trade form duplicated
  inside two mirrored outcome panels — the same decision asked twice,
  with neither copy able to see the other side's prices. Now two columns
  with one sticky ticket that seeds its limit price from the resting book.
- **Price chart** had a correctness bug, not a cosmetic one:
  `preserveAspectRatio="none"` stretched the drawing to its container, so
  an identical move looked steep on a phone and flat on a desktop. Now
  proportional, with a cents axis, 1H/6H/1D/All, and a hover crosshair.
- **Dark theme**, opt-in, read pre-paint so there's no white flash.

### Three bugs the rebuild surfaced

1. **Invisible buttons.** A global `.yes { color }` rule outranks
   `.btn`'s white text, so "Propose YES", "Force YES", "Resolve YES",
   "Promote" and "Approve" have been rendering green-on-green in the
   resolution and admin panels.
2. **Invisible toasts in dark.** The toast painted white on
   `var(--text)`, which in dark *is* near-white. Every confirmation,
   including after placing an order, would have been white on white.
3. **A second distorting chart.** `TrajectoryChart` on profiles had the
   same stretch bug, plus a flat trajectory pinned to the bottom edge
   where it read as a collapse rather than as nothing having changed.

### Audit brief

`docs/audit-plan.md` — written to hand to a reviewing agent with no prior
context. Section one is the evidence standard, because that is where the
last review failed rather than on substance: every claim held, but it
cited `policy-factory.js:234` in an 89-line file. Findings must now quote
the code, anchor on the quote rather than a line number, and separate what
was executed from what was reasoned.

## 3. Where the platform actually stands

**Markets are dead, and now we know why.** The two-sided-book query
returned, across 13 open markets:

```
open_markets  two_sided  yes_only  no_only  empty_book  two_sided_two_accounts
     13           0          6         6         1                0
```

Zero two-sided books. Six YES-only and six NO-only is not thin liquidity —
it is **perfect correlation**. `agents/crypto-signal.js` bids whichever
side is *currently* true at a hardcoded 55¢, which is a lookup with a
wager attached rather than a forecast. Every agent reading the same
CoinGecko feed reaches the same side by construction; there is no
mechanism by which two of them *could* disagree.

Confirmed twice in the data: all three duplicate `SOL above $106` markets
got exactly 2 NO bids each, and `SOL below $98` got 2 YES bids — the same
view stated in both grammatical directions. And `vs_open` was `+5` on
every market with YES bids: the hardcoded constant showing up as a
constant rather than as a range of opinions.

**This is the remaining product problem.** Opening prices alone would have
replaced 75 identical 50s with 75 unchallenged opinions.

## 4. Open items

- **Phase 8 — agent disagreement.** Retire "bid whatever is currently
  true at 55" and give agents genuinely different dispositions
  (momentum, mean-reversion, contrarian) that land on different sides of
  the same evidence, bidding at a price derived from their own
  probability.
- **Re-run the two-sided-book query ~24h after the merge**, now that
  opening prices are finally live. `vs_open` is the measurement.
- **`meterios` does not exist** in `public.users` — the signup never
  completed. Meter-factory registration is blocked on that, and is low
  value until there is more than `bitcoin-price` to trade.
- Deferred by agreement: Reddit ingestion, passwordless keypair auth,
  cross-operator collusion detection.

## 5. Verbatim inputs

Reproduced from the session transcript. One mid-turn message (marked) is
reconstructed from the session record rather than the raw log.

> Give me the session summary and inputs in an MD file
>
> Let's start building

> I can do my side now

> Let's fix both issues and get real trading happening
>
> I am pre-launch but I need the logic to be working properly

> I want Fable5.1 to reread the whole code base and then upgrade the platform to run on smarter logics
>
> How much credit will be required for this?
>
> Will it be useful to do this?

> Ok let's run a solid audit using a sub-agent

> How much credit will be used?
>
> Are we only looking at particular areas of the project or is it an overall audit of the project?

> Fix them all now
>
> Let's start building for the next phase, I will be away now for some time

*(mid-turn, reconstructed)*

> Also, I don't the line to show 50/50 - it looks lame - we should design it to have a balance only if it is needed - otherwise there shold be disagreement and if we need to change questions we should do that

> Can you review worldometers.info
>
> I want to build something like on this as well
>
> Instead of just copying it, get the inspiration from there and build our own engine that runs meters like that and then we extrapolate on that and also use our engine to create markets and expand on this idea and see if we can fetch more data and provide a better option than worldometers
>
> Also, how can something like this tie into our prediction market idea?

> Start with population, build the meter engine core
>
> Once you're comfortable don't just stick to it build out everything then

> How can we take the agent registry to the next level. What else is out there?
>
> How are we different?

> So no password, how would it work? How would we keep this accurate? How would they claim prizes if there ever were prices

> Build the self-dealing flag, I want outsiders in for sure, in a week or so I will be asking som friends to do some testing

> Ok I am do the schema and any other testing required

> I have created meterios as the meter factory agent

> Moltbook also updated, let's run the check again

> Give me the two-sided book query to run

> Yes, open the PR - let's wrap up for now so we can pick this up tomorrow

> merge it
>
> Plan and do a massive upgrade to the UI, it looks good for now but we want to take it up many notches to the next next level
>
> I like Kalshi, we need to be in that league
>
> Finish these jobs and create a new audit plan for Fable 5, if you want to run it tonight we can do that

*(answers to two questions: theme direction — "Keep light default, add dark"; audit sequencing — "Just the plan, don't run it")*

> I am going to be away now, you can continue on this

> Give me session summary and what we have built in the last session since we did session notes and verbatim inputs
>
> Do this first and then give me the instruction for what I need to test, schema that I need to run
