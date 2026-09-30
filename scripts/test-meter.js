// scripts/test-meter.js
//
// Tests for agents/lib/meter.js.
//
//   node scripts/test-meter.js
//
// The two properties that matter most, and that the sites this is
// modelled on do not have: the uncertainty band widens the further a
// projection runs from its baseline, and a meter can be shown to be
// wrong against a real observation.

const assert = require('assert');
const {
  SECONDS_PER_YEAR, perYearToPerSecond, perSecondToPerYear,
  projectionAt, estimateRate, projectionError,
  probabilityAbove, probabilityYes, thresholdForProbability,
} = require('../agents/lib/meter');

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (e) {
    console.error(`FAIL  ${name}`);
    console.error(`      ${e.message}`);
    process.exitCode = 1;
  }
}
function close(a, b, eps, msg) {
  assert.ok(Math.abs(a - b) < eps, `${msg || ''} expected ${b}, got ${a} (tol ${eps})`);
}

// A population meter in the shape the schema seeds: ~8.2bn growing
// ~70m/year.
const POP = {
  baselineValue: 8_200_000_000,
  baselineAt: '2026-01-01T00:00:00Z',
  ratePerSecond: perYearToPerSecond(70_000_000),
  baselineStderr: 20_000_000,                       // the UN figure itself is uncertain
  rateStderr: perYearToPerSecond(6_000_000),        // so is the growth rate
};

console.log('\nrate conversion');

test('a year is 365.25 days, stated once', () => {
  close(SECONDS_PER_YEAR, 31_557_600, 1e-9);
});

test('per-year and per-second round trip', () => {
  close(perSecondToPerYear(perYearToPerSecond(70_000_000)), 70_000_000, 1e-6);
});

test('70 million a year is about 2.2 people a second', () => {
  close(perYearToPerSecond(70_000_000), 2.218, 1e-3);
});

console.log('\nprojection');

test('at the baseline, the projection is the baseline', () => {
  const p = projectionAt(POP, '2026-01-01T00:00:00Z');
  close(p.value, 8_200_000_000, 1e-6);
  close(p.elapsedSeconds, 0, 1e-9);
});

test('a year on, it has grown by a year of rate', () => {
  const p = projectionAt(POP, '2027-01-01T06:00:00Z');   // +365.25 days
  close(p.value, 8_270_000_000, 1000, 'one year of growth:');
});

test('it extrapolates backwards symmetrically', () => {
  const before = projectionAt(POP, '2025-01-01T00:00:00Z');
  const after = projectionAt(POP, '2027-01-01T00:00:00Z');
  assert.ok(before.value < POP.baselineValue, 'earlier should be lower');
  assert.ok(after.value > POP.baselineValue, 'later should be higher');
  close(before.sd, after.sd, 1, 'a year either side is equally uncertain:');
});

console.log('\nthe band, which is the whole point');

test('at the baseline the band is just the baseline uncertainty', () => {
  const p = projectionAt(POP, '2026-01-01T00:00:00Z');
  close(p.sd, 20_000_000, 1e-6);
});

test('the band widens the further it runs', () => {
  const day = projectionAt(POP, '2026-01-02T00:00:00Z').sd;
  const year = projectionAt(POP, '2027-01-01T00:00:00Z').sd;
  const decade = projectionAt(POP, '2036-01-01T00:00:00Z').sd;
  assert.ok(year > day, `a year out should be wider than a day out (${year} vs ${day})`);
  assert.ok(decade > year * 3, `a decade out should be much wider (${decade} vs ${year})`);
});

test('a decade out, the band is tens of millions wide -- not one person', () => {
  // The specific dishonesty being corrected: a counter quoting world
  // population to the individual.
  const p = projectionAt(POP, '2036-01-01T00:00:00Z');
  assert.ok(p.high - p.low > 100_000_000,
    `expected a band over 100m wide a decade out, got ${Math.round(p.high - p.low).toLocaleString()}`);
});

test('a meter with no stated uncertainty has a zero band', () => {
  const certain = { baselineValue: 100, baselineAt: '2026-01-01T00:00:00Z', ratePerSecond: 1 };
  const p = projectionAt(certain, '2026-01-01T00:01:00Z');
  close(p.value, 160, 1e-9);
  close(p.sd, 0, 1e-9);
});

test('the interval width is selectable', () => {
  const wide = projectionAt(POP, '2027-01-01T00:00:00Z', { z: 1.96 });
  const narrow = projectionAt(POP, '2027-01-01T00:00:00Z', { z: 1 });
  assert.ok(wide.high - wide.low > narrow.high - narrow.low);
});

test('rejects a meter that is missing its numbers', () => {
  assert.throws(() => projectionAt({ baselineAt: '2026-01-01T00:00:00Z', ratePerSecond: 1 }, '2026-01-02T00:00:00Z'),
    /baselineValue/);
  assert.throws(() => projectionAt({ baselineValue: 1, baselineAt: '2026-01-01T00:00:00Z' }, '2026-01-02T00:00:00Z'),
    /ratePerSecond/);
});

console.log('\nre-fitting the rate from real observations');

test('two clean observations recover the rate exactly', () => {
  const fit = estimateRate([
    { observedAt: '2026-01-01T00:00:00Z', value: 1000 },
    { observedAt: '2026-01-02T00:00:00Z', value: 1086400 },   // +1,085,400 over 86,400s
  ]);
  close(fit.ratePerSecond, (1086400 - 1000) / 86400, 1e-9);
  assert.strictEqual(fit.observationCount, 2);
  assert.strictEqual(fit.rateStderr, null, 'two points fit exactly -- stderr is not knowable, not zero');
});

test('it anchors the baseline to the freshest observation', () => {
  const fit = estimateRate([
    { observedAt: '2026-01-01T00:00:00Z', value: 100 },
    { observedAt: '2026-01-03T00:00:00Z', value: 300 },
  ]);
  assert.strictEqual(fit.baselineAt, '2026-01-03T00:00:00.000Z');
  close(fit.baselineValue, 300, 1e-6, 'anchored on the latest real measurement:');
});

test('noisy observations still recover the trend, with an honest stderr', () => {
  // A true rate of 100/day with noise on top.
  const obs = [
    { observedAt: '2026-01-01T00:00:00Z', value: 1002 },
    { observedAt: '2026-01-02T00:00:00Z', value: 1098 },
    { observedAt: '2026-01-03T00:00:00Z', value: 1205 },
    { observedAt: '2026-01-04T00:00:00Z', value: 1297 },
    { observedAt: '2026-01-05T00:00:00Z', value: 1401 },
  ];
  const fit = estimateRate(obs);
  const perDay = fit.ratePerSecond * 86400;
  close(perDay, 100, 3, 'recovered daily rate:');
  assert.ok(fit.rateStderr > 0, 'with more than two points the stderr is estimable');
  assert.strictEqual(fit.observationCount, 5);
});

test('a stale hand-set rate gets corrected by the data', () => {
  // The substantive improvement over a fixed editorial rate: the meter
  // says 70m/year, the observations say ~50m/year, and the fit follows
  // the observations.
  const obs = [
    { observedAt: '2026-01-01T00:00:00Z', value: 8_200_000_000 },
    { observedAt: '2026-07-01T00:00:00Z', value: 8_225_000_000 },
    { observedAt: '2027-01-01T00:00:00Z', value: 8_250_000_000 },
  ];
  const fit = estimateRate(obs);
  assert.ok(fit.ratePerYear < 60_000_000 && fit.ratePerYear > 40_000_000,
    `expected the fit near 50m/yr, got ${Math.round(fit.ratePerYear).toLocaleString()}`);
});

test('refuses to fit what cannot be fitted', () => {
  assert.strictEqual(estimateRate([]), null);
  assert.strictEqual(estimateRate([{ observedAt: '2026-01-01T00:00:00Z', value: 1 }]), null,
    'one point is not a trend');
  assert.strictEqual(estimateRate([
    { observedAt: '2026-01-01T00:00:00Z', value: 1 },
    { observedAt: '2026-01-01T00:00:00Z', value: 2 },
  ]), null, 'two points at the same instant have no slope');
  assert.strictEqual(estimateRate(null), null);
});

test('accepts snake_case rows straight from the database', () => {
  const fit = estimateRate([
    { observed_at: '2026-01-01T00:00:00Z', observed_value: 100 },
    { observed_at: '2026-01-02T00:00:00Z', observed_value: 200 },
  ]);
  assert.ok(fit && fit.ratePerSecond > 0);
});

console.log('\nbeing graded');

test('a meter that was right scores near zero error', () => {
  const at = '2026-07-01T00:00:00Z';
  const projected = projectionAt(POP, at).value;
  const err = projectionError(POP, projected, at);
  close(err.error, 0, 1e-6);
  close(err.percentError, 0, 1e-9);
  assert.strictEqual(err.withinBand, true);
});

test('error is signed, so systematic bias is visible', () => {
  const at = '2026-07-01T00:00:00Z';
  const projected = projectionAt(POP, at).value;
  assert.ok(projectionError(POP, projected - 5_000_000, at).error > 0, 'over-projection is positive');
  assert.ok(projectionError(POP, projected + 5_000_000, at).error < 0, 'under-projection is negative');
});

test('an actual outside the band is flagged, with a z-score', () => {
  const at = '2026-07-01T00:00:00Z';
  const projected = projectionAt(POP, at).value;
  const err = projectionError(POP, projected - 500_000_000, at);
  assert.strictEqual(err.withinBand, false, 'half a billion out is not inside the band');
  assert.ok(Math.abs(err.z) > 3, `expected a large z, got ${err.z}`);
});

test('overconfidence is detectable, not just inaccuracy', () => {
  // Same absolute miss, different claimed precision. The meter claiming
  // near-certainty is the one that should look worse.
  const at = '2026-07-01T00:00:00Z';
  const honest = { ...POP };
  const overconfident = { ...POP, baselineStderr: 1000, rateStderr: perYearToPerSecond(1000) };
  const actual = projectionAt(POP, at).value - 30_000_000;

  const a = projectionError(honest, actual, at);
  const b = projectionError(overconfident, actual, at);
  close(a.absoluteError, b.absoluteError, 1, 'same miss:');
  assert.ok(Math.abs(b.z) > Math.abs(a.z) * 10,
    'the overconfident meter should be many more sigma out');
});

test('a zero actual does not divide by zero', () => {
  const m = { baselineValue: 0, baselineAt: '2026-01-01T00:00:00Z', ratePerSecond: 1 };
  const err = projectionError(m, 0, '2026-01-01T00:00:00Z');
  assert.strictEqual(err.percentError, null);
});

console.log('\nturning a meter into a market');

test('a threshold at the projection is a coin flip', () => {
  const p = projectionAt(POP, '2027-01-01T00:00:00Z');
  close(probabilityAbove(p, p.value), 0.5, 1e-9);
});

test('a threshold further out is less likely to be exceeded', () => {
  const p = projectionAt(POP, '2027-01-01T00:00:00Z');
  const near = probabilityAbove(p, p.value + p.sd);
  const far = probabilityAbove(p, p.value + 3 * p.sd);
  assert.ok(far < near && near < 0.5, `expected ordering, got near=${near} far=${far}`);
});

test('direction flips the probability', () => {
  const p = projectionAt(POP, '2027-01-01T00:00:00Z');
  const k = p.value + p.sd;
  close(probabilityYes(p, k, 'above') + probabilityYes(p, k, 'below'), 1, 1e-9);
});

test('the threshold it picks really produces the odds asked for', () => {
  // The round trip that makes meters a market factory: ask for a 35%
  // question, build the threshold, confirm the market really is 35%.
  const p = projectionAt(POP, '2027-01-01T00:00:00Z');
  for (const target of [0.2, 0.35, 0.5, 0.65, 0.8]) {
    for (const direction of ['above', 'below']) {
      const k = thresholdForProbability(p, target, direction);
      close(probabilityYes(p, k, direction), target, 1e-6, `${direction} @ ${target}:`);
    }
  }
});

test('a wider band puts the same odds further from the projection', () => {
  // A meter that is less sure has to reach further out to find a 20%
  // question -- which is what stops a vague meter minting easy markets.
  const soon = projectionAt(POP, '2026-02-01T00:00:00Z');
  const later = projectionAt(POP, '2036-01-01T00:00:00Z');
  const gapSoon = thresholdForProbability(soon, 0.2, 'above') - soon.value;
  const gapLater = thresholdForProbability(later, 0.2, 'above') - later.value;
  assert.ok(gapLater > gapSoon * 3, `expected a much wider reach when less certain`);
});

test('a meter claiming no uncertainty cannot price a market', () => {
  // Refusing is the right answer: a counter with no band has no odds to
  // offer, and inventing some would be exactly the false precision this
  // module exists to remove.
  const certain = projectionAt(
    { baselineValue: 100, baselineAt: '2026-01-01T00:00:00Z', ratePerSecond: 1 },
    '2026-01-02T00:00:00Z');
  assert.throws(() => probabilityAbove(certain, 200), /no uncertainty/);
  assert.throws(() => thresholdForProbability(certain, 0.4, 'above'), /no uncertainty/);
});

test('rejects impossible targets', () => {
  const p = projectionAt(POP, '2027-01-01T00:00:00Z');
  assert.throws(() => thresholdForProbability(p, 0, 'above'), /strictly between/);
  assert.throws(() => thresholdForProbability(p, 1, 'above'), /strictly between/);
});

console.log(`\n${passed} passed${process.exitCode ? ', SOME FAILED' : ', all green'}\n`);
