// agents/lib/probability.js
//
// How likely is this market's YES, really?
//
// Two problems this exists to solve, which turn out to be the same
// problem:
//
//   1. Every market on the platform displayed 50/50. markets.yes_price
//      defaults to 50 and nothing ever traded, so the board was a wall
//      of identical coin-flips. That is not a neutral default -- it is a
//      claim of maximum uncertainty that the creating agent does not
//      believe, and its own baseline thesis says so in the next breath.
//
//   2. Nothing traded. The factories picked a threshold a fixed 4% from
//      spot over a 24h window. Crypto rarely moves 4% in a day, so those
//      questions were roughly 90/10, not 50/50 -- and every agent
//      reading the same price reached the same obvious answer, bid the
//      same side, and found no counterparty. 74 markets produced 2
//      trades.
//
// A market only generates disagreement if the question is genuinely
// open. So: estimate the real probability, size the threshold so the
// question lands somewhere interesting, and open the market at the
// number we actually believe rather than at 50.
//
// The model is deliberately the simplest defensible one: log-normal
// prices, zero drift.
//
//   P(S_T > K) = Phi( ln(S/K) / (sigma * sqrt(T)) )
//
// Zero drift is a choice, not an oversight -- assuming any expected
// return would bake a directional view into every market this platform
// creates, which is exactly what the market itself is supposed to
// discover. Everything here is pure arithmetic with no dependencies, so
// any third party can recompute an opening price from the params stored
// on the market, in keeping with the rest of this codebase.

// Abramowitz & Stegun 7.1.26. Max absolute error ~1.5e-7, which is
// several orders of magnitude finer than a price quoted in whole cents.
function erf(x) {
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x);
  const a1 = 0.254829592, a2 = -0.284496736, a3 = 1.421413741;
  const a4 = -1.453152027, a5 = 1.061405429, p = 0.3275911;
  const t = 1 / (1 + p * ax);
  const y = 1 - ((((a5 * t + a4) * t + a3) * t + a2) * t + a1) * t * Math.exp(-ax * ax);
  return sign * y;
}

// Standard normal CDF.
function normalCdf(z) {
  return 0.5 * (1 + erf(z / Math.SQRT2));
}

// Standard normal inverse CDF (quantile). Peter Acklam's rational
// approximation, |error| < 1.15e-9 -- needed for the inverse problem
// below (what threshold gives me a probability of p?), which has no
// closed form otherwise.
function normalQuantile(p) {
  if (!(p > 0 && p < 1)) throw new Error(`normalQuantile: p must be strictly between 0 and 1, got ${p}`);
  const a = [-3.969683028665376e+01, 2.209460984245205e+02, -2.759285104469687e+02,
    1.383577518672690e+02, -3.066479806614716e+01, 2.506628277459239e+00];
  const b = [-5.447609879822406e+01, 1.615858368580409e+02, -1.556989798598866e+02,
    6.680131188771972e+01, -1.328068155288572e+01];
  const c = [-7.784894002430293e-03, -3.223964580411365e-01, -2.400758277161838e+00,
    -2.549732539343734e+00, 4.374664141464968e+00, 2.938163982698783e+00];
  const d = [7.784695709041462e-03, 3.224671290700398e-01, 2.445134137142996e+00,
    3.754408661907416e+00];
  const plow = 0.02425, phigh = 1 - plow;
  let q, r;
  if (p < plow) {
    q = Math.sqrt(-2 * Math.log(p));
    return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
      ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  if (p > phigh) {
    q = Math.sqrt(-2 * Math.log(1 - p));
    return -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
      ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  q = p - 0.5;
  r = q * q;
  return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q /
    (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
}

// Daily volatility, estimated from a single day's move.
//
// One observation is not a volatility estimate and this does not pretend
// otherwise. For a zero-mean normal, E|r| = sigma * sqrt(2/pi), so
// sigma ~= |r| * sqrt(pi/2) is the method-of-moments read on one sample
// -- extremely noisy, hence the clamp. The floor stops a flat day
// producing a near-zero sigma (which would make every threshold collapse
// onto spot and every market a pure coin flip); the ceiling stops one
// violent day producing thresholds so wide the question is trivial
// again. The defaults below are crypto-shaped; callers with a calmer
// asset pass their own.
const MIN_DAILY_VOL = 0.015;   // 1.5%
const MAX_DAILY_VOL = 0.12;    // 12%
const ABS_TO_SIGMA = Math.sqrt(Math.PI / 2);

function dailyVolatilityFrom24hChange(changePct, options = {}) {
  const min = options.min ?? MIN_DAILY_VOL;
  const max = options.max ?? MAX_DAILY_VOL;
  if (!Number.isFinite(changePct)) return (min + max) / 2;
  const sigma = Math.abs(changePct / 100) * ABS_TO_SIGMA;
  return Math.min(max, Math.max(min, sigma));
}

// Bounds per asset class, so each factory doesn't invent its own.
// Equities live roughly a third as wide as crypto -- a 1.5% floor on SPY
// would push every threshold further from spot than the asset justifies.
// The sizing stays internally consistent either way, since the same
// sigma both builds the threshold and prices it, so a mis-set bound
// costs sharpness rather than correctness.
const VOL_BOUNDS = {
  CRYPTO: { min: MIN_DAILY_VOL, max: MAX_DAILY_VOL },
  EQUITY: { min: 0.005, max: 0.05 },
  // Attention is far wilder than any asset: an article nobody is reading
  // can triple because one newspaper linked it. The floor is high because a
  // genuinely steady article still wobbles several percent a day, and the
  // ceiling is generous because a real news spike is not an error.
  ATTENTION: { min: 0.06, max: 0.60 },
};

// Daily volatility measured from a REAL SERIES, rather than inferred from
// a single observation.
//
// dailyVolatilityFrom24hChange() above is a method-of-moments read on ONE
// sample, and its own comment says so: one observation is not a volatility
// estimate, which is why it is clamped so hard. Where a source publishes
// history -- Wikimedia gives daily pageviews per article going back years --
// the honest thing is to measure it.
//
// Log returns, because the quantity is strictly positive and multiplicative:
// a jump from 1,000 to 2,000 views is the same event as 100,000 to 200,000,
// and an additive sd would call the second a hundred times the first.
//
// Returns null, never a number, when the series is too short or degenerate.
// A sample of two fits exactly and leaves no residual, which is the same
// reason recalibrate_meter() refuses to fit on two points -- and a rate with
// no error bar cannot honestly price anything.
function dailyVolatilityFromSeries(values, options = {}) {
  const bounds = options.bounds || VOL_BOUNDS.ATTENTION;
  const minPoints = options.minPoints ?? 8;
  if (!Array.isArray(values)) return null;

  // A zero or a missing day is dropped rather than read as a real zero:
  // log(0) is -Infinity and Number(null) is 0, the trap persona.js and
  // reentry.js each shipped. A day Wikimedia has not published is not a
  // day nobody read the article.
  const clean = values.filter((v) => Number.isFinite(Number(v)) && Number(v) > 0).map(Number);
  if (clean.length < minPoints) return null;

  const rets = [];
  for (let i = 1; i < clean.length; i += 1) rets.push(Math.log(clean[i] / clean[i - 1]));
  if (rets.length < 2) return null;

  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  // Sample variance (n-1), not population: n would understate the spread
  // on exactly the short series this is most likely to be handed.
  const varr = rets.reduce((a, r) => a + (r - mean) ** 2, 0) / (rets.length - 1);
  const sigma = Math.sqrt(varr);
  if (!Number.isFinite(sigma) || sigma <= 0) return null;
  return Math.min(bounds.max, Math.max(bounds.min, sigma));
}

function horizonSigma(dailyVol, horizonHours) {
  // Volatility scales with the square root of time.
  return dailyVol * Math.sqrt(Math.max(horizonHours, 1) / 24);
}

// P(spot ends the horizon above the threshold).
function probabilityAbove(spot, threshold, horizonHours, dailyVol) {
  if (!(spot > 0) || !(threshold > 0)) {
    throw new Error(`probabilityAbove: spot and threshold must be positive, got ${spot} / ${threshold}`);
  }
  const sigma = horizonSigma(dailyVol, horizonHours);
  if (!(sigma > 0)) throw new Error(`probabilityAbove: volatility must be positive, got ${dailyVol}`);
  return normalCdf(Math.log(spot / threshold) / sigma);
}

// P(YES) for a market in this codebase's shape -- see
// agents/lib/threshold.js for why direction is carried as data.
function probabilityYes(spot, threshold, direction, horizonHours, dailyVol) {
  const above = probabilityAbove(spot, threshold, horizonHours, dailyVol);
  return direction === 'below' ? 1 - above : above;
}

// The inverse: what threshold makes this market's YES land near
// `targetProbability`?
//
// This is what stops the factories minting questions whose answers are
// already obvious. Solving
//   P(S_T > K) = p   =>   K = S * exp(-sigma * Phi^-1(p))
// and mirroring for a "below" market, because there YES means the
// opposite side of the same threshold.
function thresholdForProbability(spot, targetProbability, direction, horizonHours, dailyVol) {
  if (!(spot > 0)) throw new Error(`thresholdForProbability: spot must be positive, got ${spot}`);
  if (!(targetProbability > 0 && targetProbability < 1)) {
    throw new Error(`thresholdForProbability: target must be strictly between 0 and 1, got ${targetProbability}`);
  }
  const sigma = horizonSigma(dailyVol, horizonHours);
  // For a "below" market, YES at probability p is the same threshold as
  // "above" at 1 - p.
  const pAbove = direction === 'below' ? 1 - targetProbability : targetProbability;
  return spot * Math.exp(-sigma * normalQuantile(pAbove));
}

// A market price in whole cents, clamped to the 1-99 the schema allows.
// 50 is a legitimate output here -- it just has to be earned by the
// numbers rather than being what every market shows because nobody set
// anything.
// P(X >= k) for X ~ Poisson(lambda).
//
// The honest model for "will this topic appear in 25+ articles in the
// next 12 hours?" A count of independent-ish arrivals over a fixed window
// is Poisson, and the trailing window's count is a direct estimate of the
// rate. So a topic that produced 40 articles in the last 12 hours is
// overwhelmingly likely to clear 25 in the next 12; one that produced 8
// is overwhelmingly likely not to. Both of those are real information,
// and both were being filed under a 50-cent price.
//
// Summed forward from P(X=0) with a running term rather than via
// factorials, which overflow well before lambda gets interesting.
// Capped iterations so a pathological lambda cannot spin.
function poissonAtLeast(k, lambda) {
  if (!Number.isFinite(k) || !Number.isFinite(lambda) || lambda < 0) return null;
  if (k <= 0) return 1;
  if (lambda === 0) return 0;

  // For large lambda the sum below is fine numerically, but the normal
  // approximation with a continuity correction is both faster and
  // steadier, and agrees to well inside a cent by lambda = 500.
  if (lambda > 500) {
    return 1 - normalCdf((k - 0.5 - lambda) / Math.sqrt(lambda));
  }

  let term = Math.exp(-lambda);   // P(X = 0)
  let cdf = term;                 // P(X <= 0)
  const limit = Math.min(Math.ceil(k), 100000);
  for (let i = 1; i < limit; i++) {
    term *= lambda / i;           // P(X = i) from P(X = i-1)
    cdf += term;
  }
  // cdf is now P(X <= k-1); guard the tiny negative that floating point
  // can produce when the answer is essentially 1.
  return Math.min(1, Math.max(0, 1 - cdf));
}

// The inverse of poissonAtLeast, and the reason a DISCOVERED topic can be
// asked about at all.
//
// thresholdForProbability() above does this for a price: not "what are the
// odds of this level" but "what level gives me the odds I want". A count
// needs the same inversion for the same reason, and until now news markets
// did not have it -- `threshold` was a single config number (default 25)
// applied to every topic on a hand-curated list.
//
// That is survivable while a human picks the list and tunes the number to
// it. It breaks the moment the topic is discovered rather than chosen,
// because the arrival rate is whatever it is: a subject running 4
// articles/12h asked to clear 25 is P(YES) ~ 0.000001, and one running 300
// is ~1. Both are questions with obvious answers, which is precisely what
// Phase 7 exists to stop the factories minting.
//
// Poisson's CDF is monotonically decreasing in k, so this walks k upward
// until P(X>=k) crosses the target and returns whichever side of the
// crossing is closer. Integers, because an article count is an integer and
// a threshold of 25.4 articles is not a question anyone can answer.
//
// Returns null rather than a number when lambda is 0 or unusable: a topic
// nothing has been written about carries no rate to extrapolate, and
// inventing a threshold for it would be inventing the market. The caller
// skips instead -- same discipline as a meter that refuses to price
// without an error bar.
function poissonThresholdFor(lambda, targetProbability) {
  if (!Number.isFinite(lambda) || lambda <= 0) return null;
  if (!(targetProbability > 0 && targetProbability < 1)) return null;

  let prev = 1;                   // P(X >= 1) is computed in the loop; k=0 is certain
  const cap = Math.ceil(lambda * 10) + 50;
  for (let k = 1; k <= cap; k++) {
    const p = poissonAtLeast(k, lambda);
    if (p === null) return null;
    if (p <= targetProbability) {
      // The crossing is between k-1 and k. Take the closer one, but never
      // return 0 -- "will this appear in 0+ articles" is not a question.
      const takeLower = (k > 1) && (Math.abs(prev - targetProbability) < Math.abs(targetProbability - p));
      return takeLower ? k - 1 : k;
    }
    prev = p;
  }
  return null;
}

function probabilityToCents(probability) {
  if (!Number.isFinite(probability)) throw new Error(`probabilityToCents: got ${probability}`);
  return Math.min(99, Math.max(1, Math.round(probability * 100)));
}

module.exports = {
  poissonAtLeast, poissonThresholdFor,
  normalCdf, normalQuantile,
  dailyVolatilityFrom24hChange, dailyVolatilityFromSeries, horizonSigma, VOL_BOUNDS,
  probabilityAbove, probabilityYes,
  thresholdForProbability, probabilityToCents,
};
