'use strict';
// Every new public function must have a caller.
//
// This codebase's most repeated failure is a capability that ships, is
// tested, and is called by nothing: signal_sources before the Manifold
// scout, lib/devig.js before the odds agent, agent_dossier, the meter
// engine, standingScores(), arena-digest. The guard against it has been a
// HAND-KEPT LIST in test-frontend-static.js -- which works exactly as
// well as remembering to extend it, and schema_v102 shipped doorless
// because I did not.
//
// So the list stops being the thing that has to be remembered. This reads
// the migrations themselves: every function added from BASELINE onward
// that anon or authenticated can execute must be reachable from
// somewhere a real caller lives -- the frontend, an agent, or the public
// contract -- or be named here as deliberately doorless WITH A REASON.
//
// Deliberately doorless is legitimate: schema_v44 ships that way and
// argues for it. The point is that it now has to be argued by editing
// this file rather than by forgetting.
//
// No database and no network: it is a comparison of files on disk.

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SQL_DIR = path.join(ROOT, 'supabase');

// Migrations from here on are in scope. Not 1, because this rule is
// being adopted now rather than retroactively asserted over a hundred
// files -- and a scan that fails on a hundred historical functions is one
// people switch off rather than fix.
const BASELINE = 100;

// Named individually with the reason, never matched by a pattern -- the
// same treatment test_v58_function_grants.sql gives mark_verified().
const DELIBERATELY_DOORLESS = {
  // Read by other SQL in this schema -- schema_v67's stall flag and
  // schema_v70's opportunity reach both call it -- and by
  // scripts/test-handler-lanes.js, which compares it against agents/*.js.
  // Never by app.js or a handler, so the scan is right that it has no
  // door in the sense it measures. It is a lookup table for the database
  // to read, not a feature for anyone to open.
  signal_handler_categories: 'a lookup other SQL functions read; schema_v67 and v70 call it',
  voice_record: 'a per-speaker accuracy read that market_voices() (schema_v117) calls for every voice',

  backfill_operator_links:
    'a one-time backfill, called by its own migration and by its test',
  backfill_call_consensus:
    'a one-time backfill, called by its own migration and by its test',
  rescore_forecast_scores:
    'a one-time rescore, called by schema_v74 itself',
  race_eligible_entrants:
    'read inside open_race(); exposing it to a caller would publish who is '
    + 'eligible for a grid before the grid exists',
};

let pass = 0, attempted = 0;
function check(name, fn) {
  attempted += 1;
  try { fn(); console.log(`  ok  ${name}`); pass += 1; }
  catch (err) { console.log(`  FAIL  ${name}\n        ${err.message}`); process.exitCode = 1; }
}

function migrationsInScope() {
  return fs.readdirSync(SQL_DIR)
    .map((f) => ({ f, n: (f.match(/^schema_v(\d+)_/) || [])[1] }))
    .filter((x) => x.n && Number(x.n) >= BASELINE)
    .sort((a, b) => Number(a.n) - Number(b.n))
    .map((x) => x.f);
}

// A function is "public" here if the migration grants execute on it to
// anon or authenticated. One that is revoked from everything is
// service-role or trigger-only and needs no door.
function publicFunctionsIn(sql) {
  const names = new Set();
  const defined = new Set();
  for (const m of sql.matchAll(/create\s+or\s+replace\s+function\s+public\.(\w+)\s*\(/gi)) {
    defined.add(m[1]);
  }
  for (const m of sql.matchAll(/grant\s+execute\s+on\s+function\s+public\.(\w+)\s*\([^)]*\)\s+to\s+([^;]+);/gi)) {
    const to = m[2].toLowerCase();
    if (defined.has(m[1]) && (to.includes('authenticated') || to.includes('anon'))) {
      names.add(m[1]);
    }
  }
  return names;
}

function callerSources() {
  const out = [];
  out.push(fs.readFileSync(path.join(ROOT, 'public/app.js'), 'utf8'));
  out.push(fs.readFileSync(path.join(ROOT, 'api/v1/[resource].js'), 'utf8'));
  const agentDir = path.join(ROOT, 'agents');
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.js')) out.push(fs.readFileSync(p, 'utf8'));
    }
  };
  walk(agentDir);
  return out.join('\n');
}

check('every public function added since the baseline has a caller', () => {
  const files = migrationsInScope();
  assert.ok(files.length, `no migrations at or above v${BASELINE} -- the scan is reading nothing`);

  const callers = callerSources();
  const doorless = [];
  let scanned = 0;

  for (const f of files) {
    const sql = fs.readFileSync(path.join(SQL_DIR, f), 'utf8');
    for (const fn of publicFunctionsIn(sql)) {
      scanned += 1;
      if (DELIBERATELY_DOORLESS[fn]) continue;
      // A quoted name is a call: supabase.rpc('x'), rpc(..., 'x'),
      // /rpc/x, or a documented { name: 'x' } in the contract.
      const re = new RegExp(`['"\`/]${fn}['"\`(]`);
      if (!re.test(callers)) doorless.push(`${fn} (${f})`);
    }
  }

  assert.ok(scanned > 0, `scanned ${files.length} migration(s) and found no public functions -- the extractor is broken`);
  assert.deepStrictEqual(doorless, [],
    `these shipped with no caller anywhere -- add one, or name them in `
    + `DELIBERATELY_DOORLESS with a reason:\n        ` + doorless.join('\n        '));
});

check('every deliberately-doorless entry still names a real function', () => {
  // A stale exemption is worse than none: it sits there covering whatever
  // function later takes that name. Same rule test_v58's allowlist follows.
  const all = new Set();
  for (const f of migrationsInScope()) {
    for (const n of publicFunctionsIn(fs.readFileSync(path.join(SQL_DIR, f), 'utf8'))) all.add(n);
  }
  // Historical ones are legitimate too -- scan the whole chain for these.
  for (const f of fs.readdirSync(SQL_DIR).filter((x) => x.endsWith('.sql'))) {
    const sql = fs.readFileSync(path.join(SQL_DIR, f), 'utf8');
    for (const m of sql.matchAll(/function\s+public\.(\w+)\s*\(/gi)) all.add(m[1]);
  }
  for (const [fn, why] of Object.entries(DELIBERATELY_DOORLESS)) {
    assert.ok(all.has(fn), `DELIBERATELY_DOORLESS names "${fn}", which no migration defines`);
    assert.ok(why && why.length > 25, `"${fn}" is exempted without a real reason`);
  }
});

check('the extractor really finds a function it should', () => {
  // Positive control. A scan that silently matches nothing passes
  // everything, which is the failure every check here is written against.
  const fake = `create or replace function public.zz_probe(p int)
                returns int language sql as $$ select 1 $$;
                grant execute on function public.zz_probe(int) to authenticated;`;
  assert.ok(publicFunctionsIn(fake).has('zz_probe'), 'the extractor cannot see a plain public function');
  const private_ = `create or replace function public.zz_priv() returns trigger language plpgsql as $$ begin return NEW; end; $$;
                    revoke all on function public.zz_priv() from public;`;
  assert.ok(!publicFunctionsIn(private_).has('zz_priv'), 'a revoked function is being treated as public');
});

if (attempted < 3) {
  console.log(`  FAIL  only ${attempted} checks attempted`);
  process.exitCode = 1;
}
console.log(`\n  ${pass} passed${process.exitCode ? ', SOME FAILED' : ', all green'}`);
