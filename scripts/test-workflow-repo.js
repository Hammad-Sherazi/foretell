'use strict';
// Every scheduled workflow is pinned to one repository, and the literal
// it names must be the repository this checkout actually is.
//
// THE PRODUCTION CASE THIS OPENS ON. The guard was written with the
// PUBLIC MIRROR's name -- Hammad-Sherazi/foretell -- which inverted it
// completely: the fleet was pinned to the one repo that holds no secrets
// and must never run it, and every scheduled run on the real repository
// was skipped. Four workflows, three days, reported as `skipped` rather
// than red, so nothing anywhere went amber.
//
// The aviation observations lost in those three days cannot be
// recovered: that feed keeps no history, which is the entire reason the
// observer exists.
//
// The comment directly above the guard said a rename "cannot silently
// stop the fleet with no way to run it". A wrong NAME did exactly that.
// Two things each individually sensible -- a guard against the mirror
// running the fleet, and the repo's actual name -- wrong only in
// relation to each other, which is this codebase's signature defect.
//
// Reads the origin remote out of .git/config and the literals out of the
// workflow files. No network, no credential.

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

// owner/name of the `origin` remote, from .git/config -- the one place
// that says what this checkout IS rather than what somebody believed.
function originSlug() {
  const cfg = fs.readFileSync(path.join(__dirname, '../.git/config'), 'utf8');
  const m = cfg.match(/\[remote "origin"\][^[]*?url\s*=\s*(\S+)/s);
  assert.ok(m, 'no origin remote in .git/config');
  const slug = m[1].replace(/\.git$/, '').replace(/^.*[/:]([^/]+\/[^/]+)$/, '$1');
  assert.ok(/^[\w.-]+\/[\w.-]+$/.test(slug), `could not read an owner/name out of "${m[1]}"`);
  return slug;
}

// Every `github.repository == '...'` literal, per file.
function pins() {
  const out = [];
  for (const f of fs.readdirSync(WF).filter((x) => /\.ya?ml$/.test(x))) {
    const src = fs.readFileSync(path.join(WF, f), 'utf8');
    // Strip comment-only lines: this file's own header quotes the wrong
    // name while explaining it, and a check a sentence can satisfy -- or
    // break -- is the vacuous pass every scan here is written to avoid.
    const code = src.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
    for (const m of code.matchAll(/github\.repository\s*==\s*'([^']+)'/g)) {
      out.push({ file: f, slug: m[1] });
    }
  }
  return out;
}

const ORIGIN = originSlug();
const PINS = pins();

check('the scan found the origin remote and some pins', () => {
  // A scan that matches nothing is not a passing scan.
  assert.ok(/\//.test(ORIGIN), `origin read as "${ORIGIN}"`);
  assert.ok(PINS.length >= 3,
    `only ${PINS.length} workflow pin(s) found -- the scan is reading nothing, so a wrong `
    + 'name would pass unnoticed');
});

check('every pinned repository is the one this checkout actually is', () => {
  // The exact production failure. Case-sensitive on purpose:
  // github.repository is compared case-sensitively by Actions, so
  // "foretell-prediction-market" really would skip every scheduled run.
  const wrong = PINS.filter((p) => p.slug !== ORIGIN);
  assert.deepStrictEqual(wrong, [],
    `pinned to a repository this is not (origin is ${ORIGIN}):\n        `
    + wrong.map((p) => `${p.file} pins ${p.slug}`).join('\n        ')
    + '\n        Every SCHEDULED run of that workflow is silently skipped.');
});

check('no workflow is pinned to the public mirror', () => {
  // Named explicitly rather than left to the comparison above, because
  // this is the specific wrong answer that actually shipped and the
  // mirror holds no secrets -- a fleet pinned there could never run even
  // if it were reached.
  const cfg = fs.readFileSync(path.join(__dirname, '../.git/config'), 'utf8');
  const m = cfg.match(/\[remote "public"\][^[]*?url\s*=\s*(\S+)/s);
  if (!m) { console.log('        (no public remote configured; nothing to compare)'); return; }
  const mirror = m[1].replace(/\.git$/, '').replace(/^.*[/:]([^/]+\/[^/]+)$/, '$1');
  const bad = PINS.filter((p) => p.slug === mirror);
  assert.deepStrictEqual(bad, [],
    `pinned to the public mirror ${mirror}, which holds no secrets: `
    + bad.map((p) => p.file).join(', '));
});

check('a manual dispatch is never gated by the pin', () => {
  // The escape hatch the guard's own comment promises. Without it a wrong
  // name stops the fleet with no way to run it at all -- which is how
  // this went three days without anyone being able to force a run.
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
