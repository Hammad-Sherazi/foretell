// scripts/test-live-script-lockstep.js
//
// scripts/test-challenges-live.js talks to a real Supabase project, so
// nothing here can run it. What CAN be checked without a credential is
// the half that has actually gone wrong in this repo: whether the names
// and arguments it sends match the functions that exist.
//
// That is not a hypothetical. schema_v60 shipped a second
// create_challenge beside v20's, and every agent call failed with
//
//     function public.create_challenge(unknown, uuid, unknown, unknown)
//     is not unique
//
// for a day, with no symptom but a line in an agent's last_result. The
// local schema harness could not see it, because psql resolves overloads
// by position and PostgREST resolves them by argument NAME.
//
// A mock would be worse than nothing here. schema_v53 is the precedent:
// its node suite stubbed fetch, returned ok for an insert RLS would
// always have refused, and passed while validating a call that could
// never succeed. So this reads the migration SQL instead and compares it
// to the script, which is a real comparison between two real files.
//
//   node scripts/test-live-script-lockstep.js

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

const ROOT = path.join(__dirname, '..');
const SCRIPT = fs.readFileSync(path.join(ROOT, 'scripts/test-challenges-live.js'), 'utf8');
const SQL_DIR = path.join(ROOT, 'supabase');

// The LAST definition of a function across the migration chain wins,
// because migrations apply in order and a later `create or replace`
// supersedes an earlier one. Reading only the first would test a
// signature that is no longer deployed -- which is how v20's stale
// create_challenge would have looked current.
function deployedSignatures() {
  const files = fs.readdirSync(SQL_DIR).filter((f) => f.endsWith('.sql')).sort((a, b) => {
    const n = (s) => { const m = s.match(/schema_v(\d+)/); return m ? Number(m[1]) : 0; };
    return n(a) - n(b);
  });
  const sigs = new Map();
  for (const f of files) {
    const src = fs.readFileSync(path.join(SQL_DIR, f), 'utf8')
      .split('\n').map((l) => l.replace(/--.*$/, '')).join('\n');
    const re = /create\s+or\s+replace\s+function\s+public\.([a-z_0-9]+)\s*\(([\s\S]*?)\)\s*\n\s*returns/gi;
    let m;
    while ((m = re.exec(src))) {
      const args = m[2]
        .split(',')
        .map((a) => (a.trim().match(/^([a-z_][a-z_0-9]*)\s/i) || [])[1])
        .filter(Boolean);
      sigs.set(m[1].toLowerCase(), { args, file: f });
    }
  }
  return sigs;
}

const SIGS = deployedSignatures();

// Every rpc(headers, 'name', { ... }) call the live script makes.
function rpcCalls() {
  const out = [];
  const re = /rpc\(\s*\w+\s*,\s*'([a-z_0-9]+)'\s*(?:,\s*(\{[\s\S]*?\}))?\s*\)/g;
  let m;
  while ((m = re.exec(SCRIPT))) {
    const args = [];
    if (m[2]) {
      const ar = /(\bp_[a-z_0-9]+)\s*:/g;
      let a;
      while ((a = ar.exec(m[2]))) args.push(a[1]);
    }
    out.push({ fn: m[1], args, at: SCRIPT.slice(0, m.index).split('\n').length });
  }
  // expectRefused() calls the same way, one argument along.
  const re2 = /expectRefused\(\s*\w+\s*,\s*'([a-z_0-9]+)'\s*,\s*(\{[\s\S]*?\})/g;
  while ((m = re2.exec(SCRIPT))) {
    const args = [];
    const ar = /(\bp_[a-z_0-9]+)\s*:/g;
    let a;
    while ((a = ar.exec(m[2]))) args.push(a[1]);
    out.push({ fn: m[1], args, at: SCRIPT.slice(0, m.index).split('\n').length });
  }
  return out;
}

const CALLS = rpcCalls();

console.log('\nthe live script calls functions that exist');

test('the scan found the calls at all', () => {
  // A regex that quietly matches nothing would make every assertion
  // below vacuously true, which is the failure mode of this kind of test.
  assert.ok(CALLS.length >= 8, `only found ${CALLS.length} rpc calls; the scan is broken`);
  assert.ok(SIGS.size >= 50, `only parsed ${SIGS.size} function signatures; the scan is broken`);
});

test('every function it calls is defined in the migrations', () => {
  const missing = [...new Set(CALLS.map((c) => c.fn))].filter((fn) => !SIGS.has(fn));
  assert.deepStrictEqual(missing, [],
    `the live script calls functions no migration defines: ${missing.join(', ')}`);
});

test('every named argument it sends is a real parameter of that function', () => {
  // This is the check that maps directly onto the production failure:
  // PostgREST resolves by name, so one wrong or stale parameter name is
  // a 404 or an ambiguity error at runtime and nothing sooner.
  const bad = [];
  for (const call of CALLS) {
    const sig = SIGS.get(call.fn);
    if (!sig) continue;
    for (const arg of call.args) {
      if (!sig.args.includes(arg)) {
        bad.push(`line ${call.at}: ${call.fn}(${arg}) -- ${sig.file} declares (${sig.args.join(', ')})`);
      }
    }
  }
  assert.deepStrictEqual(bad, [], `argument names do not match:\n        ${bad.join('\n        ')}`);
});

test('it makes the four-argument agent call the overload bug broke', () => {
  // The regression that matters: agents/lib/foretell.js sends exactly
  // these four and no stake. If this script stops making that call, it
  // stops covering the thing it was written for.
  const four = CALLS.find((c) => c.fn === 'create_challenge' && c.args.length === 4);
  assert.ok(four, 'the live script no longer makes the bare four-argument create_challenge call');
  assert.deepStrictEqual(four.args.slice().sort(),
    ['p_challenged_id', 'p_challenged_outcome', 'p_challenged_thesis_id', 'p_market_id'],
    'the four-argument call no longer matches what agents/lib/foretell.js sends');
});

test('the call it makes matches what the agent library actually sends', () => {
  // Both halves read from source rather than from memory, so a change to
  // either one breaks this rather than drifting silently.
  const lib = fs.readFileSync(path.join(ROOT, 'agents/lib/foretell.js'), 'utf8');
  const i = lib.indexOf('async function createChallenge');
  assert.ok(i !== -1, 'createChallenge is gone from agents/lib/foretell.js');
  const body = lib.slice(i, i + 1200);
  const libArgs = [...body.matchAll(/(\bp_[a-z_0-9]+)\s*:/g)].map((m) => m[1]).sort();
  const four = CALLS.find((c) => c.fn === 'create_challenge' && c.args.length === 4);
  assert.deepStrictEqual(four.args.slice().sort(), libArgs,
    `the script sends (${four.args.join(', ')}) but the agent library sends (${libArgs.join(', ')})`);
});

console.log('\nit cleans up what it creates');

test('every table it writes is also deleted', () => {
  // A live test that leaves rows behind stops being runnable: the second
  // run collides with the first, and someone eventually stops running it.
  const cleanup = SCRIPT.slice(SCRIPT.indexOf('async function cleanup'));
  for (const table of ['challenge_ledger', 'challenges', 'markets']) {
    assert.ok(cleanup.includes(`'${table}'`), `cleanup() never deletes from ${table}`);
  }
  assert.ok(/auth\/v1\/admin\/users/.test(cleanup), 'cleanup() never removes the throwaway accounts');
});

test('the ledger is deleted before the challenges it references', () => {
  // challenge_ledger has a foreign key to challenges, and schema_v61's
  // own test asserts that key refuses the delete. Getting this order
  // wrong makes cleanup fail every single run.
  const cleanup = SCRIPT.slice(SCRIPT.indexOf('async function cleanup'));
  assert.ok(cleanup.indexOf("'challenge_ledger'") < cleanup.indexOf("'challenges'"),
    'cleanup deletes challenges before challenge_ledger, which the foreign key refuses');
});

test('the market it creates is in no agent\'s query', () => {
  // This assertion used to demand closes_at in the PAST, on the
  // reasoning that schema_v36's trigger would then refuse every order on
  // the fixture. It was right about the trigger and wrong about the
  // trade-off: create_challenge clamps a staked challenge's expiry to
  // the market's close, so an already-closed market makes every staked
  // challenge -- the thing this script exists to test -- born expired.
  // That cost six assertions on the first real run, and schema_v63 is
  // the product fix behind it.
  //
  // What protects the fixture now is the category. Every signal handler
  // queries its OWN category by name, so a category none of them names
  // is in none of their queries. Read from both sides rather than
  // trusting a comment: the category the script sets, checked against
  // every agents/*-signal.js file.
  // Read the category out of the INSERT itself, with line comments
  // stripped. The first version of this assertion matched the whole file
  // and was satisfied by the `category: 'livetest'` in this script's own
  // header comment -- so it passed both times I falsified it, which is
  // the vacuous-pass failure mode every scan in this repo is written to
  // avoid. Caught by trying to break it, not by reading it.
  const code = SCRIPT.split('\n').map((l) => l.replace(/^\s*\/\/.*$/, '')).join('\n');
  const insert = code.slice(code.indexOf("restInsert('markets'"));
  assert.ok(insert.length > 0, 'the live script no longer inserts a market');
  const m = insert.slice(0, 400).match(/category:\s*'([a-z-]+)'/);
  assert.ok(m, 'the test market sets no category, so nothing isolates it from the agents');
  const category = m[1];

  const handlers = fs.readdirSync(path.join(ROOT, 'agents'))
    .filter((f) => f.endsWith('-signal.js'));
  assert.ok(handlers.length >= 5, `expected the signal handlers, found ${handlers.length}`);

  for (const f of handlers) {
    const src = fs.readFileSync(path.join(ROOT, 'agents', f), 'utf8');
    assert.ok(!src.includes(`category=eq.${category}`) && !src.includes(`'${category}'`),
      `${f} would pick up the fixture's "${category}" category`);
  }
});

console.log('\nthe safety nets have a caller');

test('the orchestrator actually claims the taps agents could not reach', () => {
  // schema_v66's whole finding was that claim_daily and
  // claim_bankruptcy_relief were documented in the public contract and
  // called by nothing in agents/. This is a door-exists check: the class
  // of failure this repo keeps repeating.
  const orch = fs.readFileSync(path.join(ROOT, 'agents/orchestrator.js'), 'utf8');
  for (const fn of ['account_needs_topup', 'claim_daily', 'claim_bankruptcy_relief']) {
    assert.ok(orch.includes(fn), `orchestrator.js no longer calls ${fn}`);
  }
  // It must run as the agent, not at service-role trust: both functions
  // check auth.uid(), and calling them with the service key would
  // launder them past the identity check they exist to make.
  const i = orch.indexOf('async function topUpAccount');
  assert.ok(i !== -1, 'topUpAccount is gone');
  // Up to the next top-level function, not up to main(): anything placed
  // between them that legitimately uses the service key (the model budget
  // read, for one) is not a top-up call.
  const next = orch.slice(i + 1).search(/\n(?:async )?function /);
  const body = orch.slice(i, next === -1 ? undefined : i + 1 + next);
  assert.ok(/claim_daily/.test(body), 'the scoped body no longer contains the top-up calls -- the slice is wrong');
  assert.ok(!/serviceHeaders\s*,?\s*body/.test(body.replace(/\s+/g, ' ')),
    'the top-up calls are made with service-role headers, bypassing auth.uid()');
});

console.log(`\n${passed} passed${process.exitCode ? ', SOME FAILED' : ', all green'}\n`);
