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

check('this suite does not derive its expectation from a git remote', () => {
  // THE SECOND PRODUCTION FAILURE, asserted where it is actually true.
  // "origin is the repo, so the pin should be origin" is the reasoning
  // that stopped the fleet. The first attempt at this check compared
  // ORIGIN to FLEET_REPO at runtime -- which is right in the archive and
  // WRONG in the fleet repo itself, where origin correctly IS the pin, so
  // it failed CI on the one repository that matters.
  //
  // The invariant is not about the remote at all. It is that this file
  // names the repository deliberately and computes it from nothing, so
  // the same check holds whichever of the two checkouts it runs in.
  const self = fs.readFileSync(__filename, 'utf8')
    .split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
  assert.ok(/const FLEET_REPO\s*=\s*'[\w.-]+\/[\w.-]+'/.test(self),
    'FLEET_REPO is no longer a plain literal -- if it is computed, it will be '
    + 'computed from something that yields the archive');
  // Code-shaped patterns, assembled from fragments so this check's own
  // source does not contain the needles it looks for. Two earlier versions
  // fired on themselves -- first on the phrase "a git remote" in its own
  // name, then on the regex literal in its own pattern list. A scan that
  // can never pass is the vacuous pass's mirror image, and just as useless.
  const R = (a, b) => new RegExp(a + b);
  const derives = [
    R('readFileSync\\([^)]*', '\\.git[/\\\\]'),
    R('\\[rem', 'ote "'),
    R('execSync\\([^)]*', 'rem' + 'ote'),
  ];
  const hit = derives.find((r) => r.test(self));
  assert.ok(!hit,
    `this suite computes its expectation from the checkout again (${hit}). Every `
    + 'derivation available here yields the archive, and the archive must not run '
    + 'the fleet -- see AGENTS.md, "I stopped the fleet by \'fixing\' a guard that '
    + 'was right".');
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

check('the droplet scripts install and update from the fleet repository', () => {
  // They cloned the archive until 27 December 2026. It takes no more
  // pushes, so a box set up from it would run old code indefinitely.
  const dir = path.join(__dirname, 'droplet');
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.sh'));
  assert.ok(files.length >= 3, `only ${files.length} droplet script(s) found`);
  for (const f of files) {
    const src = fs.readFileSync(path.join(dir, f), 'utf8');
    assert.ok(!/Fortell-Prediction-Market/i.test(src), `${f} still names the archived repository`);
  }
  const boot = fs.readFileSync(path.join(dir, 'bootstrap.sh'), 'utf8');
  assert.ok(boot.includes(`REPO_SLUG="${FLEET_REPO}"`), `bootstrap.sh does not clone ${FLEET_REPO}`);
});

if (attempted < 6) {
  process.exitCode = 1;
  console.log(`\n  only ${attempted} checks ran -- the suite was cut short`);
}
console.log(`\n  ${passed} passed${process.exitCode ? ', SOME FAILED' : ', all green'}\n`);
