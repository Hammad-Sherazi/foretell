// scripts/test-weather.js
//
//   node scripts/test-weather.js
//
// The weather category's maths and its response parsing. The HTTP is
// NOT tested and cannot be: api.open-meteo.com is unreachable from this
// environment, which agents/lib/openmeteo.js states in its own header.
// What is testable is everything that decides what a market asks and
// what it is worth -- which is the part that, if wrong, mints markets
// with no question in them.

const assert = require('assert');
const w = require('../agents/lib/weather');
const { pickSeries, indexOfDate } = require('../agents/lib/openmeteo');
const { probabilityYes } = require('../agents/lib/weather');
const { thresholdDirection } = require('../agents/lib/threshold');

let passed = 0;
function test(name, fn) {
  try { fn(); console.log(`  ok  ${name}`); passed++; }
  catch (e) { console.error(`  FAIL  ${name}\n        ${e.message}`); process.exitCode = 1; }
}

const approx = (a, b, tol = 1e-6) => Math.abs(a - b) <= tol;

console.log('\nthe spread is a measurement, not an assumption');

test('consensus is the mean of the models, and the spread their disagreement', () => {
  const c = w.consensusFrom([10, 12, 14]);
  assert.ok(approx(c.centre, 12), `centre ${c.centre}`);
  // Sample sd of [10,12,14] is exactly 2.
  assert.ok(approx(c.rawSigma, 2), `sigma ${c.rawSigma}`);
  assert.strictEqual(c.models, 3);
});

test('one model is a number, not a forecast with a spread', () => {
  // Returning a confident point estimate off a single model would be
  // exactly the thing this category exists to avoid.
  assert.strictEqual(w.consensusFrom([12]), null);
  assert.strictEqual(w.consensusFrom([]), null);
  assert.strictEqual(w.consensusFrom(null), null);
});

test('a missing reading is dropped, not read as a real zero degrees', () => {
  // Number(null) is 0 and 0 is finite -- the trap persona.js and
  // reentry.js both hit. Zero degrees is a plausible temperature, so
  // here it would not even look wrong.
  const c = w.consensusFrom([10, null, 12, undefined, '', 14]);
  assert.strictEqual(c.models, 3);
  assert.ok(approx(c.centre, 12), `a null was counted as 0C: centre came out ${c.centre}`);
});

test('total model agreement still does not claim perfect knowledge', () => {
  const c = w.consensusFrom([15, 15, 15]);
  assert.strictEqual(c.rawSigma, 0);
  assert.ok(c.sigma >= w.SIGMA_FLOOR_C, `sigma floored to ${c.sigma}`);
});

test('an absurd spread is capped rather than priced', () => {
  // A 40-degree disagreement means a broken parse, not a day that is
  // genuinely a coin flip between two climates.
  const c = w.consensusFrom([-10, 30, 5]);
  assert.ok(c.sigma <= w.SIGMA_CEILING_C, `sigma ${c.sigma} exceeded the ceiling`);
});

console.log('\nthe question is sized so its answer is in doubt');

test('a threshold picked for a target probability really produces it', () => {
  for (const target of [0.25, 0.4, 0.5, 0.62, 0.75]) {
    for (const direction of ['above', 'below']) {
      const k = w.thresholdForProbability(18, 2.5, target, direction);
      const back = w.probabilityYes(18, 2.5, k, direction);
      assert.ok(approx(back, target, 1e-6),
        `${direction} target ${target} round-tripped to ${back}`);
    }
  }
});

test('above and below are mirror images, not the same comparison twice', () => {
  // The threshold-polarity bug in its natural habitat: reading a
  // below-market with the above-market's comparison.
  const above = w.probabilityYes(18, 2, 20, 'above');
  const below = w.probabilityYes(18, 2, 20, 'below');
  assert.ok(approx(above + below, 1), `above ${above} + below ${below}`);
  assert.ok(above < 0.5, 'a threshold above the consensus should be unlikely to exceed');
  assert.ok(below > 0.5, 'a threshold above the consensus should be likely not to exceed');
});

test('a 40% "above" threshold sits above the consensus, and "below" beneath it', () => {
  assert.ok(w.thresholdForProbability(18, 2, 0.4, 'above') > 18);
  assert.ok(w.thresholdForProbability(18, 2, 0.4, 'below') < 18);
});

test('models that agree make a sharper market than models that do not', () => {
  // The property the whole category rests on. Same question, same
  // threshold, different amounts of real model disagreement.
  const tight = w.probabilityYes(18, 0.8, 20, 'above');
  const loose = w.probabilityYes(18, 4.0, 20, 'above');
  assert.ok(tight < loose,
    `a tight spread (${tight}) should price 20C as less likely than a loose one (${loose})`);
  assert.ok(loose > 0.25, 'a genuinely uncertain day should not be near-certain');
});

test('a question is asked in half degrees, the way a forecast is quoted', () => {
  assert.strictEqual(w.roundHalfDegree(18.4713), 18.5);
  assert.strictEqual(w.roundHalfDegree(18.2), 18);
  assert.strictEqual(w.roundHalfDegree(-3.26), -3.5);
});

test('rounding the threshold changes the price, so the price is taken after', () => {
  // The market is the ROUNDED question, so the opening price has to be
  // derived from what was actually asked. crypto-factory learned this
  // the same way.
  const raw = w.thresholdForProbability(18, 2, 0.4, 'above');
  const rounded = w.roundHalfDegree(raw);
  assert.notStrictEqual(raw, rounded, 'pick a fixture where rounding actually moves the number');
  const pAtRounded = w.probabilityYes(18, 2, rounded, 'above');
  assert.ok(Math.abs(pAtRounded - 0.4) < 0.06, `rounded price drifted to ${pAtRounded}`);
});

console.log('\nthe response parser survives a shape we guessed wrong');

test('a multi-model response yields one series per model', () => {
  const daily = {
    time: ['2026-09-19', '2026-09-20'],
    temperature_2m_max_ecmwf_ifs04: [18.1, 19.2],
    temperature_2m_max_gfs_seamless: [17.6, 18.9],
    temperature_2m_max_icon_seamless: [18.4, 19.5],
  };
  const series = pickSeries(daily, 'temperature_2m_max');
  assert.strictEqual(series.length, 3);
  const idx = indexOfDate(daily, '2026-09-20');
  assert.strictEqual(idx, 1);
  const readings = series.map((s) => s.values[idx]);
  assert.deepStrictEqual(readings, [19.2, 18.9, 19.5]);
});

test('a single-model response, with no suffix at all, still parses', () => {
  // Open-Meteo leaves the key bare when one model is requested. Keying
  // off the suffix spelling would have made this return nothing, which
  // a caller reads as "the models declined to forecast".
  const daily = { time: ['2026-09-19'], temperature_2m_max: [18.1] };
  assert.strictEqual(pickSeries(daily, 'temperature_2m_max').length, 1);
});

test('an unrelated variable is not swept up by the prefix match', () => {
  const daily = {
    time: ['2026-09-19'],
    temperature_2m_max: [18.1],
    temperature_2m_min: [9.4],
    precipitation_sum: [0],
  };
  const keys = pickSeries(daily, 'temperature_2m_max').map((s) => s.key);
  assert.deepStrictEqual(keys, ['temperature_2m_max']);
});

test('a missing day is reported as missing rather than as index zero', () => {
  // indexOf returns -1, and a caller that treated that as an index would
  // silently settle every market against the first day in the response.
  assert.strictEqual(indexOfDate({ time: ['2026-09-19'] }, '2026-09-25'), -1);
  assert.strictEqual(indexOfDate({}, '2026-09-19'), -1);
});

test('a non-array series is ignored rather than crashed on', () => {
  const daily = { time: ['2026-09-19'], temperature_2m_max: null };
  assert.deepStrictEqual(pickSeries(daily, 'temperature_2m_max'), []);
  assert.deepStrictEqual(pickSeries(null, 'temperature_2m_max'), []);
});

// ---------------------------------------------------------------------
// The producer and the consumer have to meet.
//
// weatherbot matched `rain in <City>` out of the question text. Nothing
// has created a rain market since api/cron/weather-bot.js was deleted --
// weather-factory creates TEMPERATURE markets -- so weatherbot skipped
// every market on the board with "no recognizable city pattern" and
// could not have signalled on anything. Two files each individually
// sensible, wrong only in relation to each other, which is this
// codebase's most repeated shape; and schema_v69's stall flag then
// reported it stalled for behaving exactly as written.
//
// Both halves are read from source here, so a change to either breaks
// this rather than drifting.
// ---------------------------------------------------------------------

const fs = require('fs');
const path = require('path');
const FACTORY = fs.readFileSync(path.join(__dirname, '..', 'agents', 'weather-factory.js'), 'utf8');
const BOT = fs.readFileSync(path.join(__dirname, '..', 'agents', 'weather.js'), 'utf8');

test('weatherbot reads the category weather-factory actually writes', () => {
  assert.ok(/category:\s*'weather'/.test(FACTORY),
    'weather-factory no longer tags its markets weather');
  assert.ok(/category=eq\.weather/.test(BOT),
    'weatherbot does not scope to the weather category, so it judges markets it cannot read');
});

test('weatherbot takes the location from params, never from the question', () => {
  // The threshold-polarity anti-pattern: a load-bearing fact parsed out
  // of prose while sitting in data one field away. It also cost a
  // geocoding round-trip per market to recover what params already had.
  assert.ok(/params\.latitude/.test(BOT) && /params\.target_date/.test(BOT),
    'weatherbot does not read latitude/target_date from params');
  assert.ok(!/rain in/i.test(BOT.replace(/\/\/.*$/gm, '')),
    'the rain-in-city parse is still live in weatherbot');
  assert.ok(!/geocoding-api/.test(BOT),
    'weatherbot still geocodes a city it never had to parse');
});

test('the factory question weatherbot must handle is one it can price', () => {
  // The exact production string, built the way weather-factory builds it.
  const question = 'Will the maximum temperature in London on 2026-09-21 be above 18.4C?';
  const oldPattern = /rain in ([a-z\s]+?)(?:\s+(?:by|on|before|within)\b|\?|$)/i;
  assert.strictEqual(oldPattern.exec(question), null,
    'the old matcher would have worked, so this regression test proves nothing');

  // What the new path uses instead: params, plus the shared polarity helper.
  const params = { latitude: 51.5, longitude: -0.13, target_date: '2026-09-21', threshold: 18.4, direction: 'above', city: 'London' };
  assert.strictEqual(thresholdDirection(params, question), 'above');
  const p = probabilityYes(19.4, 1.2, params.threshold, thresholdDirection(params, question));
  assert.ok(p > 0.5 && p < 1, `a centre a degree above the line should read likely YES, got ${p}`);
});

async function atest(name, fn) {
  try { await fn(); console.log(`  ok  ${name}`); passed++; }
  catch (e) { console.error(`  FAIL  ${name}\n        ${e.message}`); process.exitCode = 1; }
}


// These stub `fetch`, which this repo is otherwise wary of -- schema_v53's
// node suite stubbed it, got `ok` back for an insert RLS would always have
// refused, and passed while validating a call that could never succeed.
// The difference is what is being asserted. That test made a claim about
// what a REMOTE system would accept. These make a claim about OUR OWN
// retry loop: how many times it calls, what it does between calls, and
// what it puts in the message. A stub is the only way to produce a
// connection reset on demand, and the loop is local code either way.
const openmeteo = require('../agents/lib/openmeteo');

function fetchFailed(code) {
  // The exact shape undici raises: a bare message, real reason on `cause`.
  const e = new TypeError('fetch failed');
  e.cause = Object.assign(new Error('read ECONNRESET'), { code });
  return e;
}

function stubFetch(impl) {
  const original = global.fetch;
  let calls = 0;
  global.fetch = async (...args) => { calls++; return impl(calls, ...args); };
  return { restore: () => { global.fetch = original; }, calls: () => calls };
}

(async () => {
console.log('\na transient connection failure must not cost a whole run');

await atest('the observed reading reaches back to a day older than a week', async () => {
  const day = new Date(Date.now() - 15 * 864e5).toISOString().slice(0, 10);
  let url = '';
  const original = global.fetch;
  global.fetch = async (u) => { url = String(u); return { ok: true, status: 200, text: async () => JSON.stringify({ daily: { time: [day], temperature_2m_max: [9.4] } }) }; };
  try {
    assert.strictEqual(await openmeteo.observedMaxTemp(51.51, -0.13, day), 9.4);
    const back = Number(url.match(/past_days=(\d+)/)[1]);
    assert.ok(back >= 15 && back <= 92, `asked for ${back} days back, too few to include ${day}`);
  } finally { global.fetch = original; }
});

await atest('a reset on the first attempt is retried, not surfaced', async () => {
  const stub = stubFetch(async (n) => {
    if (n === 1) throw fetchFailed('ECONNRESET');
    return { ok: true, status: 200, text: async () => JSON.stringify({
      daily: { time: ['2026-09-27'], temperature_2m_max_ecmwf_ifs04: [21.5] },
    }) };
  });
  try {
    const temps = await openmeteo.modelMaxTemps(51.5, -0.13, '2026-09-27');
    assert.deepStrictEqual(temps, [21.5], 'the retry did not return the second attempt');
    assert.strictEqual(stub.calls(), 2, `expected 2 attempts, made ${stub.calls()}`);
  } finally { stub.restore(); }
});

await atest('the real reason lands in the message instead of a bare "fetch failed"', async () => {
  const stub = stubFetch(async () => { throw fetchFailed('ECONNRESET'); });
  try {
    await openmeteo.modelMaxTemps(51.5, -0.13, '2026-09-27');
    assert.fail('three resets should exhaust and throw');
  } catch (e) {
    // The production message was exactly `market <id>: fetch failed`, which
    // named nothing. ECONNRESET is the fact that was being discarded.
    assert.ok(/ECONNRESET/.test(e.message),
      `the cause was dropped again -- got "${e.message}"`);
    assert.ok(/open-meteo/.test(e.message) && /latitude/.test(e.message),
      `the message should still name the source and the URL -- got "${e.message}"`);
    assert.strictEqual(stub.calls(), openmeteo.TIMING.attempts,
      `expected ${openmeteo.TIMING.attempts} attempts, made ${stub.calls()}`);
  } finally { stub.restore(); }
});

await atest('a 400 is not retried -- asking again cannot fix a malformed request', async () => {
  const stub = stubFetch(async () => ({
    ok: false, status: 400, text: async () => 'Invalid parameter',
  }));
  try {
    await openmeteo.modelMaxTemps(51.5, -0.13, '2026-09-27');
    assert.fail('a 400 should throw');
  } catch (e) {
    assert.ok(/400/.test(e.message), `expected the status in the message, got "${e.message}"`);
    assert.strictEqual(stub.calls(), 1,
      `a 400 was retried ${stub.calls()} times; only the statuses that mean "later" should be`);
  } finally { stub.restore(); }
  assert.ok(!openmeteo.RETRYABLE_STATUS.has(400), '400 must not be in the retryable set');
  assert.ok(openmeteo.RETRYABLE_STATUS.has(429), '429 must be retryable');
});

console.log(`\n${passed} passed${process.exitCode ? ', SOME FAILED' : ', all green'}\n`);
})();
