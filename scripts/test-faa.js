// scripts/test-faa.js
//
//   node scripts/test-faa.js
//
// The aviation source's parsing and its market-deciding reads. The HTTP
// is NOT tested and cannot be from this environment, which
// agents/lib/faa.js states in its own header.
//
// **Rewritten 2026-09-30 against a real captured response.** The first
// version tested a shape that does not exist: a flat list of events each
// carrying a `type` string to classify. The real feed sends one row per
// AIRPORT with the event kind as the KEY NAME, and against that the old
// parser returned an EMPTY ARRAY for an airport with a live ground stop
// -- which reads as quiet airspace. So this suite opens with that exact
// case, the way the congress and moltbook suites open with the
// production case that was wrong.
//
// Two layers, both required:
//
//   1. Synthetic rows in the REAL outer shape. These cover the TMI lane,
//      which the capture could not: every ground-stop and delay field
//      was null in it.
//   2. The real fixtures in scripts/fixtures/faa/. These pin the parser
//      against reality and are what caught the shape being wrong.
//      Absence is reported LOUDLY rather than skipped -- a suite that
//      silently tests nothing is the vacuous pass this repo keeps
//      having to fix.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const faa = require('../agents/lib/faa');

let passed = 0;
function test(name, fn) {
  try { fn(); console.log(`  ok  ${name}`); passed++; }
  catch (e) { console.error(`  FAIL  ${name}\n        ${e.message}`); process.exitCode = 1; }
}

const FIXTURES = path.join(__dirname, 'fixtures', 'faa');

// An airport row in the real outer shape. Every event field defaults to
// null, exactly as the feed sends them.
function airportRow(airportId, events = {}) {
  return {
    airportId,
    groundStop: null, groundDelay: null, airportClosure: null, freeForm: null,
    arrivalDelay: null, departureDelay: null, airportConfig: null, deicing: null,
    airportLongName: `${airportId} Intl`,
    latitude: '40.0', longitude: '-74.0',
    ...events,
  };
}

// The ten keys every observed inner object carried.
function notam(text, startTime, endTime) {
  return {
    id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
    airportId: 'XXX', createdAt: null, updatedAt: startTime,
    startTime, endTime,
    simpleText: `!XXX 09/001 ${text}`, text,
    notamNumber: 1, issuedDate: startTime,
  };
}

// ---------------------------------------------------------------------
console.log('\nthe regression: an airport with a real programme must parse');

test('a ground stop in the real outer shape produces an event', () => {
  // THE PRODUCTION CASE. Under the pre-2026-09-30 parser this returned
  // [] -- zero events for an airport with a ground stop in effect.
  const ev = faa.normalizeEvents([airportRow('EWR', {
    groundStop: { ...notam('EWR GS THUNDERSTORMS', '2026-09-30T18:00:00Z', '2026-09-30T21:00:00Z'), reason: 'Thunderstorms' },
  })]);
  assert.strictEqual(ev.length, 1, `expected 1 event, got ${ev.length} -- an airport with a ground stop read as quiet`);
  assert.strictEqual(ev[0].kind, faa.KINDS.GROUND_STOP);
  assert.strictEqual(ev[0].airport, 'EWR');
  assert.strictEqual(faa.hasProgram(ev, 'EWR', faa.KINDS.GROUND_STOP), true);
});

test('one airport with two programmes is two events, and one airport', () => {
  const ev = faa.normalizeEvents([airportRow('EWR', {
    groundStop: notam('EWR GS', '2026-09-30T18:00:00Z', '2026-09-30T21:00:00Z'),
    departureDelay: { ...notam('EWR DEP DLY', '2026-09-30T18:00:00Z', '2026-09-30T22:00:00Z'), maxDelay: '1 hour 15 minutes' },
  })]);
  // The divergence asserted explicitly, because the first version of
  // this suite passed on a fixture where both rules gave the same
  // answer -- counting events instead of distinct airports.
  assert.strictEqual(ev.length, 2, 'two programmes on one airport are two events');
  assert.strictEqual(faa.airportsWithPrograms(ev), 1, 'but one airport in trouble');
  assert.notStrictEqual(ev.length, faa.airportsWithPrograms(ev),
    'the fixture no longer distinguishes events from airports -- this check is vacuous again');
  assert.strictEqual(faa.worstDelayMinutes(ev, 'EWR'), 75);
});

// ---------------------------------------------------------------------
console.log('\npresence is not disruption, which is the finding that shapes markets');

test('a curfew NOTAM is recorded and is not a programme', () => {
  // SNA's real row: airportClosure non-null, and it is the noise curfew.
  const ev = faa.normalizeEvents([airportRow('SNA', {
    airportClosure: notam('SNA AD AP CLSD DLY 0630-1315', '2026-09-30T06:30:00Z', '2026-10-02T13:15:00Z'),
  })]);
  assert.strictEqual(ev.length, 1, 'the notice is recorded, not dropped');
  assert.strictEqual(ev[0].lane, faa.LANES.NOTAM);
  assert.strictEqual(ev[0].tradeable, false);
  // The bug this prevents: a market on `airportClosure !== null` would
  // resolve YES every single day.
  assert.strictEqual(faa.hasProgram(ev, 'SNA', faa.KINDS.AIRPORT_CLOSURE), false,
    'a daily curfew reported as a closure would make a trivially-YES market');
  assert.strictEqual(faa.airportsWithPrograms(ev), 0);
  assert.strictEqual(faa.observationRow('SNA', ev).program_count, 0);
  assert.strictEqual(faa.observationRow('SNA', ev).notice_count, 1,
    'and it is still counted, so the observation is a full account');
});

test('a year-long GA restriction is a notice, not a closed airport', () => {
  // LAX's real row, which ran 8,782 hours.
  const ev = faa.normalizeEvents([airportRow('LAX', {
    freeForm: notam('LAX AD AP CLSD TO NON SKED TRANSIENT GA ACFT', '2026-05-27T18:26:00Z', '2027-05-28T16:00:00Z'),
  })]);
  assert.strictEqual(ev[0].tradeable, false);
  assert.ok(ev[0].spanHours > 8000, `span should expose the standing restriction, got ${ev[0].spanHours}`);
});

test('a runway configuration is not a delay', () => {
  const ev = faa.normalizeEvents([airportRow('ORD', {
    airportConfig: notam('ORD arrivals 27L departures 22L', '2026-09-30T12:00:00Z', '2026-09-30T18:00:00Z'),
  })]);
  assert.strictEqual(ev[0].lane, faa.LANES.INFO);
  assert.strictEqual(ev[0].tradeable, false);
  assert.strictEqual(faa.worstDelayMinutes(ev, 'ORD'), null);
});

test('every TMI kind is tradeable and every other kind is not', () => {
  const tmi = ['groundStop', 'groundDelay', 'arrivalDelay', 'departureDelay', 'deicing'];
  const not = ['airportClosure', 'freeForm', 'airportConfig'];
  for (const f of tmi) {
    assert.strictEqual(faa.EVENT_FIELDS[f].lane, faa.LANES.TMI, `${f} must be tradeable`);
  }
  for (const f of not) {
    assert.notStrictEqual(faa.EVENT_FIELDS[f].lane, faa.LANES.TMI, `${f} must not be tradeable`);
  }
  assert.strictEqual(Object.keys(faa.EVENT_FIELDS).length, tmi.length + not.length);
});

// ---------------------------------------------------------------------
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

test('anything unreadable is null, never zero', () => {
  // Number(null) is 0 and 0 is finite -- the trap persona.js hit with
  // "has this at 0c" and reentry.js hit by inventing a 30-point move. A
  // delay of zero and an unparseable field are different facts.
  for (const bad of [null, undefined, '', '   ', 'Undetermined', 'see NOTAM', {}, NaN]) {
    assert.strictEqual(faa.parseDelayMinutes(bad), null, `${JSON.stringify(bad)} must be null`);
  }
  assert.strictEqual(faa.parseDelayMinutes('0 minutes'), 0, 'but a real zero is zero');
});

test('worstDelayMinutes is null when nothing reported one', () => {
  const ev = faa.normalizeEvents([airportRow('EWR', {
    groundStop: notam('EWR GS', '2026-09-30T18:00:00Z', '2026-09-30T21:00:00Z'),
  })]);
  assert.strictEqual(faa.worstDelayMinutes(ev, 'EWR'), null,
    'a ground stop with no stated minutes is not an airport running on time');
  assert.strictEqual(faa.observationRow('EWR', ev).ground_stop, true,
    'and the programme is still recorded');
});

test('spanHours is null when either end is unreadable', () => {
  assert.strictEqual(faa.spanHours(null, '2026-09-30T21:00:00Z'), null);
  assert.strictEqual(faa.spanHours('2026-09-30T18:00:00Z', null), null);
  assert.strictEqual(faa.spanHours('not a date', '2026-09-30T21:00:00Z'), null);
  assert.strictEqual(faa.spanHours('2026-09-30T18:00:00Z', '2026-09-30T21:00:00Z'), 3);
});

// ---------------------------------------------------------------------
console.log('\nthe settlement record invents nothing');

test('no timestamp is parsed out of the feed, only carried raw', () => {
  const ev = faa.normalizeEvents([airportRow('EWR', {
    groundStop: notam('EWR GS', '2026-09-30T18:00:00Z', 'until 2100Z'),
  })]);
  const keys = Object.keys(ev[0]);
  assert.ok(keys.includes('endsAtRaw'), 'the raw string is carried');
  assert.ok(!keys.includes('endsAt'), 'no parsed endsAt -- the feed time fields are the least confident part');
  assert.strictEqual(ev[0].endsAtRaw, 'until 2100Z', 'carried verbatim, not normalised');
});

test('observed_at is ours, not the feed\'s', () => {
  const when = new Date('2026-09-30T09:00:00Z');
  const row = faa.observationRow('EWR', [], when);
  assert.strictEqual(row.observed_at, when.toISOString());
});

test('the observation row states no polarity', () => {
  // Six places in this codebase have got threshold polarity wrong by
  // re-deriving it locally. It lives in threshold.js and nowhere else.
  const ev = faa.normalizeEvents([airportRow('EWR', {
    departureDelay: { ...notam('EWR DEP DLY', '2026-09-30T18:00:00Z', '2026-09-30T22:00:00Z'), maxDelay: '90 minutes' },
  })]);
  const row = faa.observationRow('EWR', ev);
  for (const k of Object.keys(row)) {
    assert.ok(!/above|below|outcome|^yes|direction/i.test(k),
      `observationRow must report levels, not outcomes -- found "${k}"`);
  }
  assert.strictEqual(row.worst_delay_minutes, 90);
});

test('an airport with nothing at all is a real, empty observation', () => {
  const row = faa.observationRow('ATL', faa.normalizeEvents([airportRow('ATL')]));
  assert.strictEqual(row.program_count, 0);
  assert.strictEqual(row.notice_count, 0);
  assert.strictEqual(row.ground_stop, false);
  assert.strictEqual(row.worst_delay_minutes, null);
});

// ---------------------------------------------------------------------
console.log('\nshape tolerance, and the endpoint list the capture settled');

test('a bare array and one wrapper shape both parse', () => {
  const rows = [airportRow('EWR', { groundStop: notam('GS', '2026-09-30T18:00:00Z', '2026-09-30T21:00:00Z') })];
  assert.strictEqual(faa.normalizeEvents(rows).length, 1, 'bare array');
  assert.strictEqual(faa.normalizeEvents({ events: rows }).length, 1, 'wrapped');
  assert.strictEqual(faa.normalizeEvents(null).length, 0, 'and nothing is not a crash');
  assert.strictEqual(faa.normalizeEvents({}).length, 0);
});

test('a row with no airport id yields nothing rather than a null airport', () => {
  const ev = faa.normalizeEvents([{ groundStop: notam('GS', '2026-09-30T18:00:00Z', '2026-09-30T21:00:00Z') }]);
  assert.strictEqual(ev.length, 0, 'an event with no airport cannot settle anything');
});

test('only the endpoint that actually returns JSON is a candidate', () => {
  // /api/airport-status-information returns 200 and XML, which is worse
  // than a 404: the fall-through only fires on 404, so listing it would
  // throw fatally on the first call every time.
  assert.deepStrictEqual(faa.EVENT_PATHS, ['/api/airport-events']);
  assert.ok(!faa.EVENT_PATHS.some((p) => p.includes('status-information')),
    'the XML feed is not a JSON candidate');
});

// ---------------------------------------------------------------------
console.log('\nthe real captured response');

const files = fs.existsSync(FIXTURES)
  ? fs.readdirSync(FIXTURES).filter((f) => f.endsWith('.json'))
  : [];

// Every event across EVERY dated fixture. Fixtures accumulate rather than
// replace (see capture-faa-fixtures.js), because a quiet capture and a
// disrupted one prove different halves of this parser and neither can be
// re-taken from a feed that keeps no history.
function allFixtureEvents() {
  return fixtures().flatMap((f) => faa.normalizeEvents(f.data));
}

// Each capture kept separate, for the checks that compare one against
// another rather than pooling them.
function fixtures() {
  return files.map((f) => ({
    name: f,
    data: JSON.parse(fs.readFileSync(path.join(FIXTURES, f), 'utf8')),
  }));
}

if (!files.length) {
  console.error('  FAIL  scripts/fixtures/faa/ has no JSON fixtures');
  console.error('        Run `node scripts/capture-faa-fixtures.js` from a machine');
  console.error('        with egress. Until then nothing below runs and the parser');
  console.error('        is only checked against shapes written here.');
  process.exitCode = 1;
} else {
  test(`every fixture parses (${files.length} found)`, () => {
    let total = 0;
    for (const f of files) {
      const data = JSON.parse(fs.readFileSync(path.join(FIXTURES, f), 'utf8'));
      const ev = faa.normalizeEvents(data);
      assert.ok(Array.isArray(ev), `${f} did not normalise to an array`);
      total += ev.length;
      for (const e of ev) {
        assert.ok(e.airport && /^[A-Z]{3,4}$/.test(e.airport), `${f}: bad airport "${e.airport}"`);
        assert.ok(Object.values(faa.KINDS).includes(e.kind), `${f}: unknown kind "${e.kind}"`);
        assert.ok(Object.values(faa.LANES).includes(e.lane), `${f}: unknown lane "${e.lane}"`);
      }
    }
    assert.ok(total > 0,
      'every fixture normalised to ZERO events. A quiet airspace is a real answer, ' +
      'but it means these fixtures proved nothing about parsing -- re-capture on a ' +
      'weather day.');
  });

  test('the parser knows every key the real response sends', () => {
    // The lockstep guard: us against the FAA. A new event field would
    // otherwise be silently ignored -- an event the platform cannot see,
    // which is this codebase's signature defect pointed outward.
    const KNOWN_NON_EVENT = new Set([
      'airportId', 'airportLongName', 'latitude', 'longitude',
    ]);
    const unknown = new Set();
    for (const f of files) {
      for (const row of JSON.parse(fs.readFileSync(path.join(FIXTURES, f), 'utf8'))) {
        for (const k of Object.keys(row)) {
          if (!KNOWN_NON_EVENT.has(k) && !(k in faa.EVENT_FIELDS)) unknown.add(k);
        }
      }
    }
    assert.strictEqual(unknown.size, 0,
      `the response carries keys this parser does not classify: ${[...unknown].join(', ')} ` +
      '-- add them to EVENT_FIELDS with a lane, or to KNOWN_NON_EVENT');
  });

  // THE TRIPWIRE, FIRED AND FLIPPED.
  //
  // It used to assert the capture contained NO traffic-management event,
  // as a deliberate tripwire on our own ignorance: every TMI field in the
  // 2026-09-30 capture was null, so ALIASES' delay field names were
  // documentation-derived guesses nothing had ever checked.
  //
  // On 2026-10-21 it fired, naming the exact thing to go and look at. BOS
  // was running a ground delay programme for runway construction and the
  // delay field names were right.
  //
  // So it now asserts the opposite, and still refuses to pass vacuously:
  // the fixtures must contain a TMI event WITH real delay numbers, or
  // every assertion below about delay parsing is checking nothing. A
  // recapture on a quiet day that drops the only GDP must fail loudly
  // rather than quietly turn this suite back into a shape test.
  test('the fixtures contain a real TMI event with real delay numbers', () => {
    const withDelays = allFixtureEvents()
      .filter((e) => e.tradeable)
      .filter((e) => Number.isFinite(e.avgDelayMinutes) || Number.isFinite(e.maxDelayMinutes));

    assert.ok(withDelays.length > 0,
      'no TMI event in any fixture carries delay numbers -- ALIASES is unverified again. '
      + 'Keep the 2026-10-21 capture; fixtures are date-stamped so a quiet recapture adds rather than replaces.');
  });

  // The production case, pinned. avgDelay 55 and maxDelay 279 are the
  // feed's own numbers for a GDP running 17:00Z-03:59Z, which is what
  // settled the unit question: nobody files an eleven-hour advisory over
  // a 55-SECOND average, so the feed means minutes.
  test('the live BOS ground delay programme parses, both numbers kept', () => {
    const bos = allFixtureEvents().find((e) => e.airport === 'BOS' && e.kind === faa.KINDS.GROUND_DELAY);
    assert.ok(bos, 'the 2026-10-21 fixture must still contain the BOS ground delay');

    assert.strictEqual(bos.lane, faa.LANES.TMI);
    assert.strictEqual(bos.tradeable, true);
    assert.strictEqual(bos.avgDelayMinutes, 55);
    assert.strictEqual(bos.maxDelayMinutes, 279);

    // Both survive onto the event, which is why nothing is lost by the
    // observation row flattening them: the full event is stored as jsonb.
    assert.ok(bos.raw && bos.raw.impactingCondition === 'runway construction',
      'the raw FAA object is carried through, so impactingCondition and advisoryUrl are recoverable');
  });

  // worst_delay_minutes is the MAX, deliberately -- but the average must
  // remain reachable. A market settled on 279 is a question about one
  // flight's tail; one settled on 55 is about the typical flight. Those
  // are different markets and the record has to support both.
  test('the observation row flattens to the max without losing the average', () => {
    const events = allFixtureEvents();
    // An EXPLICIT observation time, after the programme's 17:00Z start.
    // Passing the default would make this test's answer depend on the
    // wall clock of whoever runs it -- green all evening and red every
    // morning -- because the same programme is merely ANNOUNCED before
    // 17:00Z. See the announced/in-effect test below.
    const row = faa.observationRow('BOS', events, new Date('2026-10-21T18:00:00Z'));
    assert.strictEqual(row.worst_delay_minutes, 279);
    assert.strictEqual(row.avg_delay_minutes, 55,
      'the average is its own column now -- a market about the typical flight settles on 55, not 279');
    assert.strictEqual(row.max_delay_minutes, 279);
    assert.strictEqual(row.impacting_condition, 'runway construction');
    assert.strictEqual(row.ground_delay, true);
    assert.strictEqual(row.ground_stop, false, 'a ground DELAY is not a ground STOP');

    const stored = row.events.find((e) => e.kind === faa.KINDS.GROUND_DELAY);
    assert.strictEqual(stored.avgDelayMinutes, 55,
      'the average must survive in the stored events blob, or the flattening really would lose it');
  });

  // THE PRODUCTION CASE for schema_v86. The live observer recorded BOS
  // with a ground delay at ~12:00Z on 2026-10-21, five hours before the
  // programme it had read was due to start.
  test('a filed programme is not a delay until it starts', () => {
    // ONE capture, not the pool. allFixtureEvents() merges every dated
    // fixture, and the alpha host carries the same BOS programme -- so a
    // per-airport COUNT over the pool double-counts it. The pool is right
    // for "does this shape parse" and wrong for "how many programmes".
    const prod = fixtures().find((f) => /nasstatus-airport-events-2026-10-21/.test(f.name));
    assert.ok(prod, 'the 2026-10-21 production capture is required');
    const events = faa.normalizeEvents(prod.data);
    const gdp = events.find((e) => e.kind === faa.KINDS.GROUND_DELAY && e.airport === 'BOS');
    assert.ok(gdp, 'the 2026-10-21 fixture must still contain the BOS ground delay programme');
    assert.strictEqual(gdp.startsAtRaw, '2026-10-21T17:00:00Z');
    assert.ok(Date.parse(gdp.issuedAtRaw) < Date.parse(gdp.startsAtRaw),
      'this check is vacuous unless the programme really was filed before it started');

    const before = faa.observationRow('BOS', events, new Date('2026-10-21T12:00:00Z'));
    assert.strictEqual(before.ground_delay, false,
      'a programme filed for 17:00Z is not a delay at 12:00Z');
    assert.strictEqual(before.program_count, 0);
    assert.strictEqual(before.announced_count, 1,
      'and it is not discarded either -- an announced programme is real information');
    assert.strictEqual(before.worst_delay_minutes, null,
      'no delay is in effect, so no delay figure may be stated -- null, never 0');

    const after = faa.observationRow('BOS', events, new Date('2026-10-21T17:00:01Z'));
    assert.strictEqual(after.ground_delay, true);
    assert.strictEqual(after.program_count, 1);
    assert.strictEqual(after.announced_count, 0);
  });

  // The identity finding. Keying programmes on the feed's own `id` would
  // mint a fresh row on every poll and no bracket could ever form.
  test('the feed id is a per-response surrogate, not a programme handle', () => {
    const fx = fixtures();
    const prod = fx.find((f) => /nasstatus-airport-events-2026-10-21/.test(f.name));
    const alpha = fx.find((f) => /alpha-airport-events-2026-10-21/.test(f.name));
    assert.ok(prod && alpha, 'both 2026-10-21 captures are needed to compare the same programme');

    const pick = (f) => faa.programRows(faa.normalizeEvents(f.data))
      .find((r) => r.airport === 'BOS' && r.kind === faa.KINDS.GROUND_DELAY);
    const a = pick(prod); const b = pick(alpha);
    assert.ok(a && b, 'both captures carry the BOS ground delay programme');

    assert.notStrictEqual(a.program_id, b.program_id,
      'this check is vacuous unless the two captures really disagree about the id');
    assert.strictEqual(a.issued_at_raw, b.issued_at_raw,
      'the FAA publication time is the stable half -- identity is composed from this, not from id');
    assert.strictEqual(a.starts_at_raw, b.starts_at_raw);
  });

  // A second TMI kind, with a genuinely different inner shape: deicing
  // carries eventTime/expTime and NO delay fields at all. So a TMI event
  // without delay numbers is a real state, not a parse failure.
  test('a live deicing event is tradeable and carries no delay numbers', () => {
    const elm = allFixtureEvents().find((e) => e.kind === faa.KINDS.DEICING);
    assert.ok(elm, 'the 2026-10-21 fixture must still contain the ELM deicing event');
    assert.strictEqual(elm.tradeable, true);
    assert.strictEqual(elm.avgDelayMinutes, null);
    assert.strictEqual(elm.maxDelayMinutes, null);
    assert.strictEqual(faa.worstDelayMinutes([elm], elm.airport), null,
      'no stated minutes must read as null, never 0');
  });

  test('the real SNA closure is a notice, not a programme', () => {
    // Read from the real bytes rather than the synthetic row above, so
    // this fails if the fixture is ever replaced by one where it isn't.
    const all = files.flatMap((f) =>
      faa.normalizeEvents(JSON.parse(fs.readFileSync(path.join(FIXTURES, f), 'utf8'))));
    const closures = all.filter((e) => e.kind === faa.KINDS.AIRPORT_CLOSURE);
    if (!closures.length) {
      assert.fail('no airportClosure in the fixtures -- this check has nothing to assert on');
    }
    for (const c of closures) {
      assert.strictEqual(c.tradeable, false, `${c.airport} closure must not be tradeable`);
    }
  });
}

console.log(`\n${passed} passed${process.exitCode ? ', SOME FAILED' : ', all green'}\n`);
