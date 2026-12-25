// scripts/test-opening-prices.js
//
//   node scripts/test-opening-prices.js
//
// Two jobs.
//
// 1. The math behind the new opening prices: the Poisson tail that
//    prices news-mention markets, and the procedural-stage prior that
//    prices congressional floor-vote markets.
//
// 2. A STRUCTURAL GUARD that every market-creating agent actually sets
//    `opening_probability`.
//
// The guard exists because of exactly the failure it now prevents.
// schema_v37 reads params->>'opening_probability' and prices the market
// from it, and three of seven producers were wired to supply it. The
// other four kept minting markets at the 50 default, and nothing
// anywhere failed -- the trigger simply found no key and left the price
// alone. It was invisible until somebody counted markets in the database
// and noticed that not one had ever carried the field.
//
// That is the same shape as the threshold-polarity bug and the
// attestation lockstep check: files individually correct, wrong only in
// relation to each other, with no test that could see it. So it gets one.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { poissonAtLeast, probabilityToCents } = require('../agents/lib/probability');
const { floorVotePriorFor, floorVoteProbability } = require('../agents/lib/congress');

const ROOT = path.join(__dirname, '..');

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
const close = (a, b, tol, msg) =>
  assert.ok(Math.abs(a - b) <= tol, `${msg}: expected ~${b}, got ${a}`);

console.log('\nPoisson tail: will N+ articles arrive in the next window?');

test('a rate well above the bar is near-certain', () => {
  // 40 articles in the trailing window, 25 needed in the next one.
  close(poissonAtLeast(25, 40), 0.9955, 0.002, 'lambda 40, k 25');
});

test('a rate well below the bar is near-impossible', () => {
  assert.ok(poissonAtLeast(25, 8) < 0.0001, 'lambda 8 should be hopeless against a 25 bar');
});

test('a rate sitting exactly on the bar is genuinely uncertain', () => {
  const p = poissonAtLeast(25, 25);
  assert.ok(p > 0.45 && p < 0.60, `expected a real coin-flip, got ${p}`);
});

test('known closed form: P(X >= 1) = 1 - e^-lambda', () => {
  close(poissonAtLeast(1, 0.1), 1 - Math.exp(-0.1), 1e-12, 'k=1');
  close(poissonAtLeast(1, 3), 1 - Math.exp(-3), 1e-12, 'k=1, lambda 3');
});

test('monotone in the rate', () => {
  let prev = -1;
  for (const lam of [5, 10, 20, 25, 30, 50, 100]) {
    const p = poissonAtLeast(25, lam);
    assert.ok(p >= prev, `probability fell as the rate rose (lambda ${lam})`);
    prev = p;
  }
});

test('monotone in the threshold', () => {
  let prev = 2;
  for (const k of [5, 10, 20, 25, 40, 80]) {
    const p = poissonAtLeast(k, 25);
    assert.ok(p <= prev, `probability rose as the bar rose (k ${k})`);
    prev = p;
  }
});

test('the large-lambda approximation agrees with the exact sum at the seam', () => {
  // Either side of the lambda = 500 switch, the curve must not jump.
  const below = poissonAtLeast(500, 499.9);
  const above = poissonAtLeast(500, 500.1);
  close(below, above, 0.01, 'discontinuity at the approximation boundary');
});

test('degenerate inputs return something usable, not NaN', () => {
  assert.strictEqual(poissonAtLeast(0, 10), 1, 'a zero bar is always cleared');
  assert.strictEqual(poissonAtLeast(5, 0), 0, 'a zero rate never clears a positive bar');
  assert.strictEqual(poissonAtLeast(5, -1), null, 'a negative rate is not a rate');
  assert.strictEqual(poissonAtLeast(NaN, 10), null);
});

console.log('\nfloor-vote prior: procedural stage is the signal');

test('a bill just referred to committee is a long shot, not a coin flip', () => {
  const p = floorVoteProbability('Referred to the House Committee on Ways and Means.', 10);
  assert.ok(p < 0.10, `expected well under 10%, got ${p}`);
});

test('a bill on the calendar is meaningfully likelier than one in committee', () => {
  const calendar = floorVoteProbability('Placed on the Union Calendar, Calendar No. 210.', 10);
  const committee = floorVoteProbability('Referred to the Committee on Finance.', 10);
  assert.ok(calendar > committee * 3, `calendar ${calendar} should dominate committee ${committee}`);
});

test('the stages are ordered', () => {
  const stages = [
    'Referred to the House Committee on Agriculture.',
    'Committee Consideration and Mark-up Session Held.',
    'Reported by the Committee on Energy and Commerce.',
    'Placed on the Union Calendar, Calendar No. 12.',
  ];
  let prev = 0;
  for (const s of stages) {
    const p = floorVotePriorFor(s);
    assert.ok(p >= prev, `stage ordering broken at "${s}" (${p} after ${prev})`);
    prev = p;
  }
});

test('an unrecognised action falls back to the low default, not to 50%', () => {
  const p = floorVoteProbability('Something the parser has never seen.', 10);
  assert.ok(p < 0.15, `an unknown stage must not imply a coin flip, got ${p}`);
});

test('a longer window raises the probability, but never past certainty', () => {
  const text = 'Referred to the Committee on Finance.';
  const d10 = floorVoteProbability(text, 10);
  const d30 = floorVoteProbability(text, 30);
  const d3650 = floorVoteProbability(text, 3650);
  assert.ok(d30 > d10, 'thirty days should beat ten');
  assert.ok(d3650 <= 0.95, `a ten-year window must still clamp, got ${d3650}`);
});

test('survival scaling, not linear scaling', () => {
  // Linear would give 3x the ten-day number; survival must be less.
  const text = 'Placed on the Union Calendar, Calendar No. 1.';
  const d10 = floorVoteProbability(text, 10);
  const d30 = floorVoteProbability(text, 30);
  assert.ok(d30 < d10 * 3, `linear scaling detected: ${d30} vs 3 x ${d10}`);
});

test('missing or malformed input still yields a legal probability', () => {
  for (const bad of [null, undefined, 42, {}]) {
    const p = floorVoteProbability(bad, 10);
    assert.ok(p > 0 && p < 1, `bad input produced ${p}`);
  }
});

console.log('\nevery opening price lands inside the schema’s 1-99 range');

test('cents conversion never leaves the legal range', () => {
  for (const p of [0, 0.0001, 0.5, 0.9999, 1]) {
    const c = probabilityToCents(p);
    assert.ok(Number.isInteger(c) && c >= 1 && c <= 99, `probability ${p} produced ${c}`);
  }
});

console.log('\nSTRUCTURAL: every market-creating agent sets an opening price');

// The list is explicit rather than globbed, so adding a new factory and
// forgetting to price it is a decision someone has to make in this file
// rather than an omission nobody sees.
const PRODUCERS = [
  // AI CAN be priced, and the question is the one AI question that is
  // actually settleable: arXiv answers for any past interval, for
  // decades, with no key. Poisson, for the same reason quake-factory uses
  // it and wikipedia-factory refuses it -- the regime, not the units.
  // See docs/scope-ai-coverage.md for what was deliberately not built.
  'agents/arxiv-factory.js',
  'agents/huggingface-factory.js',
  'agents/cricket-factory.js',
  // Earthquakes CAN be priced, and this is the one place on the board
  // where Poisson is genuinely the right model rather than a convenient
  // one: mainshock timing is close to independent and the counts are
  // small. The rate is measured from a year of USGS catalogue, not
  // assumed. See agents/quake-factory.js, which argues the contrast with
  // the pageview factory explicitly.
  'agents/quake-factory.js',
  // Attention CAN be priced, and from a BETTER input than any other
  // factory has: the volatility is MEASURED from the article's own daily
  // series rather than inferred from one observation the way crypto's is.
  // Log-normal, not Poisson -- Poisson ties the spread to the mean, so an
  // article on 50,000 views would carry an implied sd of ~0.4% and every
  // threshold off spot would price at a rail. See agents/wikipedia-factory.js.
  'agents/wikipedia-factory.js',
  // The crowd CAN be priced, and from the one input on this board that is
  // not derived from anything we read: a Manifold market's own crowd
  // probability. Unlike every other factory's opening price, this is not a
  // model output at all -- it is thousands of people's money, published,
  // and re-derivable by anyone from the trader count and volume stored in
  // params beside it. See agents/manifold-scout.js.
  'agents/manifold-scout.js',
  'agents/crypto-factory.js',
  'agents/finance-factory.js',
  'agents/news-factory.js',
  'agents/policy-factory.js',
  'agents/sports-factory.js',
  // weather CAN be priced, and from the best input on the board: the
  // spread ACROSS independent forecast models is a published measurement
  // of how uncertain the day is, rather than a volatility estimated from
  // a single observation. See agents/lib/weather.js.
  'agents/weather-factory.js',
  // The race CAN be priced, and from a stronger input than any other
  // factory has: the grid is public and fixed, race.js is deterministic,
  // so P(this agent wins) over the seed distribution is not a proxy for
  // the answer -- it IS the distribution the answer is drawn from. It is
  // estimated by Monte Carlo over other seeds, never the sealed one,
  // which the steward cannot read until after the market has closed.
  'agents/race-steward.js',
  'agents/meter-factory.js',
  'agents/moltbook-bridge.js',
  'agents/platform-volume.js',
  // Priced from a year of past editions of the leaderboard.
  'agents/ai-leaderboard-factory.js',
];

// Two ways to mint a market in this codebase: the createTemplatedMarket
// helper, or the raw attach_market_template RPC. Detecting only the
// first is how platform-volume.js escaped this check on the first
// attempt -- it calls the RPC directly.
// Or a third: agents/lib/opener.js, which refuses a market with no probability
// and writes opening_probability itself.
const MINTS = /createTemplatedMarket\(|attach_market_template|openMarket\(ctx/;

test('the producer list matches what actually calls createTemplatedMarket', () => {
  const found = fs.readdirSync(path.join(ROOT, 'agents'))
    .filter((f) => f.endsWith('.js'))
    .filter((f) => MINTS.test(fs.readFileSync(path.join(ROOT, 'agents', f), 'utf8')))
    .map((f) => `agents/${f}`)
    .sort();
  const expected = [...PRODUCERS].sort();
  assert.deepStrictEqual(found, expected,
    'a market-creating agent appeared or vanished; update PRODUCERS and decide whether it can be priced');
});

for (const rel of PRODUCERS) {
  test(`${rel} sets opening_probability`, () => {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.ok(
      /opening_probability\s*:/.test(src) || (/openMarket\(ctx/.test(src) && /probability: /.test(src)
        && /opening_probability\s*:/.test(fs.readFileSync(path.join(ROOT, 'agents/lib/opener.js'), 'utf8'))),
      `${rel} creates markets but never sets opening_probability, so schema_v37 leaves them at the 50 default`
    );
  });
}

console.log(`\n${passed} passed${process.exitCode ? ', SOME FAILED' : ', all green'}\n`);
