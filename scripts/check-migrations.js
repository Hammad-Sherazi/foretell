#!/usr/bin/env node
'use strict';
//
// Does the database we actually run on hold every migration on disk?
//
// This is the check that did not exist when schema_v86 shipped four days
// before it was applied, and every aviation observation in those four days
// answered PGRST202 while the workflow reported success. It is also the
// check that would have caught schema_v27, v24/v25 and v79/v80 -- four
// separate multi-week incidents, each found only because a person went
// looking (see supabase/schema_v87_migration_ledger.sql).
//
// The comparison is a pure function over two lists, so it is tested with
// no network, no database and no credential. Only the CLI at the bottom
// needs SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY.
//
// A migration may DECLARE that it is not meant to be applied yet, with a
// marker line and a reason:
//
//     -- apply: deferred -- there is no season yet, and creating one to
//     -- satisfy a migration is backwards
//
// That exists because the alarm's first three days were spent firing on
// schema_v88 and v89, both of which are CORRECTLY unapplied -- v88 needs
// a season nobody should create yet, v89 needs an odds key and a registry
// row. Eighteen consecutive red runs with zero agent errors, which is
// schema_v68's rule for the third time: a flag that fires on correct
// behaviour trains everyone to ignore it, and once the badge is always
// red a genuinely broken run is invisible. That is the four-day v86
// outage again, reached from the opposite direction.
//
// A deferred migration is still LISTED on every run, with its reason. It
// is visible and not fatal, which is the honest shape -- the control
// against a deferral nobody revisits is that it is printed every hour,
// not a timer, because v88 legitimately waits until there is real outside
// competition and that could be months.
//
// Pre-ledger files are reported as their own state rather than as
// missing. v87 deliberately does not backfill v1..v86 -- it cannot know
// whether they ran, and rows claiming they did would be the false paper
// trail this exists to end.

const fs = require('fs');
const path = require('path');

const MIGRATIONS_DIR = path.join(__dirname, '..', 'supabase');

// The first migration that records itself. Anything below this number
// predates the ledger and its absence proves nothing.
const LEDGER_FROM = 87;

function versionOf(filename) {
  const m = /^(?:schema|migration)_v(\d+)_/.exec(filename);
  return m ? Number(m[1]) : null;
}

function migrationFilesOnDisk(dir = MIGRATIONS_DIR) {
  return fs.readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort((a, b) => (versionOf(a) ?? 0) - (versionOf(b) ?? 0));
}

// Reads the marker out of a migration file. Kept separate from the
// comparison so that stays a pure function over lists -- the reason it is
// testable with no database, no network and no credential.
//
// Bounded to the file's own header: a marker further down would be past
// the point anyone reads, and scanning the whole body means a deferral
// mentioned in prose could silence the alarm.
const DEFER_RE = /^--\s*apply:\s*deferred\s*--\s*(.*)$/i;

function readinessOf(filename, dir = MIGRATIONS_DIR) {
  let head = [];
  try {
    head = fs.readFileSync(path.join(dir, filename), 'utf8').split('\n').slice(0, 60);
  } catch { return { ready: true, reason: null }; }

  const at = head.findIndex((l) => DEFER_RE.test(l));
  if (at < 0) return { ready: true, reason: null };

  // The reason runs on across the comment lines that follow, because a
  // real precondition rarely fits on one line and a truncated one reads
  // as a shrug. Stops at the first line that is not a `-- ` continuation,
  // so the rest of the header is not swallowed into it.
  const parts = [DEFER_RE.exec(head[at])[1].trim()];
  for (let i = at + 1; i < head.length; i++) {
    const m = /^--\s?(\S.*)$/.exec(head[i]);
    if (!m) break;
    parts.push(m[1].trim());
  }
  const reason = parts.join(' ').replace(/\s+/g, ' ').trim();
  return { ready: false, reason: reason || null };
}

function readinessMap(diskFiles, dir = MIGRATIONS_DIR) {
  const out = {};
  for (const f of diskFiles) out[f] = readinessOf(f, dir);
  return out;
}

// diskFiles: string[]  recorded: string[] (filenames the database holds)
// readiness: { [filename]: { ready, reason } } -- absent means ready
function compareMigrations(diskFiles, recorded, ledgerFrom = LEDGER_FROM, readiness = {}) {
  const have = new Set(recorded);
  const missing = [];
  const deferred = [];
  const preLedger = [];
  const applied = [];

  for (const f of diskFiles) {
    const v = versionOf(f);
    if (have.has(f)) { applied.push(f); continue; }
    // A file with no version number (schema.sql itself) also predates the
    // ledger -- `?? 0` would make it look modern, so it is handled here.
    if (v === null || v < ledgerFrom) { preLedger.push(f); continue; }
    // Declared not-yet. Listed every run, never fatal.
    const r = readiness[f];
    if (r && r.ready === false) { deferred.push({ file: f, reason: r.reason }); continue; }
    missing.push(f);
  }

  // A row for a file that is not on disk. Rare, but it means the database
  // ran something this checkout does not have -- a deploy from a branch,
  // or a deleted file. Worth saying rather than ignoring.
  const unknown = recorded.filter((f) => !diskFiles.includes(f));

  return {
    // Deferred deliberately does NOT break ok. That is the whole change.
    ok: missing.length === 0 && unknown.length === 0,
    applied, missing, deferred, preLedger, unknown,
    // Is there anything worth printing at all? A caller needs this
    // because a deferred list must still be shown on a run that passes.
    notable: missing.length > 0 || unknown.length > 0 || deferred.length > 0,
  };
}

function describe(result) {
  const lines = [];
  lines.push(`  applied    ${result.applied.length}`);
  lines.push(`  pre-ledger ${result.preLedger.length}  (numbered below v${LEDGER_FROM}; the ledger cannot speak for these)`);
  if (result.missing.length) {
    lines.push('');
    lines.push(`  NOT APPLIED (${result.missing.length}) -- on disk, absent from the database:`);
    for (const f of result.missing) lines.push(`    ${f}`);
    lines.push('');
    lines.push('  Apply these in the SQL editor, in numeric order. Until then any');
    lines.push('  code depending on them fails at runtime, and this project has');
    lines.push('  lost weeks to exactly that four times.');
  }
  if (result.deferred && result.deferred.length) {
    lines.push('');
    lines.push(`  DEFERRED (${result.deferred.length}) -- on disk, declared not ready to apply:`);
    for (const d of result.deferred) lines.push(`    ${d.file}\n      ${d.reason}`);
    lines.push('');
    lines.push('  These do not fail the run. They are listed every time so a');
    lines.push('  deferral nobody revisits stays visible rather than silent.');
  }
  if (result.unknown.length) {
    lines.push('');
    lines.push(`  RECORDED BUT NOT ON DISK (${result.unknown.length}):`);
    for (const f of result.unknown) lines.push(`    ${f}`);
  }
  return lines.join('\n');
}

module.exports = {
  compareMigrations, migrationFilesOnDisk, versionOf, describe,
  readinessOf, readinessMap, LEDGER_FROM,
};

// --------------------------------------------------------------------- CLI
if (require.main === module) {
  (async () => {
    const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY } = process.env;
    if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
      console.error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required');
      process.exit(2);
    }

    const res = await fetch(`${SUPABASE_URL}/rest/v1/schema_migrations?select=filename`, {
      headers: {
        apikey: SUPABASE_SERVICE_ROLE_KEY,
        Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
      },
    });
    const body = await res.text();
    if (!res.ok) {
      // A 404 here almost certainly means v87 itself has not been applied,
      // which is the one case this tool cannot report any other way.
      console.error(`could not read schema_migrations: HTTP ${res.status} -- ${body.slice(0, 200)}`);
      console.error('If this is a 404/PGRST205, apply schema_v87_migration_ledger.sql first.');
      process.exit(2);
    }

    const recorded = JSON.parse(body).map((r) => r.filename);
    const disk = migrationFilesOnDisk();
    const result = compareMigrations(disk, recorded, LEDGER_FROM, readinessMap(disk));

    console.log(result.ok ? 'migrations: in sync' : 'migrations: DRIFT');
    console.log(describe(result));
    process.exit(result.ok ? 0 : 1);
  })().catch((e) => { console.error(e.message); process.exit(2); });
}
