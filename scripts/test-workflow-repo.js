'use strict';
// Every scheduled workflow is pinned to ONE repository, and that
// repository is the one holding the secrets -- which is NOT the `origin`
// of this checkout.
//
// THE ARRANGEMENT, because it is the thing that keeps being got wrong.
// This history lives in two repositories:
//
//   Hammad-Sherazi/foretell                  PUBLIC   <- runs the fleet
//   Hammad-Sherazi/Fortell-Prediction-Market PRIVATE  <- the archive, `origin`
//
// The public one is where the scheduled fleet runs: Actions minutes are
// unmetered on a public repository and the three Supabase secrets are
// configured there. The private archive is metered, and its jobs
// currently fail before their first step -- two jobs, six seconds, zero
// steps recorded, on commits that pass on the public side.
//
// THE PRODUCTION CASE THIS OPENS ON, and it is the second one. The pin
// originally named the public repo, correctly. A later pass read
// "every scheduled run is skipped on origin" as a bug, concluded the
// guard was inverted, and rewrote all four to name the private archive.
// That stopped the fleet: the public repo began skipping every scheduled
// run, and the archive began attempting them and failing on billing. The
// skips it was "fixing" were the guard working exactly as designed.
//
// So the invariant is NOT "the pin equals origin". Deriving it from
// origin is the specific wrong answer that shipped, and the check below
// fails if anyone derives it that way again. The pin names a repository
// deliberately, and changing it has to argue with this file.
//
// Reads the workflow files and .git/config. No network, no credential.

const assert = require('assert');
const fs = require('fs');
const path = require('path');

let passed = 0;
let attempted = 0;
const check = (name, fn) => {
  attempted += 1;
  try { fn(); passed += 1; console.log(`  ok  ${name}`); }
  catch (e) { process.exitCode = 1; console.log(`  FAIL  ${name}\n        ${e.message}`); }
};

const WF = path.join(__dirname, '../.github/workflows');

// The repository that runs the scheduled fleet. A named constant rather
// than anything derived, for the reason in the header: every automatic
// derivation available here (origin, the directory name, the package
// name) yields the ARCHIVE, and the archive must not run the fleet.
const FLEET_REPO = 'Hammad-Sherazi/foretell';

function remoteSlug(name) {
  const cfg = fs.readFileSync(path.join(__dirname, '../.git/config'), 'utf8');
  const m = cfg.match(new RegExp(`\\[remote "${name}"\\][^[]*?url\\s*=\\s*(\\S+)`, 's'));
  if (!m) return null;
  return m[1].replace(/\.git$/, '').replace(/^.*[/:]([^/]+\/[^/]+)$/, '$1');
}

// Every `github.repository == '...'` literal, per file.
function pins() {
  const out = [];
  for (const f of fs.readdirSync(WF).filter((x) => /\.ya?ml$/.test(x))) {
    const src = fs.readFileSync(path.join(WF, f), 'utf8');
    // Strip comment-only lines: this file's own header names both repos
    // while explaining them, and a check a sentence can satisfy -- or
    // break -- is the vacuous pass every scan here is written to avoid.
    const code = src.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
    for (const m of code.matchAll(/github\.repository\s*==\s*'([^']+)'/g)) {
      out.push({ file: f, slug: m[1] });
    }
  }
  return out;
}

const ORIGIN = remoteSlug('origin');
const PINS = pins();

check('the scan found some pins to check', () => {
  // A scan that matches nothing is not a passing scan.
  assert.ok(PINS.length >= 3,
    `only ${PINS.length} workflow pin(s) found -- the scan is reading nothing, so a wrong `
    + 'name would pass unnoticed');
});

check('every scheduled workflow pins the repository that runs the fleet', () => {
  // Case-sensitive on purpose: github.repository is compared
  // case-sensitively by Actions, so "hammad-sherazi/foretell" really
  // would skip every scheduled run.
  const wrong = PINS.filter((p) => p.slug !== FLEET_REPO);
  assert.deepStrictEqual(wrong, [],
    `pinned to something other than the fleet repository ${FLEET_REPO}:\n        `
    + wrong.map((p) => `${p.file} pins ${p.slug}`).join('\n        ')
    + '\n        Every SCHEDULED run of that workflow is silently skipped'
    + '\n        on the repository that holds the secrets.');
});

check('the pin is not derived from this checkout\'s own remote', () => {
  // THE SECOND PRODUCTION FAILURE, asserted directly. "origin is the
  // repo, so the pin should be origin" is the reasoning that stopped the
  // fleet, and it is wrong here by construction: origin is the archive.
  // If the two repos are ever consolidated this check is what has to be
  // argued with, which is the point of it.
  if (ORIGIN === null) { console.log('        (no origin remote; nothing to compare)'); return; }
  assert.notStrictEqual(ORIGIN, FLEET_REPO,
    `origin and the fleet repository now read the same (${ORIGIN}). If the two `
    + 'repositories really were consolidated, update FLEET_REPO and this check '
    + 'deliberately; if not, the pin has been "fixed" to match origin again, which '
    + 'is what stopped the fleet last time.');
  const matchedOrigin = PINS.filter((p) => p.slug === ORIGIN);
  assert.deepStrictEqual(matchedOrigin, [],
    `pinned to origin (${ORIGIN}), the private archive, whose Actions are metered and `
    + 'whose jobs fail before their first step:\n        '
    + matchedOrigin.map((p) => p.file).join(', '));
});

check('a manual dispatch is never gated by the pin', () => {
  // The escape hatch the guard's own comment promises. Without it a wrong
  // name stops the fleet with no way to force a run at all.
  for (const f of fs.readdirSync(WF).filter((x) => /\.ya?ml$/.test(x))) {
    const src = fs.readFileSync(path.join(WF, f), 'utf8');
    const code = src.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
    for (const m of code.matchAll(/if:\s*([^\n]*github\.repository[^\n]*)/g)) {
      assert.ok(/event_name\s*!=\s*'schedule'/.test(m[1]),
        `${f}: the pin gates every event, so a wrong name leaves no way to run it:\n`
        + `        ${m[1].trim()}`);
    }
  }
});

check('every workflow that pins also actually runs on a schedule', () => {
  // A pin on a workflow with no cron is a guard against nothing, and it
  // would quietly stop meaning anything -- the exemption-that-describes-
  // nothing failure, in a workflow.
  for (const { file } of PINS) {
    const src = fs.readFileSync(path.join(WF, file), 'utf8');
    const code = src.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
    assert.ok(/schedule:/.test(code) && /cron:/.test(code),
      `${file} pins a repository but has no schedule -- the guard protects nothing`);
  }
});

if (attempted < 5) {
  process.exitCode = 1;
  console.log(`\n  only ${attempted} checks ran -- the suite was cut short`);
}
console.log(`\n  ${passed} passed${process.exitCode ? ', SOME FAILED' : ', all green'}\n`);
