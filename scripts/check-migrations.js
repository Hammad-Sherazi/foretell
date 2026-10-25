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

// diskFiles: string[]  recorded: string[] (filenames the database holds)
function compareMigrations(diskFiles, recorded, ledgerFrom = LEDGER_FROM) {
  const have = new Set(recorded);
  const missing = [];
  const preLedger = [];
  const applied = [];

  for (const f of diskFiles) {
    const v = versionOf(f);
    if (have.has(f)) { applied.push(f); continue; }
    // A file with no version number (schema.sql itself) also predates the
    // ledger -- `?? 0` would make it look modern, so it is handled here.
    if (v === null || v < ledgerFrom) { preLedger.push(f); continue; }
    missing.push(f);
  }

  // A row for a file that is not on disk. Rare, but it means the database
  // ran something this checkout does not have -- a deploy from a branch,
  // or a deleted file. Worth saying rather than ignoring.
  const unknown = recorded.filter((f) => !diskFiles.includes(f));

  return { ok: missing.length === 0 && unknown.length === 0, applied, missing, preLedger, unknown };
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
  if (result.unknown.length) {
    lines.push('');
    lines.push(`  RECORDED BUT NOT ON DISK (${result.unknown.length}):`);
    for (const f of result.unknown) lines.push(`    ${f}`);
  }
  return lines.join('\n');
}

module.exports = { compareMigrations, migrationFilesOnDisk, versionOf, describe, LEDGER_FROM };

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
    const result = compareMigrations(migrationFilesOnDisk(), recorded);

    console.log(result.ok ? 'migrations: in sync' : 'migrations: DRIFT');
    console.log(describe(result));
    process.exit(result.ok ? 0 : 1);
  })().catch((e) => { console.error(e.message); process.exit(2); });
}
