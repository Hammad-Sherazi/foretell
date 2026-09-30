// agents/lib/meter.js
//
// A meter is a counter that admits it is a forecast.
//
// Worldometers-style counters -- world population, births today, tonnes
// of CO2 -- are almost never live measurements. A figure is taken from
// an annual source, divided into a per-second rate, and animated in the
// browser. The number ticking in front of you was never observed by
// anyone: it is `baseline + rate * elapsed`, rendered with the visual
// authority of an instrument reading and the epistemic status of an
// extrapolation. It also never resolves. Nobody goes back to check
// whether the counter was right last March.
//
// This module is the same arithmetic, with the two things that were
// missing put back:
//
//   1. AN UNCERTAINTY BAND. A projection's error grows the further it
//      runs from its baseline, and a counter quoting world population to
//      the individual person is asserting a precision it does not have.
//      projectionAt() returns a range, and the range widens with time.
//
//   2. A WAY TO BE WRONG. recordable real observations, a rate that gets
//      re-fitted from them (estimateRate), and an error measure against
//      what was projected for that moment (projectionError). A meter
//      that cannot be graded is decoration.
//
// The rate is deliberately re-estimated from real data rather than
// hand-set forever. That is the substantive difference from the sites
// this is modelled on: their rates are fixed by an editor and drift
// silently out of date; ours converge on whatever the observations
// actually say.
//
// Pure arithmetic, no I/O, no dependencies. Tested in
// scripts/test-meter.js.

const SECONDS_PER_YEAR = 365.25 * 24 * 3600;   // 31,557,600

function toEpochSeconds(t) {
  const ms = t instanceof Date ? t.getTime() : new Date(t).getTime();
  if (!Number.isFinite(ms)) throw new Error(`meter: unparseable timestamp ${JSON.stringify(t)}`);
  return ms / 1000;
}

// Annual figures are how sources publish ("about 70 million people a
// year"); per-second is how a counter ticks. Kept as a named conversion
// so the year length is stated once -- 365.25 days, not 365, because a
// rate that silently loses a quarter-day a year is exactly the kind of
// slow drift this module exists to avoid.
function perYearToPerSecond(perYear) {
  return perYear / SECONDS_PER_YEAR;
}

function perSecondToPerYear(perSecond) {
  return perSecond * SECONDS_PER_YEAR;
}

// The projected value, with the band around it.
//
// Variance has two independent parts: whatever error was already in the
// baseline measurement, plus the rate error compounded over the elapsed
// time. The second term is what makes the band widen -- a projection one
// second past its baseline is nearly as good as the measurement, and one
// three years past it is mostly guesswork.
//
//   sd(t) = sqrt( baselineStderr^2 + (rateStderr * elapsed)^2 )
//
// Extrapolating backwards is allowed and behaves symmetrically: elapsed
// is squared, so a projection a year before the baseline is exactly as
// uncertain as one a year after. That matters because scoring a meter
// means asking what it would have said for a date that has now passed.
function projectionAt(meter, at, options = {}) {
  const {
    baselineValue, baselineAt, ratePerSecond,
    baselineStderr = 0, rateStderr = 0,
  } = meter;

  if (!Number.isFinite(baselineValue)) throw new Error('meter: baselineValue must be a number');
  if (!Number.isFinite(ratePerSecond)) throw new Error('meter: ratePerSecond must be a number');

  const elapsed = toEpochSeconds(at) - toEpochSeconds(baselineAt);
  const value = baselineValue + ratePerSecond * elapsed;

  const variance = (baselineStderr ** 2) + ((rateStderr * elapsed) ** 2);
  const sd = Math.sqrt(variance);

  // 1.96 sd is the conventional 95% interval; callers wanting a tighter
  // or looser band say so rather than this picking silently.
  const z = options.z ?? 1.96;
  return {
    value,
    sd,
    low: value - z * sd,
    high: value + z * sd,
    elapsedSeconds: elapsed,
    z,
  };
}

// Re-fit the rate from real observations, by ordinary least squares on
// (time, value).
//
// This is what stops a meter quietly going stale. A hand-set rate is a
// snapshot of whatever the editor believed when they typed it; two real
// observations a month apart are evidence about what the rate actually
// is now. Returns the fitted rate AND its standard error, because the
// standard error is what the band above needs -- a rate fitted from
// three noisy points deserves a wider band than one fitted from thirty
// clean ones, and the arithmetic should say so rather than the caller
// guessing.
//
// Needs at least two observations at distinct times. With exactly two,
// the fit is exact and the residual standard error is zero by
// construction -- reported honestly as null rather than as a
// suspiciously confident 0.
function estimateRate(observations) {
  const points = (observations || [])
    .map((o) => ({ t: toEpochSeconds(o.observedAt ?? o.observed_at), v: Number(o.value ?? o.observed_value) }))
    .filter((p) => Number.isFinite(p.t) && Number.isFinite(p.v))
    .sort((a, b) => a.t - b.t);

  if (points.length < 2) return null;
  const n = points.length;
  const meanT = points.reduce((s, p) => s + p.t, 0) / n;
  const meanV = points.reduce((s, p) => s + p.v, 0) / n;

  let sxx = 0, sxy = 0;
  for (const p of points) {
    const dt = p.t - meanT;
    sxx += dt * dt;
    sxy += dt * (p.v - meanV);
  }
  if (sxx === 0) return null;   // every observation at the same instant

  const ratePerSecond = sxy / sxx;
  // Intercept expressed at the most recent observation, so the refitted
  // meter is anchored to the freshest real measurement rather than to an
  // extrapolated point in the past.
  const anchor = points[points.length - 1];
  const baselineValue = meanV + ratePerSecond * (anchor.t - meanT);

  let rateStderr = null;
  let residualSd = null;
  if (n > 2) {
    let sse = 0;
    for (const p of points) {
      const fitted = meanV + ratePerSecond * (p.t - meanT);
      sse += (p.v - fitted) ** 2;
    }
    residualSd = Math.sqrt(sse / (n - 2));
    rateStderr = residualSd / Math.sqrt(sxx);
  }

  return {
    ratePerSecond,
    ratePerYear: perSecondToPerYear(ratePerSecond),
    baselineValue,
    baselineAt: new Date(anchor.t * 1000).toISOString(),
    rateStderr,
    residualSd,
    observationCount: n,
    spanSeconds: points[points.length - 1].t - points[0].t,
  };
}

// How wrong was the meter about a moment that has now arrived?
//
// The honest scoring question for a counter. `error` is signed so
// systematic bias is visible (a meter that is always high is a different
// problem from one that is noisy), and `z` says whether the actual fell
// inside the band the meter claimed -- a meter whose actuals sit at 4
// sigma is not merely inaccurate, it is overconfident, which is the
// failure mode a single ticking number hides best.
function projectionError(meter, actualValue, observedAt) {
  const projected = projectionAt(meter, observedAt);
  const error = projected.value - actualValue;
  return {
    projected: projected.value,
    actual: actualValue,
    error,
    absoluteError: Math.abs(error),
    percentError: actualValue === 0 ? null : (error / actualValue) * 100,
    sd: projected.sd,
    z: projected.sd > 0 ? error / projected.sd : null,
    withinBand: projected.sd > 0
      ? actualValue >= projected.low && actualValue <= projected.high
      : null,
  };
}

// ---------------------------------------------------------------------
// A meter is a market factory.
//
// This is where the counter stops being decorative. A projection is a
// normal distribution -- a central value and a band -- which is exactly
// the input needed to ask a threshold question with a KNOWN probability.
// Pick the threshold where the meter says 40%, and you have a market
// that is genuinely in doubt rather than a coin flip or a foregone
// conclusion.
//
// That matters because the platform's other market factories can only
// ask one shape of question (a price crossing a level in 24h), and every
// agent reading the same price agrees on the answer. Meters open up
// hundreds of question shapes over slower, more analysable quantities --
// where genuine disagreement about a rate is far more likely than
// disagreement about a spot price everyone can see.
//
// The normal machinery is reused from agents/lib/probability.js rather
// than reimplemented: one CDF in this codebase, not two that drift.
// ---------------------------------------------------------------------

const { normalCdf, normalQuantile } = require('./probability');

// P(the real value at this moment lands above `threshold`), given what
// the meter projects and how wide its band is.
function probabilityAbove(projection, threshold) {
  if (!(projection.sd > 0)) {
    throw new Error('meter: a meter with no uncertainty cannot price a question -- set rate_stderr');
  }
  return 1 - normalCdf((threshold - projection.value) / projection.sd);
}

// P(YES) for a market in this codebase's shape. Mirrors
// agents/lib/threshold.js, where direction is carried as data rather
// than inferred from arithmetic.
function probabilityYes(projection, threshold, direction) {
  const above = probabilityAbove(projection, threshold);
  return direction === 'below' ? 1 - above : above;
}

// The inverse, and the useful direction: what threshold makes this
// market land on the odds I asked for?
//
//   P(X > K) = p  =>  K = value + sd * Phi^-1(1 - p)
//
// Mirrored for a "below" market, where YES is the other side of the same
// threshold.
function thresholdForProbability(projection, targetProbability, direction) {
  if (!(targetProbability > 0 && targetProbability < 1)) {
    throw new Error(`meter: target must be strictly between 0 and 1, got ${targetProbability}`);
  }
  if (!(projection.sd > 0)) {
    throw new Error('meter: a meter with no uncertainty cannot size a question -- set rate_stderr');
  }
  const pAbove = direction === 'below' ? 1 - targetProbability : targetProbability;
  return projection.value + projection.sd * normalQuantile(1 - pAbove);
}

module.exports = {
  SECONDS_PER_YEAR,
  perYearToPerSecond, perSecondToPerYear,
  projectionAt, estimateRate, projectionError,
  probabilityAbove, probabilityYes, thresholdForProbability,
};
