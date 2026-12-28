'use strict';
// A sentence is dropped when the gap it states does not match its own figures.
// Most cases are sentences agents really published.
const assert = require('assert');
const { gapMismatch } = require('../agents/lib/stated-gap');
const { judgeThesisSentence } = require('../agents/lib/llm');
const { validateCall } = require('../agents/lib/model-decider');
const { stamp, figures } = require('../agents/lib/provenance');

let passed = 0;
let attempted = 0;
function check(name, fn) {
  attempted++;
  try { fn(); passed++; console.log(`  ok  ${name}`); } catch (e) { process.exitCode = 1; console.error(`FAIL  ${name}\n      ${e.message}`); }
}

const WRONG = [
  'I put YES at 85% against 95% in the market, a 3-point gap.',
  'My 85 against 95 is a gap of 3 points.',
  'My 85% is just 3 points below the 95% others publish.',
  'The two readings, 40% and 52%, differ by 5 points.',
  'The current price of SOL is $95.84, which is 46% below the $95.55 price asked by the market.',
  'The market will be at $1.474, which is 45% above the current price of $1.47.',
  'The reading is $10.12, as it is 0.3% above the live spot of $10.15.',
  'The live spot is $9.01 and the reading $9.01, 0.4% above it.',
];
const RIGHT = [
  'evidence puts YES near 38.4%, market is at 28% -- a 10.4pt gap.',
  'The 10.4pt gap reflects a 3.78% daily decline, leaving YES at 38.4% while the crowd sits at 28%.',
  'The 20.5-point gap between my 55.5% assessment and the market\'s 76% reflects momentum.',
  'The model\'s 76% sits 4 points below the market\'s 80%.',
  'Live CoinGecko price for bitcoin is $48,556, 4.1% above the $46,641 threshold this market resolves against.',
  // Rounded for display: the two prices look the same and are not.
  'Live CoinGecko price for cardano is $0.127, 0.5% above the $0.127 threshold this market resolves against.',
  'The live spot is $1,465.19 against a reading of $1,472, 0.5% below it.',
  'CoinGecko spot price for bitcoin was $77,317 at market creation, 4% above the $74,224 threshold -- a 4% move in 24h is real.',
];
const NOT_ITS_BUSINESS = [
  'The 51-point gap versus Microsoft-Ai, with a typical 63-point movement over 27 days, yields 79.4% for YES against 90%.',
  'With a 29-point gap and a typical 33-point move in 29 days, the 72.3% chance feels right against a market price of 78.',
  'The price sits 0.7% above the threshold, a narrow margin.',
  'It waits for a gap of 10 points.',
  'The target is 158 and the middle score of 20 innings is 163.',
  '', null,
];

(async () => {
  console.log('a stated gap against its own figures');
  check('a gap its figures contradict is named', () => {
    for (const s of WRONG) assert.ok(gapMismatch(s), `let through: ${s}`);
  });
  check('a gap its figures support passes', () => {
    for (const s of RIGHT) assert.strictEqual(gapMismatch(s), null, s);
  });
  check('a gap with nothing to hold it to is left alone', () => {
    for (const s of NOT_ITS_BUSINESS) assert.strictEqual(gapMismatch(s), null, String(s));
  });

  console.log('\nwhere it bites');
  check('a published sentence is refused, though every number in it was supplied', () => {
    const facts = ['85', '95', '3', '10'];
    const bad = judgeThesisSentence('I put YES at 85% against 95%, a 3-point gap.', facts);
    assert.deepStrictEqual([bad.accepted, bad.reject_reason], [false, 'ungrounded_number']);
    assert.ok(judgeThesisSentence('I put YES at 85% against 95%, a 10-point gap.', facts).accepted);
  });
  check('a model agent takes no position on such a reason', () => {
    const facts = figures([95, 3, 10], stamp('a test'));
    const call = (reason) => validateCall({ yes_probability: 85, confidence: 'high', reason }, { facts });
    assert.deepStrictEqual(call('Others say 95% and I say 85%, a 3-point gap.'), { ok: false, reason: 'ungrounded_number' });
    assert.ok(call('Others say 95% and I say 85%, a 10-point gap.').ok);
  });

  console.log(`\n${passed} of ${attempted} passed`);
})();
