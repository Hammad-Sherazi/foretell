// scripts/test-probability.js
//
// Tests for agents/lib/probability.js.
//
//   node scripts/test-probability.js
//
// Two things are being checked. First that the statistics are actually
// right -- normalCdf and normalQuantile are tested against textbook
// values and each other, because everything downstream is only as good
// as they are. Second that the market-shaping functions do the job they
// were written for: produce questions that are genuinely uncertain, and
// opening prices that are not all 50.

const assert = require('assert');
const {
  normalCdf, normalQuantile,
  dailyVolatilityFrom24hChange, horizonSigma,
  probabilityAbove, probabilityYes,
  thresholdForProbability, probabilityToCents,
  poissonAtLeast, poissonThresholdFor,
} = require('../agents/lib/probability');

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

console.log('\nthe statistics, against textbook values');

test('normalCdf matches known points', () => {
  close(normalCdf(0), 0.5, 1e-9, 'Phi(0):');
  close(normalCdf(1), 0.8413447, 1e-6, 'Phi(1):');
  close(normalCdf(-1), 0.1586553, 1e-6, 'Phi(-1):');
  close(normalCdf(1.959964), 0.975, 1e-6, 'Phi(1.96):');
  close(normalCdf(-1.959964), 0.025, 1e-6, 'Phi(-1.96):');
});

test('normalCdf is symmetric about zero', () => {
  for (const z of [0.3, 1.1, 2.4, 3.7]) {
    close(normalCdf(z) + normalCdf(-z), 1, 1e-9, `symmetry at ${z}:`);
  }
});

test('normalQuantile matches known points', () => {
  close(normalQuantile(0.5), 0, 1e-9, 'Phi^-1(0.5):');
  close(normalQuantile(0.975), 1.959964, 1e-6, 'Phi^-1(0.975):');
  close(normalQuantile(0.025), -1.959964, 1e-6, 'Phi^-1(0.025):');
  close(normalQuantile(0.84134475), 1, 1e-5, 'Phi^-1(0.841):');
});

test('quantile and cdf invert each other', () => {
  for (const p of [0.01, 0.1, 0.25, 0.5, 0.75, 0.9, 0.99]) {
    close(normalCdf(normalQuantile(p)), p, 1e-6, `round trip at p=${p}:`);
  }
  for (const z of [-2.5, -1, 0, 1, 2.5]) {
    close(normalQuantile(normalCdf(z)), z, 1e-5, `round trip at z=${z}:`);
  }
});

test('quantile refuses degenerate inputs', () => {
  assert.throws(() => normalQuantile(0), /strictly between/);
  assert.throws(() => normalQuantile(1), /strictly between/);
});

console.log('\nvolatility estimation');

test('a bigger daily move implies bigger volatility', () => {
  assert.ok(dailyVolatilityFrom24hChange(6) > dailyVolatilityFrom24hChange(3));
});

test('direction of the move does not matter, only size', () => {
  assert.strictEqual(dailyVolatilityFrom24hChange(4), dailyVolatilityFrom24hChange(-4));
});

test('a flat day still yields usable volatility', () => {
  // Without a floor, sigma ~ 0 collapses every threshold onto spot.
  assert.ok(dailyVolatilityFrom24hChange(0) >= 0.015);
});

test('one violent day is capped', () => {
  assert.ok(dailyVolatilityFrom24hChange(80) <= 0.12);
});

test('missing data falls back rather than throwing', () => {
  const v = dailyVolatilityFrom24hChange(null);
  assert.ok(v > 0 && v <= 0.12);
  assert.ok(Number.isFinite(dailyVolatilityFrom24hChange(undefined)));
});

test('volatility grows with the square root of time', () => {
  const oneDay = horizonSigma(0.04, 24);
  const fourDays = horizonSigma(0.04, 96);
  close(fourDays / oneDay, 2, 1e-9, 'four times the horizon is twice the sigma:');
});

console.log('\nprobability of crossing');

test('at the threshold it is a coin flip', () => {
  close(probabilityAbove(100, 100, 24, 0.04), 0.5, 1e-9);
});

test('further above the threshold is more likely YES', () => {
  const near = probabilityAbove(101, 100, 24, 0.04);
  const far = probabilityAbove(115, 100, 24, 0.04);
  assert.ok(far > near && near > 0.5, `expected ordering, got near=${near} far=${far}`);
});

test('the old 4%-over-24h question was never a coin flip', () => {
  // This is the actual bug in question design: BTC at 76,000 with a
  // threshold 4% up, over 24h, at typical volatility.
  const p = probabilityAbove(76000, 76000 * 1.04, 24, 0.04);
  assert.ok(p < 0.2, `a 4% move in 24h should be well under 20%, got ${(p * 100).toFixed(1)}%`);
});

test('direction flips the probability', () => {
  const above = probabilityYes(100, 110, 'above', 24, 0.04);
  const below = probabilityYes(100, 110, 'below', 24, 0.04);
  close(above + below, 1, 1e-9, 'the two sides must sum to 1:');
});

test('rejects nonsensical inputs', () => {
  assert.throws(() => probabilityAbove(0, 100, 24, 0.04), /must be positive/);
  assert.throws(() => probabilityAbove(100, -5, 24, 0.04), /must be positive/);
});

console.log('\nsizing a question to be genuinely uncertain');

test('the threshold it picks really does produce the target probability', () => {
  // The round trip that matters: ask for a 35% question, build the
  // threshold, and confirm the market really is 35%.
  for (const target of [0.25, 0.35, 0.5, 0.65, 0.75]) {
    for (const direction of ['above', 'below']) {
      const k = thresholdForProbability(76000, target, direction, 24, 0.04);
      const actual = probabilityYes(76000, k, direction, 24, 0.04);
      close(actual, target, 1e-6, `${direction} @ target ${target}:`);
    }
  }
});

test('an uncertain question sits nearer spot than the old fixed offset', () => {
  // The fix in one assertion: a 50% question is at spot, and even a 25%
  // one is far closer than the flat 4% the factories used to use.
  const half = thresholdForProbability(76000, 0.5, 'above', 24, 0.04);
  close(half, 76000, 1, 'a 50% question sits at spot:');

  const quarter = thresholdForProbability(76000, 0.25, 'above', 24, 0.04);
  const offsetPct = (quarter / 76000 - 1) * 100;
  assert.ok(offsetPct > 0 && offsetPct < 4,
    `a 25% question should need well under a 4% offset, got ${offsetPct.toFixed(2)}%`);
});

test('rejects impossible targets', () => {
  assert.throws(() => thresholdForProbability(100, 0, 'above', 24, 0.04), /strictly between/);
  assert.throws(() => thresholdForProbability(100, 1, 'above', 24, 0.04), /strictly between/);
});

console.log('\nopening price');

test('probability becomes a legal market price', () => {
  assert.strictEqual(probabilityToCents(0.37), 37);
  assert.strictEqual(probabilityToCents(0.5), 50);
  assert.strictEqual(probabilityToCents(0.666), 67);
});

test('clamps into the 1-99 the schema allows', () => {
  assert.strictEqual(probabilityToCents(0), 1);
  assert.strictEqual(probabilityToCents(1), 99);
  assert.strictEqual(probabilityToCents(0.0001), 1);
});

test('a spread of targets gives a spread of prices, not a wall of 50', () => {
  const prices = [0.25, 0.35, 0.45, 0.55, 0.65, 0.75].map(probabilityToCents);
  assert.deepStrictEqual(prices, [25, 35, 45, 55, 65, 75]);
  assert.strictEqual(new Set(prices).size, prices.length, 'every price should differ');
});

console.log('\na count threshold has to be sized to the topic, not to the config');

test('the chosen threshold really produces the probability that was asked for', () => {
  // The round trip, which is the only thing that makes this usable: ask
  // for a 30/50/70-cent question and the integer that comes back must
  // actually price near there when fed back through poissonAtLeast.
  // Integer granularity is the honest limit -- an article count is an
  // integer, so a small rate cannot hit a target exactly and the
  // tolerance widens as lambda shrinks.
  for (const [lambda, tol] of [[4, 0.10], [12, 0.06], [40, 0.03], [300, 0.02]]) {
    for (const target of [0.3, 0.5, 0.7]) {
      const k = poissonThresholdFor(lambda, target);
      assert.ok(Number.isInteger(k) && k >= 1, `lambda=${lambda} target=${target} gave k=${k}`);
      const actual = poissonAtLeast(k, lambda);
      assert.ok(Math.abs(actual - target) <= tol,
        `lambda=${lambda} asked for ${target}, k=${k} prices at ${actual.toFixed(4)}`);
    }
  }
});

test('a rarer target asks for more articles, never fewer', () => {
  // Monotonicity, which is what makes the band meaningful: the 30c
  // question must set a HIGHER bar than the 70c one on the same topic.
  for (const lambda of [4, 12, 40, 300]) {
    const hard = poissonThresholdFor(lambda, 0.3);
    const easy = poissonThresholdFor(lambda, 0.7);
    assert.ok(hard > easy, `lambda=${lambda}: P=0.3 asked ${hard}, P=0.7 asked ${easy}`);
  }
});

test('a topic nothing is written about gets no threshold, and no market', () => {
  // A rate of zero carries nothing to extrapolate. Inventing a threshold
  // there would be inventing the market, so the caller has to skip --
  // the same refusal a meter makes when it has no error bar.
  assert.strictEqual(poissonThresholdFor(0, 0.5), null);
  assert.strictEqual(poissonThresholdFor(-1, 0.5), null);
  assert.strictEqual(poissonThresholdFor(NaN, 0.5), null);
  assert.strictEqual(poissonThresholdFor(12, 0), null, 'a certainty is not a question');
  assert.strictEqual(poissonThresholdFor(12, 1), null);
});

test('the fixed threshold this replaces is unaskable on a discovered topic', () => {
  // The production reason this function exists. `threshold` was one config
  // number (default 25) for every topic on a hand-curated list -- tunable
  // while a human picks the list, and meaningless the moment the topic is
  // whatever the news happened to be about.
  const quiet = poissonAtLeast(25, 4);      // a subject running 4 articles/12h
  const loud  = poissonAtLeast(25, 300);    // one running 300
  assert.ok(quiet < 1e-6, `a quiet topic at the fixed bar priced ${quiet}, expected ~0`);
  assert.ok(loud > 0.999999, `a loud topic at the fixed bar priced ${loud}, expected ~1`);

  // Sized to the topic instead, both become real questions.
  for (const lambda of [4, 300]) {
    const k = poissonThresholdFor(lambda, 0.5);
    const p = poissonAtLeast(k, lambda);
    assert.ok(p > 0.35 && p < 0.65, `lambda=${lambda} sized to k=${k} still prices at ${p.toFixed(4)}`);
  }
});

console.log(`\n${passed} passed${process.exitCode ? ', SOME FAILED' : ', all green'}\n`);
