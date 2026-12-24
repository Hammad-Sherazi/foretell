'use strict';
// A setup script may not write a column the schema does not have.
//
// Five of them wrote `credential_email` to agent_registry. That column
// has never existed: the orchestrator derives each agent's sign-in email
// from `username` on every run, which is exactly why renaming a username
// breaks sign-in and why `alias` exists. Nothing checked, so the mistake
// was copied into five files and surfaced only when a real operator ran
// them against a real database and got PGRST204 five times.
//
// This codebase's signature defect -- a JS file and a SQL file each
// individually sensible, wrong only in relation to each other -- in the
// one place it is most expensive, because a setup script runs once, by
// hand, by somebody who does not know what it should have done.
//
// It also CREATED the account before failing, so each run left an
// orphaned user with no registry row. The scripts are idempotent, so a
// re-run recovers -- but a failure that half-applies is worse than one
// that does not start.
//
// No database and no network: the table definitions are in the repo.

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
let pass = 0, attempted = 0;
function check(name, fn) {
  attempted += 1;
  try { fn(); console.log(`  ok  ${name}`); pass += 1; }
  catch (err) { console.log(`  FAIL  ${name}\n        ${err.message}`); process.exitCode = 1; }
}

// Columns of a table, taken from its CREATE TABLE plus every ALTER TABLE
// ADD COLUMN anywhere in the chain -- a table that grew a column in a
// later migration is still the same table.
function columnsOf(table) {
  const dir = path.join(ROOT, 'supabase');
  const sql = fs.readdirSync(dir).filter((f) => f.endsWith('.sql'))
    .map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).join('\n');

  const cols = new Set();
  const create = sql.match(new RegExp(
    `create\\s+table\\s+(?:if\\s+not\\s+exists\\s+)?public\\.${table}\\s*\\(([\\s\\S]*?)\\n\\);`, 'i'));
  if (create) {
    for (const line of create[1].split('\n')) {
      const m = line.trim().match(/^(\w+)\s+[a-z]/i);
      if (m && !/^(primary|unique|check|constraint|foreign|references)$/i.test(m[1])) cols.add(m[1]);
    }
  }
  for (const m of sql.matchAll(new RegExp(
    `alter\\s+table\\s+(?:only\\s+)?public\\.${table}\\s+add\\s+column\\s+(?:if\\s+not\\s+exists\\s+)?(\\w+)`, 'gi'))) {
    cols.add(m[1]);
  }
  return cols;
}

check('no setup script writes a column agent_registry does not have', () => {
  const cols = columnsOf('agent_registry');
  assert.ok(cols.has('credential_password') && cols.has('slug') && cols.size > 6,
    `only resolved ${cols.size} columns -- the extractor is broken`);
  // The column that caused this: present only to prove the set is real.
  assert.ok(!cols.has('credential_email'),
    'credential_email now exists, so this check is testing the wrong thing');

  const dir = path.join(ROOT, 'scripts');
  const bad = [];
  let scanned = 0;
  for (const f of fs.readdirSync(dir).filter((x) => /^setup-.*\.js$/.test(x))) {
    const src = fs.readFileSync(path.join(dir, f), 'utf8');
    if (!src.includes('agent_registry')) continue;
    scanned += 1;
    // Keys written in an object literal that reaches agent_registry.
    // Deliberately over-broad across the whole file rather than tracing
    // which object goes where: a false positive costs one allowlist
    // entry, a false negative costs a failed provisioning run.
    // Keys anywhere in an object literal, not just at line-start. The
    // first version anchored on /^\s*/ and did NOT fire when the bug was
    // reintroduced INLINE -- which is the shape these files now have,
    // because removing the bad key joined the lines. A check blind to
    // the exact form the code is in is the vacuous pass this repo keeps
    // finding; only falsifying showed it.
    for (const m of src.matchAll(/[{,]\s*(credential_\w+|account_id|slug|handler|config|enabled|last_\w+)\s*:/g)) {
      if (!cols.has(m[1])) bad.push(`${f}: writes "${m[1]}"`);
    }
  }
  assert.ok(scanned >= 5, `only ${scanned} setup scripts touch agent_registry -- the scan is reading nothing`);
  // The matcher must see both shapes it will meet in the wild.
  for (const probe of ["{ credential_email: X,", "handler: 'x', credential_email: X,"]) {
    const hit = [...probe.matchAll(/[{,]\s*(credential_\w+)\s*:/g)].map((m) => m[1]);
    assert.deepStrictEqual(hit, ['credential_email'], `the matcher cannot see: ${probe}`);
  }
  assert.deepStrictEqual(bad, [],
    'a setup script writes a column agent_registry does not have. PostgREST rejects the whole '
    + `insert with PGRST204, AFTER the account has been created:\n        ${bad.join('\n        ')}`);
});

check('the extractor sees a column added by a later migration', () => {
  // agent_registry is created in v9 and nothing adds to it, so prove the
  // ALTER path on a table that really grew one -- otherwise half this
  // function is untested and would silently stop finding columns.
  const races = columnsOf('races');
  assert.ok(races.has('replay'), 'the CREATE path is broken');
  assert.ok(races.has('strategy_locks_at'),
    'a column added by ALTER TABLE in a later migration is invisible to the extractor');
});

check('every setup script still writes the password, which IS a column', () => {
  // The fix was to delete a key. Deleting the wrong one would leave an
  // agent that cannot sign in, and nothing would say so until its first
  // scheduled run failed.
  const dir = path.join(ROOT, 'scripts');
  const missing = [];
  for (const f of fs.readdirSync(dir).filter((x) => /^setup-.*\.js$/.test(x))) {
    const src = fs.readFileSync(path.join(dir, f), 'utf8');
    if (!src.includes('agent_registry')) continue;
    if (!/credential_password\s*:/.test(src)) missing.push(f);
  }
  assert.deepStrictEqual(missing, [],
    `these insert an agent with no password, so it can never sign in: ${missing.join(', ')}`);
});

check('the registry insert is keyed on the registry row, not the account', () => {
  // A first run that creates the account and then fails -- which the
  // credential_email bug did, five times -- leaves an account with NO
  // registry row. If the insert is guarded by "did I just create the
  // account", the re-run skips it forever and reports success. That is
  // worse than the original failure, because it looks fine.
  //
  // Found by an operator running it twice and getting "registry row left
  // alone" on an agent that had no row at all.
  const dir = path.join(ROOT, 'scripts');
  const bad = [];
  let scanned = 0;
  for (const f of fs.readdirSync(dir).filter((x) => /^setup-.*\.js$/.test(x))) {
    const src = fs.readFileSync(path.join(dir, f), 'utf8');
    const at = src.indexOf("'/rest/v1/agent_registry'");
    if (at < 0) continue;              // reads it but never inserts
    scanned += 1;
    // The guard immediately above the insert. An account-shaped
    // condition there is the bug; a registry-shaped one is the fix.
    const before = src.slice(Math.max(0, at - 900), at);
    const guard = [...before.matchAll(/if\s*\(([^)]{0,80})\)\s*\{/g)].pop();
    if (!guard) { bad.push(`${f}: no guard found before the insert`); continue; }
    if (/created/.test(guard[1]) && !/agent_registry|existingRow|existingRegistry|row/i.test(guard[1])) {
      bad.push(`${f}: guarded by "${guard[1].trim()}" -- an account that exists without a row never gets one`);
    }
  }
  assert.ok(scanned >= 4, `only ${scanned} scripts insert into agent_registry -- the scan is reading nothing`);
  assert.deepStrictEqual(bad, [], `\n        ${bad.join('\n        ')}`);
});

check('no setup script asserts a row is disabled without knowing', () => {
  // These closing notes print unconditionally, after a run that may have
  // found an EXISTING row in any state. setup-market-maker printed
  // "Disabled, as every new agent here ships" directly under its own
  // line reading "enabled = true" -- twice, to a real operator, in one
  // session. An instruction that contradicts its own output two lines up
  // is worse than no instruction.
  const dir = path.join(ROOT, 'scripts');
  const bad = [];
  let scanned = 0;
  for (const f of fs.readdirSync(dir).filter((x) => /^setup-.*\.js$/.test(x))) {
    const src = fs.readFileSync(path.join(dir, f), 'utf8');
    if (!src.includes('agent_registry')) continue;
    scanned += 1;
    // A flat claim about the row's state. "A NEW row ships disabled" is
    // fine -- it is a statement about new rows, true either way.
    // No ^ anchor. The first version used /^Disabled,/m and did NOT fire
    // when the exact production sentence was restored -- because in the
    // source it sits after a `\n` INSIDE a JS string literal, so there is
    // no real line break in front of it. A pattern that cannot match the
    // text as it is actually written is the vacuous pass this repo keeps
    // finding.
    for (const m of src.matchAll(/(This row is disabled|The row is disabled|Both rows are disabled|Disabled, as every new agent)[^\\']*/gi)) {
      bad.push(`${f}: "${m[0].trim().slice(0, 70)}"`);
    }
  }
  assert.ok(scanned >= 8, `only ${scanned} setup scripts scanned -- the scan is reading nothing`);
  // Controls, both ways: it must see the sentence as the source really
  // writes it, and must NOT fire on the replacement.
  const asWritten = "    '\\nDisabled, as every new agent here ships. The orchestrator reads only\\n' +";
  assert.ok(/(Disabled, as every new agent)/i.test(asWritten),
    'the matcher cannot see the sentence in the form the source writes it');
  assert.ok(!/(This row is disabled|The row is disabled|Both rows are disabled|Disabled, as every new agent)/i
    .test('A NEW row ships disabled; an existing one keeps the state shown above.'),
    'the matcher fires on the corrected wording, so it can never pass');
  assert.deepStrictEqual(bad, [],
    `a closing note states the row is disabled, but the row may already exist and be enabled:\n        `
    + bad.join('\n        '));
});

if (attempted < 5) {
  console.log(`  FAIL  only ${attempted} checks attempted`);
  process.exitCode = 1;
}
console.log(`\n  ${pass} passed${process.exitCode ? ', SOME FAILED' : ', all green'}`);
