// scripts/test-aviation-observer.js
//
// The observer is the only way aviation data ever enters this platform,
// and nothing can backfill it, so the failure that matters most is not a
// crash -- it is writing a row that says something we did not see.
//
// Driven through the REAL agents/lib/faa.js parser against the REAL
// captured FAA response wherever possible, so field names are never
// asserted on both sides independently. Two files each individually
// correct and wrong only in relation to each other is this codebase's
// signature defect; a test that restates one side's spelling cannot see
// it.
//
// global.fetch is stubbed, and that is a claim about OUR loop -- how many
// writes it makes and what it puts in them -- not a claim about what the
// database would accept. The database side is schema_v85's own test,
// which runs as a real `authenticated` role against a real Postgres.
// schema_v53 is the standing precedent for why that split matters: a
// stub that returns ok for an insert RLS would always have refused
// passes while validating a call that could never succeed.

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const run = require('../agents/aviation-observer');
const { normalizeEvents, observationRow } = require('../agents/lib/faa');

let passed = 0;
const log = console.log;
function test(name, fn) {
  return Promise.resolve().then(fn)
    .then(() => { passed++; log(`  ok  ${name}`); })
    .catch((e) => { console.error(`FAIL  ${name}\n      ${e.message}`); process.exitCode = 1; });
}

const realFetch = global.fetch;

// Routes by URL: the FAA host goes to the parser under test, our own
// Supabase host records the write. Nothing is monkey-patched.
//
// The first draft stubbed global.fetch for Supabase only and then
// reassigned faa.airportEvents to simulate an outage -- which does
// nothing, because aviation-observer.js destructures that function at
// import. The outage test PASSED anyway, for the wrong reason: the
// Supabase-shaped stub also answered the FAA call and the parse failed.
// A vacuous pass, found by the other tests breaking around it.
//
// Routing by URL also means the real throttle and retry in faa.js run,
// which costs this suite about two seconds per call. Worth it: this is
// the only path that writes data nothing can ever backfill.
function stubFetch({ faa, writeOverrides = {} } = {}) {
  const writes = [];
  global.fetch = async (url, opts) => {
    const u = String(url);

    if (u.includes('nasstatus.faa.gov')) {
      if (faa === 'down') return { ok: false, status: 404, text: async () => 'not found' };
      return { ok: true, status: 200, text: async () => JSON.stringify(faa || []) };
    }

    const body = JSON.parse(opts.body);
    writes.push(body);
    const o = writeOverrides[body.p_airport];
    if (o) return { ok: false, status: o.status, text: async () => o.body };
    return { ok: true, status: 200, text: async () => '"ok"' };
  };
  return writes;
}

// The real capture, parsed by the real parser.
//
// Chosen by WHAT IT CONTAINS rather than by filename. Fixtures are
// date-stamped (capture-faa-fixtures.js), because a capture taken during
// a ground delay programme destroyed the quiet one that held SNA's
// standing closure, and a feed with no history cannot be re-asked. So
// this asks for the capture with a NOTAM-lane event in it, and fails
// loudly rather than silently testing a fixture that has none.
const FIXTURES = path.join(__dirname, 'fixtures', 'faa');

function captureWithANotice() {
  const files = fs.readdirSync(FIXTURES).filter((f) => f.endsWith('.json')).sort();
  for (const f of files) {
    const data = JSON.parse(fs.readFileSync(path.join(FIXTURES, f), 'utf8'));
    if (normalizeEvents(data).some((e) => e.lane === 'notam')) return data;
  }
  throw new Error(
    `no fixture in ${FIXTURES} carries a NOTAM-lane event -- the standing-closure `
    + 'assertion below would pass vacuously. Restore the quiet capture.');
}

const RAW = captureWithANotice();
const REAL_EVENTS = normalizeEvents(RAW);

(async () => {
  log('\nthe all-clear row is the point');

  await test('a quiet airport is still written, as a positive all-clear', async () => {
    const writes = stubFetch({ faa: [] });
    const r = await run({ supabaseUrl: 'http://db', headers: {},
                          config: { airports: ['EWR', 'BOS'] } });
    assert.strictEqual(writes.length, 2, 'both watched airports must get a row');
    for (const w of writes) {
      assert.strictEqual(w.p_ground_stop, false);
      assert.strictEqual(w.p_program_count, 0);
    }
    assert.deepStrictEqual(r.recorded, ['EWR', 'BOS']);
    assert.strictEqual(r.quiet, 2);
  });

  // THE ONE THAT MATTERS MOST. If the feed cannot be read, the observer
  // must write NOTHING. Fifteen false all-clear rows would make
  // aviation_window_coverage() report a window as covered and the
  // resolver settle NO on it -- manufacturing evidence of calm out of
  // our own blindness.
  await test('an unreadable feed writes nothing at all', async () => {
    // Every candidate path 404s, so the real faa.js falls through them
    // all and throws -- its own guarantee that it never returns [] when
    // it cannot see the airspace.
    const writes = stubFetch({ faa: 'down' });
    const r = await run({ supabaseUrl: 'http://db', headers: {},
                          config: { airports: ['EWR', 'BOS', 'SFO'] } });
    assert.strictEqual(writes.length, 0,
      `wrote ${writes.length} row(s) while blind to the airspace`);
    assert.strictEqual(r.recorded.length, 0);
    assert.ok(/airportEvents/.test(r.errors[0]), r.errors[0]);
  });

  log('\nwhat it records is what the parser saw');

  await test('a real ground stop is written as true, with its minutes', async () => {
    // Built by handing the real parser a real-shaped row, so the field
    // spelling comes from faa.js rather than from this file.
    const raw = [{
      airportId: 'EWR',
      groundStop: { avgDelay: '1 hour and 15 minutes', endTime: 'until 2100Z' },
      groundDelay: null, arrivalDelay: null, departureDelay: null,
      deicing: null, airportClosure: null, freeForm: null, airportConfig: null,
    }];
    const expected = observationRow('EWR', normalizeEvents(raw));
    assert.strictEqual(expected.ground_stop, true, 'fixture must contain a ground stop');

    const writes = stubFetch({ faa: raw });
    await run({ supabaseUrl: 'http://db', headers: {}, config: { airports: ['EWR'] } });

    assert.strictEqual(writes[0].p_ground_stop, true);
    assert.strictEqual(writes[0].p_worst_delay_minutes, expected.worst_delay_minutes);
    assert.ok(writes[0].p_program_count > 0);
  });

  await test('an unstated delay is sent as null, never 0', async () => {
    const writes = stubFetch({ faa: [] });
    await run({ supabaseUrl: 'http://db', headers: {}, config: { airports: ['BOS'] } });
    assert.strictEqual(writes[0].p_worst_delay_minutes, null,
      'a quiet airport must not claim 0 minutes of delay');
  });

  // The SNA case, from the real capture: a standing noise curfew. Three
  // of the four real events arrived under freeForm and one under
  // airportClosure with an IDENTICAL inner shape, so the key name cannot
  // be trusted to name the category either.
  await test('a standing NOTAM is recorded as a notice, not a program', async () => {
    assert.ok(REAL_EVENTS.some((e) => e.airport === 'SNA'),
      'the real capture must contain SNA');

    // The raw capture goes in, so the real parser runs on the real bytes.
    const writes = stubFetch({ faa: RAW });
    await run({ supabaseUrl: 'http://db', headers: {}, config: { airports: ['SNA'] } });

    assert.strictEqual(writes[0].p_ground_stop, false,
      'a daily curfew must not read as a ground stop');
    assert.strictEqual(writes[0].p_program_count, 0);
    assert.ok(writes[0].p_notice_count > 0, 'the notice must still be recorded');
  });

  log('\nfailures are per-airport and legible');

  await test('one airport failing does not stop the others', async () => {
    const writes = stubFetch({ faa: [], writeOverrides: { LGA: { status: 500, body: 'Internal Server Error' } } });
    const r = await run({ supabaseUrl: 'http://db', headers: {},
                          config: { airports: ['EWR', 'LGA', 'BOS'] } });
    assert.strictEqual(writes.length, 3, 'it must still attempt every airport');
    assert.deepStrictEqual(r.recorded, ['EWR', 'BOS']);
    assert.strictEqual(r.errors.length, 1);
  });

  await test('a non-2xx names the status, not a parse error', async () => {
    // The same bug that took run #715 red one layer up: res.json() on a
    // 500 reports "Unexpected token" and hides the status.
    const writes = stubFetch({ faa: [], writeOverrides: { EWR: { status: 500, body: 'Internal Server Error' } } });
    const r = await run({ supabaseUrl: 'http://db', headers: {}, config: { airports: ['EWR'] } });
    assert.ok(/HTTP 500/.test(r.errors[0]), `must name the status: ${r.errors[0]}`);
    assert.ok(!/Unexpected token/.test(r.errors[0]), r.errors[0]);
  });

  log('\nthe watch list defines coverage');

  await test('the default list is used when none is configured', async () => {
    const writes = stubFetch({ faa: [] });
    await run({ supabaseUrl: 'http://db', headers: {}, config: {} });
    assert.strictEqual(writes.length, run.DEFAULT_AIRPORTS.length);
  });

  await test('a garbage airport code is dropped rather than written', async () => {
    const writes = stubFetch({ faa: [] });
    const r = await run({ supabaseUrl: 'http://db', headers: {},
                          config: { airports: ['EWR', 'X', 'TOOLONG', 'bos'] } });
    assert.deepStrictEqual(writes.map((w) => w.p_airport), ['EWR', 'BOS'],
      'only valid 3-4 letter codes, upper-cased');
    assert.strictEqual(r.errors.length, 0);
  });

  await test('an all-garbage list writes nothing and says why', async () => {
    const writes = stubFetch({ faa: [] });
    const r = await run({ supabaseUrl: 'http://db', headers: {}, config: { airports: ['X'] } });
    assert.strictEqual(writes.length, 0);
    assert.ok(r.errors.length, 'an empty watch list must report, not pass silently');
  });

  global.fetch = realFetch;
  log(`\n${passed} passed${process.exitCode ? ', SOME FAILED' : ', all green'}\n`);
})();
