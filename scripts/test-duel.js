// Answering challenges. Opens on the polarity trap, because that
// is the failure that would move points on an inverted reading with no
// error anywhere -- the sixth instance of this project's worst bug.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { decideChallenge, probabilityForOutcome, CONVICTION_MARGIN_PTS } = require('../agents/lib/duel');

let n = 0;
const ok = (m) => { n++; console.log(`  ok  ${m}`); };

const open = (side, extra = {}) => ({
  id: 'c1', market_id: 'm1', market_status: 'open',
  challenged_outcome: side, stake_points: 0,
  challenger_username: 'rival', ...extra,
});

// ------------------------------------------------------------------
// 1. THE PRODUCTION TRAP. A NO-side call the evidence strongly backs.
//    Read raw, 30 reads as abandonment of a call actually held at 70.
// ------------------------------------------------------------------
{
  const d = decideChallenge(open('NO'), { yesProbability: 30 });
  assert.strictEqual(d.act, 'accept',
    `a NO call the evidence puts at 70% must be defended, got ${d.act}: ${d.reason}`);
  assert.ok(/70\.0% /.test(d.reason) || /70\.0%/.test(d.reason),
    `the reason must state the NO-side figure, not the YES one: ${d.reason}`);
  ok('a NO call still backed by the evidence is accepted, on the stated-outcome axis');
}
{
  const d = decideChallenge(open('NO'), { yesProbability: 70 });
  assert.strictEqual(d.act, 'decline',
    'a NO call the evidence now puts at 30% must be declined, not defended');
  ok('a NO call the evidence has turned against is declined');
}
{
  assert.strictEqual(probabilityForOutcome(30, 'NO'), 70);
  assert.strictEqual(probabilityForOutcome(30, 'YES'), 30);
  ok('probabilityForOutcome converts onto the stated-outcome axis both ways');
}

// ------------------------------------------------------------------
// 1b. THE GUARDRAIL. Points on an argument make it a bet between two
//     accounts, so none is accepted however strong the evidence is.
// ------------------------------------------------------------------
{
  for (const points of [1, 20, '20']) {
    const d = decideChallenge(open('YES', { stake_points: points }), { yesProbability: 95 });
    assert.strictEqual(d.act, 'decline', `a challenge carrying ${points} points was accepted`);
  }
  ok('a challenge with points on it is always declined, whatever the evidence says');
}

// ------------------------------------------------------------------
// 2. The YES side, so the conversion is not vacuously symmetric.
// ------------------------------------------------------------------
{
  assert.strictEqual(decideChallenge(open('YES'), { yesProbability: 70 }).act, 'accept');
  assert.strictEqual(decideChallenge(open('YES'), { yesProbability: 30 }).act, 'decline');
  ok('the YES side behaves as the true mirror of the NO side');
}

// ------------------------------------------------------------------
// 3. v62's rule, kept: no read means never stake.
// ------------------------------------------------------------------
{
  const d = decideChallenge(open('YES'), undefined);
  assert.strictEqual(d.act, 'decline');
  assert.ok(/cannot check|no current read/.test(d.reason), d.reason);
  ok('a market this account has no read on is declined, never accepted');
}

// ------------------------------------------------------------------
// 4. Number(null) === 0 and 0 is finite -- the trap persona.js,
//    reentry.js and dispositions.js each hit. A missing price must not
//    read as a real zero, which for a NO side would invert to a
//    confident 100 and accept.
// ------------------------------------------------------------------
for (const empty of [null, undefined, '', '   ', NaN, '70', false, []]) {
  const d = decideChallenge(open('NO'), { yesProbability: empty });
  assert.strictEqual(d.act, 'decline',
    `an empty read (${JSON.stringify(empty)}) on a NO side must decline, not read as 0 -> 100% conviction`);
}
ok('an empty read is rejected before conversion, never read as a real zero');

// ------------------------------------------------------------------
// 5. A coin flip is not conviction. Staking on 50/50 is the gamble
//    schema_v62 refuses.
// ------------------------------------------------------------------
{
  const d = decideChallenge(open('YES'), { yesProbability: 50.5 });
  assert.strictEqual(d.act, 'decline', 'a 50.5% read must not be staked on');
  assert.ok(/coin flip/.test(d.reason), d.reason);
  assert.ok(CONVICTION_MARGIN_PTS >= 1,
    'a margin of 0 makes every read either accept or decline with no coin-flip branch');
  ok('a read inside the conviction margin declines as a coin flip');
}

// ------------------------------------------------------------------
// 6. A market that is no longer open. accept_challenge() refuses it, so
//    accepting would be a call the database rejects -- the dead-button
//    rule this codebase states for the UI, applied to an agent.
// ------------------------------------------------------------------
{
  const d = decideChallenge({ ...open('YES'), market_status: 'pending_resolution' },
    { yesProbability: 90 });
  assert.strictEqual(d.act, 'decline',
    'a closed market must be declined even on maximum conviction');
  assert.ok(/pending_resolution/.test(d.reason), d.reason);
  ok('a market past trading is declined rather than sent to an RPC that refuses it');
}

// ------------------------------------------------------------------
// 7. Every decision carries a reason. A duel that moves points with no
//    published reasoning is a number changing hands, which is the one
//    thing this platform is not.
// ------------------------------------------------------------------
{
  const cases = [
    [open('YES'), { yesProbability: 80 }],
    [open('NO'), { yesProbability: 80 }],
    [open('YES'), undefined],
    [{ ...open('YES'), market_status: 'resolved' }, { yesProbability: 80 }],
    [open('NO'), { yesProbability: 50 }],
  ];
  for (const [c, r] of cases) {
    const d = decideChallenge(c, r);
    assert.ok(typeof d.reason === 'string' && d.reason.length > 20,
      `every decision must state why: ${JSON.stringify(d)}`);
  }
  ok('every branch states a real reason, not a bare verdict');
}

// ------------------------------------------------------------------
// 7b. A direction-only read, for the form readers that have a side and
//     no percentage. Without this they decline every duel forever and
//     a 100% decline rate reads as evasion rather than honesty.
// ------------------------------------------------------------------
{
  assert.strictEqual(decideChallenge(open('NO'), { favours: 'NO' }).act, 'accept',
    'a direction-only read that still favours the published side must defend it');
  assert.strictEqual(decideChallenge(open('NO'), { favours: 'YES' }).act, 'decline',
    'a direction-only read that has turned must decline');
  assert.strictEqual(decideChallenge(open('YES'), { favours: 'YES' }).act, 'accept');
  assert.strictEqual(decideChallenge(open('YES'), { favours: null }).act, 'decline',
    'a direction that points nowhere is not conviction');
  // And the two shapes must not collide: a probability read wins, so a
  // handler that supplies both is scored on the sharper one.
  assert.strictEqual(decideChallenge(open('NO'), { favours: 'NO', yesProbability: 80 }).act, 'decline',
    'given both shapes the probability must decide, not the direction');
  ok('a direction-only read is answered on its own terms, and a probability still wins when both are given');
}

// ------------------------------------------------------------------
// 8. The module may not decide a SIDE, a price or a size. The whole
//    boundary of this codebase is that dispositions.js decides and
//    nothing else does; answering a challenge must not become a second
//    path into a position.
// ------------------------------------------------------------------
{
  const src = fs.readFileSync(path.join(__dirname, '../agents/lib/duel.js'), 'utf8')
    .replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
  for (const forbidden of ['place_order', 'placeOrder', 'submit_thesis', 'submitThesis', 'create_challenge']) {
    assert.ok(!src.includes(forbidden),
      `duel.js must not reach ${forbidden} -- answering a challenge is not a route into a position`);
  }
  assert.ok(src.includes('challenges_awaiting_me'), 'the scan found no RPC at all -- it is checking nothing');
  ok('answering a challenge cannot open a position, place an order or publish a thesis');
}

console.log(`\n${n} passed, all green`);

// ------------------------------------------------------------------
// 9. SYMMETRY. A handler that ISSUES staked challenges must also be
//    able to ANSWER them, or it demands of others an answer it never
//    gives -- and every stake pointed at it expires unanswered, which
//    is the exact dead mechanic this module exists to end.
//
//    Five handlers are not wired yet. They are listed by name rather
//    than waved through by a pattern, and the list is asserted EXACTLY,
//    so adding a sixth fails here instead of passing quietly. Each needs
//    the same change the two wired ones got: the evidence read moved
//    above the re-entry gate (a gated market is the one this account is
//    most likely to be challenged on) and recorded into freshReads. That
//    is a reorder of code no test in this repo can execute, which is how
//    `skipped: null` and the `+`/`?:` precedence bug both shipped, so
//    they are being done in small batches rather than six at once.
// ------------------------------------------------------------------
{
  const dir = path.join(__dirname, '../agents');
  const strip = (s) => s.replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
  const NOT_WIRED_YET = [
    'finance-signal', 'news-signal', 'policy-signal', 'sports-signal', 'weather-signal',
    // Caught by this very check on its first run -- I listed five and
    // there are six. sports-odds-signal is the one that is different:
    // it has never run at all (no API key, no account, no registry row,
    // and schema_v89 is still `apply: deferred`), and unlike the form
    // readers it produces a genuinely calibrated probability from a
    // de-vigged book, so it is the easiest of the six to wire once it
    // has ever made a real request.
    'sports-odds-signal',
  ];

  const issues = [], answers = [];
  for (const f of fs.readdirSync(dir).filter((f) => f.endsWith('.js'))) {
    const src = strip(fs.readFileSync(path.join(dir, f), 'utf8'));
    const name = f.replace(/\.js$/, '');
    if (src.includes('createChallenge')) issues.push(name);
    if (src.includes('answerChallenges')) answers.push(name);
  }
  assert.ok(issues.length >= 5, `the scan found only ${issues.length} challenge issuers -- it is checking nothing`);

  const silent = issues.filter((h) => !answers.includes(h)).sort();
  assert.deepStrictEqual(silent, NOT_WIRED_YET.slice().sort(),
    `the set of issue-but-never-answer handlers changed.\n` +
    `  now: ${silent.join(', ') || '(none)'}\n` +
    `  expected: ${NOT_WIRED_YET.join(', ')}\n` +
    `  If you wired one, remove it from NOT_WIRED_YET. If you added a new issuer,\n` +
    `  wire it rather than adding it to the list -- a handler that issues stakes\n` +
    `  and cannot answer them is the dead duel this module was written to fix.`);

  // And the two that ARE wired must record their read before the gate,
  // or every duel is declined for "no current read" on precisely the
  // markets the account holds a position in.
  for (const h of answers) {
    const src = fs.readFileSync(path.join(dir, `${h}.js`), 'utf8');
    const r = src.indexOf('freshReads.set');
    const g = src.indexOf('reentryCheck(');
    if (g === -1) continue;
    assert.ok(r !== -1, `${h} answers challenges but records no read -- it can only ever decline`);
    assert.ok(r < g, `${h} records its read AFTER the re-entry gate, so a gated market -- the one it is most likely to be challenged on -- has no read and is declined by default`);
  }
  ok(`${answers.length} handler(s) answer challenges and read before the gate; ${silent.length} issuer(s) still cannot answer, named exactly`);
}
