'use strict';
//
// The comparison that would have caught schema_v86 on day one.
//
// Pure functions over two lists -- no database, no network, no
// credential -- so it runs in `npm test` on anyone's machine. That is
// deliberate: this repo's own rule is that a test needing a credential is
// a test that does not run, and the bug class this guards has cost weeks
// four times.

const assert = require('assert');
const { compareMigrations, versionOf, describe, LEDGER_FROM } =
  require('./check-migrations');

let passed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`  ok  ${name}`); }
  catch (e) { console.error(`FAIL  ${name}\n      ${e.message}`); process.exitCode = 1; }
}

console.log('\nthe production case');

// THE v86 SHAPE, as it would occur from here on: a migration shipped on
// one day and applied four days later, with every run green in between.
test('a shipped-but-unapplied migration is reported by name', () => {
  const disk = ['schema_v87_migration_ledger.sql',
                'schema_v88_aviation_factory.sql'];
  const r = compareMigrations(disk, ['schema_v87_migration_ledger.sql']);

  assert.strictEqual(r.ok, false, 'a missing migration must not read as in sync');
  assert.deepStrictEqual(r.missing, ['schema_v88_aviation_factory.sql']);
});

// And the limit of the thing, asserted rather than left to be discovered.
//
// v87 CANNOT speak for v86. It deliberately does not backfill, because it
// cannot know whether v1..v86 ran, and rows claiming they did would be
// exactly the false paper trail it exists to end. So the four incidents
// in its header are the ones it could not have caught -- it catches the
// fifth. Anyone expecting it to vindicate the existing chain should get
// that from this test rather than from a wrong assumption in production.
test('the ledger refuses to vouch for migrations that predate it', () => {
  const disk = ['schema_v86_aviation_programs.sql', 'schema_v87_migration_ledger.sql'];
  const r = compareMigrations(disk, ['schema_v87_migration_ledger.sql']);

  assert.strictEqual(r.ok, true,
    'v86 absent from the ledger is expected, not drift -- it shipped before the ledger existed');
  assert.deepStrictEqual(r.preLedger, ['schema_v86_aviation_programs.sql']);
});

test('a migration numbered at or above the ledger is reported when absent', () => {
  const disk = ['schema_v87_migration_ledger.sql', 'schema_v88_something.sql'];
  const r = compareMigrations(disk, ['schema_v87_migration_ledger.sql']);

  assert.strictEqual(r.ok, false);
  assert.deepStrictEqual(r.missing, ['schema_v88_something.sql']);
  assert.ok(/NOT APPLIED/.test(describe(r)), 'the report must name the state plainly');
  assert.ok(/schema_v88_something\.sql/.test(describe(r)), 'and name the file');
});

console.log('\nwhat it refuses to claim');

test('pre-ledger files are their own state, never "missing"', () => {
  // v87 deliberately does not backfill v1..v86. Reporting 86 files as
  // missing on the first run would make the check noise, and noise is how
  // an alert stops being read.
  const disk = ['schema.sql', 'schema_v3_rewards.sql', 'schema_v86_aviation_programs.sql',
                'schema_v87_migration_ledger.sql'];
  const r = compareMigrations(disk, ['schema_v87_migration_ledger.sql']);

  assert.strictEqual(r.ok, true, 'pre-ledger absence is not drift');
  assert.strictEqual(r.missing.length, 0);
  assert.strictEqual(r.preLedger.length, 3);
  assert.ok(r.preLedger.includes('schema.sql'),
    'schema.sql has no version number and must still be pre-ledger, not modern');
});

test('a row with no file on disk is reported rather than ignored', () => {
  const r = compareMigrations(['schema_v87_migration_ledger.sql'],
    ['schema_v87_migration_ledger.sql', 'schema_v99_from_some_branch.sql']);
  assert.strictEqual(r.ok, false, 'the database ran something this checkout does not have');
  assert.deepStrictEqual(r.unknown, ['schema_v99_from_some_branch.sql']);
});

console.log('\nparsing');

test('version numbers are read, and unnumbered files are null not zero', () => {
  assert.strictEqual(versionOf('schema_v87_migration_ledger.sql'), 87);
  assert.strictEqual(versionOf('migration_v2_admin_bots.sql'), 2);
  assert.strictEqual(versionOf('schema.sql'), null,
    'null, never 0 -- the Number(null) trap that persona.js and reentry.js each hit');
});

console.log('\nthe real repository');

test('every migration on disk is either applied or pre-ledger, never missing', () => {
  const { migrationFilesOnDisk } = require('./check-migrations');
  const disk = migrationFilesOnDisk();
  assert.ok(disk.length > 80, `expected the real migration chain, found ${disk.length}`);

  // Pretend the database holds exactly what this checkout expects it to.
  const atOrAfter = disk.filter((f) => (versionOf(f) ?? 0) >= LEDGER_FROM);
  assert.ok(atOrAfter.length >= 1,
    'there must be at least one ledger-era migration or this check is vacuous');

  const r = compareMigrations(disk, atOrAfter);
  assert.strictEqual(r.ok, true, `a fully-applied chain must read in sync: ${describe(r)}`);
  assert.strictEqual(r.applied.length, atOrAfter.length);
});

console.log('\na migration may declare that it is not ready to apply');

// The alarm's first three days were spent firing on schema_v88 and v89,
// both CORRECTLY unapplied -- eighteen consecutive red runs with zero
// agent errors. schema_v68's rule for the third time: a flag that fires
// on correct behaviour trains everyone to ignore it, and once the badge
// is always red a genuinely broken run is invisible. So these assertions
// open on that production state.
const DISK = ['schema_v87_migration_ledger.sql', 'schema_v88_x.sql', 'schema_v89_y.sql', 'schema_v90_z.sql'];
const APPLIED = ['schema_v87_migration_ledger.sql'];
const DEFERRED_88_89 = {
  'schema_v88_x.sql': { ready: false, reason: 'no season exists yet' },
  'schema_v89_y.sql': { ready: false, reason: 'the agent is not provisioned' },
};

test('the production state: two declared deferrals and one real pending migration', () => {
  const r = compareMigrations(DISK, APPLIED, LEDGER_FROM, DEFERRED_88_89);
  assert.deepStrictEqual(r.missing, ['schema_v90_z.sql'],
    'only the migration that declares itself ready may count as missing');
  assert.strictEqual(r.deferred.length, 2, 'both deferrals must be recognised');
  assert.strictEqual(r.ok, false, 'a ready, unapplied migration must still fail the run');
});

test('once the ready one is applied the run goes green, deferrals and all', () => {
  const r = compareMigrations(DISK, [...APPLIED, 'schema_v90_z.sql'], LEDGER_FROM, DEFERRED_88_89);
  assert.strictEqual(r.ok, true,
    'a declared deferral must not fail the run -- that is the whole change');
  assert.strictEqual(r.deferred.length, 2, 'and it must still be reported');
});

test('a deferral is never silent -- it is printed on the green run too', () => {
  const r = compareMigrations(DISK, [...APPLIED, 'schema_v90_z.sql'], LEDGER_FROM, DEFERRED_88_89);
  assert.strictEqual(r.notable, true,
    'a passing run with deferrals must still have something to print, or the deferral is invisible');
  const out = describe(r);
  assert.ok(/DEFERRED \(2\)/.test(out), 'the deferred block is missing from the report');
  assert.ok(/no season exists yet/.test(out) && /not provisioned/.test(out),
    'the reasons are not printed -- a deferral without its reason is just a silenced alarm');
});

test('an UNMARKED file on disk reads as ready -- the default, from the real files', () => {
  // The synthetic cases below hand compareMigrations an explicit readiness
  // map, which tests how it HANDLES an absent entry and says nothing about
  // what readinessOf() returns for a real unmarked file. Falsifying found
  // that: flipping readinessOf's default to `ready: false` -- which would
  // silence the alarm wholesale -- passed every assertion here.
  //
  // Same vacuous falsification as the evidence-transitivity hop: the
  // mechanism proven to exist while nothing proved it was wired in.
  const { migrationFilesOnDisk, readinessOf } = require('./check-migrations');
  const disk = migrationFilesOnDisk();
  const map = Object.fromEntries(disk.map((f) => [f, readinessOf(f)]));
  const ready = disk.filter((f) => map[f].ready);
  const deferred = disk.filter((f) => !map[f].ready);

  assert.ok(ready.length > disk.length - 10,
    `${deferred.length} of ${disk.length} migrations read as deferred -- the default has flipped, `
    + 'and a deferred-by-default chain is an alarm that can never fire');
  // The parser is proven on a FIXTURE rather than on whatever the repo
  // happens to contain. This assertion used to require at least one real
  // deferral, which made it fail the day the last one was corrected --
  // v88 and v89 turned out to have been applied weeks before their
  // markers were written, so the honest number here is now zero. A check
  // that depends on live state to prove a parser is a check that breaks
  // when the state is right.
  const os2 = require('os');
  const fs2 = require('fs');
  const path2 = require('path');
  const tmp = fs2.mkdtempSync(path2.join(os2.tmpdir(), 'ledger-'));
  try {
    fs2.writeFileSync(path2.join(tmp, 'schema_v999_probe.sql'),
      '-- apply: deferred -- a synthetic probe, long enough to pass the reason floor\n'
      + 'select 1;\n');
    fs2.writeFileSync(path2.join(tmp, 'schema_v998_plain.sql'), 'select 1;\n');
    const probe = readinessOf('schema_v999_probe.sql', tmp);
    const plain = readinessOf('schema_v998_plain.sql', tmp);
    assert.strictEqual(probe.ready, false, 'the deferred marker is not being parsed at all');
    assert.ok(probe.reason && probe.reason.length >= 40,
      'the reason is not being read off the marker');
    assert.strictEqual(plain.ready, true, 'an unmarked file does not read as ready');
  } finally {
    fs2.rmSync(tmp, { recursive: true, force: true });
  }
});

test('nothing is deferred by default', () => {
  // An absent marker means ready. Otherwise a migration nobody marked
  // would quietly stop being checked, which is the failure this whole
  // file exists for.
  const r = compareMigrations(DISK, APPLIED, LEDGER_FROM, {});
  assert.deepStrictEqual(r.missing, ['schema_v88_x.sql', 'schema_v89_y.sql', 'schema_v90_z.sql'],
    'with no readiness declared, every unapplied ledger-era migration must count as missing');
  assert.strictEqual(r.deferred.length, 0);
});

test('the real repository: every deferral, if any, carries a real reason', () => {
  const { migrationFilesOnDisk, readinessMap } = require('./check-migrations');
  const disk = migrationFilesOnDisk();
  const map = readinessMap(disk);
  const deferred = Object.entries(map).filter(([, v]) => !v.ready);

  // ZERO IS A LEGITIMATE ANSWER, and today it is the right one. This used
  // to demand at least one deferral on the grounds that none made the
  // check vacuous -- true of the PARSER, which is why that is now proven
  // on a fixture above, and false of this one, whose job is that every
  // deferral carries a real reason. Nothing to check is a pass, and
  // reporting the count keeps it visible rather than silent.
  console.log(`      (${deferred.length} migration(s) currently deferred)`);

  for (const [file, v] of deferred) {
    // A deferral with no reason, or a one-word one, is a way to silence
    // the alarm permanently. The reason is the only control there is.
    assert.ok(v.reason && v.reason.length >= 40,
      `${file} defers with no real reason ("${v.reason}") -- that is a silenced alarm, not a decision`);
  }
});

console.log(`\n${passed} passed, ${process.exitCode ? 'SOME FAILED' : 'all green'}\n`);
