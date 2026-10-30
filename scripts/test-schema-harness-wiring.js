// scripts/test-schema-harness-wiring.js
//
//   node scripts/test-schema-harness-wiring.js
//
// Every test file in scripts/schema-test/ must actually be invoked by
// scripts/test-schema-local.sh.
//
// THE GAP THIS CLOSES, HIT WHILE WRITING schema_v90.
//
// The runner applies migrations from a glob, but invokes each TEST with
// its own explicit psql line. So a new test file dropped into that
// directory is silently never run: the harness printed the migration's
// apply line, every other test passed, and it exited 0. A test nobody
// runs catches nothing, and here it was indistinguishable from a test
// that passed -- the vacuous-pass failure mode every scan in this repo is
// written to avoid, in the harness that enforces it everywhere else.
//
// It is a pure comparison between a directory listing and one shell
// script, so it needs no database, no network and no credential -- this
// repo's own rule that a test needing one is a test that does not run.

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const DIR = path.join(ROOT, 'schema-test');
const TESTS = path.join(__dirname, 'schema-test');
const RUNNER = path.join(__dirname, 'test-schema-local.sh');

let passed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`  ok  ${name}`); }
  catch (e) { console.error(`FAIL  ${name}`); console.error(`      ${e.message}`); process.exitCode = 1; }
}

const runner = fs.readFileSync(RUNNER, 'utf8');

// A test file is anything named test_* that the harness could run: .sql
// through psql, .sh executed directly (test_v47 is a shell test, because
// the race it covers only exists BETWEEN two sessions).
const files = fs.readdirSync(TESTS)
  .filter((f) => f.startsWith('test_') && (f.endsWith('.sql') || f.endsWith('.sh')))
  .sort();

console.log('\nevery schema test is wired into the runner');

test('the scan sees test files at all', () => {
  assert.ok(files.length >= 20,
    `only found ${files.length} test files -- this scan would pass vacuously`);
});

test('every test file in scripts/schema-test/ is invoked by the runner', () => {
  const missing = files.filter((f) => !runner.includes(f));
  assert.deepStrictEqual(missing, [],
    `the harness never runs: ${missing.join(', ')}\n`
    + '      It applies migrations from a glob but invokes each test by name, so a\n'
    + '      file it does not name exits 0 having asserted nothing.');
});

test('the runner names no test file that does not exist', () => {
  // The opposite drift: a renamed or deleted test leaves a psql line that
  // fails on a missing file, which ON_ERROR_STOP turns into a harness
  // abort rather than a readable message.
  const named = [...runner.matchAll(/schema-test\/(test_[\w.-]+)/g)].map((m) => m[1]);
  assert.ok(named.length >= 20, `only ${named.length} test invocations found -- the pattern stopped matching`);
  const ghosts = [...new Set(named)].filter((n) => !fs.existsSync(path.join(TESTS, n)));
  assert.deepStrictEqual(ghosts, [],
    `the runner invokes files that are not there: ${ghosts.join(', ')}`);
});

console.log(`\n${passed} passed${process.exitCode ? ', SOME FAILED' : ', all green'}\n`);
