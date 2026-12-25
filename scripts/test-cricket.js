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

  // --- the factory's own judgement, offline ----------------------------
  await check('the threshold comes from the OBSERVED record, not a fitted curve', () => {
    // Runs are not Poisson arrivals: heavily skewed, long right tail,
    // hard floor, and variance nothing like the mean -- a side averaging
    // 160 does not have an sd of 12.6. The empirical distribution needs
    // no distributional assumption at all, which is the honest choice
    // when we have 12 innings and no model of the pitch.
    const f = require('../agents/cricket-factory');
    const cfg = { min_sample: 8, min_target: 0.5, max_target: 0.5 };
    const sample = [142, 168, 155, 189, 131, 176, 160, 149, 205, 138, 171, 154];
    const r = f.marketFor(sample, cfg, () => 0);
    assert.ok(!r.skip, r.skip);
    // The published probability must be the REAL exceedance of the bar
    // actually chosen, recomputed from the sample -- not the target that
    // was asked for. A runs bar is an integer and a sample is lumpy.
    const actual = sample.filter((v) => v >= r.threshold).length / sample.length;
    assert.strictEqual(r.probability, actual,
      'the published price does not describe the question that was minted');
  });

  await check('a threshold at a rail is refused', () => {
    // A question with an obvious answer is what Phase 7 exists to stop
    // minting, and a bar below every innings ever played is exactly that.
    const f = require('../agents/cricket-factory');
    const cfg = { min_sample: 4, min_target: 0.99, max_target: 0.99 };
    const r = f.marketFor([150, 151, 152, 153, 154, 155], cfg, () => 0);
    if (!r.skip) {
      assert.ok(r.probability > 0.05 && r.probability < 0.95,
        `priced a near-certain question at ${r.probability}`);
    }
  });

  await check('too thin a sample, and no spread at all, are both refused', () => {
    const f = require('../agents/cricket-factory');
    const cfg = { min_sample: 8, min_target: 0.3, max_target: 0.7 };
    assert.match(f.marketFor([150, 160], cfg, () => 0.5).skip, /too few/);
    assert.match(f.marketFor(Array(10).fill(150), cfg, () => 0.5).skip, /no spread/);
    assert.match(f.marketFor([], cfg, () => 0.5).skip, /too few/);
  });

  await check('unreadable innings are dropped, not counted as 0', () => {
    // A team bowled out for 0 and a team whose innings we cannot read are
    // different facts, and a null read as 0 would drag every threshold
    // down. The trap persona.js shipped as "has this at 0c".
    const f = require('../agents/cricket-factory');
    const cfg = { min_sample: 4, min_target: 0.5, max_target: 0.5 };
    const withNulls = f.marketFor([150, null, 160, undefined, 170, '', 180, 'x', 190], cfg, () => 0);
    const clean = f.marketFor([150, 160, 170, 180, 190], cfg, () => 0);
    assert.strictEqual(withNulls.sampleSize, 5, 'a null was counted as an innings');
    assert.strictEqual(withNulls.threshold, clean.threshold,
      'nulls changed the threshold, so they were read as real scores');
  });

  await check('a total settles on what the side did, and an unreadable card settles nothing', () => {
    const f = require('../agents/cricket-factory');
    const at = (score, over) => ({ innings: score === null ? [] : [{ teamId: 1, inning: 1, score }], finished: false, noResult: false, ...over });
    assert.strictEqual(f.totalOutcome(at(150), 1, 150).outcome, 'YES', 'exactly N is "at least N"');
    assert.strictEqual(f.totalOutcome(at(120), 1, 150).outcome, null, 'a side still batting was settled as short');
    assert.strictEqual(f.totalOutcome(at(120, { finished: true }), 1, 150).outcome, 'NO');
    assert.strictEqual(f.totalOutcome(at(null, { finished: true }), 1, 150).outcome, null, 'a missing score was settled');
    assert.strictEqual(f.totalOutcome(at(null, { noResult: true }), 1, 150).outcome, 'NO', 'the question says an abandoned match is NO');
  });

  await check('a winner needs a named winner, and the feed must agree with itself', () => {
    const f = require('../agents/cricket-factory');
    const fx = (o) => ({ home: 'Sydney Sixers', away: 'Perth Scorchers', finished: true, noResult: false, note: '', winnerId: null, ...o });
    assert.strictEqual(f.winnerOutcome(fx({ winnerId: 1, note: 'Sydney Sixers won by 6 wickets' }), 1), 'YES');
    assert.strictEqual(f.winnerOutcome(fx({ winnerId: '2' }), 1), 'NO');
    assert.strictEqual(f.winnerOutcome(fx({ winnerId: 1, note: 'Perth Scorchers won by 4 runs' }), 1), null, 'the id and the sentence disagree');
    assert.strictEqual(f.winnerOutcome(fx({}), 1), null, 'no winner named is not a loss');
    assert.strictEqual(f.winnerOutcome(fx({ note: 'Match tied' }), 1), 'NO');
    assert.strictEqual(f.winnerOutcome(fx({ finished: false, noResult: true }), 1), 'NO');
    assert.strictEqual(f.winnerOutcome(fx({ finished: false, winnerId: 1 }), 1), null);
  });

  await check('a market opened under the void rule pays 50/50 when the match has no answer', () => {
    const f = require('../agents/cricket-factory');
    const start = '2026-12-26T08:00:00Z';
    const p = { no_result: 'void', starts_at: start };
    const at = (h) => Date.parse(start) + h * 3600e3;
    const fx = (o) => ({ home: 'Sydney Sixers', away: 'Perth Scorchers', finished: true, noResult: false, note: '', status: 'Finished', winnerId: null, ...o });
    assert.strictEqual(f.winnerOutcome(fx({ noResult: true, status: 'Aban.' }), 1, p, at(6)), 'VOID', 'abandoned');
    assert.strictEqual(f.winnerOutcome(fx({ noResult: true, status: 'Cancl.' }), 1, p, at(6)), 'VOID', 'cancelled');
    assert.strictEqual(f.winnerOutcome(fx({ note: 'Match tied' }), 1, p, at(6)), 'VOID', 'a tie with no super over');
    assert.strictEqual(f.winnerOutcome(fx({ winnerId: 1, note: 'Match tied (Sydney Sixers won the super over)' }), 1, p, at(6)), 'YES',
      'a super over decides it');
    assert.strictEqual(f.winnerOutcome(fx({ winnerId: 2, note: 'Perth Scorchers won by 9 runs (DLS method)' }), 1, p, at(6)), 'NO',
      'a reduced-overs result counts');
    // Postponed: the match gets 48 hours to be played before it voids.
    const postponed = fx({ finished: false, noResult: true, status: 'Postp.' });
    assert.strictEqual(f.winnerOutcome(postponed, 1, p, at(12)), null, 'voided a postponed match inside its 48 hours');
    assert.strictEqual(f.winnerOutcome(postponed, 1, p, at(49)), 'VOID', 'a match postponed past 48 hours stayed open');
    // The runs market: a side already past N keeps its YES; one short of
    // it in an abandoned match voids; short of it in a real result is NO.
    const inn = (score, o) => ({ innings: [{ teamId: 1, inning: 1, score }], finished: true, noResult: false, status: 'Finished', note: '', ...o });
    assert.strictEqual(f.totalOutcome(inn(160, { noResult: true, status: 'Aban.' }), 1, 150, p, at(6)).outcome, 'YES');
    assert.strictEqual(f.totalOutcome(inn(90, { noResult: true, status: 'Aban.' }), 1, 150, p, at(6)).outcome, 'VOID');
    assert.strictEqual(f.totalOutcome(inn(140), 1, 150, p, at(6)).outcome, 'NO');
  });

  await check('a market opened before the void rule keeps the NO its own text promised', () => {
    const f = require('../agents/cricket-factory');
    const fx = { home: 'A', away: 'B', finished: false, noResult: true, status: 'Aban.', note: '', winnerId: null, innings: [] };
    assert.strictEqual(f.winnerOutcome(fx, 1, {}), 'NO');
    assert.strictEqual(f.totalOutcome(fx, 1, 150, {}).outcome, 'NO');
  });

  await check('every new cricket market says how a void pays and carries the flag that settles it', () => {
    const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'agents', 'cricket-factory.js'), 'utf8');
    const flags = src.match(/no_result: 'void'/g) || [];
    assert.strictEqual(flags.length, 2, `expected the flag on both specs, found ${flags.length}`);
    const pays = src.match(/every share pays 50c/g) || [];
    assert.strictEqual(pays.length, 2, `both descriptions must state the 50/50 rule, found ${pays.length}`);
  });

  await check('the better side is favoured, and rain is in the price', () => {
    const f = require('../agents/cricket-factory');
    const m = (h, a, w, noResult = false) => ({ homeId: h, awayId: a, winnerId: noResult ? null : w, noResult });
    const strong = Array.from({ length: 10 }, (_, i) => m(1, 3, i < 8 ? 1 : 3));
    const weak = Array.from({ length: 10 }, (_, i) => m(2, 4, i < 3 ? 2 : 4));
    const r = f.winnerRead([...strong, ...weak], 1, 2);
    assert.ok(r.probability > 0.65 && r.probability < 0.9, `priced at ${r.probability}`);
    const wet = f.winnerRead([...strong, ...weak, ...Array.from({ length: 8 }, () => m(5, 6, null, true))], 1, 2);
    assert.ok(wet.winChance < r.winChance - 0.1, 'washed-out matches did not lower the chance of a win');
    assert.ok(wet.probability < r.probability, 'more washouts did not pull a favourite toward 50c');
    // A void pays half to BOTH contracts, so the two sides' prices sum to
    // exactly one dollar. Under the old rule they summed to 1 - washed and
    // the missing share was a free NO for whoever sold the favourite.
    const mirror = f.winnerRead([...strong, ...weak], 2, 1);
    assert.ok(Math.abs(r.probability + mirror.probability - 1) < 1e-9, 'the two sides do not add up to 100c');
    assert.ok(Math.abs(r.probability - f.voidValue(r.winChance / (1 - r.washed), r.washed)) < 1e-9);
    assert.match(f.winnerRead(strong, 1, 2).skip, /too few/);
  });

  await check('the feed is asked for dates, and ignoring them is an error', async () => {
    const real = global.fetch; let url;
    const reply = (rows) => { global.fetch = async (u) => { url = String(u); const b = { data: rows, meta: { last_page: 1 } }; return { ok: true, status: 200, headers: { get: () => null }, json: async () => b, text: async () => JSON.stringify(b) }; }; };
    try {
      reply([fx(5)]);
      assert.strictEqual((await c.upcomingFixtures({ apiKey: 'x', leagueIds: [5] })).length, 1);
      assert.match(url, /filter\[starts_between\]=\d{4}-\d\d-\d\d,\d{4}-\d\d-\d\d/);
      reply([{ ...fx(0), starting_at: '2018-01-01T00:00:00Z' }]);
      await assert.rejects(c.upcomingFixtures({ apiKey: 'x' }), /date filter was ignored/);
    } finally { global.fetch = real; }
  });

  await check('the feed\'s short forms of abandoned are understood', () => {
    for (const status of ['Aban.', 'Cancl.', 'Postp.']) assert.strictEqual(c.isNoResult({ status }), true, status);
  });


  // --- the second read: the bowling end --------------------------------
  await check('the signal prices the same market from the opponent, not the batting side', () => {
    // This is the whole reason cricket-signal exists separately. The
    // factory reads the batting side's own totals and ignores who is
    // bowling; this reads what sides have actually scored against that
    // attack. A strong batting side facing the best attack is exactly
    // where the two diverge, and match_mint needs a YES bid and a NO bid
    // summing to 100 -- agreement never supplies one.
    const s = require('../agents/cricket-signal');
    const cfg = { min_sample: 6, min_gap_pts: 6 };
    const conceded = [120, 135, 142, 118, 155, 129, 147, 133];
    const read = s.concessionRead(conceded, 150, cfg);
    assert.strictEqual(read.cleared, 1, 'one of eight innings cleared 150');
    assert.strictEqual(read.probability, 0.125);
    assert.strictEqual(read.median, 135);
  });

  await check('an unreadable innings is dropped, never counted as a duck', () => {
    const s = require('../agents/cricket-signal');
    const cfg = { min_sample: 4, min_gap_pts: 6 };
    const dirty = s.concessionRead([150, null, 160, undefined, 170, '', 180], 165, cfg);
    const clean = s.concessionRead([150, 160, 170, 180], 165, cfg);
    assert.strictEqual(dirty.sampleSize, 4, 'a null was counted as an innings');
    assert.strictEqual(dirty.probability, clean.probability,
      'nulls moved the probability, so they were read as real scores');
  });

  await check('too thin a record refuses to call at all', () => {
    // Two innings against an attack is not a record, and a confident
    // read off it is worse than no read.
    const s = require('../agents/cricket-signal');
    const cfg = { min_sample: 6, min_gap_pts: 6 };
    const read = s.concessionRead([140, 150], 145, cfg);
    assert.match(read.skip, /too thin/);
  });

  await check('the signal creates no markets and holds no way to', () => {
    // It reacts to what the factory opened. A capability nothing needs
    // is a capability nobody audits (schema_v53).
    const src = require('fs').readFileSync(`${__dirname}/../agents/cricket-signal.js`, 'utf8');
    for (const forbidden of ['createTemplatedMarket', 'proposeResolution', 'propose_market']) {
      assert.ok(!src.includes(forbidden),
        `cricket-signal reaches for ${forbidden} -- it is a signal agent, not a factory`);
    }
  });

  await check('it collects what the attack GAVE UP, not what it scored', () => {
    // THE FALSIFICATION THAT DID NOT FIRE. Inverting the side test inside
    // the fetch loop -- one character, === for !== -- makes this agent
    // read the opponent's own batting instead, which is the factory's
    // read under this agent's byline, so the two would agree by
    // construction and the category could never produce a two-sided
    // book. Nothing caught it until the selection came out of the loop.
    const s = require('../agents/cricket-signal');
    const fx = { homeId: 7, awayId: 9, finished: true };
    // The attack is team 9. Team 7 made 180 against them; team 9 made 95.
    const readTotal = (f, side) => (String(side) === '7' ? 180 : 95);
    assert.deepStrictEqual(s.concededIn(fx, 9, readTotal), [180],
      'it collected the attack\'s own innings instead of what it conceded');
    assert.deepStrictEqual(s.concededIn(fx, 7, readTotal), [95],
      'reading from the other end gives the other number');
  });

  await check('an innings it cannot read is omitted, not pushed as a null', () => {
    const s = require('../agents/cricket-signal');
    const fx = { homeId: 7, awayId: 9, finished: true };
    assert.deepStrictEqual(s.concededIn(fx, 9, () => null), [],
      'an unreadable innings reached the sample');
    assert.deepStrictEqual(s.concededIn({ homeId: 7 }, 9, () => 150), [150],
      'a fixture with one readable side should still yield it');
    assert.deepStrictEqual(s.concededIn({}, 9, () => 150), [],
      'a fixture with no sides yielded something');
  });

  if (attempted < 26) {
    console.log(`  FAIL  only ${attempted} checks attempted -- the suite was cut short`);
    process.exitCode = 1;
  }
  console.log(`\n  ${pass} passed${process.exitCode ? ', SOME FAILED' : ', all green'}`);
})();
