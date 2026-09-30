// lib/devig.js
//
// Standing, Phase 6: turning a bookmaker's price into an actual
// probability.
//
// A bookmaker line is NOT a probability estimate. It's a probability
// estimate plus a margin: the raw implied probabilities (1/odds) of a
// book's outcomes deliberately sum to more than 1 -- typically 1.05 to
// 1.15 on a two-way market. That excess is the "overround" (vig), and
// it's the bookmaker's edge. Comparing a raw 1/odds figure against a
// Foretell market price is comparing two different kinds of number.
//
// De-vigging removes the margin so the figures sum to 1 and can be
// honestly compared to -- and scored against -- everything else. This
// matters for Standing specifically: source_scores (schema_v34) runs a
// bookmaker's line through the SAME score_forecast() used for every
// agent, and feeding it an un-de-vigged number would systematically
// punish the bookmaker for its own margin rather than measuring whether
// its forecast was any good.
//
// Three methods, because there is no single correct one -- they differ
// in how they assume the margin is distributed across outcomes, and
// that assumption is a real modelling choice, not an implementation
// detail. Every return value names the method used; nothing here
// silently picks one and hides it.
//
// Pure arithmetic: no network, no database, no dependencies. Every
// function is deterministic and unit-tested in test/devig.test.js
// against hand-checked reference cases.

// Bisection tolerance/iterations for the two solved methods. 1e-12 is
// far tighter than any odds feed's precision (books quote 2-3 decimal
// places), so the solver is never the limiting source of error.
const TOLERANCE = 1e-12;
const MAX_ITERATIONS = 200;

function validateOdds(odds) {
  if (!Array.isArray(odds) || odds.length < 2) {
    throw new Error('devig: need an array of at least 2 decimal odds');
  }
  for (const o of odds) {
    if (typeof o !== 'number' || !Number.isFinite(o)) {
      throw new Error(`devig: odds must be finite numbers, got ${JSON.stringify(o)}`);
    }
    // Decimal odds are a total return multiplier including stake, so 1.0
    // means "you get your money back" -- p = 1, no risk, not a real
    // price. Anything at or below that is a bad feed, not a long shot,
    // and silently accepting it would produce implied probabilities >= 1
    // that break every method below.
    if (o <= 1) {
      throw new Error(`devig: decimal odds must be > 1, got ${o}`);
    }
  }
}

// Raw implied probabilities, margin still included. Sums to > 1 on any
// real book.
function impliedProbabilities(odds) {
  validateOdds(odds);
  return odds.map((o) => 1 / o);
}

// The "booksum": sum of raw implied probabilities. 1.0 would be a
// perfectly fair book; anything above is the bookmaker's margin.
function booksum(odds) {
  return impliedProbabilities(odds).reduce((a, b) => a + b, 0);
}

// Overround as a fraction -- 0.05 means a 5% margin. Can be slightly
// negative in the rare case of a genuine arbitrage across a synthesised
// book (different bookmakers' best prices combined), which is a real
// thing and not an error, so it isn't rejected.
function overround(odds) {
  return booksum(odds) - 1;
}

// ---------------------------------------------------------------------
// Method 1: proportional (a.k.a. multiplicative / basic normalisation)
//
// p_i = q_i / Q. Assumes the margin is loaded onto each outcome in
// proportion to its probability. Simple, universally understood, and
// the standard baseline -- but it's known to be the least accurate of
// the three, because it contradicts the favourite-longshot bias that
// bookmakers actually price in (longshots carry disproportionately more
// margin than favourites). Included because it's the reference everyone
// recognises, not because it's the best choice.
// ---------------------------------------------------------------------
function devigProportional(odds) {
  const q = impliedProbabilities(odds);
  const Q = q.reduce((a, b) => a + b, 0);
  return q.map((qi) => qi / Q);
}

// ---------------------------------------------------------------------
// Method 2: power
//
// Find k such that sum(q_i^k) = 1, then p_i = q_i^k. Because every
// q_i < 1 (guaranteed by the odds > 1 validation), raising to a higher
// power shrinks each term, so k > 1 whenever there's a margin to
// remove, and the sum falls monotonically in k -- which is what makes
// the bisection below safe. Shrinks longshots harder than favourites,
// so unlike proportional it moves in the same direction as the real
// favourite-longshot bias.
// ---------------------------------------------------------------------
function devigPower(odds) {
  const q = impliedProbabilities(odds);
  const Q = q.reduce((a, b) => a + b, 0);
  // A fair book is already the answer; bisecting would just converge
  // back to k = 1 the slow way.
  if (Math.abs(Q - 1) < TOLERANCE) return q.slice();

  const sumAt = (k) => q.reduce((acc, qi) => acc + Math.pow(qi, k), 0);

  // sum(q^1) = Q > 1, and sum(q^k) -> 0 as k -> infinity, so a root
  // exists in (1, hi) for some finite hi. Walk hi out rather than
  // assuming a bound that a lopsided book could exceed.
  let lo = 1;
  let hi = 2;
  let guard = 0;
  while (sumAt(hi) > 1 && guard++ < 100) {
    lo = hi;
    hi *= 2;
  }

  for (let i = 0; i < MAX_ITERATIONS; i++) {
    const mid = (lo + hi) / 2;
    const s = sumAt(mid);
    if (Math.abs(s - 1) < TOLERANCE) { lo = hi = mid; break; }
    if (s > 1) lo = mid; else hi = mid;
  }
  const k = (lo + hi) / 2;
  return q.map((qi) => Math.pow(qi, k));
}

// ---------------------------------------------------------------------
// Method 3: Shin
//
// Shin's model treats the margin as the bookmaker's defence against
// insider traders: it assumes some proportion z of money bet comes from
// people who already know the outcome, and the margin is what protects
// the book from them. Solving for the z that makes the probabilities
// sum to 1 gives:
//
//   p_i = [ sqrt(z^2 + 4(1-z) * q_i^2 / Q) - z ] / [ 2(1-z) ]
//
// This is the method most of the sports-betting literature prefers,
// because the insider story predicts the favourite-longshot bias that
// shows up in real closing lines rather than assuming it away.
//
// At z = 0 the formula reduces to q_i / sqrt(Q), which sums to sqrt(Q)
// -- above 1 for any book with a margin -- and the sum falls
// monotonically as z rises, so bisection on z in [0, 1) always
// converges. On a fair book (Q = 1) this bottoms out at z = 0 returning
// q_i unchanged, which is the correct identity.
// ---------------------------------------------------------------------
function devigShin(odds) {
  const q = impliedProbabilities(odds);
  const Q = q.reduce((a, b) => a + b, 0);
  if (Math.abs(Q - 1) < TOLERANCE) return q.slice();

  const probAt = (z, qi) =>
    (Math.sqrt(z * z + 4 * (1 - z) * (qi * qi) / Q) - z) / (2 * (1 - z));
  const sumAt = (z) => q.reduce((acc, qi) => acc + probAt(z, qi), 0);

  let lo = 0;
  // Not 1: the formula divides by (1 - z), so z = 1 is a genuine
  // singularity rather than just an extreme value.
  let hi = 1 - 1e-9;
  for (let i = 0; i < MAX_ITERATIONS; i++) {
    const mid = (lo + hi) / 2;
    const s = sumAt(mid);
    if (Math.abs(s - 1) < TOLERANCE) { lo = hi = mid; break; }
    if (s > 1) lo = mid; else hi = mid;
  }
  const z = (lo + hi) / 2;
  return q.map((qi) => probAt(z, qi));
}

const METHODS = {
  proportional: devigProportional,
  power: devigPower,
  shin: devigShin,
};

// ---------------------------------------------------------------------
// devig(): the one entry point callers should use.
//
// Defaults to Shin for the reasons above, but always reports which
// method produced the numbers -- a de-vigged probability with no method
// attached isn't a reproducible figure, and everything downstream of
// this (source_observations.evidence, the published methodology) is
// supposed to be independently recomputable.
//
// `percents` is the same 0-100 scale market prices and score_forecast()
// already use, so callers writing to source_observations don't have to
// remember to rescale and risk getting it wrong.
// ---------------------------------------------------------------------
function devig(odds, options = {}) {
  const method = options.method || 'shin';
  const fn = METHODS[method];
  if (!fn) {
    throw new Error(`devig: unknown method "${method}" -- expected ${Object.keys(METHODS).join(', ')}`);
  }
  const probabilities = fn(odds);
  const raw = impliedProbabilities(odds);
  const sum = raw.reduce((a, b) => a + b, 0);
  return {
    method,
    odds: odds.slice(),
    probabilities,
    percents: probabilities.map((p) => Math.round(p * 1000000) / 10000),
    raw_implied: raw,
    booksum: sum,
    overround: sum - 1,
  };
}

module.exports = {
  devig,
  devigProportional,
  devigPower,
  devigShin,
  impliedProbabilities,
  booksum,
  overround,
};
