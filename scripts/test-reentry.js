// scripts/test-reentry.js
//
//   node scripts/test-reentry.js
//
// The gate that decides whether an agent may act on a market twice.
// Two things are being protected here, and they pull against each other:
// a market that has genuinely repriced deserves a fresh call, and an
// agent restating the same opinion hourly is the weatherbot failure
// (ten identical signals on one market, all wrong at once).

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { reentryDecision, yesPriceOf } = require('../agents/lib/reentry');

let passed = 0;
function test(name, fn) {
  try { fn(); console.log(`  ok  ${name}`); passed++; }
  catch (e) { console.error(`  FAIL  ${name}\n        ${e.message}`); process.exitCode = 1; }
}

const at = (mins) => new Date(Date.now() - mins * 60000).toISOString();

console.log('\na first call is always allowed, and never explains itself');

test('no prior entries means act, with no movement note', () => {
  const d = reentryDecision({ priorEntries: [], currentYesPrice: 30 });
  assert.strictEqual(d.allow, true);
  assert.strictEqual(d.entryNumber, 1);
  assert.strictEqual(d.note, null, 'a first call was handed a "coming back to this" note');
});

console.log('\na second call needs the market to have actually moved');

test('a still market is refused', () => {
  const d = reentryDecision({
    priorEntries: [{ outcome: 'YES', price_at_submission: 30, created_at: at(120) }],
    currentYesPrice: 32,
  });
  assert.strictEqual(d.allow, false);
  assert.match(d.reason, /under the 5pt bar/);
});

test('the bar sits below the movement the live board actually produces', () => {
  // The reason 8 became 5. Production reported crypto markets that had
  // moved 4 and 5 points since the account's own last call, and refused
  // every one. 4 is still noise by this bar; 5 is the smallest move that
  // counts, which is the change.
  const prior = [{ outcome: 'YES', price_at_submission: 30, created_at: at(120) }];
  assert.strictEqual(reentryDecision({ priorEntries: prior, currentYesPrice: 34 }).allow, false,
    'a 4pt move is treated as a real repricing');
  assert.strictEqual(reentryDecision({ priorEntries: prior, currentYesPrice: 35 }).allow, true,
    'a 5pt move is still refused -- the bar did not move');
});

test('a real repricing is allowed and carries a note with both prices in it', () => {
  const d = reentryDecision({
    priorEntries: [{ outcome: 'YES', price_at_submission: 30, created_at: at(120) }],
    currentYesPrice: 44,
  });
  assert.strictEqual(d.allow, true);
  assert.strictEqual(d.entryNumber, 2);
  assert.strictEqual(d.movePts, 14);
  assert.ok(d.note.includes('30c') && d.note.includes('44c'), `note is missing a price: ${d.note}`);
  assert.ok(d.note.includes('+14pt'), `note is missing the move: ${d.note}`);
});

test('movement counts in both directions', () => {
  const d = reentryDecision({
    priorEntries: [{ outcome: 'YES', price_at_submission: 60, created_at: at(120) }],
    currentYesPrice: 44,
  });
  assert.strictEqual(d.allow, true);
  assert.strictEqual(d.movePts, -16);
  assert.ok(d.note.includes('-16pt'), d.note);
});

console.log('\nthe polarity trap this module exists for');

test('a NO-side prior on an unmoved market reports no movement, not a huge one', () => {
  // The thesis argued NO at a moment the market's NO price was 70 --
  // i.e. YES was 30. The market is still at YES 30. Comparing the stored
  // 70 against 30 raw would invent a 40-point move and permit a
  // re-entry on a market that has not moved at all.
  const d = reentryDecision({
    priorEntries: [{ outcome: 'NO', price_at_submission: 70, created_at: at(120) }],
    currentYesPrice: 30,
  });
  assert.strictEqual(d.allow, false, 'a NO-side prior invented movement out of its own polarity');
  assert.strictEqual(d.movePts, 0);
});

test('a NO-side prior still sees a real move when there is one', () => {
  const d = reentryDecision({
    priorEntries: [{ outcome: 'NO', price_at_submission: 70, created_at: at(120) }],
    currentYesPrice: 45,
  });
  assert.strictEqual(d.allow, true);
  assert.strictEqual(d.movePts, 15);
});

test('yesPriceOf flips NO and leaves YES alone', () => {
  assert.strictEqual(yesPriceOf({ outcome: 'NO', price_at_submission: 70 }), 30);
  assert.strictEqual(yesPriceOf({ outcome: 'YES', price_at_submission: 70 }), 70);
  assert.strictEqual(yesPriceOf({ outcome: 'YES', price_at_submission: null }), null);
});

console.log('\nthe cap is a cap');

test('a third entry is the last one allowed by default', () => {
  const two = [
    { outcome: 'YES', price_at_submission: 30, created_at: at(300) },
    { outcome: 'YES', price_at_submission: 45, created_at: at(120) },
  ];
  assert.strictEqual(reentryDecision({ priorEntries: two, currentYesPrice: 70 }).allow, true);
  const three = [...two, { outcome: 'YES', price_at_submission: 70, created_at: at(30) }];
  const d = reentryDecision({ priorEntries: three, currentYesPrice: 95 });
  assert.strictEqual(d.allow, false, 'a fourth entry got through the cap');
  assert.match(d.reason, /cap/);
});

test('the cap and the bar are both configurable', () => {
  const one = [{ outcome: 'YES', price_at_submission: 30, created_at: at(60) }];
  assert.strictEqual(reentryDecision({ priorEntries: one, currentYesPrice: 34 }).allow, false);
  assert.strictEqual(reentryDecision({ priorEntries: one, currentYesPrice: 34 }, { minMovePts: 3 }).allow, true);
  assert.strictEqual(reentryDecision({ priorEntries: one, currentYesPrice: 90 }, { maxEntries: 1 }).allow, false);
});

console.log('\nmovement is measured from the last call, not the first');

test('a price that drifted out and back is not a fresh move', () => {
  // Called at 30, called again at 60, and the market is at 62 now. From
  // the FIRST call that is 32 points; from the last it is 2, and 2 is
  // the honest number -- this account has already priced in the move.
  const d = reentryDecision({
    priorEntries: [
      { outcome: 'YES', price_at_submission: 30, created_at: at(600) },
      { outcome: 'YES', price_at_submission: 60, created_at: at(60) },
    ],
    currentYesPrice: 62,
  });
  assert.strictEqual(d.allow, false);
  assert.strictEqual(d.priorYesPrice, 60, 'movement was measured from the wrong call');
});

console.log('\nbad data refuses rather than guesses');

test('an unreadable current price refuses the re-entry', () => {
  for (const bad of [null, undefined, NaN, 'abc']) {
    const d = reentryDecision({
      priorEntries: [{ outcome: 'YES', price_at_submission: 30, created_at: at(60) }],
      currentYesPrice: bad,
    });
    assert.strictEqual(d.allow, false, `a ${String(bad)} price was allowed through`);
  }
});

test('a prior with no recorded price refuses rather than treating it as zero', () => {
  const d = reentryDecision({
    priorEntries: [{ outcome: 'YES', price_at_submission: null, created_at: at(60) }],
    currentYesPrice: 30,
  });
  assert.strictEqual(d.allow, false, 'a missing prior price was read as 0 and invented a 30pt move');
});

console.log('\nevery re-entry says why, in the handler as well as in theory');

test('an allowed re-entry always carries a note; a refusal never does', () => {
  const allowed = reentryDecision({
    priorEntries: [{ outcome: 'YES', price_at_submission: 30, created_at: at(60) }],
    currentYesPrice: 50,
  });
  assert.ok(allowed.note && allowed.note.length > 40);
  const refused = reentryDecision({
    priorEntries: [{ outcome: 'YES', price_at_submission: 30, created_at: at(60) }],
    currentYesPrice: 31,
  });
  assert.strictEqual(refused.note, null);
});

test('every handler that re-enters actually publishes the note', () => {
  // The obligation is the point of the feature: a second order with no
  // explanation is exactly what the old absolute gate was protecting the
  // board from. A handler that takes the decision and drops `note` would
  // pass every other test in this file.
  const handlers = ['crypto-signal', 'generic-crypto-signal', 'news-signal',
    'finance-signal', 'sports-signal', 'policy-signal'];
  for (const h of handlers) {
    const src = fs.readFileSync(path.join(__dirname, '..', 'agents', `${h}.js`), 'utf8');
    assert.ok(src.includes('reentryCheck') || src.includes('reentryDecision'),
      `${h}.js does not consult the re-entry gate`);
    assert.ok(/\.note/.test(src),
      `${h}.js takes a re-entry decision but never publishes its note -- a silent second order`);
  }
});

console.log(`\n${passed} passed${process.exitCode ? ', SOME FAILED' : ', all green'}\n`);
