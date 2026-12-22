#!/usr/bin/env node
//
// scripts/test-no-vendor-names.js
//
// This repository is going public, and nothing in it should name the agent
// harness it was built with. That is the operator's decision and it is not
// self-enforcing: a harness writes its own directory into the working tree
// on every session, a pasted transcript carries upload paths, and a test
// fixture can pick up a product name because the sentence read naturally.
// All three have happened here.
//
// So it is a test rather than a convention. Pure file reads: no database,
// no network, no credential, so it runs in npm test on any machine --
// this repo's own rule that a test needing a credential is a test nobody
// runs.
//
// TWO MENTIONS ARE REQUIRED AND ARE ALLOWLISTED BY NAME. Both exist in
// order to REMOVE the name rather than to refer to it:
//   - .gitignore            keeps the harness directory out of the tree
//   - extract-user-turns.js holds the redaction list, which cannot redact
//                           a token without naming it
// Listing them by name rather than matching a pattern is deliberate: a
// pattern would quietly excuse the next file that picks a name up.

const fs = require('fs');
const path = require('path');
const assert = require('node:assert');
const { execFileSync } = require('child_process');
const { redactHarnessPaths } = require('./extract-user-turns.js');

const ROOT = path.join(__dirname, '..');
const VENDORS = [/claude/i, /anthropic/i, /cursor\.(sh|com)/i, /copilot/i];
const ALLOWED = new Set(['.gitignore', 'scripts/extract-user-turns.js']);

let pass = 0, fail = 0, attempted = 0;
function check(name, fn) {
  attempted++;
  try { fn(); console.log(`  ok   ${name}`); pass++; }
  catch (e) { console.log(`  FAIL ${name}\n       ${e.message}`); fail++; }
}

function tracked() {
  return execFileSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8' })
    .split('\n').filter(Boolean);
}

check('no tracked path names the harness', () => {
  const hits = tracked().filter((f) => VENDORS.some((v) => v.test(f)));
  assert.strictEqual(hits.length, 0,
    `tracked paths name a vendor: ${hits.join(', ')}\n` +
    '       dev tooling belongs in tools/ with scripts/install-dev-tools.sh\n' +
    '       copying it into the gitignored harness directory.');
});

check('no tracked file CONTENT names the harness, outside the two that must', () => {
  const offenders = [];
  let scanned = 0;
  for (const f of tracked()) {
    if (ALLOWED.has(f)) continue;
    const abs = path.join(ROOT, f);
    let body;
    try { body = fs.readFileSync(abs, 'utf8'); } catch { continue; }
    // Skip anything that is not text; a binary read would match noise.
    if (body.includes('\u0000')) continue;
    scanned++;
    body.split('\n').forEach((line, i) => {
      if (VENDORS.some((v) => v.test(line))) offenders.push(`${f}:${i + 1}: ${line.trim().slice(0, 90)}`);
    });
  }
  // Refuse to pass on no match -- a scan that reads nothing is not a
  // passing scan, which is the vacuous pass every check here guards.
  assert.ok(scanned > 50, `only scanned ${scanned} files -- the scan is not reading the repo`);
  assert.strictEqual(offenders.length, 0,
    `${offenders.length} line(s) name a vendor:\n       ${offenders.slice(0, 12).join('\n       ')}`);
});

check('the two allowlisted files really do still need their mention', () => {
  // If one stops containing a vendor token, the allowlist entry is stale
  // and must be deleted, or it silently covers whatever lands there next.
  for (const f of ALLOWED) {
    const body = fs.readFileSync(path.join(ROOT, f), 'utf8');
    assert.ok(VENDORS.some((v) => v.test(body)),
      `${f} is allowlisted but names no vendor -- drop it from ALLOWED`);
  }
});

check('redaction masks harness paths, branches and product names', () => {
  const cases = [
    ['/root/.claude/uploads/a/brief.md', '/root/.[harness]/uploads/a/brief.md'],
    ['origin/claude/foretell-x -> claude/foretell-x', 'origin/[harness]/foretell-x -> [harness]/foretell-x'],
    ['brief for Claude Code', 'brief for [harness]'],
    ['~/.cursor/sessions/x.jsonl', '~/.[harness]/sessions/x.jsonl'],
  ];
  for (const [input, want] of cases) {
    assert.strictEqual(redactHarnessPaths(input), want, `redacting ${JSON.stringify(input)}`);
  }
});

check('redaction leaves the project and its markets alone', () => {
  // The failure that would matter most: a redaction broad enough to mask
  // this repo's own paths would corrupt every quoted entry it touched.
  const untouched = [
    'supabase/schema_v98_conviction.sql and agents/market-maker.js',
    'Will BTC be above $76,741 in the next 24 hours?',
    'origin/main, origin/foretell-schema-verification',
    'agents/lib/dispositions.js decides the side, never the model',
  ];
  for (const t of untouched) {
    assert.strictEqual(redactHarnessPaths(t), t, `must not touch ${JSON.stringify(t)}`);
  }
});

check('every session note is already redacted', () => {
  const dir = path.join(ROOT, 'docs');
  const notes = fs.readdirSync(dir).filter((f) => /^session-notes-.*\.md$/.test(f));
  assert.ok(notes.length >= 3, `expected the session notes, found ${notes.length}`);
  for (const n of notes) {
    const body = fs.readFileSync(path.join(dir, n), 'utf8');
    const hits = body.split('\n')
      .map((l, i) => [i + 1, l])
      .filter(([, l]) => VENDORS.some((v) => v.test(l)));
    assert.strictEqual(hits.length, 0,
      `${n} names a vendor at line(s) ${hits.map(([i]) => i).join(', ')} -- ` +
      're-run the redaction over docs/');
  }
});

check('the installer exists and puts tools/ somewhere a harness reads', () => {
  const sh = fs.readFileSync(path.join(ROOT, 'scripts/install-dev-tools.sh'), 'utf8');
  assert.ok(/AGENT_SKILLS_DIR/.test(sh), 'the installer must honour AGENT_SKILLS_DIR');
  assert.ok(fs.existsSync(path.join(ROOT, 'tools/session-report/SKILL.md')),
    'tools/session-report/SKILL.md is missing -- the skill has no tracked home');
});

console.log(`\n${pass} passed, ${fail} failed`);
// A truncated run must not read as green.
assert.ok(attempted >= 7, `only ${attempted} checks attempted -- the suite was cut short`);
process.exit(fail ? 1 : 0);
