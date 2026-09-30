// scripts/test-sql-safety.js
//
// Statements that are legal Postgres but that Supabase's PostgREST layer
// refuses. Plain node + assert, no framework, no database.
//
//   node scripts/test-sql-safety.js
//
// The regression this exists for ran every night for weeks. schema_v22's
// recompute_badges() opens with a deliberate, documented
// delete-then-reinsert:
//
//     delete from public.badges;
//
// Perfectly legal SQL, and it worked every time anyone tested it --
// because every one of those tests ran in the Supabase SQL editor as
// `postgres`. Supabase enables pg_safeupdate on the `authenticator`
// role, which every PostgREST request runs through, including the
// service-role call api/cron/maintenance.js makes. It refuses an UPDATE
// or DELETE with no WHERE clause:
//
//     {"code":"21000","message":"DELETE requires a WHERE clause"}
//
// So the nightly job failed on that step every single night and badges
// were only ever recomputed by hand. Nothing surfaced it until
// schema_v28's cron_health() panel was actually looked at.
//
// A test cannot reproduce this against the local harness, which runs as
// a superuser with the extension absent -- the same reason the bug
// survived so long. So this reads the SQL instead, which is enough: the
// guard is purely syntactic.

const assert = require('assert');
const fs = require('fs');
const path = require('path');

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (e) {
    console.error(`FAIL  ${name}`);
    console.error(`      ${e.message}`);
    process.exitCode = 1;
  }
}

const DIR = path.join(__dirname, '..', 'supabase');

// Line comments are stripped first, so a `-- ... where ...` in prose
// above a statement cannot satisfy the check for it.
function statements(src) {
  const clean = src.split('\n').map((l) => l.replace(/--.*$/, '')).join('\n');
  const out = [];
  const re = /\b(update|delete\s+from)\s+([a-z_.]+)\b([\s\S]*?);/gi;
  let m;
  while ((m = re.exec(clean))) {
    const verb = m[1].toLowerCase();
    // `on conflict do update set ...` is part of an INSERT. pg_safeupdate
    // only inspects a top-level UPDATE or DELETE, so an upsert is not
    // what this is looking for and never has a WHERE of its own.
    const before = clean.slice(Math.max(0, m.index - 400), m.index);
    if (/\bon\s+conflict\b[^;]*\bdo\s*$/i.test(before)) continue;
    if (verb === 'update' && !/\bset\b/i.test(m[0])) continue;
    out.push({
      text: m[0].replace(/\s+/g, ' ').trim(),
      line: clean.slice(0, m.index).split('\n').length,
      hasWhere: /\bwhere\b/i.test(m[0]),
    });
  }
  return out;
}

console.log('\nthe production regression');

test('the statement that broke the nightly cron is fixed', () => {
  // Comments stripped: this file's own header quotes the broken
  // statement, and quoting the bug you fixed must not fail the check.
  const v57 = fs.readFileSync(path.join(DIR, 'schema_v57_badges_where_clause.sql'), 'utf8')
    .split('\n').map((l) => l.replace(/--.*$/, '')).join('\n');
  assert.ok(/delete\s+from\s+public\.badges\s+where\s+true/i.test(v57),
    'schema_v57 must re-emit recompute_badges() with a qualified DELETE');
  assert.ok(!/delete\s+from\s+public\.badges\s*;/i.test(v57),
    'schema_v57 still contains the WHERE-less DELETE it exists to replace');
});

test('the re-emit does not hand back grants schema_v40 revoked', () => {
  // recompute_badges() is cron-only. v40 revoked anon/authenticated and
  // left service_role; a re-emit that grants to anon would be a silent
  // widening on a function that rewrites a public table.
  const v57 = fs.readFileSync(path.join(DIR, 'schema_v57_badges_where_clause.sql'), 'utf8');
  const grants = v57.match(/^grant execute on function[^;]*;/gim) || [];
  grants.forEach((g) => {
    assert.ok(!/\banon\b|\bauthenticated\b/i.test(g),
      `schema_v57 grants execute to a non-cron role: ${g.trim()}`);
  });
});

console.log('\nno statement anywhere can hit the same guard');

test('every UPDATE and DELETE in the schema has a WHERE clause', () => {
  // The whole point: the next one fails here, in `npm test`, rather than
  // nightly in a job nobody is watching.
  const bad = [];
  for (const f of fs.readdirSync(DIR).filter((x) => x.endsWith('.sql')).sort()) {
    // schema_v22 is the file the bug shipped in. Migrations are never
    // edited after they ship (see AGENTS.md) -- v57 supersedes it with a
    // `create or replace`, which is the convention this repo uses.
    if (f === 'schema_v22_badges.sql') continue;
    const src = fs.readFileSync(path.join(DIR, f), 'utf8');
    for (const s of statements(src)) {
      if (s.hasWhere) continue;
      bad.push(`supabase/${f}:${s.line}  ${s.text.slice(0, 90)}`);
    }
  }
  assert.deepStrictEqual(bad, [],
    `PostgREST refuses these with 21000 "requires a WHERE clause":\n        ${bad.join('\n        ')}`);
});

test('the scanner really does find a WHERE-less statement', () => {
  // A scanner that silently matches nothing passes every time. This
  // hands it the exact statement from schema_v22 and requires a hit.
  const found = statements('create function f() as $$ begin delete from public.badges; end; $$;');
  assert.strictEqual(found.length, 1, 'scanner missed a bare DELETE');
  assert.strictEqual(found[0].hasWhere, false);
});

test('an upsert is not mistaken for a WHERE-less UPDATE', () => {
  const found = statements(
    'insert into public.t (a) values (1) on conflict (a) do update set b = excluded.b;');
  assert.deepStrictEqual(found, [], 'on conflict do update should not be flagged');
});

console.log(`\n${passed} passed${process.exitCode ? ', SOME FAILED' : ', all green'}\n`);
