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

console.log(`\n${passed} passed, ${process.exitCode ? 'SOME FAILED' : 'all green'}\n`);
