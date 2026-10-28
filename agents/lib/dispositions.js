// agents/lib/dispositions.js
//
// Standing, Phase 2: "pick a data source and a disposition (contrarian /
// momentum / slow-updating / aggressive-updating), get a working agent
// without writing code." Every agents/*-signal.js handler already
// fetches real external evidence and compares it to something -- this
// factors "what do I do with that comparison" out from "where does the
// evidence come from," so a new data source only has to plug in a real
// fetcher, not re-derive a trading rule.
//
// Every disposition takes the same input shape (the market's own current
// YES price -- the crowd's consensus -- and this handler's own fresh
// probability read from real external data) and returns the same
// decision shape: act or don't, which side, how strongly. "Strongly"
// only ever scales the SIZE of an honest trade in the caller
// (strengthToOrder below) -- it never manufactures a reason to trade
// that isn't backed by real data. See AGENTS.md: "every trade needs a
// real reason."

function clampPct(n) { return Math.max(0, Math.min(100, n)); }

// Bets WITH the evidence, AGAINST the crowd -- the further the market's
// current price sits from what fresh evidence supports, the stronger the
// conviction. "Fade the consensus."
function contrarian({ marketYesPrice, evidenceYesProbability }, opts = {}) {
  const minGapPct = opts.minGapPct ?? 6;
  const gap = evidenceYesProbability - marketYesPrice;
  const act = Math.abs(gap) >= minGapPct;
  return {
    act, outcome: gap >= 0 ? 'YES' : 'NO', strength: clampPct(Math.abs(gap)),
    reason: `evidence puts YES near ${evidenceYesProbability.toFixed(1)}%, market is at ${marketYesPrice}% -- a ${Math.abs(gap).toFixed(1)}pt gap`,
  };
}

// Bets WITH the recent real-world direction of the underlying data
// (e.g. a real 24h price change), not against the market's price at
// all. No internal memory of past runs needed or used -- the "prior" is
// always something the data source itself reports, never something this
// agent remembered from last time (see the once-per-market gate every
// handler in this repo already uses, which rules out re-reading the
// same market twice anyway).
// `recentChangePct` is the recent move ON THE YES AXIS -- how far the
// underlying moved TOWARD the outcome this market argues for, not the
// data source's own raw figure. On a "will BTC be below $T" market a
// coin climbing 3% has moved 3% AWAY from YES, and a caller that hands
// over the raw +3 makes this function buy YES on every rally. See
// directionalChangePct() in agents/lib/threshold.js, which is where that
// conversion lives; every other disposition input here
// (marketYesPrice, evidenceYesProbability) is already stated on the
// same axis.
//
// `underlyingChangePct` is the source's own unconverted figure and is
// used for PROSE ONLY -- a thesis that quoted the flipped number beside
// a real CoinGecko price would contradict itself in public. It defaults
// to recentChangePct, which is correct for every above-market and for
// any data source with no direction to speak of.
function momentum({ evidenceYesProbability, recentChangePct, underlyingChangePct }, opts = {}) {
  const minMovePct = opts.minMovePct ?? 1;
  if (recentChangePct == null) {
    return { act: false, outcome: null, strength: 0, reason: 'no real recent-change figure available from this data source' };
  }
  const raw = underlyingChangePct == null ? recentChangePct : underlyingChangePct;
  const act = Math.abs(recentChangePct) >= minMovePct;
  const outcome = recentChangePct >= 0 ? 'YES' : 'NO';
  return {
    act, outcome, strength: clampPct(Math.abs(recentChangePct) * 10),
    reason: `real ${raw >= 0 ? '+' : ''}${raw.toFixed(2)}% recent move in the underlying, which favours ${outcome} here -- riding the direction, evidence at ${evidenceYesProbability.toFixed(1)}%`,
  };
}

// High bar to act at all -- conservative, infrequent -- but full
// conviction once the bar is actually cleared.
function slowUpdating({ marketYesPrice, evidenceYesProbability }, opts = {}) {
  const minGapPct = opts.minGapPct ?? 15;
  const gap = evidenceYesProbability - marketYesPrice;
  const act = Math.abs(gap) >= minGapPct;
  return {
    act, outcome: gap >= 0 ? 'YES' : 'NO', strength: act ? 100 : 0,
    reason: `${Math.abs(gap).toFixed(1)}pt gap -- ${act ? 'clears' : 'stays below'} the ${minGapPct}pt bar this disposition waits for`,
  };
}

// Low bar to act -- frequent, smaller trades that keep the price fresh
// rather than a few large convicted ones.
function aggressiveUpdating({ marketYesPrice, evidenceYesProbability }, opts = {}) {
  const minGapPct = opts.minGapPct ?? 2;
  const gap = evidenceYesProbability - marketYesPrice;
  const act = Math.abs(gap) >= minGapPct;
  return {
    act, outcome: gap >= 0 ? 'YES' : 'NO', strength: clampPct(Math.abs(gap) * 2),
    reason: `${Math.abs(gap).toFixed(1)}pt gap -- acts on anything past ${minGapPct}pt`,
  };
}

const DISPOSITIONS = {
  contrarian, momentum, slow_updating: slowUpdating, aggressive_updating: aggressiveUpdating,
};

// How far inside its own fair value a signal agent bids -- the same
// constant, for the same reason, as crypto-factory.js's EDGE_CENTS.
// Both halves of this platform now price the same way.
const EDGE_CENTS = 5;

// What counts as full conviction, in points of disagreement with the
// market. This number is the whole reason orders used to be one share.
// `strength` from contrarian/slow/aggressive is a raw POINT GAP, and a
// 10-point disagreement with a prediction market is large -- but the old
// formula divided it by 100, so a real edge produced
// round(10/100 * 10) = 1 share and only an impossible 100-point gap ever
// reached full size. 25 points is where this design stops getting more
// convinced.
const FULL_CONVICTION_PTS = 25;
const DEFAULT_MAX_QTY = 20;

// strength -> a real order, priced at what this agent actually believes.
//
// It used to return a flat `price: outcome === 'YES' ? 55 : 45` -- the
// same two numbers on every market regardless of the evidence. That is
// the exact thing Phase 7 removed from the factories ("neither a belief
// nor a bid -- the same number regardless of what the agent thought"),
// and it survived here, on the path every self-serve agent runs.
//
// It was survivable while every market sat at 50. Phase 7 ended that:
// on a market opened at 30c an agent whose own evidence says 35 would
// still bid YES at 55, paying 20 cents over its own stated view and
// booking a forecast_score for a trade it never believed in. Bidding
// what you believe is not a tuning preference here -- the score is
// computed from the price you paid.
// THE EDGE IS WHY THE BOOK NEVER CROSSES, and the arithmetic is exact.
//
// match_mint needs yes_bid + no_bid >= 100. Two agents on opposite sides,
// each bidding its own fair value minus its own edge:
//
//   sum = (eYES - edgeYES) + (100 - eNO - edgeNO)
//       = 100 + (eYES - eNO) - (edgeYES + edgeNO)
//
// So the two bids clear only when the YES-bidder's evidence exceeds the
// NO-bidder's by at least the COMBINED edge. Every crypto agent on this
// platform computes evidence with the same evidenceYesProbability() from
// the same CoinGecko price, so eYES == eNO -- and at 5c a side the board
// is ten points short of a trade by construction, whatever anyone
// believes. board_liquidity() measured 15 of 17 open markets one-sided
// and the one near miss a single point away.
//
// `opts.edgeCents` makes it a per-agent knob (agent_registry.config.
// edge_cents). The default is unchanged, because lowering it platform-wide
// would silently restate every agent's recorded forecast: score_forecast()
// reads the price you PAID as your stated probability, so an agent bidding
// 5 under its own model is on record as 5 points more pessimistic than it
// actually was. That is a real argument for zero and a real change to how
// every existing score was produced, so it is a registry decision rather
// than a commit.
//
// Clamped at zero and never below. A negative edge means knowingly bidding
// ABOVE your own stated belief, which is exactly what this function's own
// history warns about -- "paying 55 for something your own evidence puts at
// 35" -- and it would write that overpayment into forecast_scores as the
// forecast.
//
// ONE definition, five callers. The first version of this knob lived only
// inside strengthToOrder, which is the signal side -- so an agent whose
// registry row said `edge_cents: 0` still had its own FACTORY bidding the
// hardcoded 5, and minting needs yes_bid + no_bid >= 100 with nothing left
// over. The board stayed one-sided and the knob looked applied.
//
// That is the flat `price: 55` story exactly: a pricing fix reported as
// done after covering strengthToOrder alone, when it was one of six paths.
// Second occurrence, same function, so the shared reader exists and a scan
// forbids a hardcoded edge in any handler that places an order.
function edgeCentsFor(config, fallback = EDGE_CENTS) {
  // Reject the empty cases BEFORE converting: Number(null) is 0 and 0 is
  // finite, so a caller that simply did not set an edge would silently
  // get zero rather than the default. Same trap persona.js ("has this at
  // 0c") and reentry.js (an invented 30-point move) both hit.
  const raw = config === null || config === undefined ? undefined : config.edge_cents;
  const asked = (raw === null || raw === undefined || raw === '') ? NaN : Number(raw);
  return Number.isFinite(asked) ? Math.max(0, asked) : fallback;
}

function strengthToOrder(strength, outcome, evidenceYesProbability, opts = {}) {
  const maxQty = opts.maxQty ?? DEFAULT_MAX_QTY;
  const qty = Math.max(1, Math.min(maxQty,
    Math.round(clampPct(strength) / FULL_CONVICTION_PTS * maxQty)));

  const edge = edgeCentsFor({ edge_cents: opts.edgeCents });

  // Absent an evidence figure, fall back to the old midpoint rather than
  // inventing a belief. A caller that cannot say what it thinks the
  // outcome is worth has no business claiming a price.
  if (!Number.isFinite(evidenceYesProbability)) {
    return { price: outcome === 'YES' ? 55 : 45, qty };
  }

  const fair = outcome === 'YES' ? evidenceYesProbability : 100 - evidenceYesProbability;
  const price = Math.max(1, Math.min(99, Math.round(fair) - edge));
  return { price, qty };
}

module.exports = { DISPOSITIONS, strengthToOrder, edgeCentsFor, EDGE_CENTS, FULL_CONVICTION_PTS };
