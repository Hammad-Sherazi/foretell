// What winning a race pays, and why the series survives paying it.
// Opens on the ratchet, because a permanent reward is the obvious
// reading of the ask and it kills the market outright.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { simulateRace } = require('../agents/lib/race');
const champ = require('../agents/lib/championship');
const { carFor, stakeFor, paceFromStake, settleRace, BALLAST_PER_WIN, BALLAST_DECAY } = champ;

let n = 0;
const ok = (m) => { n++; console.log(`  ok  ${m}`); };

const AGENTS = ['ava', 'bo', 'cy', 'dee', 'eli'];
const fresh = () => Object.fromEntries(AGENTS.map((a) => [a, { credits: 100, ballast: 0, wins: 0, races: 0 }]));

// Run a championship and report the LATE season, because the whole-run
// average is what hid the collapse the first time.
function season({ races = 400, ratchet = false, ballast = BALLAST_PER_WIN, decay = BALLAST_DECAY } = {}) {
  let st = fresh();
  const perm = Object.fromEntries(AGENTS.map((a) => [a, 0]));
  const log = [];
  for (let r = 0; r < races; r++) {
    const entrants = AGENTS.map((a) => ({
      id: a, risk: 40, pitLaps: [4],
      pace: ratchet ? Math.min(55 + perm[a], 100) : carFor(st[a]).pace,
    }));
    const w = simulateRace({ seed: `season-${r}`, laps: 8, entrants }).winner;
    log.push(w);
    if (ratchet) { perm[w] += 3; } else {
      // same arithmetic as settleRace, with the coefficients under test
      const next = {};
      for (const [id, row] of Object.entries(st)) {
        const stake = stakeFor(row.credits);
        next[id] = {
          credits: row.credits - stake + (id === w ? champ.PRIZE_CREDITS : 0),
          ballast: Math.max(0, row.ballast - decay) + (id === w ? ballast : 0),
          wins: row.wins + (id === w ? 1 : 0), races: row.races + 1,
        };
      }
      st = next;
    }
  }
  const last = log.slice(-120);
  const c = Object.fromEntries(AGENTS.map((a) => [a, 0]));
  last.forEach((w) => c[w]++);
  const shares = AGENTS.map((a) => c[a] / last.length).sort((x, y) => y - x);
  return { top: shares[0], bottom: shares[4], winless: AGENTS.filter((a) => c[a] === 0).length, shares,
    sh: shares.map((s) => (100 * s).toFixed(0) + '%').join('/') };
}

// ------------------------------------------------------------------
// 1. THE RATCHET, which is the obvious reading of the ask. A permanent
//    upgrade ends the series: measured at three of five agents winning
//    nothing at all across 300 races.
// ------------------------------------------------------------------
{
  const r = season({ races: 300, ratchet: true });
  assert.ok(r.winless >= 2,
    `a permanent upgrade left only ${r.winless} agent(s) winless -- it was measured at 3 of 5, ` +
    `so either the physics changed or this check has stopped reproducing the case it exists for`);
  ok(`a permanent win-upgrade eliminates ${r.winless} of 5 agents -- the ratchet is why the prize is spendable`);
}

// ------------------------------------------------------------------
// 2. THE PRODUCT REQUIREMENT. A favourite must be identifiable and
//    nobody may be eliminated -- the season-level version of race.js's
//    luck band. Both ends, because each has its own failure.
// ------------------------------------------------------------------
{
  const r = season({});
  assert.ok(r.top < 0.60,
    `the leader took ${(100 * r.top).toFixed(0)}% of the late season -- that is a lookup, not a market. ` +
    `See the measurement table in championship.js before retuning.`);
  assert.ok(r.top > 0.25,
    `the leader took only ${(100 * r.top).toFixed(0)}% -- the field is too flat for forecasting it to mean anything`);
  assert.strictEqual(r.winless, 0,
    `${r.winless} agent(s) won nothing in the late season -- an eliminated agent is a dead entrant`);
  ok(`contested with a real favourite: ${r.shares.map((s) => (100 * s).toFixed(0) + '%').join('/')}`);
}

// ------------------------------------------------------------------
// 3. The coefficient is load-bearing, not decorative. Measured: 1
//    collapses, 2 works, and a decay equal to the ballast cancels it
//    exactly. Pinned so a "tidy-up" of either number fails here.
// ------------------------------------------------------------------
{
  // Too little ballast eliminates somebody. Measured: 0 and 1 both
  // leave a winless agent, which is the failure, not the top share.
  for (const b of [0, 1]) {
    const weak = season({ ballast: b, decay: 1 });
    assert.ok(weak.winless > 0,
      `ballast ${b} left nobody winless (${weak.sh}) -- the weak case has stopped reproducing, ` +
      `so assertion 2 may be passing for a reason other than the ballast`);
  }

  // A decay at least equal to the load forgives every win immediately
  // and is the same as having no ballast at all.
  assert.ok(BALLAST_DECAY < BALLAST_PER_WIN,
    'BALLAST_DECAY must be strictly less than BALLAST_PER_WIN or every win is forgiven on the spot');

  // AND THE LONG RUN, which is where the other candidate died. Two
  // settings tied at a 33% favourite over 400 races; at 1500 races one
  // of them had immobilised the entire grid at pace 0. A short horizon
  // cannot see this, so it is asserted at a long one.
  {
    let st = fresh();
    let peak = 0;
    for (let r = 0; r < 1200; r++) {
      const entrants = AGENTS.map((a) => ({ id: a, risk: 40, pitLaps: [4], pace: carFor(st[a]).pace }));
      st = settleRace(st, simulateRace({ seed: `long-${r}`, laps: 8, entrants }).winner);
      peak = Math.max(peak, ...AGENTS.map((a) => st[a].ballast));
    }
    const paces = AGENTS.map((a) => carFor(st[a]).pace);
    assert.ok(peak < 60, `ballast peaked at ${peak} over 1200 races -- it is accumulating without bound`);
    assert.ok(Math.max(...paces) > 0,
      `every car ended on pace ${paces.join(',')} -- the grid is immobilised and the championship has stopped`);
    ok(`ballast stays bounded over 1200 races (peak ${peak}) and the grid still moves (${paces.join('/')})`);
  }
  ok('too little ballast still eliminates somebody, so the working setting is doing the work');
}

// ------------------------------------------------------------------
// 4. Ballast must cost its FULL value even at the pace ceiling. Written
//    as min(base + bonus - ballast, MAX) the clamp absorbs it: an agent
//    on 600 credits reached 100 and six points of ballast cost it one.
//    No entry hit the ceiling in the tuning run, so the balance was
//    real -- but it was contingent on credits staying low.
// ------------------------------------------------------------------
{
  const clean = carFor({ credits: 600, ballast: 0 }).pace;
  const laden = carFor({ credits: 600, ballast: 6 }).pace;
  assert.strictEqual(clean, 100, 'a heavy stake should reach the ceiling, or this check proves nothing');
  assert.strictEqual(clean - laden, 6,
    `ballast cost ${clean - laden} of 6 points at the ceiling -- the clamp is absorbing the penalty`);
  ok('ballast costs its full value even at the pace ceiling, not just below it');
}

// ------------------------------------------------------------------
// 5. Number(null) === 0, the trap eight files in this repo have hit.
// ------------------------------------------------------------------
{
  for (const junk of [null, undefined, '', 'lots', NaN, {}, [], -40]) {
    const car = carFor({ credits: junk, ballast: junk });
    assert.ok(Number.isFinite(car.pace) && car.pace >= 0 && car.pace <= 100,
      `credits=${JSON.stringify(junk)} produced pace ${car.pace}`);
    assert.ok(Number.isFinite(stakeFor(junk)) && stakeFor(junk) >= 0);
    assert.ok(Number.isFinite(paceFromStake(junk)) && paceFromStake(junk) >= 0);
  }
  ok('an unreadable credit balance becomes a legal car, never NaN and never negative pace');
}

// ------------------------------------------------------------------
// 6. settleRace is pure and conserves what it should: the stake leaves
//    every entrant, the prize reaches exactly one, and ballast decays
//    for everyone before the winner's is added.
// ------------------------------------------------------------------
{
  const before = { a: { credits: 90, ballast: 3, wins: 1, races: 5 }, b: { credits: 30, ballast: 0, wins: 0, races: 5 } };
  const snapshot = JSON.stringify(before);
  const after = settleRace(before, 'a');
  assert.strictEqual(JSON.stringify(before), snapshot, 'settleRace mutated its input');
  assert.strictEqual(after.a.credits, 90 - 30 + champ.PRIZE_CREDITS, 'the winner paid its stake and took the prize');
  assert.strictEqual(after.b.credits, 30 - 10, 'a loser paid its stake and got nothing');
  assert.strictEqual(after.a.ballast, 3 - BALLAST_DECAY + BALLAST_PER_WIN, 'the winner decays first, then loads');
  assert.strictEqual(after.b.ballast, 0, 'ballast cannot decay below zero');
  assert.strictEqual(after.a.wins, 2);
  assert.strictEqual(after.a.races, 6);
  assert.strictEqual(after.b.races, 6);
  ok('settleRace is pure, charges every entrant, pays exactly one, and decays before loading');
}

// ------------------------------------------------------------------
// 7. CREDITS ARE NOT MONEY AND NOT A SCORE. Same rule as
//    challenge_points (schema_v60), enforced the same crude way: this
//    module may not reach a balance, an order, or anything that ranks
//    forecasting accuracy.
// ------------------------------------------------------------------
{
  const src = fs.readFileSync(path.join(__dirname, '../agents/lib/championship.js'), 'utf8')
    .replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
  // Named precisely rather than by bare word. The first version listed
  // 'standing' and fired on `settleRace(standings, ...)` -- the
  // championship table, nothing to do with Foretell Standing. Same shape
  // as test-personas.js firing on "price" and rejecting "yesterday" for
  // containing "yes": a substring scan over an overloaded word. These
  // are the real identifiers.
  const FORBIDDEN = [
    'balance', 'place_order', 'placeOrder', 'claim_daily',
    'score_forecast', 'forecast_scores', 'standing_scores', 'standing_for_agent',
    'skill_score', 'brier_scores', 'challenge_points',
  ];
  for (const forbidden of FORBIDDEN) {
    assert.ok(!src.toLowerCase().includes(forbidden.toLowerCase()),
      `championship.js reaches ${forbidden} -- race credits must not touch money or any forecasting score`);
  }
  // Positive control: narrowing the list must not have turned this into
  // a check that passes on anything.
  const planted = src + '\nconst x = await rpc(url, h, "standing_scores");';
  assert.ok(FORBIDDEN.some((f) => planted.toLowerCase().includes(f.toLowerCase())),
    'the scan no longer detects a real forecasting-score call -- it has gone vacuous');
  assert.ok(src.includes('settleRace'), 'the scan found nothing at all -- it is checking nothing');
  ok('race credits cannot reach a balance, an order, or any forecasting score');
}

// -- the lockstep with the ledger ----------------------------------------
// settleRace() here is the SIMULATION MODEL -- it is what 1200 races of
// tuning ran through, and every number in this file's own header comes
// from it. public.record_race_result() in schema_v93 is the LEDGER, and
// it is the only implementation that moves a real credit.
//
// Two implementations of one rule is this codebase's signature defect:
// two files each individually correct, wrong only in relation to each
// other. So both pin the SAME worked case, and
// scripts/schema-test/test_v93_races.sql asserts these exact numbers on
// the SQL side. If they ever disagree, the tuning in this file's header
// has stopped describing what actually happens to agents, and one of
// these two tests says so.
{
  const st = {
    win:  { credits: 100, ballast: 0, wins: 0, races: 0 },
    lose: { credits: 100, ballast: 0, wins: 0, races: 0 },
  };
  const car = champ.carFor(st.win);
  assert.strictEqual(car.stake, 33, 'a fresh 100-credit car stakes 33');
  assert.strictEqual(car.pace, 63, 'a fresh 100-credit car has pace 63');

  const after = champ.settleRace(st, 'win');
  assert.strictEqual(after.win.credits, 187,
    `winner ends on ${after.win.credits}, but the ledger pins 100 - 33 + 120 = 187`);
  assert.strictEqual(after.win.ballast, 3,
    `winner ends on ${after.win.ballast} ballast, but the ledger pins max(0, 0 - 2) + 3 = 3`);
  assert.strictEqual(after.lose.credits, 67,
    `loser ends on ${after.lose.credits}, but the ledger pins 100 - 33 = 67`);
  assert.strictEqual(after.lose.ballast, 0,
    'a loser\'s ballast is floored at 0, never negative');

  // And the clamp ordering, which was a real bug: capping
  // base + bought - ballast let the clamp absorb the penalty, so a
  // 600-credit car carrying 6 ballast lost ONE point instead of six and
  // the anti-runaway mechanism was inert while the economy was tuned
  // around it.
  assert.strictEqual(champ.carFor({ credits: 600, ballast: 6 }).pace, 94,
    'ballast must cost its full value AFTER the purchase is capped');
  ok('the model and schema_v93\'s ledger pin the same worked case (187/3, 67/0, 94)');
}

console.log(`\n${n} passed, all green`);
