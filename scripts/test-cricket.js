'use strict';
// Offline tests for agents/lib/cricket.js.
//
// The HTTP layer has never run and cannot from here. Everything below is
// the parsing and the no-result handling -- which is the part that
// decides whether a market settles on a match that did not finish.

const assert = require('assert');
const c = require('../agents/lib/cricket');

let pass = 0, attempted = 0;
function check(name, fn) {
  attempted += 1;
  return Promise.resolve().then(fn).then(
    () => { console.log(`  ok  ${name}`); pass += 1; },
    (err) => { console.log(`  FAIL  ${name}\n        ${err.message}`); process.exitCode = 1; });
}

function stub(body) {
  const real = global.fetch;
  global.fetch = async () => ({
    ok: true, status: 200,
    headers: { get: () => 'application/json' },
    json: async () => body, text: async () => JSON.stringify(body),
  });
  return () => { global.fetch = real; };
}

const HOUR = 3600e3;
const fx = (over) => ({
  id: 101, starting_at: new Date(Date.now() + over * HOUR).toISOString(),
  league_id: 5, league: { name: 'Big Bash League' },
  localteam: { name: 'Sydney Sixers' }, visitorteam: { name: 'Perth Scorchers' },
  localteam_id: 1, visitorteam_id: 2, status: 'NS',
});

(async () => {
  // --- the no-result rule, which is why this file exists ---------------
  await check('an abandoned match is NOT read as a result, whatever the scorecard says', () => {
    // docs/strategy-cricket.md §2.2: a reported 5-9% of T20s end with no
    // result, and a no-result is neither YES nor NO. An abandoned match
    // can carry a complete-looking scorecard, so the status is checked
    // BEFORE any score is read -- the same ordering agents/lib/sports.js
    // uses for every sport.
    for (const note of ['Match abandoned due to rain', 'No result', 'Washed out',
                        'Called off', 'Cancelled']) {
      assert.strictEqual(c.isNoResult({ note }), true, note);
    }
  });
  await check('an ordinary finished match is not mistaken for an abandonment', () => {
    assert.strictEqual(c.isNoResult({ status: 'Finished', note: 'Sixers won by 6 wickets' }), false);
    assert.strictEqual(c.isNoResult({ status: 'NS' }), false);
    assert.strictEqual(c.isNoResult({}), false);
  });
  await check('producedAResult has THREE states, never two', () => {
    // Collapsing "not finished yet" into false would settle a market on a
    // match still being played.
    assert.strictEqual(c.producedAResult({ noResult: true, finished: true }), false);
    assert.strictEqual(c.producedAResult({ noResult: false, finished: true }), true);
    assert.strictEqual(c.producedAResult({ noResult: false, finished: false }), null,
      'a match still in progress reported a definite answer');
    assert.strictEqual(c.producedAResult(null), null);
  });

  // --- totals, which is the market that survives a no-result -----------
  await check('a first-innings total reads the FIRST innings, not the highest', () => {
    const f = { innings: [
      { teamId: 1, inning: 2, score: 180 },
      { teamId: 1, inning: 1, score: 95 },
      { teamId: 2, inning: 1, score: 150 },
    ]};
    assert.strictEqual(c.firstInningsTotal(f, 1), 95, 'picked the wrong innings');
    assert.strictEqual(c.firstInningsTotal(f, 2), 150);
  });
  await check('an unreadable total is null, never 0', () => {
    // A team bowled out for 0 and a team whose innings we cannot see are
    // different facts. Number(null) is 0 and 0 is finite -- the trap
    // persona.js shipped as "has this at 0c".
    assert.strictEqual(c.firstInningsTotal({ innings: [] }, 1), null);
    assert.strictEqual(c.firstInningsTotal({ innings: [{ teamId: 1, score: null }] }, 1), null);
    assert.strictEqual(c.firstInningsTotal(null, 1), null);
    assert.strictEqual(c.firstInningsTotal({ innings: [{ teamId: 1, inning: 1, score: 0 }] }, 1), 0,
      'a real zero was discarded');
  });

  // --- shape handling --------------------------------------------------
  await check('a response with no data key throws rather than reading as empty', () => {
    // "No cricket is being played anywhere" is a claim this module is
    // never entitled to make, and an empty array reads exactly like it.
    return (async () => {
      const restore = stub({ error: 'bad token' });
      try {
        await c.upcomingFixtures({ apiKey: 'x' });
        assert.fail('a response with no data key returned a fixture list');
      } catch (e) {
        assert.match(e.message, /no data key/);
      } finally { restore(); }
    })();
  });
  await check('a genuinely empty list is a real answer', () => {
    return (async () => {
      const restore = stub({ data: [] });
      try { assert.deepStrictEqual(await c.upcomingFixtures({ apiKey: 'x' }), []); }
      finally { restore(); }
    })();
  });
  await check('only FUTURE fixtures come back', () => {
    // A factory opening a market on a match that has already started is
    // opening one whose answer is partly known.
    return (async () => {
      const restore = stub({ data: [fx(-2), fx(5), fx(30)] });
      try {
        const out = await c.upcomingFixtures({ apiKey: 'x' });
        assert.strictEqual(out.length, 2, 'a past fixture was returned');
      } finally { restore(); }
    })();
  });
  await check('the api token never reaches an error message', () => {
    // It travels in the query string, so an error built from the URL
    // would leak it into last_result, which an operator can read.
    return (async () => {
      const real = global.fetch;
      global.fetch = async () => ({
        ok: false, status: 401,
        headers: { get: () => 'application/json' },
        json: async () => ({}), text: async () => 'unauthorised',
      });
      try {
        await c.upcomingFixtures({ apiKey: 'SUPERSECRETTOKEN' });
        assert.fail('a 401 did not throw');
      } catch (e) {
        assert.ok(!e.message.includes('SUPERSECRETTOKEN'),
          `the token is in the error: ${e.message}`);
      } finally { global.fetch = real; }
    })();
  });
  await check('a missing api token is refused at the door', () => {
    return (async () => {
      try { await c.upcomingFixtures({}); assert.fail('ran with no token'); }
      catch (e) { assert.match(e.message, /api token/); }
    })();
  });
  await check('it throttles itself rather than bursting', () => {
    assert.ok(c.MIN_GAP_MS >= 1000 && c.MIN_GAP_MS < 5000,
      `${c.MIN_GAP_MS}ms is either a burst or copied from a source with a different limit`);
  });

  await check('the no-result phrases are ONE definition, not two that can drift', () => {
    // Two regexes that must agree is this codebase's signature defect.
    // An abandonment reads the same whether it is cricket or soccer, so
    // there is one and a test asserts it is the SAME OBJECT -- a copy
    // that happens to be identical today would pass a string comparison
    // and still fork tomorrow.
    const sports = require('../agents/lib/sports');
    assert.strictEqual(c.NO_RESULT_RE, sports.NO_RESULT,
      'cricket.js has its own copy of the no-result phrases');
  });

  await check('"called off" is covered, which it was not before', () => {
    // A real phrasing that the live sports regex MISSED: a match called
    // off would have been read as having a result, and if the card
    // carried stale scores it would have settled on them. Found while
    // writing this client, and fixed in the shared definition.
    const sports = require('../agents/lib/sports');
    for (const t of ['called off', 'Match called off', 'abandonment', 'match void']) {
      assert.ok(sports.NO_RESULT.test(t), `"${t}" is not recognised as a no-result`);
    }
    // And the inflections, which a trailing \\b on the stem would miss.
    for (const t of ['abandoned', 'abandonment', 'Match abandoned due to rain']) {
      assert.ok(sports.NO_RESULT.test(t), `"${t}" is not recognised`);
    }
    // It must still not fire on an ordinary result.
    for (const t of ['Sixers won by 6 wickets', 'Match tied', 'England won by 100 runs']) {
      assert.ok(!sports.NO_RESULT.test(t), `"${t}" was wrongly read as a no-result`);
    }
  });

  if (attempted < 13) {
    console.log(`  FAIL  only ${attempted} checks attempted -- the suite was cut short`);
    process.exitCode = 1;
  }
  console.log(`\n  ${pass} passed${process.exitCode ? ', SOME FAILED' : ', all green'}`);
})();
