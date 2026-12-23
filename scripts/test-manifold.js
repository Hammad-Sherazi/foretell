'use strict';
// Offline tests for agents/lib/manifold.js and the scout's gate.
//
// The HTTP layer is not covered and cannot be: api.manifold.markets is a
// measured 403 at this sandbox's proxy, which the module's own header
// states. What IS covered is every decision that could silently mint or
// settle a market wrongly -- the parse, the scale conversion, and the
// sourceable() gate -- because those are pure and run anywhere.

const assert = require('assert');
const mf = require('../agents/lib/manifold');
const { sourceable } = require('../agents/manifold-scout');

let pass = 0, attempted = 0;
function check(name, fn) {
  attempted += 1;
  try { fn(); console.log(`  ok  ${name}`); pass += 1; }
  catch (err) { console.log(`  FAIL  ${name}\n        ${err.message}`); process.exitCode = 1; }
}

// A response shaped the way Manifold's v0 docs describe one.
const RAW = {
  id: 'abc123', question: 'Will the UN adopt the resolution by March?',
  url: 'https://manifold.markets/x/un-resolution',
  outcomeType: 'BINARY', probability: 0.62, volume: 4200,
  uniqueBettorCount: 48, closeTime: Date.now() + 5 * 864e5,
  isResolved: false,
};
const CFG = { min_traders: 12, min_volume: 100, min_prob: 20, max_prob: 80,
              min_hours: 12, max_hours: 24 * 21 };

// --- the scale conversion, which is the silent catastrophe ------------
// Manifold reports a FRACTION and this platform is whole percent. Reading
// 0.62 as 0.62% would record a crowd at 62% as a near-certain NO.
check('a fractional probability becomes whole percent', () => {
  assert.strictEqual(mf.toPercent(0.62), 62);
  assert.strictEqual(mf.toPercent(0.045), 5);
});
check('a value already in percent is refused, not read as a fraction', () => {
  // 62 is out of the 0..1 range a fraction occupies. Accepting it would
  // mean the same number parsed two ways depending on the field it sat in.
  assert.strictEqual(mf.toPercent(62), null);
});
check('a probability at the rail is clamped into the legal range, never inverted', () => {
  // record_observation and place_order both refuse 0 and 100. A crowd at
  // the rail is a real reading; dropping it loses information and
  // inverting it would be a lie.
  assert.strictEqual(mf.toPercent(0), 1);
  assert.strictEqual(mf.toPercent(1), 99);
});
check('an unreadable probability is null, never 0', () => {
  // Number(null) is 0 and 0 is finite. A crowd at 0% is "certainly NO",
  // which is a confident claim where there was no reading at all. The
  // trap persona.js and reentry.js each shipped before it was understood.
  for (const v of [null, undefined, '', 'abc', NaN]) {
    assert.strictEqual(mf.toPercent(v), null, `toPercent(${String(v)})`);
  }
});

// --- the parse ---------------------------------------------------------
check('a documented market parses', () => {
  const m = mf.normalise(RAW);
  assert.strictEqual(m.id, 'abc123');
  assert.strictEqual(m.probabilityPct, 62);
  assert.strictEqual(m.binary, true);
  assert.strictEqual(m.traders, 48);
});
check('a row with no id or no question is dropped, not half-parsed', () => {
  assert.strictEqual(mf.normalise({ question: 'no id' }), null);
  assert.strictEqual(mf.normalise({ id: 'x' }), null);
});
check('alternate field spellings parse', () => {
  const m = mf.normalise({ marketId: 'z', title: 'Q?', outcome_type: 'binary',
                           prob: 0.3, numBettors: 20, close_time: Date.now() + 864e5 });
  assert.strictEqual(m.id, 'z');
  assert.strictEqual(m.probabilityPct, 30);
  assert.strictEqual(m.binary, true);
});
check('a seconds-scale close time is refused rather than read as 1970', () => {
  const m = mf.normalise({ ...RAW, closeTime: 1764000000 });
  assert.strictEqual(m.closeTimeMs, null);
});
check('a list parses from a bare array and from a wrapped one', () => {
  assert.strictEqual(mf.normaliseList([RAW], 't').length, 1);
  assert.strictEqual(mf.normaliseList({ markets: [RAW] }, 't').length, 1);
  assert.strictEqual(mf.normaliseList({ data: [RAW] }, 't').length, 1);
});
check('a response that is not a list THROWS rather than reporting a quiet market', () => {
  // An empty array here reads as "Manifold has no markets today", which
  // this module is never entitled to claim. faa.js's rule.
  assert.throws(() => mf.normaliseList({ error: 'nope' }, 'listMarkets'),
    /not a list of markets/);
});

// --- resolution --------------------------------------------------------
check('MKT and CANCEL stay themselves, and are never flattened to NO', () => {
  // Flattening either would settle one of our markets on a resolution
  // Manifold never made.
  assert.strictEqual(mf.normalise({ ...RAW, isResolved: true, resolution: 'MKT' }).resolution, 'MKT');
  assert.strictEqual(mf.normalise({ ...RAW, isResolved: true, resolution: 'CANCEL' }).resolution, 'CANCEL');
  assert.strictEqual(mf.normalise({ ...RAW, isResolved: true, resolution: 'NO' }).resolution, 'NO');
});
check('an unresolved market reports no resolution at all', () => {
  assert.strictEqual(mf.normalise(RAW).resolution, null);
});

// --- the sourceable gate ----------------------------------------------
check('a real, liquid, genuinely-in-doubt market is sourceable', () => {
  assert.strictEqual(sourceable(mf.normalise(RAW), CFG), null);
});
check('an obvious question is refused (Phase 7)', () => {
  // Minting a market whose answer is already settled is what the whole
  // opening-price work exists to stop.
  assert.match(sourceable(mf.normalise({ ...RAW, probability: 0.96 }), CFG), /outside the 20-80 band/);
  assert.match(sourceable(mf.normalise({ ...RAW, probability: 0.03 }), CFG), /outside the 20-80 band/);
});
check('a price set by almost nobody is refused', () => {
  assert.match(sourceable(mf.normalise({ ...RAW, uniqueBettorCount: 3 }), CFG), /only 3 traders/);
});
check('a non-binary market is refused', () => {
  assert.match(sourceable(mf.normalise({ ...RAW, outcomeType: 'MULTIPLE_CHOICE' }), CFG),
    /not a binary market/);
});
check('a market with no close time is refused, not given an invented deadline', () => {
  assert.match(sourceable(mf.normalise({ ...RAW, closeTime: null }), CFG), /no close time/);
});
check('a market closing too soon or too far out is refused', () => {
  assert.match(sourceable(mf.normalise({ ...RAW, closeTime: Date.now() + 36e5 }), CFG), /too soon/);
  assert.match(sourceable(mf.normalise({ ...RAW, closeTime: Date.now() + 90 * 864e5 }), CFG), /too far out/);
});
check('an already-resolved market is refused', () => {
  assert.match(sourceable(mf.normalise({ ...RAW, isResolved: true, resolution: 'YES' }), CFG),
    /already resolved/);
});
check('a market with no readable probability is refused rather than priced at zero', () => {
  assert.match(sourceable(mf.normalise({ ...RAW, probability: null }), CFG), /no readable probability/);
});

// A scan that matches nothing is not a passing scan.
if (attempted < 18) {
  console.log(`  FAIL  only ${attempted} checks attempted -- the suite was cut short`);
  process.exitCode = 1;
}
console.log(`\n  ${pass} passed${process.exitCode ? ', SOME FAILED' : ', all green'}`);
