// agents/lib/weather.js
//
// The maths for weather markets. Pure functions, no network -- the
// Open-Meteo client is agents/lib/openmeteo.js, and this file is what
// scripts/test-weather.js can actually prove.
//
// ---------------------------------------------------------------------
// Why weather, and why the uncertainty here is REAL rather than assumed
//
// Every other factory in this repo asks a price to cross a level in 24h,
// and every agent reading the same spot price reaches the same answer --
// which is much of why the book stayed one-sided (see Phase 7). A
// forecast is different in the way that matters: the major weather
// models genuinely disagree with each other, every day, and that
// disagreement is published.
//
// So the spread here is not a modelling assumption bolted onto a point
// estimate. Open-Meteo will return the same variable from several
// independent forecast systems (ECMWF, GFS, ICON, ...) in one request.
// The mean across them is the consensus; the standard deviation across
// them is a real, observed measure of how uncertain tomorrow actually
// is. On a settled synoptic pattern the models agree to a few tenths of
// a degree and the market should be near-certain; on a frontal passage
// they diverge by several degrees and it is genuinely in doubt.
//
// That is the property the meters section already argued makes a good
// market: disagreement about a quantity, sourced from something real,
// rather than a spot price everyone can read identically.
//
// ---------------------------------------------------------------------
// Additive normal, not log-normal
//
// probability.js's probabilityAbove() models a PRICE: multiplicative
// moves, strictly positive, log-normal. A temperature is none of those
// things -- it goes below zero, and a 2-degree move means the same in
// absolute terms at 3 degrees as at 30. So this file does its own
// additive-normal arithmetic and borrows only normalCdf/normalQuantile,
// which are distribution mathematics rather than price mathematics.
// Reusing probabilityAbove() here would have quietly applied a price
// model to a temperature.

const { normalCdf, normalQuantile } = require('./probability');

// Model disagreement can collapse to near zero when every system happens
// to land on the same number, and a sigma of 0 claims perfect knowledge
// of tomorrow -- which no forecast has. The floor is the honest
// statement that a day-ahead maximum is not knowable to better than a
// few tenths of a degree even under total model agreement.
//
// The ceiling is a sanity bound: a spread above this usually means one
// model returned something broken rather than that tomorrow is a
// coin-flip between two climates, and a market priced off a bad parse is
// worse than no market.
const SIGMA_FLOOR_C = 0.6;
const SIGMA_CEILING_C = 6;

function mean(xs) {
  return xs.reduce((a, b) => a + b, 0) / xs.length;
}

// Sample standard deviation (n-1). With a handful of models the
// population form understates the spread, and understating uncertainty
// is the one direction a forecast must not err in.
function stdev(xs) {
  if (xs.length < 2) return null;
  const m = mean(xs);
  const ss = xs.reduce((a, b) => a + (b - m) ** 2, 0);
  return Math.sqrt(ss / (xs.length - 1));
}

// Readings in, a usable distribution out. Returns null rather than
// guessing when there is nothing to work with -- one model is a number,
// not a forecast with a spread, and this codebase prefers not acting to
// acting without a reason.
function consensusFrom(readings) {
  const usable = (readings || [])
    .map((r) => (r === null || r === undefined || r === '' ? null : Number(r)))
    .filter((n) => n !== null && Number.isFinite(n));

  if (usable.length < 2) return null;

  const raw = stdev(usable);
  return {
    centre: mean(usable),
    sigma: Math.min(SIGMA_CEILING_C, Math.max(SIGMA_FLOOR_C, raw)),
    rawSigma: raw,
    models: usable.length,
  };
}

// P(the observed value lands above `threshold`), given the consensus.
function probabilityAbove(centre, sigma, threshold) {
  if (!Number.isFinite(sigma) || sigma <= 0) return null;
  return normalCdf((centre - threshold) / sigma);
}

// Normalised onto the same "probability YES resolves" axis every other
// part of this codebase uses, so a below-market is not read with the
// above-market's comparison. See agents/lib/threshold.js and the
// threshold-polarity bug it exists for.
function probabilityYes(centre, sigma, threshold, direction) {
  const above = probabilityAbove(centre, sigma, threshold);
  if (above === null) return null;
  return direction === 'below' ? 1 - above : above;
}

// The inverse, and the reason this file is worth having: not "what are
// the odds of this threshold" but "what threshold makes this market
// genuinely uncertain". Pick the level the consensus puts at 40% and the
// question has no obvious answer.
function thresholdForProbability(centre, sigma, targetProbability, direction) {
  if (!Number.isFinite(sigma) || sigma <= 0) return null;
  const p = Math.min(0.99, Math.max(0.01, targetProbability));
  // For 'above': P(X > K) = p  =>  K = centre - sigma * Phi^-1(p).
  // For 'below': P(X < K) = p  =>  K = centre + sigma * Phi^-1(p).
  const z = normalQuantile(p);
  return direction === 'below' ? centre + sigma * z : centre - sigma * z;
}

// Half a degree is the granularity a forecast is quoted at and the
// granularity an observation is published at. Asking about 18.5C reads
// like a real question; asking about 18.4713C reads like a machine
// talking to itself, and invites a dispute over a rounding rule.
function roundHalfDegree(value) {
  return Math.round(value * 2) / 2;
}

module.exports = {
  consensusFrom, probabilityAbove, probabilityYes, thresholdForProbability,
  roundHalfDegree, mean, stdev, SIGMA_FLOOR_C, SIGMA_CEILING_C,
};
