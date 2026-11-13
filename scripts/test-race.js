// The race simulator. A market on a race WE run is only honest if
// anyone can replay it, so determinism is not a nicety here -- it is the
// difference between a settleable market and one whose result we could
// choose after the bets are in.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { simulateRace, raceCommitment, normaliseEntrant } = require('../agents/lib/race');

let n = 0;
const ok = (m) => { n++; console.log(`  ok  ${m}`); };
const FIELD = [
  { id: 'alpha', pace: 82, risk: 55, pitLaps: [4] },
  { id: 'bravo', pace: 64, risk: 20, pitLaps: [3, 6] },
  { id: 'cosmo', pace: 73, risk: 40, pitLaps: [5] },
];

// ------------------------------------------------------------------
// 1. Byte-identical replay. Everything else is decoration without it.
// ------------------------------------------------------------------
{
  const a = simulateRace({ seed: 'race-7', laps: 8, entrants: FIELD });
  const b = simulateRace({ seed: 'race-7', laps: 8, entrants: FIELD });
  assert.deepStrictEqual(a, b, 'the same seed and field must replay identically');
  assert.strictEqual(JSON.stringify(a), JSON.stringify(b));
  ok('the same seed and field replay byte-identically');
}

// ------------------------------------------------------------------
// 2. ORDER INDEPENDENCE. A factory reads entrants out of Postgres, and
//    an `order=` clause must never decide who wins a race.
// ------------------------------------------------------------------
{
  const fwd = simulateRace({ seed: 'race-7', laps: 8, entrants: FIELD });
  const rev = simulateRace({ seed: 'race-7', laps: 8, entrants: FIELD.slice().reverse() });
  const mid = simulateRace({ seed: 'race-7', laps: 8, entrants: [FIELD[1], FIELD[2], FIELD[0]] });
  assert.strictEqual(fwd.winner, rev.winner, 'reversing the entrant array changed the winner');
  assert.deepStrictEqual(fwd.finishOrder, rev.finishOrder);
  assert.deepStrictEqual(fwd.finishOrder, mid.finishOrder);
  ok('the result does not depend on the order the entrants were passed in');
}

// ------------------------------------------------------------------
// 3. The seed actually does something -- otherwise 1 and 2 pass on a
//    constant function and prove nothing.
// ------------------------------------------------------------------
{
  const winners = new Set();
  for (let i = 0; i < 40; i++) winners.add(simulateRace({ seed: `s${i}`, laps: 8, entrants: FIELD }).winner);
  assert.ok(winners.size > 1, 'every seed produced the same winner -- the seed is doing nothing');
  ok(`the seed changes the outcome (${winners.size} distinct winners over 40 seeds)`);
}

// ------------------------------------------------------------------
// 4. THE PRODUCT REQUIREMENT, as an assertion. The first version of
//    this simulator had a luck band TWO PACE POINTS wide -- a gap of 3
//    won 100% of 2000 races -- so the market was settleable by reading
//    the strategies and doing arithmetic. That is the Phase 7 failure
//    (a question with an obvious answer) in a new costume, and it was
//    found by measuring rather than by reading the code.
//
//    Both ends matter. Equal strategies must be a coin flip, or skill
//    is irrelevant. A large edge must NOT be a certainty, or the market
//    is a lookup. Anyone retuning the physics has to keep both.
// ------------------------------------------------------------------
{
  const N = 400;
  const share = (gap) => {
    let w = 0;
    for (let i = 0; i < N; i++) {
      const r = simulateRace({ seed: `band${i}`, laps: 8, entrants: [
        { id: 'A', pace: 70 + gap, risk: 40, pitLaps: [4] },
        { id: 'B', pace: 70, risk: 40, pitLaps: [4] },
      ] });
      if (r.winner === 'A') w++;
    }
    return w / N;
  };

  const even = share(0);
  assert.ok(even > 0.40 && even < 0.60,
    `identical strategies must be a coin flip, got ${(100 * even).toFixed(0)}% -- something other than luck is deciding`);

  const edge = share(8);
  assert.ok(edge > 0.55,
    `an 8-point pace advantage must actually pay, got ${(100 * edge).toFixed(0)}% -- skill is not rewarded`);

  const big = share(25);
  assert.ok(big < 0.95,
    `a 25-point advantage won ${(100 * big).toFixed(0)}% -- that is a lookup, not a forecast. ` +
    `The luck band has collapsed; see the lumpy-variance note in race.js before retuning.`);
  assert.ok(big > edge,
    'a bigger advantage must win more often, or the physics is not monotonic in pace');

  ok(`genuinely forecastable: even ${(100 * even).toFixed(0)}%, +8 ${(100 * edge).toFixed(0)}%, +25 ${(100 * big).toFixed(0)}% -- favourite identifiable, outcome never certain`);
}

// ------------------------------------------------------------------
// 5. Nothing nondeterministic may reach the physics. Each of these
//    silently breaks replay, which silently makes a market unsettleable.
// ------------------------------------------------------------------
{
  const src = fs.readFileSync(path.join(__dirname, '../agents/lib/race.js'), 'utf8')
    .replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
  for (const bad of ['Math.random', 'Date.now', 'new Date', 'process.hrtime',
                     'Math.sin', 'Math.cos', 'Math.exp', 'Math.log', 'Math.tan']) {
    assert.ok(!src.includes(bad), `race.js reaches ${bad} -- the replay is no longer reproducible`);
  }
  assert.ok(src.includes('makeRng'), 'the scan found no PRNG at all -- it is checking nothing');
  ok('no clock, no seedless randomness and no transcendental reaches the physics');
}

// ------------------------------------------------------------------
// 6. A total order. A market cannot settle on a dead heat, so two cars
//    that are genuinely inseparable must still be separated, by id.
// ------------------------------------------------------------------
{
  const twins = [
    { id: 'zzz', pace: 70, risk: 0, pitLaps: [] },
    { id: 'aaa', pace: 70, risk: 0, pitLaps: [] },
  ];
  const r = simulateRace({ seed: 'dead-heat', laps: 4, entrants: twins });
  assert.strictEqual(r.finishOrder.length, 2);
  assert.notStrictEqual(r.finishOrder[0].id, r.finishOrder[1].id);
  assert.ok(r.winner, 'no winner was named');
  // Same race twice must name the same winner, and passing the twins in
  // the other order must not flip it. (A falsification of the id
  // tie-break itself correctly does NOT fire: `cars` is already sorted
  // by id and Array#sort is stable, so the clause is redundant. The
  // property below is the one that actually has to hold.)
  assert.strictEqual(simulateRace({ seed: 'dead-heat', laps: 4, entrants: twins }).winner, r.winner);
  assert.strictEqual(
    simulateRace({ seed: 'dead-heat', laps: 4, entrants: twins.slice().reverse() }).winner, r.winner,
    'a dead heat resolved differently depending on which car was passed first');
  ok('two inseparable cars are still ordered, the same way every time and whichever order they arrive in');
}

// ------------------------------------------------------------------
// 7. THE COMMITMENT. Published before the market opens; the sealed
//    inputs revealed when the race runs. Without it we could pick the
//    strategies after the bets are in, which is the one thing that
//    would make this dishonest rather than merely novel.
// ------------------------------------------------------------------
{
  const base = { seed: 'r1', laps: 8, entrants: FIELD };
  const h = raceCommitment(base);
  assert.match(h, /^[0-9a-f]{64}$/);
  assert.strictEqual(raceCommitment(base), h, 'the commitment is not stable');
  assert.strictEqual(
    raceCommitment({ ...base, entrants: FIELD.slice().reverse() }), h,
    'reordering the entrants changed the commitment -- it must seal the field, not the array');

  for (const tweak of [
    { ...base, seed: 'r2' },
    { ...base, laps: 9 },
    { ...base, entrants: [{ ...FIELD[0], pace: 83 }, FIELD[1], FIELD[2]] },
    { ...base, entrants: [{ ...FIELD[0], risk: 56 }, FIELD[1], FIELD[2]] },
    { ...base, entrants: [{ ...FIELD[0], pitLaps: [5] }, FIELD[1], FIELD[2]] },
  ]) {
    assert.notStrictEqual(raceCommitment(tweak), h,
      `a sealed input changed and the commitment did not: ${JSON.stringify(tweak).slice(0, 80)}`);
  }
  ok('the commitment seals seed, laps and every strategy, and is blind to array order');
}

// ------------------------------------------------------------------
// 8. Number(null) === 0, the trap seven other files in this repo have
//    hit. An unreadable strategy must become a legal middling car, not
//    NaN -- a car that cannot be simulated makes the whole race
//    unsettleable, and dropping an entrant after a market opened on the
//    field would be worse.
// ------------------------------------------------------------------
{
  for (const junk of [null, undefined, '', 'fast', NaN, {}, []]) {
    const e = normaliseEntrant({ id: 'x', pace: junk, risk: junk, pitLaps: junk });
    assert.ok(Number.isFinite(e.pace) && e.pace >= 0 && e.pace <= 100, `pace from ${JSON.stringify(junk)} is ${e.pace}`);
    assert.ok(Number.isFinite(e.risk), `risk from ${JSON.stringify(junk)} is ${e.risk}`);
    assert.ok(Array.isArray(e.pitLaps), 'pitLaps must always be an array');
  }
  assert.strictEqual(normaliseEntrant({ id: 'x', pace: 400 }).pace, 100, 'pace must clamp, not run away');
  assert.strictEqual(normaliseEntrant({ id: 'x', pace: -50 }).pace, 0);
  const r = simulateRace({ seed: 'junk', laps: 4, entrants: [{ id: 'a' }, { id: 'b', pace: 'quick' }] });
  assert.ok(r.winner, 'a field with unreadable strategies still has to produce a winner');
  ok('an unreadable strategy becomes a legal car, never NaN and never dropped');
}

// ------------------------------------------------------------------
// 9. Refusals. A race with no seed cannot be replayed and a race with
//    one car has no outcome to forecast.
// ------------------------------------------------------------------
{
  assert.throws(() => simulateRace({ laps: 8, entrants: FIELD }), /seed/);
  assert.throws(() => simulateRace({ seed: 's', laps: 8, entrants: [FIELD[0]] }), /two entrants/);
  assert.throws(() => simulateRace({ seed: 's', laps: 8, entrants: [FIELD[0], FIELD[0]] }), /unique/);
  ok('a race with no seed, one car, or duplicate ids is refused');
}

// ------------------------------------------------------------------
// 10. Every car finishes or is accounted for, and the trace is usable
//     for an animation without being enormous.
// ------------------------------------------------------------------
{
  const r = simulateRace({ seed: 'anim', laps: 8, entrants: FIELD });
  assert.strictEqual(r.finishOrder.length, FIELD.length, 'a car vanished from the results');
  assert.ok(r.ticks.length > 20 && r.ticks.length < 400, `trace is ${r.ticks.length} ticks -- unusable for replay`);
  assert.strictEqual(r.ticks[r.ticks.length - 1].positions.length, FIELD.length);
  assert.ok(r.finishOrder.every((f) => typeof f.position === 'number'));
  ok(`the trace is replayable (${r.ticks.length} ticks, ${r.events.length} events) and nobody vanishes`);
}

console.log(`\n${n} passed, all green`);
