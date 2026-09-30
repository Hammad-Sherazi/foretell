// scripts/test-devig.js
//
// Tests for lib/devig.js. Plain node + assert, no framework -- same
// zero-dependency convention as the rest of this repo.
//
//   node scripts/test-devig.js
//
// Two kinds of assertion, deliberately:
//
//   - EXACT, where the arithmetic is closed-form and hand-checkable
//     (proportional normalisation, and every symmetric book, where the
//     answer is 0.5 by symmetry regardless of method).
//   - PROPERTY, for the two numerically-solved methods (power, Shin),
//     where pinning a long decimal would test the bisection's rounding
//     rather than its correctness. The properties asserted are the ones
//     that actually matter: probabilities sum to exactly 1, ordering is
//     preserved, and both methods shift weight toward the favourite
//     relative to proportional (the favourite-longshot correction that
//     is the whole reason for preferring them).
//
// The one Shin value that IS pinned was hand-computed independently
// (bisecting z by hand to ~0.067 on the 1.50/2.50 book) before the
// implementation was run, so it cross-checks the solver against
// arithmetic done outside it rather than against itself.

const assert = require('assert');
const {
  devig, devigProportional, devigPower, devigShin,
  impliedProbabilities, booksum, overround,
} = require('../lib/devig');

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

const sum = (a) => a.reduce((x, y) => x + y, 0);
const close = (a, b, eps = 1e-9) => Math.abs(a - b) < eps;
function assertClose(actual, expected, eps, msg) {
  assert.ok(close(actual, expected, eps),
    `${msg || ''} expected ${expected}, got ${actual} (tolerance ${eps})`);
}

console.log('\nimplied probabilities / overround');

test('1/odds is the raw implied probability', () => {
  const q = impliedProbabilities([2.0, 4.0]);
  assertClose(q[0], 0.5, 1e-12);
  assertClose(q[1], 0.25, 1e-12);
});

test('a fair book has zero overround', () => {
  assertClose(booksum([2.0, 2.0]), 1.0, 1e-12);
  assertClose(overround([2.0, 2.0]), 0, 1e-12);
});

test('a real book has positive overround', () => {
  // 1.90/1.90 is the classic ~5.26% two-way margin.
  assertClose(overround([1.90, 1.90]), 0.0526315789, 1e-9);
});

console.log('\nidentity: a fair book de-vigs to itself');

test('proportional leaves a fair book unchanged', () => {
  const p = devigProportional([2.0, 2.0]);
  assert.deepStrictEqual(p, [0.5, 0.5]);
});

test('power leaves a fair book unchanged', () => {
  const p = devigPower([2.0, 2.0]);
  assertClose(p[0], 0.5, 1e-12);
  assertClose(p[1], 0.5, 1e-12);
});

test('shin leaves a fair book unchanged', () => {
  const p = devigShin([2.0, 2.0]);
  assertClose(p[0], 0.5, 1e-12);
  assertClose(p[1], 0.5, 1e-12);
});

test('identity holds on an uneven fair book too', () => {
  // q = [0.8, 0.2], sums to exactly 1 -- no margin to remove.
  for (const m of ['proportional', 'power', 'shin']) {
    const { probabilities } = devig([1.25, 5.0], { method: m });
    assertClose(probabilities[0], 0.8, 1e-9, `${m} favourite:`);
    assertClose(probabilities[1], 0.2, 1e-9, `${m} longshot:`);
  }
});

console.log('\nsymmetry: equal odds means 50/50 whatever the margin');

test('all three methods give 0.5/0.5 on a symmetric book', () => {
  for (const m of ['proportional', 'power', 'shin']) {
    const { probabilities } = devig([1.90, 1.90], { method: m });
    assertClose(probabilities[0], 0.5, 1e-9, `${m}:`);
    assertClose(probabilities[1], 0.5, 1e-9, `${m}:`);
  }
});

console.log('\nsum-to-one invariant (the whole point of de-vigging)');

test('every method sums to exactly 1 on a two-way book', () => {
  for (const m of ['proportional', 'power', 'shin']) {
    const { probabilities } = devig([1.50, 2.50], { method: m });
    assertClose(sum(probabilities), 1.0, 1e-9, `${m}:`);
  }
});

test('every method sums to exactly 1 on a three-way book', () => {
  // A typical football 1X2 line, ~3.3% overround.
  for (const m of ['proportional', 'power', 'shin']) {
    const { probabilities } = devig([2.10, 3.40, 3.80], { method: m });
    assertClose(sum(probabilities), 1.0, 1e-9, `${m}:`);
  }
});

test('every method sums to exactly 1 on a lopsided book', () => {
  // Heavy favourite plus two big longshots -- the case where a naive
  // solver bound would most plausibly fail to bracket a root.
  for (const m of ['proportional', 'power', 'shin']) {
    const { probabilities } = devig([1.05, 15.0, 40.0], { method: m });
    assertClose(sum(probabilities), 1.0, 1e-9, `${m}:`);
  }
});

console.log('\nproportional: exact closed-form values');

test('proportional matches hand arithmetic', () => {
  // q = [1/1.5, 1/2.5] = [0.666..., 0.4], Q = 1.0666...
  // p = [0.666.../1.0666..., 0.4/1.0666...] = [0.625, 0.375]
  const p = devigProportional([1.50, 2.50]);
  assertClose(p[0], 0.625, 1e-12);
  assertClose(p[1], 0.375, 1e-12);
});

console.log('\nfavourite-longshot correction');

test('power and shin both favour the favourite vs proportional', () => {
  const prop = devigProportional([1.50, 2.50]);
  const pow = devigPower([1.50, 2.50]);
  const shin = devigShin([1.50, 2.50]);
  assert.ok(pow[0] > prop[0], `power favourite ${pow[0]} should exceed proportional ${prop[0]}`);
  assert.ok(shin[0] > prop[0], `shin favourite ${shin[0]} should exceed proportional ${prop[0]}`);
  // ...and correspondingly shrink the longshot.
  assert.ok(pow[1] < prop[1]);
  assert.ok(shin[1] < prop[1]);
});

test('shin matches an independently hand-computed value', () => {
  // Bisected by hand on the 1.50/2.50 book: z ~= 0.067 gives
  // p = [~0.6333, ~0.3667]. Loose tolerance because the hand
  // computation itself only carried a few decimal places -- this is a
  // cross-check against outside arithmetic, not a precision test.
  const p = devigShin([1.50, 2.50]);
  assertClose(p[0], 0.6333, 1e-3, 'shin favourite:');
  assertClose(p[1], 0.3667, 1e-3, 'shin longshot:');
});

console.log('\nordering is preserved');

test('shorter odds always mean higher probability', () => {
  const odds = [1.80, 2.60, 4.20, 9.00];
  for (const m of ['proportional', 'power', 'shin']) {
    const { probabilities } = devig(odds, { method: m });
    for (let i = 1; i < probabilities.length; i++) {
      assert.ok(probabilities[i - 1] > probabilities[i],
        `${m}: p[${i - 1}]=${probabilities[i - 1]} should exceed p[${i}]=${probabilities[i]}`);
    }
  }
});

console.log('\nreturn shape');

test('devig reports the method it actually used', () => {
  assert.strictEqual(devig([1.9, 1.9]).method, 'shin', 'default should be shin');
  assert.strictEqual(devig([1.9, 1.9], { method: 'power' }).method, 'power');
});

test('percents are the 0-100 scale the schema uses', () => {
  const { percents } = devig([1.50, 2.50], { method: 'proportional' });
  assertClose(percents[0], 62.5, 1e-9);
  assertClose(percents[1], 37.5, 1e-9);
  assertClose(sum(percents), 100, 1e-3);
});

test('overround and booksum are reported alongside', () => {
  const r = devig([1.90, 1.90]);
  assertClose(r.booksum, 1.0526315789, 1e-9);
  assertClose(r.overround, 0.0526315789, 1e-9);
  assert.deepStrictEqual(r.odds, [1.90, 1.90]);
});

console.log('\nvalidation');

test('rejects decimal odds at or below 1', () => {
  assert.throws(() => devig([1.0, 3.0]), /odds must be > 1/);
  assert.throws(() => devig([0.5, 3.0]), /odds must be > 1/);
});

test('rejects a book with fewer than two outcomes', () => {
  assert.throws(() => devig([2.0]), /at least 2/);
  assert.throws(() => devig([]), /at least 2/);
});

test('rejects non-numeric and non-finite odds', () => {
  assert.throws(() => devig(['1.9', 2.0]), /finite numbers/);
  assert.throws(() => devig([NaN, 2.0]), /finite numbers/);
  assert.throws(() => devig([Infinity, 2.0]), /finite numbers/);
});

test('rejects an unknown method by name', () => {
  assert.throws(() => devig([1.9, 1.9], { method: 'vibes' }), /unknown method/);
});

console.log(`\n${passed} passed${process.exitCode ? ', SOME FAILED' : ', all green'}\n`);
