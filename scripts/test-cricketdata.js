'use strict';
// CricketData.org: the second provider, used as a settlement cross-check.
//
// The suite opens on the three states crossCheck() has to distinguish,
// because the middle one is a refusal to settle and the third one must
// NOT be: an outage read as a disagreement would freeze every cricket
// market on the board, and a cross-check that takes the platform down
// when it is absent is worse than no cross-check.

const assert = require('assert');
const cd = require('../agents/lib/cricketdata');

let passed = 0;
let attempted = 0;
const check = (name, fn) => {
  attempted += 1;
  try { fn(); passed += 1; console.log(`  ok  ${name}`); }
  catch (e) { process.exitCode = 1; console.log(`  FAIL  ${name}\n        ${e.message}`); }
};

// --- the three states -------------------------------------------------
check('agreement settles, disagreement refuses, absence does not', () => {
  assert.strictEqual(cd.crossCheck(168, 168).state, 'agree');
  assert.strictEqual(cd.crossCheck(168, 168).total, 168);

  const d = cd.crossCheck(168, 171);
  assert.strictEqual(d.state, 'disagree');
  assert.ok(/168/.test(d.reason) && /171/.test(d.reason),
    'the refusal does not name both numbers, so nobody can adjudicate it');

  // THE ONE THAT MATTERS. An unreachable second provider, a spent daily
  // quota and an unidentifiable match all land here, and all three must
  // settle on the primary rather than block.
  assert.strictEqual(cd.crossCheck(168, null).state, 'unavailable');
  assert.strictEqual(cd.crossCheck(168, undefined).state, 'unavailable');
});

check('a second read of zero is a real total, not an absence', () => {
  // Number(null) is 0 and 0 is finite -- the trap this codebase keeps
  // re-shipping. A side bowled out for nought really can happen, and
  // reading it as "no data" would settle a market on one source while
  // claiming it was confirmed.
  assert.strictEqual(cd.crossCheck(0, 0).state, 'agree');
  assert.strictEqual(cd.crossCheck(0, 0).total, 0);
  assert.strictEqual(cd.crossCheck(168, 0).state, 'disagree',
    'a genuine 0 from the second provider was swallowed as unavailable');
});

check('a missing primary is unavailable, never a disagreement', () => {
  // The caller already refuses to settle when the primary is null, so
  // this is belt and braces -- but reading it as `disagree` would turn
  // "the innings is not on the card yet" into a two-provider conflict
  // and send somebody looking for a discrepancy that does not exist.
  assert.strictEqual(cd.crossCheck(null, 168).state, 'unavailable');
  assert.strictEqual(cd.crossCheck(undefined, 168).state, 'unavailable');
});

// --- identifying the match ---------------------------------------------
const LIST = [
  { id: 'a1', dateTimeGMT: '2026-12-26T08:00:00', teams: ['Sydney Sixers', 'Sydney Thunder'] },
  { id: 'b2', dateTimeGMT: '2026-12-26T12:00:00', teams: ['Sydney Thunder', 'Perth Scorchers'] },
  { id: 'c3', dateTimeGMT: '2026-12-27T08:00:00', teams: ['Sydney Sixers', 'Sydney Thunder'] },
];

check('both sides and the date must match, or it returns null', () => {
  // The two providers share no ids, so a cross-check has to find the
  // match before it can compare a number -- and a WRONG match compared
  // confidently is worse than no cross-check at all.
  assert.strictEqual(
    cd.matchIdFor(LIST, { date: '2026-12-26', teamNames: ['Sydney Sixers', 'Sydney Thunder'] }),
    'a1');
  assert.strictEqual(
    cd.matchIdFor(LIST, { date: '2026-12-27', teamNames: ['Sydney Sixers', 'Sydney Thunder'] }),
    'c3', 'the date is not narrowing a repeated fixture');
  assert.strictEqual(
    cd.matchIdFor(LIST, { date: '2026-12-26', teamNames: ['Perth Scorchers', 'Sydney Thunder'] }),
    'b2');
});

check('an ambiguous identification refuses rather than guessing', () => {
  // "Sydney" matches three teams in the BBL. Two candidates means the
  // identification is a coin flip between two real matches, which is the
  // failure this module exists to prevent.
  assert.strictEqual(cd.matchIdFor(LIST, { date: '2026-12-26', teamNames: ['Sydney', 'Sydney'] }), null);
  // One side named is not an identification either.
  assert.strictEqual(cd.matchIdFor(LIST, { date: '2026-12-26', teamNames: ['Sydney Thunder'] }), null);
  assert.strictEqual(cd.matchIdFor(LIST, { teamNames: [] }), null);
  assert.strictEqual(cd.matchIdFor(null, { teamNames: ['a', 'b'] }), null);
});

check('the derby problem: Sixers must not match Thunder', () => {
  // teammatch.js's rule, and just as real in cricket as in football.
  // Shared-token sides in one league are ordinary, and every naive
  // matcher -- substring, token overlap, longest common prefix -- picks
  // either one happily.
  assert.ok(cd.tokensMatch('sydney sixers', 'sydney sixers inning 1'));
  assert.ok(!cd.tokensMatch('sydney sixers', 'sydney thunder inning 1'),
    'the Sixers matched the Thunder -- a cross-check would compare the wrong innings');
  // A prefix of 3+ is allowed so an abbreviated name still resolves.
  assert.ok(cd.tokensMatch('syd sixers', 'sydney sixers'));
  assert.ok(!cd.tokensMatch('x', 'sydney sixers'), 'a single character matched a full name');
});

// --- reading the scorecard ---------------------------------------------
check('the FIRST innings for a side, null never 0', () => {
  const sc = {
    scorecard: [
      { inning: 'Sydney Sixers Inning 1', r: 168 },
      { inning: 'Sydney Thunder Inning 1', r: 171 },
      { inning: 'Sydney Sixers Inning 2', r: 95 },
    ],
  };
  assert.strictEqual(cd.firstInningsTotalFrom(sc, 'Sydney Sixers'), 168,
    'it took the wrong innings for a side that batted twice');
  assert.strictEqual(cd.firstInningsTotalFrom(sc, 'Sydney Thunder'), 171);
  assert.strictEqual(cd.firstInningsTotalFrom(sc, 'Perth Scorchers'), null);
});

check('an unreadable total is null, so the cross-check reads unavailable', () => {
  // A blank, a missing key and an unparseable value are all "we cannot
  // see it", and reading any of them as 0 would manufacture a
  // disagreement against a real primary and block a settlement that
  // should have gone through.
  for (const runs of [null, undefined, '', 'DNB', {}]) {
    const sc = { scorecard: [{ inning: 'Hobart Hurricanes Inning 1', r: runs }] };
    assert.strictEqual(cd.firstInningsTotalFrom(sc, 'Hobart Hurricanes'), null,
      `a runs value of ${JSON.stringify(runs)} was read as a real total`);
  }
  // And a genuine nought still reads as nought.
  assert.strictEqual(
    cd.firstInningsTotalFrom({ scorecard: [{ inning: 'Hobart Hurricanes Inning 1', r: 0 }] },
      'Hobart Hurricanes'), 0);
});

check('an empty or absent scorecard yields null, not a number', () => {
  assert.strictEqual(cd.firstInningsTotalFrom({}, 'Sydney Sixers'), null);
  assert.strictEqual(cd.firstInningsTotalFrom({ scorecard: [] }, 'Sydney Sixers'), null);
  assert.strictEqual(cd.firstInningsTotalFrom(null, 'Sydney Sixers'), null);
  assert.strictEqual(cd.firstInningsTotalFrom({ scorecard: [{ inning: 'x', r: 1 }] }, ''), null);
});

// --- quota --------------------------------------------------------------
check('the remaining daily budget is read, not guessed', () => {
  // 100/day is the entire reason this is a cross-check and not a feed,
  // so a resolver that knows it has no budget can say so instead of
  // throwing at the point of failure.
  assert.deepStrictEqual(cd.quotaFrom({ info: { hitsToday: 12, hitsLimit: 100 } }),
    { used: 12, limit: 100, remaining: 88 });
  assert.deepStrictEqual(cd.quotaFrom({ info: { hitsToday: 140, hitsLimit: 100 } }),
    { used: 140, limit: 100, remaining: 0 }, 'an overshoot produced a negative budget');
  assert.strictEqual(cd.quotaFrom({}), null, 'an absent quota was invented');
  assert.strictEqual(cd.quotaFrom({ info: { hitsToday: 'x' } }), null);
});

// --- the resolver's own wiring -------------------------------------------
check('every cross-check failure path is unavailable, never disagree', () => {
  // The call site treats `disagree` as a refusal to settle. If any error
  // path produced it, one provider's outage would freeze every cricket
  // market -- so the mapping is asserted on the real function rather
  // than trusted to the comment above it.
  const src = require('fs').readFileSync(`${__dirname}/../agents/cricket-factory.js`, 'utf8');
  const i = src.indexOf('async function crossCheckTotal');
  assert.ok(i > 0, 'crossCheckTotal is not extracted -- a rule inside a fetch loop cannot be scored');
  const body = src.slice(i, src.indexOf('\n}', i));
  const states = [...body.matchAll(/state:\s*'(\w+)'/g)].map((m) => m[1]);
  assert.ok(states.length >= 2, `only ${states.length} states found -- the scan is reading nothing`);
  assert.deepStrictEqual([...new Set(states)], ['unavailable'],
    `crossCheckTotal can return ${[...new Set(states)].join('/')} -- any state but `
    + 'unavailable on a failure path freezes the board when the provider is down');
  assert.ok(/catch \(err\)/.test(body), 'a thrown second provider is not caught');
});

check('the match list is fetched once a run, not once a market', () => {
  const src = require('fs').readFileSync(`${__dirname}/../agents/cricket-factory.js`, 'utf8');
  assert.ok(/_matchListCache/.test(src),
    'the match list is not cached -- the 100/day budget is the reason this is a cross-check');
  assert.ok(/if \(!_matchListCache\)/.test(src), 'the cache is declared and never consulted');
});

check('the cross-check result is published, not merely computed', () => {
  // A cross-check nobody can see is an assertion. The resolution evidence
  // has to say whether this number was confirmed by a second provider or
  // settled on one source alone.
  const src = require('fs').readFileSync(`${__dirname}/../agents/cricket-factory.js`, 'utf8');
  assert.ok(/cross_check:\s*cross\.state/.test(src),
    'the cross-check state never reaches the published resolution evidence');
  assert.ok(/cross_check_note/.test(src), 'the reason is computed and never published');
});

check('a disagreement throws rather than settling either way', () => {
  const src = require('fs').readFileSync(`${__dirname}/../agents/cricket-factory.js`, 'utf8');
  const i = src.indexOf("cross.state === 'disagree'");
  assert.ok(i > 0, 'the resolver does not act on a disagreement at all');
  assert.ok(/throw new Error\(cross\.reason\)/.test(src.slice(i, i + 400)),
    'a disagreement does not stop the settlement');
  // And it must happen BEFORE the outcome is computed, or a wrong payout
  // is already proposed by the time anyone objects.
  assert.ok(i < src.indexOf('const outcome = total >='),
    'the cross-check runs after the outcome is decided, which is too late');
});

// --- the client's own posture --------------------------------------------
check('it retries transport, refuses to retry a bad key, and never fakes a quiet league', () => {
  const src = require('fs').readFileSync(`${__dirname}/../agents/lib/cricketdata.js`, 'utf8');
  // openmeteo.js copied gdelt's throttle and left its retry behind, and
  // the first transient reset cost a whole agent's run.
  assert.ok(/RETRYABLE/.test(src) && /ATTEMPTS/.test(src), 'no retry loop');
  assert.ok(!/RETRYABLE = new Set\(\[[^\]]*40[13]/.test(src),
    'a 401/403 is retryable -- asking three times cannot fix a wrong key');
  // faa.js's rule: an empty array here would claim no match has a
  // scorecard, which this module is never entitled to say.
  assert.ok(/no data key/.test(src), 'a missing data key does not throw');
  assert.ok(/apikey=\*\*\*/.test(src), 'the api key is not masked in a thrown error');
});

if (attempted < 13) {
  process.exitCode = 1;
  console.log(`\n  only ${attempted} checks ran -- the suite was cut short`);
}
console.log(`\n  ${passed} passed${process.exitCode ? ', SOME FAILED' : ', all green'}\n`);
