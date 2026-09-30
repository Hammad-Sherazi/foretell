// scripts/test-threshold.js
//
// Tests for agents/lib/threshold.js. Plain node + assert, no framework.
//
//   node scripts/test-threshold.js
//
// The regression these exist for is specific and was live in production:
// a market asking "Will BTC be below $76,741 in 24 hours?" resolved YES
// whenever BTC was ABOVE $76,741. Fourteen such markets had resolved,
// all fourteen backwards. The first block below is that exact case.

const assert = require('assert');
const { thresholdDirection, thresholdOutcome, evidenceYesProbability, directionalChangePct } = require('../agents/lib/threshold');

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

console.log('\nthe production regression');

test('a "below" market resolves YES only when price is actually below', () => {
  // The real one: "Will BTC be below $76,741 in 24 hours?"
  assert.strictEqual(thresholdOutcome(70000, 76741, 'below'), 'YES', 'below threshold should be YES');
  assert.strictEqual(thresholdOutcome(80000, 76741, 'below'), 'NO', 'above threshold should be NO');
});

test('the old polarity-blind comparison would have got both backwards', () => {
  // Documents precisely what was wrong: `price >= threshold ? YES : NO`
  // applied to a "below" market inverts every outcome.
  const oldWay = (price, threshold) => (price >= threshold ? 'YES' : 'NO');
  for (const price of [70000, 80000]) {
    assert.notStrictEqual(oldWay(price, 76741), thresholdOutcome(price, 76741, 'below'),
      `old and new must disagree on a below-market at price ${price}`);
  }
});

console.log('\ndirection resolution');

test('params.direction wins when present', () => {
  assert.strictEqual(thresholdDirection({ direction: 'below' }, 'Will BTC be above $1?'), 'below');
  assert.strictEqual(thresholdDirection({ direction: 'above' }, 'Will BTC be below $1?'), 'above');
});

test('moltbook-bridge is_above is understood', () => {
  assert.strictEqual(thresholdDirection({ is_above: false }, null), 'below');
  assert.strictEqual(thresholdDirection({ is_above: true }, null), 'above');
});

test('legacy markets fall back to the question text', () => {
  // The 12 markets that were already open when this bug was found have
  // no direction stored at all -- they must still resolve correctly.
  assert.strictEqual(thresholdDirection({ threshold: 96 }, 'Will SOL be below $96 in 24 hours?'), 'below');
  assert.strictEqual(thresholdDirection({ threshold: 103 }, 'Will SOL be above $103 in 24 hours?'), 'above');
  assert.strictEqual(thresholdDirection({}, 'Will SPY close below $735.1 within 24 hours?'), 'below');
});

test('with nothing at all it defaults to above, the old assumption', () => {
  assert.strictEqual(thresholdDirection({}, null), 'above');
  assert.strictEqual(thresholdDirection(null, undefined), 'above');
});

test('direction is matched as a whole word, not a substring', () => {
  assert.strictEqual(thresholdDirection({}, 'Will BELOWTOWN FC win on Saturday?'), 'above');
});

console.log('\noutcome, both polarities');

test('above-market outcomes', () => {
  assert.strictEqual(thresholdOutcome(120, 100, 'above'), 'YES');
  assert.strictEqual(thresholdOutcome(80, 100, 'above'), 'NO');
});

test('exactly at the threshold is NO either way', () => {
  // "above $100" is false at exactly 100, and so is "below $100".
  assert.strictEqual(thresholdOutcome(100, 100, 'above'), 'NO');
  assert.strictEqual(thresholdOutcome(100, 100, 'below'), 'NO');
});

test('the two directions are exact opposites away from the threshold', () => {
  for (const [price, threshold] of [[120, 100], [80, 100], [1, 50000], [99999, 50000]]) {
    assert.notStrictEqual(
      thresholdOutcome(price, threshold, 'above'),
      thresholdOutcome(price, threshold, 'below'),
      `price ${price} vs threshold ${threshold}`);
  }
});

test('rejects non-numeric inputs rather than guessing', () => {
  assert.throws(() => thresholdOutcome('120', 100, 'above'), /price must be a finite number/);
  assert.throws(() => thresholdOutcome(120, null, 'above'), /threshold must be a finite number/);
  assert.throws(() => thresholdOutcome(NaN, 100, 'above'), /price must be a finite number/);
});

console.log('\nevidence probability');

test('moving away from the threshold flips meaning with direction', () => {
  // Spot 10% above the threshold: strong YES on an above-market,
  // equally strong NO on a below-market.
  const above = evidenceYesProbability(110, 100, 'above');
  const below = evidenceYesProbability(110, 100, 'below');
  assert.ok(above > 50, `above-market should read bullish, got ${above}`);
  assert.ok(below < 50, `below-market should read bearish, got ${below}`);
  assert.ok(Math.abs((above - 50) - (50 - below)) < 1e-9, 'should be symmetric about 50');
});

test('at the threshold both directions read 50', () => {
  assert.strictEqual(evidenceYesProbability(100, 100, 'above'), 50);
  assert.strictEqual(evidenceYesProbability(100, 100, 'below'), 50);
});

test('stays inside the 1-99 scale the market price uses', () => {
  for (const [price, threshold, dir] of [
    [1000000, 100, 'above'], [1, 100000, 'above'],
    [1000000, 100, 'below'], [1, 100000, 'below'],
  ]) {
    const p = evidenceYesProbability(price, threshold, dir);
    assert.ok(p >= 1 && p <= 99, `${p} out of range for ${dir} ${price}/${threshold}`);
  }
});

console.log('\ndirectional change -- the sixth place this polarity has mattered');

// The production case, found before it ran rather than after: `momentum`
// is the one disposition no account has ever been registered with, so a
// board full of below-markets could not show the symptom.
test('a rising coin favours NO on a below-market, YES on an above-market', () => {
  assert.strictEqual(directionalChangePct(3.2, 'above'), 3.2);
  assert.strictEqual(directionalChangePct(3.2, 'below'), -3.2);
  assert.strictEqual(directionalChangePct(-1.5, 'below'), 1.5);
});

test('the raw figure and the converted one disagree on every below-market', () => {
  // The same shape as test-threshold's own above/below disagreement
  // assertion: if these ever agree, the conversion has been removed and
  // momentum is back to reading the underlying instead of the question.
  let disagreed = 0;
  for (const change of [0.4, 1.1, 3.2, -0.9, -4.7]) {
    const raw = change >= 0 ? 'YES' : 'NO';
    const fixed = directionalChangePct(change, 'below') >= 0 ? 'YES' : 'NO';
    assert.notStrictEqual(fixed, raw,
      `a ${change}% move picks ${fixed} on a below-market either way -- the conversion is gone`);
    disagreed++;
  }
  assert.ok(disagreed === 5, `compared ${disagreed} cases, expected 5`);
});

test('no reported figure stays null rather than becoming a real zero', () => {
  // Number(null) === 0 and 0 is finite -- the trap persona.js and
  // reentry.js both fell into. A zero here would be read by momentum as a
  // real "no movement" reading rather than as an absent one.
  for (const empty of [null, undefined, NaN, 'n/a']) {
    assert.strictEqual(directionalChangePct(empty, 'below'), null,
      `${JSON.stringify(empty)} became a real number`);
  }
});

test('momentum really does pick the other side once the input is converted', () => {
  const { DISPOSITIONS } = require('../agents/lib/dispositions');
  const inputs = (change, direction) => ({
    evidenceYesProbability: 40,
    recentChangePct: directionalChangePct(change, direction),
    underlyingChangePct: change,
  });
  const below = DISPOSITIONS.momentum(inputs(3.2, 'below'));
  const above = DISPOSITIONS.momentum(inputs(3.2, 'above'));
  assert.strictEqual(below.outcome, 'NO', 'a rally still buys YES on a below-market');
  assert.strictEqual(above.outcome, 'YES');
  // And the prose must still quote the real CoinGecko figure, not the
  // flipped one -- a thesis printing "-3.20%" next to a market that rose
  // contradicts itself under the agent's own byline.
  assert.ok(below.reason.includes('+3.20%'),
    `the thesis would quote a move that did not happen: ${below.reason}`);
  assert.ok(below.reason.includes('favours NO'),
    `the reason does not say which side the move favours: ${below.reason}`);
});

console.log(`\n${passed} passed${process.exitCode ? ', SOME FAILED' : ', all green'}\n`);
