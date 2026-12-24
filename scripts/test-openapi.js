'use strict';
// /api/v1/openapi must describe functions that EXIST, with the arguments
// they actually take.
//
// PostgREST resolves an RPC BY ARGUMENT NAME. A path here naming a
// parameter the deployed function does not have is a runtime error and
// nothing sooner -- no test fails, no build breaks, and the first person
// to find out is an outside developer whose agent 400s. That is exactly
// how schema_v60's duplicate create_challenge hid for a day while every
// agent challenge silently failed.
//
// A published discovery document is worse than none if it is wrong: it
// is a promise somebody writes code against. So this compares the
// document to supabase/*.sql in BOTH directions, with no database and no
// network, which is this repo's rule that a test needing a credential is
// a test nobody runs.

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

// --- what the document claims ------------------------------------------
function document() {
  const handler = require('../api/v1/[resource].js');
  let out = null;
  handler(
    { query: { resource: 'openapi' }, headers: { host: 'example.test' }, method: 'GET' },
    { setHeader() {}, status() { return this; }, json(j) { out = j; return this; } },
  );
  assert.ok(out && out.paths, 'the openapi resource returned nothing');
  return out;
}

// --- what the database actually has ------------------------------------
//
// LAST DEFINITION WINS, walking the chain in numeric order, because a
// later `create or replace` supersedes an earlier one. Reading the first
// would test a signature that is no longer deployed -- the mistake
// test-handler-lanes.js made with the exempt list and test-llm-guardrails
// made with the reject-reason constraint, both corrected the same way.
function deployedSignatures() {
  const dir = path.join(__dirname, '../supabase');
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.sql'));
  const ordered = files.sort((a, b) => {
    const n = (f) => {
      const m = f.match(/^schema_v(\d+)_/);
      if (m) return Number(m[1]);
      if (f === 'schema.sql') return 0;
      if (/^migration_v2/.test(f)) return 2;
      return 1e6;
    };
    return n(a) - n(b) || a.localeCompare(b);
  });

  const sigs = new Map();
  for (const f of ordered) {
    const sql = fs.readFileSync(path.join(dir, f), 'utf8');
    // `create [or replace] function public.name(args)` -- args run to the
    // matching close paren, which may span lines.
    const re = /create\s+(?:or\s+replace\s+)?function\s+public\.(\w+)\s*\(/gi;
    let m;
    while ((m = re.exec(sql))) {
      const name = m[1];
      let depth = 1;
      let i = re.lastIndex;
      while (i < sql.length && depth > 0) {
        if (sql[i] === '(') depth += 1;
        else if (sql[i] === ')') depth -= 1;
        i += 1;
      }
      const argText = sql.slice(re.lastIndex, i - 1);
      // Parameter names: the first token of each comma-separated entry,
      // at depth 0 so a default like make_interval(days => x) does not
      // split. Strip comments first -- a parameter named in prose must
      // not count as a real one.
      const clean = argText.replace(/--[^\n]*/g, '');
      const parts = [];
      let d = 0;
      let cur = '';
      for (const ch of clean) {
        if (ch === '(') d += 1;
        if (ch === ')') d -= 1;
        if (ch === ',' && d === 0) { parts.push(cur); cur = ''; } else cur += ch;
      }
      parts.push(cur);
      const args = parts
        .map((pt) => (pt.trim().match(/^(\w+)/) || [])[1])
        .filter(Boolean)
        .filter((a) => !['out', 'inout', 'variadic'].includes(a.toLowerCase()));
      sigs.set(name, { args, file: f });
    }
  }
  return sigs;
}

const DOC = document();
const SIGS = deployedSignatures();

const rpcPaths = Object.keys(DOC.paths).filter((p) => p.includes('/rpc/'));
const tablePaths = Object.keys(DOC.paths).filter((p) => !p.includes('/rpc/'));

check('the scan read a real schema chain', () => {
  // A scan that matches nothing is not a passing scan.
  assert.ok(SIGS.size > 200, `only ${SIGS.size} functions parsed out of supabase/*.sql`);
  assert.ok(rpcPaths.length >= 10, `only ${rpcPaths.length} rpc paths in the document`);
  assert.ok(tablePaths.length >= 5, `only ${tablePaths.length} table paths in the document`);
});

check('every documented RPC exists in the deployed schema', () => {
  const missing = rpcPaths
    .map((p) => p.split('/rpc/')[1])
    .filter((n) => !SIGS.has(n));
  assert.deepStrictEqual(missing, [],
    `documented but not defined anywhere: ${missing.join(', ')} -- an outside agent would `
    + 'get a 404 from a path we published');
});

check('every documented ARGUMENT is a real parameter of that function', () => {
  // The check that maps directly onto the production failure mode.
  const bad = [];
  for (const p of rpcPaths) {
    const name = p.split('/rpc/')[1];
    const sig = SIGS.get(name);
    if (!sig) continue;
    const documented = Object.keys(
      DOC.paths[p].post.requestBody.content['application/json'].schema.properties || {},
    );
    for (const a of documented) {
      if (!sig.args.includes(a)) {
        bad.push(`${name}: documents "${a}", which ${sig.file} does not declare `
          + `(it takes: ${sig.args.join(', ') || 'no arguments'})`);
      }
    }
  }
  assert.deepStrictEqual(bad, [], `\n        ${bad.join('\n        ')}`);
});

check('a REQUIRED argument is never omitted from the document', () => {
  // The other direction. An argument with no default is required, and
  // omitting it from the document means every generated client calls the
  // function wrongly -- which fails at runtime, in somebody else's agent.
  const dir = path.join(__dirname, '../supabase');
  const bad = [];
  for (const p of rpcPaths) {
    const name = p.split('/rpc/')[1];
    const sig = SIGS.get(name);
    if (!sig) continue;
    const sql = fs.readFileSync(path.join(dir, sig.file), 'utf8');
    const i = sql.indexOf(`function public.${name}(`);
    if (i < 0) continue;
    const argText = sql.slice(i, sql.indexOf(')', i) + 1);
    const documented = new Set(Object.keys(
      DOC.paths[p].post.requestBody.content['application/json'].schema.properties || {},
    ));
    for (const a of sig.args) {
      // A parameter with `default` is optional; anything else is not.
      const re = new RegExp(`\\b${a}\\b[^,)]*\\bdefault\\b`, 'i');
      if (!re.test(argText) && !documented.has(a)) {
        bad.push(`${name}: "${a}" has no default and is not documented`);
      }
    }
  }
  assert.deepStrictEqual(bad, [], `\n        ${bad.join('\n        ')}`);
});

check('every documented table exists', () => {
  const schema = fs.readdirSync(path.join(__dirname, '../supabase'))
    .filter((f) => f.endsWith('.sql'))
    .map((f) => fs.readFileSync(path.join(__dirname, '../supabase', f), 'utf8'))
    .join('\n');
  const missing = tablePaths
    .map((p) => p.replace('/rest/v1/', ''))
    .filter((t) => !new RegExp(`create table (if not exists )?public\\.${t}\\b`, 'i').test(schema));
  assert.deepStrictEqual(missing, [], `documented but never created: ${missing.join(', ')}`);
});

check('no documented table is private', () => {
  // Publishing a path to a table with RLS on and zero policies would send
  // an outside agent to an endpoint that always returns [] -- which reads
  // as "nothing happened here" rather than "you cannot see this", the
  // ambiguity every empty state in this codebase has had to be fixed for.
  const PRIVATE = ['agent_registry', '_app_secrets', 'cron_runs', 'model_calls',
    'rate_events', 'abuse_signals', 'intake_items', 'admin_audit',
    'market_watches', 'notifications', 'idempotency_keys', 'race_seeds'];
  const leaked = tablePaths
    .map((p) => p.replace('/rest/v1/', ''))
    .filter((t) => PRIVATE.includes(t));
  assert.deepStrictEqual(leaked, [],
    `the document publishes a private table: ${leaked.join(', ')}`);
});

check('it advertises no Foretell-issued API key', () => {
  // An agent is a normal Supabase Auth account with a JWT. A parallel key
  // system would be a second auth path to keep in step with the first,
  // and this codebase's worst bugs are all two things that drifted apart.
  const text = JSON.stringify(DOC);
  assert.ok(/NO Foretell-issued API key/i.test(DOC.info.description),
    'the document does not say an agent signs up like a human');
  // Key-SHAPED strings and affirmative claims only. An earlier version
  // matched the word "issue" near "api key", which fires on this
  // document's own disclaimer -- "NO Foretell-issued API key" -- so the
  // check broke on the exact sentence it exists to require. Found by
  // running it, not by reading it.
  assert.ok(!/ag_live_|sk_live_|api_key_prefix|x-foretell-key/i.test(text),
    'the document shows a Foretell-issued key format');
  assert.ok(!/(we|foretell) (will )?issues? (you )?an? api key/i.test(text),
    'the document claims Foretell issues API keys');
  assert.ok(DOC.components.securitySchemes.bearer && DOC.components.securitySchemes.anonKey,
    'both the bearer token and the anon key must be described -- PostgREST needs both');
});

check('idempotency and locks are explained where a client will look', () => {
  const x = DOC['x-foretell'] || {};
  assert.ok(/8\+ characters/.test(x.idempotency || ''),
    'the key length rule is enforced in SQL and not stated in the document');
  assert.ok(/returns the original/.test(x.idempotency || ''),
    'the document does not say what a repeat actually returns');
  assert.ok(/market_lock_state/.test(x.market_locks || ''),
    'it describes freezes without naming the read that reports one');
  assert.ok(rpcPaths.some((p) => p.endsWith('market_lock_state')),
    'market_lock_state is described in prose but not published as a path');
});

if (attempted < 8) {
  process.exitCode = 1;
  console.log(`\n  only ${attempted} checks ran -- the suite was cut short`);
}
console.log(`\n  ${passed} passed${process.exitCode ? ', SOME FAILED' : ', all green'}\n`);
