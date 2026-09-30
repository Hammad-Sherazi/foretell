// scripts/test-congress.js
//
// Tests for the floor-vote detection in agents/lib/congress.js.
//
//   node scripts/test-congress.js
//
// The regression: a market asking "will HR 1693 get a floor vote within
// 10 days" resolved on `bill.latestAction` alone. A bill that passes the
// House on day 3 gets "Received in the Senate and referred to the
// Committee on the Judiciary" as its latest action on day 4 -- the
// ordinary next step -- so on day 10 the market read the referral and
// resolved NO despite the vote. The vote was in the action history the
// code never fetched.
//
// Action texts below are realistic congress.gov phrasings. The HTTP
// call itself (billActions) is not covered -- it needs live network and
// is documented in congress.js as unverified against the real API.

const assert = require('assert');
const { isFloorVote, firstFloorVoteSince, looksLikeARecordedVote } = require('../agents/lib/congress');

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

test('a vote followed by a routine referral is still found', () => {
  // Exactly the shape that resolved NO in production.
  const actions = [
    { actionDate: '2026-09-01', text: 'Introduced in House' },
    { actionDate: '2026-09-02', text: 'Referred to the House Committee on the Judiciary.' },
    { actionDate: '2026-09-04', text: 'Passed/agreed to in House: On motion to suspend the rules and pass the bill Agreed to by the Yeas and Nays: 415 - 3.' },
    { actionDate: '2026-09-05', text: 'Received in the Senate and referred to the Committee on the Judiciary.' },
  ];
  const vote = firstFloorVoteSince(actions, '2026-08-31');
  assert.ok(vote, 'the day-4 floor vote should be found');
  assert.strictEqual(vote.actionDate, '2026-09-04');

  // And the old approach — reading only the last action — gets it wrong.
  assert.strictEqual(looksLikeARecordedVote(actions[actions.length - 1].text), false,
    'the trailing referral must not read as a vote');
});

console.log('\nwhat counts as a floor vote');

test('recorded roll-call passage counts', () => {
  assert.ok(isFloorVote({ text: 'Passed/agreed to in House: On passage Passed by recorded vote: 220 - 210.' }));
  assert.ok(isFloorVote({ text: 'Passed Senate with an amendment by Yea-Nay Vote. 68 - 32.' }));
});

test('an explicit recordedVotes entry counts regardless of wording', () => {
  assert.ok(isFloorVote({ text: 'Something congress.gov phrased unusually', recordedVotes: [{ rollNumber: 412 }] }));
});

test('failure on the floor counts -- the question is whether a vote happened', () => {
  assert.ok(isFloorVote({ text: 'Failed of passage in House under suspension of the rules by recorded vote: 190 - 235.' }));
});

test('committee activity does not count', () => {
  assert.strictEqual(isFloorVote({ text: 'Committee Agreed to Seek Consideration Under Suspension of the Rules.' }), false);
  assert.strictEqual(isFloorVote({ text: 'Ordered to be Reported by the Yeas and Nays: 25 - 19.' }), false,
    'a committee vote is not a floor vote even when it is recorded');
});

test('routine non-vote actions do not count', () => {
  for (const text of [
    'Introduced in House',
    'Referred to the House Committee on Energy and Commerce.',
    'Received in the Senate and referred to the Committee on Finance.',
    'Held at the desk.',
    'Passed over without prejudice.',
    'Sponsor introductory remarks on measure.',
  ]) {
    assert.strictEqual(isFloorVote({ text }), false, `"${text}" should not read as a floor vote`);
  }
});

console.log('\nthe window bound');

test('a vote from before the market opened does not count', () => {
  // A bill that already passed the House, then had a market opened on it
  // later, must resolve NO -- the vote did not happen "within N days".
  const actions = [
    { actionDate: '2026-07-10', text: 'Passed/agreed to in House: On passage Passed by recorded vote: 300 - 120.' },
    { actionDate: '2026-09-05', text: 'Received in the Senate and referred to the Committee on Finance.' },
  ];
  assert.strictEqual(firstFloorVoteSince(actions, '2026-09-01'), null,
    'a vote two months before the market opened must not resolve it YES');
});

test('a vote on the day the market opened counts', () => {
  const actions = [{ actionDate: '2026-09-01', text: 'Passed Senate by Yea-Nay Vote. 60 - 40.' }];
  assert.ok(firstFloorVoteSince(actions, '2026-09-01'), 'same-day vote is inside the window');
});

test('with no bound at all, any floor vote counts', () => {
  const actions = [{ actionDate: '2020-01-01', text: 'Passed Senate by Yea-Nay Vote. 60 - 40.' }];
  assert.ok(firstFloorVoteSince(actions, null));
  assert.ok(firstFloorVoteSince(actions, 'not-a-date'), 'an unparseable bound degrades to no bound');
});

test('an action with no usable date cannot be shown to be inside the window', () => {
  const actions = [{ text: 'Passed Senate by Yea-Nay Vote. 60 - 40.' }];
  assert.strictEqual(firstFloorVoteSince(actions, '2026-09-01'), null);
});

console.log('\ninput tolerance');

test('empty and malformed inputs return null rather than throwing', () => {
  assert.strictEqual(firstFloorVoteSince([], '2026-09-01'), null);
  assert.strictEqual(firstFloorVoteSince(null, '2026-09-01'), null);
  assert.strictEqual(firstFloorVoteSince(undefined, null), null);
  assert.strictEqual(isFloorVote(null), false);
  assert.strictEqual(isFloorVote({}), false);
});

console.log(`\n${passed} passed${process.exitCode ? ', SOME FAILED' : ', all green'}\n`);
