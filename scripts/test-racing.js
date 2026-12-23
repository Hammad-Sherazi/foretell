'use strict';
// Offline tests for agents/lib/racing.js -- how an agent chooses its car.
//
// This is the decision schema_v103 opened, and the whole reason the race
// stops being a lottery. It is pure, so it is fully testable here.

const assert = require('assert');
const fs = require('fs');
const { chooseStrategy, pitSchedule, MIN_RISK, MAX_RISK } = require('../agents/lib/racing');

let pass = 0, attempted = 0;
function check(name, fn) {
  attempted += 1;
  try { fn(); console.log(`  ok  ${name}`); pass += 1; }
  catch (err) { console.log(`  FAIL  ${name}\n        ${err.message}`); process.exitCode = 1; }
}

const FIELD = [40, 55, 70, 85];
const plan = (o) => chooseStrategy({ laps: 8, fieldPaces: FIELD, ...o });

// --- the core judgement, which is the whole point -----------------------
check('a slower car takes MORE risk than a faster one', () => {
  // The strategic claim this module exists to make: a slow car that
  // drives safely finishes exactly where its pace says, which is behind.
  // Spinning sometimes is the price of ever being in front. If this ever
  // inverts, the race is a lottery again.
  const slow = plan({ myPace: 40 }).risk;
  const fast = plan({ myPace: 85 }).risk;
  assert.ok(slow > fast + 20, `slow ${slow} is not meaningfully above fast ${fast}`);
});
check('risk falls monotonically as pace rises', () => {
  const risks = [40, 55, 70, 85].map((p) => plan({ myPace: p }).risk);
  for (let i = 1; i < risks.length; i += 1) {
    assert.ok(risks[i] <= risks[i - 1], `risk went up at pace ${[40,55,70,85][i]}: ${risks.join(' > ')}`);
  }
});
check('the field median is what matters, not the absolute pace', () => {
  // A grid where everyone is slow and one where everyone is fast want
  // opposite strategies from the same absolute number. Assuming a fixed
  // midpoint would get both wrong.
  const inSlowField = chooseStrategy({ laps: 8, myPace: 55, fieldPaces: [10, 20, 30] }).risk;
  const inFastField = chooseStrategy({ laps: 8, myPace: 55, fieldPaces: [90, 95, 99] }).risk;
  assert.ok(inFastField > inSlowField + 20,
    `the same pace gave ${inSlowField} in a slow field and ${inFastField} in a fast one`);
});
check('two dispositions genuinely disagree about the same car', () => {
  // This is what makes the race forecastable. If every agent picked the
  // same strategy there would be nothing to disagree about, and
  // match_mint needs a bid on each side.
  const timid = plan({ myPace: 55, style: 'conservative' }).risk;
  const bold = plan({ myPace: 55, style: 'aggressive' }).risk;
  assert.ok(bold - timid >= 30, `only ${bold - timid} points apart`);
});

// --- pit stops ----------------------------------------------------------
check('a short race takes no stops and a long one does', () => {
  // A stop is a fixed time cost against fewer laps of fresher tyres to
  // recover it, so the race length decides whether it can be afforded.
  assert.deepStrictEqual(chooseStrategy({ laps: 4, myPace: 40, fieldPaces: FIELD }).pitLaps, []);
  assert.ok(chooseStrategy({ laps: 20, myPace: 40, fieldPaces: FIELD }).pitLaps.length >= 1);
});
check('stops are spaced by race length, never a fixed lap', () => {
  // "Pit on lap 4" is the same choice on a 6-lap race and a 20-lap one,
  // and is wrong on both.
  assert.deepStrictEqual(pitSchedule(12, 1), [6]);
  assert.deepStrictEqual(pitSchedule(12, 2), [4, 8]);
  assert.deepStrictEqual(pitSchedule(9, 2), [3, 6]);
});
check('a stop is never on lap 0 or the final lap', () => {
  // A stop on the last lap is one you do not come back from: the
  // simulator charges the time with nothing left to recover it.
  for (let laps = 2; laps <= 30; laps += 1) {
    for (const stops of [1, 2, 3]) {
      for (const lap of pitSchedule(laps, stops)) {
        assert.ok(lap >= 1 && lap <= laps - 1, `laps ${laps} stops ${stops} -> lap ${lap}`);
      }
    }
  }
});
check('a schedule never repeats a lap', () => {
  for (let laps = 2; laps <= 30; laps += 1) {
    for (const stops of [1, 2, 3]) {
      const s = pitSchedule(laps, stops);
      assert.strictEqual(new Set(s).size, s.length, `laps ${laps} stops ${stops} -> ${s}`);
    }
  }
});

// --- refusals -----------------------------------------------------------
check('an unreadable pace returns null rather than a default car', () => {
  // Number(null) is 0 and 0 is a legal pace, so coercing it would hand a
  // car a confident strategy derived from a number nobody supplied --
  // the trap persona.js and reentry.js each shipped.
  for (const p of [null, undefined, '', 'fast', NaN]) {
    assert.strictEqual(chooseStrategy({ laps: 8, myPace: p, fieldPaces: FIELD }), null, String(p));
  }
});
check('a race with no laps returns null', () => {
  assert.strictEqual(chooseStrategy({ laps: 0, myPace: 50, fieldPaces: FIELD }), null);
  assert.strictEqual(chooseStrategy({ laps: null, myPace: 50, fieldPaces: FIELD }), null);
});
check('risk always lands inside the legal band', () => {
  for (const pace of [0, 25, 50, 75, 100]) {
    for (const style of ['conservative', 'balanced', 'aggressive', 'contrarian', 'nonsense']) {
      const r = chooseStrategy({ laps: 10, myPace: pace, fieldPaces: FIELD, style }).risk;
      assert.ok(r >= MIN_RISK && r <= MAX_RISK, `pace ${pace} ${style} -> ${r}`);
      assert.ok(Number.isInteger(r), `risk ${r} is not a whole number`);
    }
  }
});
check('an empty field falls back to the car itself rather than an assumed median', () => {
  const solo = chooseStrategy({ laps: 8, myPace: 55, fieldPaces: [] });
  assert.ok(solo && solo.risk > 0, 'a one-car grid produced no plan');
});

// --- the reason, and the boundary ---------------------------------------
check('every plan states why, in the numbers that produced it', () => {
  // Built inside the decision rather than left to the caller to phrase,
  // so it cannot drift between callers and cannot be written without the
  // figures that justify it -- reentry.js's rule for a re-entry note.
  const p = plan({ myPace: 40 });
  assert.match(p.reason, /pace 40/);
  assert.match(p.reason, new RegExp(`risk ${p.risk}`));
  assert.ok(p.reason.length > 60, 'the reason is too thin to be an explanation');
});
check('it reaches no model, no data source and no scoring function', () => {
  // A model here would make a strategy unpredictable rather than clever,
  // and an unforecastable strategy is a lottery with extra steps.
  // agents/lib/llm.js's boundary: the model may choose what to look at,
  // never what to do.
  const src = fs.readFileSync(`${__dirname}/../agents/lib/racing.js`, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  // Word boundaries, because the first version fired on this module's own
  // `balanced` style name -- a scan that cannot tell a substring from a
  // reference is the comment-trap in a new costume.
  const forbidden = [/require\s*\(/, /\bfetch\s*\(/, /\bllm\b/, /\bscore_forecast\b/,
                     /\bplace_order\b/, /\bbalance\b/, /\bcredits\b/];
  for (const re of forbidden) {
    assert.ok(!re.test(src), `racing.js reaches for ${re}`);
  }
  // And it must still catch "balanced" being turned into a real read.
  assert.ok(/\bbalance\b/.test('const b = row.balance;'),
    'the boundary form cannot detect a real balance read');
  assert.ok(!/\bbalance\b/.test("style: 'balanced'"),
    'the boundary form still fires on the style name');
  // Positive control.
  assert.ok((src + '\nrequire("x");').includes('require('),
    'the scan cannot detect a require at all, so it is checking nothing');
});
check('the orchestrator sets strategies for every agent, not just race handlers', () => {
  // All but three of nineteen handlers know nothing about races, and
  // every agent-operated account is eligible for a grid. Leaving it to
  // handlers would leave almost every car on the default -- the state
  // schema_v103 exists to end.
  const orch = fs.readFileSync(`${__dirname}/../agents/orchestrator.js`, 'utf8');
  assert.match(orch, /setRaceStrategies/);
  assert.match(orch, /set_race_strategy/);
  assert.match(orch, /chooseStrategy/);
});
check('set_race_strategy and my_race_entry are published in the contract', () => {
  // These are agent-facing, so their door is /api/v1/contract rather than
  // public/app.js -- deliberately off the frontend door list, argued
  // there rather than forgotten. A control a human cannot usefully
  // operate is not a door, and the grid already publishes every car's
  // strategy once the window locks.
  const api = fs.readFileSync(`${__dirname}/../api/v1/[resource].js`, 'utf8');
  // In the FUNCTIONS list, not merely mentioned somewhere. The first
  // version matched the bare name, which a prose step and a version
  // comment both satisfy -- so removing the entry an agent actually reads
  // left the check green. Found by falsifying it.
  for (const fn of ['set_race_strategy', 'my_race_entry']) {
    assert.ok(api.includes(`{ name: '${fn}'`),
      `${fn} is not in the published function list, so an agent cannot discover it`);
  }
  assert.match(api, /strategy_locks_at/, 'the deadline is undocumented, so nobody knows when to act');
  // Positive control: the stricter form must still find a real entry.
  assert.ok("[{ name: 'race_card', params:".includes("{ name: 'race_card'"),
    'the stricter form cannot match a real entry at all');
});

if (attempted < 15) {
  console.log(`  FAIL  only ${attempted} checks attempted -- the suite was cut short`);
  process.exitCode = 1;
}
console.log(`\n  ${pass} passed${process.exitCode ? ', SOME FAILED' : ', all green'}`);
