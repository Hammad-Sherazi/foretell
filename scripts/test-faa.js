// scripts/test-faa.js
//
//   node scripts/test-faa.js
//
// The aviation source's parsing and its market-deciding reads. The HTTP
// is NOT tested and cannot be: nasstatus.faa.gov is unreachable from
// this environment, which agents/lib/faa.js states in its own header.
//
// What IS tested is every pure function -- which is the half that, if
// wrong, settles a market against a delay figure it misread. The
// selection rule AGENTS.md states applies: no network, no database, no
// credential, so this runs in npm test on any machine.
//
// Two layers:
//
//   1. Synthetic shapes, hand-written here. These pin the BEHAVIOUR and
//      run today, before any real response exists.
//   2. Real fixtures from scripts/fixtures/faa/, if present. These pin
//      the shape against reality. They are absent until somebody runs
//      `node scripts/capture-faa-fixtures.js` from a machine with
//      egress, and their absence is reported LOUDLY rather than skipped
//      quietly -- a suite that silently tests nothing is the vacuous
//      pass this repo keeps having to fix.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const faa = require('../agents/lib/faa');

let passed = 0;
function test(name, fn) {
  try { fn(); console.log(`  ok  ${name}`); passed++; }
  catch (e) { console.error(`  FAIL  ${name}\n        ${e.message}`); process.exitCode = 1; }
}

console.log('\na delay is prose, and an unreadable one is not zero');

test('the phrasings the feed is documented to use all parse', () => {
  assert.strictEqual(faa.parseDelayMinutes('31 minutes'), 31);
  assert.strictEqual(faa.parseDelayMinutes('45 min'), 45);
  assert.strictEqual(faa.parseDelayMinutes('1 hour'), 60);
  assert.strictEqual(faa.parseDelayMinutes('1 hour and 15 minutes'), 75);
  assert.strictEqual(faa.parseDelayMinutes('2 hours 5 mins'), 125);
  assert.strictEqual(faa.parseDelayMinutes('90'), 90);
  assert.strictEqual(faa.parseDelayMinutes(37), 37);
});

test('an unreadable delay is null, never a real zero', () => {
  // Number(null) === 0 and 0 is finite -- the trap persona.js hit with
  // "has this at 0c" and reentry.js hit by inventing a 30-point move.
  // A market settled against a misread delay of "0 minutes" resolves
  // wrongly and reports nothing, so these must not be numbers.
  for (const empty of [null, undefined, '', '   ', 'no delay reported', 'tbd', NaN]) {
    assert.strictEqual(faa.parseDelayMinutes(empty), null,
      `${JSON.stringify(empty)} became a number`);
  }
});

test('a genuine zero is still zero, and distinguishable from unreadable', () => {
  assert.strictEqual(faa.parseDelayMinutes('0 minutes'), 0);
  assert.strictEqual(faa.parseDelayMinutes(0), 0);
  assert.notStrictEqual(faa.parseDelayMinutes('0 minutes'), faa.parseDelayMinutes('tbd'));
});

console.log('\nthe kind decides which template settles it');

test('the most specific phrasing wins', () => {
  // "Ground Delay Program" contains "delay" and must not classify as a
  // generic delay: a ground delay programme and an arrival delay settle
  // different markets.
  assert.strictEqual(faa.classifyKind('Ground Delay Program'), faa.KINDS.GROUND_DELAY);
  assert.strictEqual(faa.classifyKind('Ground Stop'), faa.KINDS.GROUND_STOP);
  assert.strictEqual(faa.classifyKind('GS', 'weather / thunderstorms'), faa.KINDS.GROUND_STOP);
  assert.strictEqual(faa.classifyKind('Airport Closure'), faa.KINDS.CLOSURE);
  assert.strictEqual(faa.classifyKind('Arrival Delay'), faa.KINDS.ARRIVAL_DELAY);
  assert.strictEqual(faa.classifyKind('Departure Delay'), faa.KINDS.DEPARTURE_DELAY);
  assert.strictEqual(faa.classifyKind('Deicing'), faa.KINDS.DEICING);
});

test('an unrecognised kind is an advisory, not a crash and not a guess', () => {
  assert.strictEqual(faa.classifyKind('Runway Configuration Change'), faa.KINDS.ADVISORY);
  assert.strictEqual(faa.classifyKind(undefined, null), faa.KINDS.ADVISORY);
});

console.log('\nthe shape is tolerated, because the shape is the unverified part');

// The three container shapes the documentation disagrees about. If the
// live feed turns out to be a fourth, THIS is the test that will say so
// once the fixtures land.
const SHAPES = {
  bareArray: [
    { airport: 'EWR', type: 'Ground Stop', reason: 'Thunderstorms', avgDelay: '45 minutes' },
  ],
  wrapped: {
    events: [
      { Airport: 'ORD', Type: 'Ground Delay Program', Reason: 'Wind', AvgDelay: '1 hour' },
    ],
  },
  legacyNested: {
    AirportStatusInformation: {
      Delay: [
        { Name: 'ATL', Type: 'Departure Delay', Reason: 'Volume', MaxDelay: '1 hour and 30 minutes' },
      ],
    },
  },
};

test('every documented container shape yields its events', () => {
  for (const [name, data] of Object.entries(SHAPES)) {
    const events = faa.normalizeEvents(data);
    assert.strictEqual(events.length, 1, `${name} produced ${events.length} events`);
    assert.ok(events[0].airport, `${name} lost the airport code`);
  }
});

test('field aliases are read across all three spellings', () => {
  const [ewr] = faa.normalizeEvents(SHAPES.bareArray);
  assert.strictEqual(ewr.airport, 'EWR');
  assert.strictEqual(ewr.kind, faa.KINDS.GROUND_STOP);
  assert.strictEqual(ewr.avgDelayMinutes, 45);

  const [ord] = faa.normalizeEvents(SHAPES.wrapped);
  assert.strictEqual(ord.airport, 'ORD');
  assert.strictEqual(ord.avgDelayMinutes, 60);

  const [atl] = faa.normalizeEvents(SHAPES.legacyNested);
  assert.strictEqual(atl.airport, 'ATL');
  assert.strictEqual(atl.maxDelayMinutes, 90);
});

test('an event with no airport is dropped rather than attributed to nobody', () => {
  const events = faa.normalizeEvents([
    { type: 'Ground Stop', reason: 'Equipment' },          // no airport
    { airport: 'JFK', type: 'Ground Stop', reason: 'Wind' },
  ]);
  assert.strictEqual(events.length, 1);
  assert.strictEqual(events[0].airport, 'JFK');
});

test('no timestamp is ever invented from a string this file cannot verify', () => {
  // The FAA's own time fields are the least-confident part of the
  // client. Parsing "until 2100Z" wrongly settles markets wrongly, so
  // the raw string travels and the caller uses its own observed_at.
  const [e] = faa.normalizeEvents([
    { airport: 'BOS', type: 'Ground Stop', endTime: 'until 2100Z' },
  ]);
  assert.strictEqual(e.endsAtRaw, 'until 2100Z');
  assert.ok(!('endsAt' in e), 'a parsed endsAt appeared -- that is a guess, not a fact');
});

test('garbage in does not throw, it yields nothing', () => {
  for (const junk of [null, undefined, 42, 'a string', {}, { a: { b: { c: {} } } }]) {
    assert.deepStrictEqual(faa.normalizeEvents(junk), [],
      `${JSON.stringify(junk)} produced events`);
  }
});

console.log('\nthe reads a factory actually calls');

// EWR deliberately carries THREE events, two of which are
// programme-kinds. Without that second programme the distinct-airport
// count and the event count agree at 2, and the assertion below passes
// under either rule -- which is what the first version of this fixture
// did, found by falsifying rather than by reading.
const BOARD = faa.normalizeEvents([
  { airport: 'EWR', type: 'Ground Stop', reason: 'Thunderstorms', avgDelay: '45 minutes' },
  { airport: 'EWR', type: 'Airport Closure', reason: 'Runway damage' },
  { airport: 'EWR', type: 'Departure Delay', reason: 'Volume', maxDelay: '1 hour 10 minutes' },
  { airport: 'ORD', type: 'Ground Delay Program', reason: 'Wind', avgDelay: '30 minutes' },
  { airport: 'ATL', type: 'Runway Configuration Change', reason: 'Wind' },
]);

test('a ground stop is found for the airport that has one and not for others', () => {
  assert.strictEqual(faa.hasKind(BOARD, 'EWR', faa.KINDS.GROUND_STOP), true);
  assert.strictEqual(faa.hasKind(BOARD, 'ORD', faa.KINDS.GROUND_STOP), false);
  assert.strictEqual(faa.hasKind(BOARD, 'ATL', faa.KINDS.GROUND_STOP), false);
  // Lower-case input must not silently miss -- an agent reading a
  // market's params is not guaranteed to have upper-cased them.
  assert.strictEqual(faa.hasKind(BOARD, 'ewr', faa.KINDS.GROUND_STOP), true);
});

test('the worst delay is the worst across every event naming that airport', () => {
  // EWR has a 45-minute average and a 70-minute maximum on a second
  // event. Reading only the first event would understate it by 25.
  assert.strictEqual(faa.worstDelayMinutes(BOARD, 'EWR'), 70);
  assert.strictEqual(faa.worstDelayMinutes(BOARD, 'ORD'), 30);
});

test('an airport with no reported delay is null, not zero', () => {
  // ATL has an advisory with no delay figure, and DEN has nothing at
  // all. Both must read as "no number", because a market comparing
  // against a threshold would treat 0 as a real, very low delay.
  assert.strictEqual(faa.worstDelayMinutes(BOARD, 'ATL'), null);
  assert.strictEqual(faa.worstDelayMinutes(BOARD, 'DEN'), null);
});

test('the programme count is distinct airports, not events', () => {
  // EWR contributes TWO programme-kind events (a ground stop and a
  // closure), ORD one. So distinct airports is 2 and events is 3, and
  // the two rules disagree -- which is the only way this assertion says
  // anything. It is the same double-count market_participants() had to
  // be written to avoid, and the same vacuous-pass trap that test's own
  // first draft fell into.
  assert.strictEqual(faa.airportsWithPrograms(BOARD), 2);
  const programmeEvents = BOARD.filter((e) => ['ground_stop', 'ground_delay', 'closure'].includes(e.kind));
  assert.strictEqual(programmeEvents.length, 3,
    'the fixture no longer distinguishes the two rules -- this check is vacuous again');
});

console.log('\nthe observation row is the settlement record');

test('the row carries our own observation time, never the feed\'s', () => {
  const at = new Date('2026-09-30T14:00:00.000Z');
  const row = faa.observationRow('EWR', BOARD, at);
  assert.strictEqual(row.observed_at, '2026-09-30T14:00:00.000Z');
  assert.strictEqual(row.airport, 'EWR');
  assert.strictEqual(row.ground_stop, true);
  assert.strictEqual(row.ground_delay, false);
  assert.strictEqual(row.worst_delay_minutes, 70);
  assert.strictEqual(row.event_count, 3);
});

test('an airport with nothing happening still produces a row', () => {
  // This is the point of recording observations at all. "We looked at
  // DEN at 14:00 and there was no programme" is the fact that settles a
  // market NO; an absent row is indistinguishable from never having
  // looked, which is what makes the feed's lack of history dangerous.
  const row = faa.observationRow('DEN', BOARD, new Date('2026-09-30T14:00:00.000Z'));
  assert.strictEqual(row.ground_stop, false);
  assert.strictEqual(row.worst_delay_minutes, null);
  assert.strictEqual(row.event_count, 0);
});

test('the row states no polarity, because threshold.js owns that', () => {
  // Six places in this codebase have now got threshold polarity wrong
  // by re-deriving it locally. The observation reports a level; whether
  // "above" or "below" resolves YES is thresholdOutcome()'s decision
  // and must not be duplicated here.
  const row = faa.observationRow('EWR', BOARD);
  for (const key of Object.keys(row)) {
    assert.ok(!/above|below|outcome|yes|direction/i.test(key),
      `observationRow exposes "${key}" -- polarity is leaking out of threshold.js`);
  }
});

console.log('\nreal fixtures, once Phase 0 has run');

const FIXTURE_DIR = path.join(__dirname, 'fixtures', 'faa');

test('captured responses parse into events', () => {
  let files = [];
  try {
    files = fs.readdirSync(FIXTURE_DIR).filter((f) => f.endsWith('.json'));
  } catch { /* directory does not exist yet */ }

  if (files.length === 0) {
    // Reported, not skipped. Every scan in this repo refuses to pass on
    // nothing, because a suite that quietly tests zero cases is how a
    // check degrades into decoration.
    console.log('      NOT YET VERIFIED AGAINST A REAL RESPONSE.');
    console.log('      Run `node scripts/capture-faa-fixtures.js` from a machine with');
    console.log('      egress, commit scripts/fixtures/faa/, and re-run this suite.');
    console.log('      Until then agents/lib/faa.js is documented-shape only.');
    return;
  }

  let withEvents = 0;
  for (const f of files) {
    const data = JSON.parse(fs.readFileSync(path.join(FIXTURE_DIR, f), 'utf8'));
    const events = faa.normalizeEvents(data);
    assert.ok(Array.isArray(events), `${f} did not normalise to an array`);
    if (events.length) {
      withEvents++;
      for (const e of events) {
        assert.ok(e.airport && e.airport.length <= 8, `${f}: bad airport code ${e.airport}`);
        assert.ok(Object.values(faa.KINDS).includes(e.kind), `${f}: unknown kind ${e.kind}`);
      }
    }
    console.log(`      ${f}: ${events.length} events`);
  }

  // A quiet airspace is a real answer, so zero events across every
  // fixture is not automatically a parser failure -- but it does mean
  // the fixtures proved nothing about parsing, and that has to be said
  // rather than counted as a pass.
  if (withEvents === 0) {
    console.log('      every fixture normalised to 0 events. Either the airspace was');
    console.log('      genuinely quiet, or the shape is not what ALIASES expects.');
    console.log('      Re-capture during a weather day before trusting the parser.');
  }
});

console.log(`\n${passed} passed${process.exitCode ? ', SOME FAILED' : ', all green'}\n`);
