// scripts/test-orchestrator.js
//
//   node scripts/test-orchestrator.js
//
// The orchestrator's failure path, which until now wrote nothing.
//
// A failing agent logged to stderr, incremented a counter and moved on.
// agent_registry was left untouched, so last_run_at stayed null forever
// and the only account of what went wrong lived in a GitHub Actions log.
//
// That was survivable while every agent was ours -- we can read the log.
// It stopped being survivable the moment operators could register their
// own (schema_v45): someone who mistypes their account password gets an
// agent that silently never runs, and the panel that is supposed to show
// them what it did shows an indefinite blank instead.
//
// Nothing here talks to a network. Supabase and every handler are stubbed
// at fetch and at the module registry.

const assert = require('assert');
// A faithful Response stub: one body string, with text() and json()
// both derived from it so they cannot drift. Two of these used to carry
// json() and no text(), which is a shape no real Response has.
function jsonRes(status, obj) {
  const body = JSON.stringify(obj);
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => JSON.parse(body),
    text: async () => body,
  };
}

const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const Module = require('module');

const realLog = console.log;
const realWarn = console.warn;
const realError = console.error;

let passed = 0;
// Report through the REAL console, captured before the suite stubs them out.
// The stubs exist to silence the orchestrator's own logging, and they were
// silencing this too: a failing assertion set process.exitCode and printed
// nothing, so `npm test` said SOME FAILED without ever saying which one. That
// is the same invisible-failure shape this repo keeps finding in production.
async function test(name, fn) {
  try { await fn(); passed++; realLog(`  ok  ${name}`); }
  catch (e) { realError(`FAIL  ${name}\n      ${e.message}`); process.exitCode = 1; }
}

const realFetch = global.fetch;
const realEnv = { ...process.env };

process.env.SUPABASE_URL = 'https://db.invalid';
process.env.SUPABASE_ANON_KEY = 'anon';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'service';

// Swap the handler module the orchestrator requires, so a test can make
// an agent succeed or throw without a real data source.
//
// require.cache alone is not enough: Node resolves the path before it
// consults the cache, and a file that does not exist on disk fails at
// resolution. So resolution is intercepted for this one path.
const HANDLER = path.join(__dirname, '..', 'agents', 'stub-handler.js');
const realResolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  if (request === HANDLER) return HANDLER;
  return realResolve.call(this, request, ...rest);
};
function installHandler(fn) {
  require.cache[HANDLER] = { id: HANDLER, filename: HANDLER, loaded: true, exports: fn };
}

const { main } = require('../agents/orchestrator');

// Records every PATCH the orchestrator sends to agent_registry.
function stub({ agents, handler, migrations }) {
  installHandler(handler);
  const patches = [];
  patches.ledgerReads = 0;
  global.fetch = async (url, options = {}) => {
    // The ledger read the orchestrator does at startup. Defaults to
    // "everything on disk is applied", so existing tests are unaffected.
    if (url.includes('/rest/v1/schema_migrations')) {
      patches.ledgerReads++;
      if (migrations === 'down') return jsonRes(500, { message: 'boom' });
      const { migrationFilesOnDisk, versionOf, LEDGER_FROM, readinessOf } =
        require('./check-migrations');
      const ledgerEra = migrationFilesOnDisk().filter((f) => (versionOf(f) ?? 0) >= LEDGER_FROM);
      if (migrations === 'drift') return jsonRes(200, []);
      // 'deferred-only': every READY migration is applied and the declared
      // deferrals are not, which is the state the run must go green on.
      // Without this mode the default stub applies everything, so nothing
      // is deferred and the distinction cannot be exercised at all.
      if (migrations === 'deferred-only') {
        // SYNTHETIC, not derived from the real readiness map. This used to
        // filter the live files by readinessOf() -- which worked only while
        // a real deferral existed, and broke the day the last one was
        // corrected (v88 and v89 turned out to have been applied weeks
        // before their markers were written). A test that needs live state
        // to construct its scenario is a test that fails when the state is
        // right, which is the opposite of what it is for.
        //
        // Everything applied EXCEPT the probe file the test wrote. The
        // orchestrator then reads the real readinessMap, finds the probe
        // marked deferred, and must go green while still printing it.
        return jsonRes(200, ledgerEra
          .filter((f) => f !== PROBE)
          .map((f) => ({ filename: f })));
      }
      return jsonRes(200, ledgerEra.map((f) => ({ filename: f })));
    }
    if (url.includes('/rest/v1/agent_registry') && options.method === 'PATCH') {
      patches.push({ url, body: JSON.parse(options.body) });
      return jsonRes(204, {});
    }
    if (url.includes('/rest/v1/agent_registry')) {
      return jsonRes(200, agents);
    }
    if (url.includes('/auth/v1/token')) {
      const body = JSON.parse(options.body);
      // A wrong password is the single likeliest way an operator's own
      // agent fails, so the stub models it exactly as Supabase does.
      if (body.password !== 'right-password') {
        return jsonRes(400, { error: 'invalid_grant', message: 'Invalid login credentials' });
      }
      return jsonRes(200, { access_token: 'token' });
    }
    throw new Error(`unexpected url: ${url}`);
  };
  return patches;
}

const AGENT = {
  id: 'agent-1', slug: 'testbot', handler: 'stub-handler',
  account_id: 'acc-1', config: {}, credential_password: 'right-password',
  users: { username: 'testbot' },
};

// Named once: the stub, the two tests and the cleanup all refer to it.
const PROBE = 'schema_v999_deferred_probe.sql';

(async () => {
  const said = [];
  const capture = (...a) => { said.push(a.join(' ')); };
  console.log = capture; console.warn = capture; console.error = capture;

  await test('a successful run records its result', async () => {
    const patches = stub({ agents: [AGENT], handler: async () => ({ reacted: ['m1'] }) });
    await main();
    assert.strictEqual(patches.length, 1);
    assert.deepStrictEqual(patches[0].body.last_result, { reacted: ['m1'] });
    assert.ok(patches[0].body.last_run_at, 'last_run_at was not stamped');
  });

  await test('a THROWN handler still records last_run_at and the error', async () => {
    // The gap this suite exists for. Before, this wrote nothing at all.
    const patches = stub({
      agents: [AGENT],
      handler: async () => { throw new Error('CoinGecko 503'); },
    });
    await main();
    assert.strictEqual(patches.length, 1, 'a failed agent must still write a row');
    assert.ok(patches[0].body.last_run_at, 'last_run_at was not stamped on failure');
    assert.match(patches[0].body.last_result.error, /CoinGecko 503/);
  });

  await test('the stop switch starts no agent, says why, and is not a failure', async () => {
    for (const [rows, want] of [[[{ stopped: true, reason: 'bad source' }], 0], [[{ stopped: false, reason: 'fixed' }], 1], [[], 1]]) {
      let ran = 0;
      const patches = stub({ agents: [AGENT], handler: async () => { ran++; return {}; } });
      const inner = global.fetch;
      let swept = false;
      global.fetch = async (url, o) => {
        if (url.includes('/rest/v1/agent_stops')) return jsonRes(200, rows);
        if (url.includes('status=eq.pending_resolution')) { swept = true; return jsonRes(200, []); }
        return inner(url, o);
      };
      assert.strictEqual(await main(), 0);
      assert.strictEqual(ran, want);
      assert.ok(swept, 'results must still become final');
      if (!want) assert.match(patches[0].body.last_result.skipped, /stopped by an admin: bad source/);
    }
  });

  await test('a wrong password is recorded, not just logged', async () => {
    // An operator mistyping their password is the likeliest failure of
    // the whole self-serve flow, and the one they can least diagnose.
    const patches = stub({
      agents: [{ ...AGENT, credential_password: 'wrong-password' }],
      handler: async () => ({ reacted: [] }),
    });
    await main();
    assert.strictEqual(patches.length, 1);
    assert.match(patches[0].body.last_result.error, /HTTP 400[\s\S]*Invalid login credentials/i);
  });

  await test('the recorded error is bounded', async () => {
    // last_result is shown verbatim in the operator's panel; an
    // unbounded upstream error body should not land there whole.
    const patches = stub({
      agents: [AGENT],
      handler: async () => { throw new Error('x'.repeat(5000)); },
    });
    await main();
    assert.ok(patches[0].body.last_result.error.length <= 500,
      `error was ${patches[0].body.last_result.error.length} chars`);
  });

  await test('one agent failing does not stop the next', async () => {
    let calls = 0;
    const patches = stub({
      agents: [
        { ...AGENT, id: 'a1', slug: 'bad', users: { username: 'bad' } },
        { ...AGENT, id: 'a2', slug: 'good', users: { username: 'good' } },
      ],
      handler: async () => { calls++; if (calls === 1) throw new Error('first one fails'); return { ok: true }; },
    });
    await main();
    assert.strictEqual(patches.length, 2, 'both agents should have written a row');
    assert.match(patches[0].body.last_result.error, /first one fails/);
    assert.deepStrictEqual(patches[1].body.last_result, { ok: true });
  });

  await test('an agent with no linked account is skipped without a crash', async () => {
    const patches = stub({ agents: [{ ...AGENT, users: null }], handler: async () => ({}) });
    await main();
    assert.strictEqual(patches.length, 0);
  });

  realLog('\nthe database has to be running the code we shipped');

  // THE PRODUCTION CASE. schema_v86 shipped on 21 October and was applied
  // on the 25th; in between, every aviation observation answered PGRST202
  // and all 21 runs reported "0 failures".
  await test('a migration on disk but not in the database makes the run red', async () => {
    stub({ agents: [], handler: async () => ({}), migrations: 'drift' });
    const failures = await main();
    assert.ok(failures > 0,
      'schema drift must make the run non-zero -- a green badge is exactly how four days were lost');
  });

  // But it must not refuse to run the agents. Eighteen of nineteen may be
  // perfectly fine, and refusing to trade because a migration is late
  // would be a bigger outage than the one being reported.
  await test('drift is reported without stopping the agents', async () => {
    let ran = 0;
    stub({
      agents: [{ ...AGENT }],
      handler: async () => { ran++; return { ok: true }; },
      migrations: 'drift',
    });
    await main();
    assert.strictEqual(ran, 1, 'the agent still ran despite the drift report');
  });

  // ------------------------------------------------------------------
  // aviation.yml fires every 15 minutes with ONLY_HANDLER. schema_v88 is
  // correctly unapplied -- it depends on a season that does not exist --
  // and it turned 96 runs a day red, which is how a real aviation
  // failure becomes invisible. The alarm belongs in the hourly full run.
  // ------------------------------------------------------------------
  await test('a filtered run does not go red for a migration that is merely late', async () => {
    const patches = stub({ agents: [AGENT], handler: async () => ({ ok: 1 }), migrations: 'drift' });
    process.env.ONLY_HANDLER = 'stub-handler';
    said.length = 0;
    let failures;
    try { failures = await main(); } finally { delete process.env.ONLY_HANDLER; }
    assert.strictEqual(failures, 0,
      'an ONLY_HANDLER pass went red for drift -- 96 red runs a day is how a real aviation failure hides');
    // Skipped, not merely ignored: the round trip must not happen either.
    assert.strictEqual(patches.ledgerReads, 0,
      'the filtered run still queried the ledger -- the check is ignored rather than skipped');
  });

  await test('and it says where the check lives, rather than going quiet', async () => {
    stub({ agents: [AGENT], handler: async () => ({ ok: 1 }), migrations: 'drift' });
    process.env.ONLY_HANDLER = 'stub-handler';
    said.length = 0;
    try { await main(); } finally { delete process.env.ONLY_HANDLER; }
    const line = said.find((l) => /migration ledger/i.test(l));
    assert.ok(line, 'a filtered run says nothing about the ledger -- silent removal reads as "nobody checks this"');
    assert.ok(/full hourly run/i.test(line),
      `the line does not name where the check lives: ${line}`);
  });

  // The three days this check spent red over two CORRECTLY unapplied
  // migrations. Eighteen consecutive failures, zero agent errors, which
  // made a genuinely broken run invisible -- the four-day v86 outage from
  // the opposite direction, and schema_v68's rule for the third time.
  // A real file on disk, marked deferred, created for these two tests and
  // removed afterwards. The orchestrator reads supabase/ itself, so the
  // only way to exercise the deferred path through the REAL parser is for
  // a deferred file to genuinely exist. Removed in a finally so a crash
  // cannot leave it behind for test-sql-safety to trip over.
  const probePath = require('path').join(__dirname, '../supabase', PROBE);
  require('fs').writeFileSync(probePath,
    '-- apply: deferred -- a probe written by scripts/test-orchestrator.js to exercise\n'
    + '-- the deferred path; it is removed again in the same run.\n'
    + 'select 1;\n');
  try {

  await test('a run whose only drift is a declared deferral goes green', async () => {
    stub({ agents: [AGENT], handler: async () => ({ ok: 1 }), migrations: 'deferred-only' });
    const failures = await require('../agents/orchestrator').main();
    assert.strictEqual(failures, 0,
      'a declared deferral made the run red -- that is how the badge stopped meaning anything');
  });

  await test('and the deferral is still printed on that green run', async () => {
    // `said` is the outer capture buffer, so measure from here rather than
    // searching all of it -- an earlier test's output would satisfy this.
    const from = said.length;
    stub({ agents: [AGENT], handler: async () => ({ ok: 1 }), migrations: 'deferred-only' });
    await require('../agents/orchestrator').main();
    const out = said.slice(from).join('\n');
    assert.ok(/DEFERRED \(\d+\)/.test(out),
      'a deferral that is neither red nor printed is just a silenced alarm');
    // And with its reason. A deferral printed as a bare count is a number
    // nobody can act on; the reason is the only control there is.
    assert.ok(/removed again in the same run|probe/i.test(out),
      'the deferred block is printed without the reason that justifies it');
  });
  } finally {
    require('fs').rmSync(probePath, { force: true });
  }

  await test('the probe is cleaned up, so the repo is left as found', () => {
    assert.ok(!require('fs').existsSync(probePath),
      'the deferred probe was left in supabase/ -- test-sql-safety and the ledger check '
      + 'would both then read it as a real migration');
  });

  // An unreachable ledger is itself drift-shaped: it is the one case a
  // missing schema_v87 produces, and it cannot be reported any other way.
  await test('an unreadable ledger is loud, not ignored', async () => {
    stub({ agents: [], handler: async () => ({}), migrations: 'down' });
    const failures = await main();
    assert.ok(failures > 0, 'a ledger that cannot be read must not pass silently');
  });

  global.fetch = realFetch;
  Module._resolveFilename = realResolve;
  console.log = realLog; console.warn = realWarn; console.error = realError;

  // The aviation observer runs on its own schedule for a reason no other
  // handler has: the FAA feed keeps no history, so an hour not observed is
  // an hour no market can ever be written about. The cadence and the SQL
  // tolerance it has to beat live in two different files, which is this
  // codebase's signature defect waiting to happen -- so they are compared
  // rather than each assumed correct.
  test('the aviation cadence actually beats the coverage tolerance it is for', () => {
    // Comments stripped first. The workflow's own header EXPLAINS that it
    // carries no OLLAMA_URL, and a scan satisfied by the sentence saying
    // so is the vacuous pass test-personas.js already hit once -- there,
    // a boundary check fired on a comment that merely named the module.
    const wf = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'aviation.yml'), 'utf8')
      .split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
    assert.ok(/ONLY_HANDLER:\s*aviation-observer/.test(wf),
      "aviation.yml runs the whole orchestrator, so a sub-hourly schedule would spend Alpha Vantage's daily budget several times an hour");
    assert.ok(!/OLLAMA_URL/.test(wf),
      'aviation.yml carries OLLAMA_URL -- the observer writes no prose, and an unused secret is an unused failure mode');

    const crons = [...wf.matchAll(/cron:\s*'([^']+)'/g)].map((m) => m[1]);
    assert.strictEqual(crons.length, 1, 'expected exactly one schedule');
    const minutes = crons[0].split(' ')[0].split(',').map(Number).sort((a, b) => a - b);
    assert.ok(minutes.length >= 4 && minutes.every(Number.isFinite),
      `aviation.yml schedules ${minutes.length} runs an hour -- the measured hourly cron delivered a mean gap of 4.9h`);

    // Worst case between two consecutive scheduled runs, wrapping the hour.
    const worst = Math.max(...minutes.map((m, i) =>
      i === 0 ? (60 - minutes[minutes.length - 1]) + m : m - minutes[i - 1]));

    // The TIGHTEST tolerance anywhere in the migration chain, not the last
    // one written. Several aviation functions each carry their own default
    // and there is no single "the" tolerance -- the schedule has to clear
    // whichever is strictest, because that is the one that binds. Reading
    // the last match instead let a tightened default pass unnoticed, found
    // by the falsification failing to fire.
    const sqlDir = path.join(ROOT, 'supabase');
    const tolerances = fs.readdirSync(sqlDir)
      .filter((f) => f.endsWith('.sql'))
      .flatMap((f) => [...fs.readFileSync(path.join(sqlDir, f), 'utf8')
        .matchAll(/p_max_gap_minutes\s+int\s+default\s+(\d+)/g)].map((m) => Number(m[1])));
    assert.ok(tolerances.length,
      'no coverage tolerance found in the migrations -- this check is vacuous');
    const tol = Math.min(...tolerances);

    // GitHub's scheduler drops runs under load; the measurement that
    // produced this workflow implies roughly one in five lands. So the
    // schedule has to leave headroom, not merely clear the bar once.
    assert.ok(worst * 5 < tol,
      `the worst scheduled gap is ${worst}min and the tightest SQL tolerance is ${tol}min -- a few dropped runs put every window back out of coverage`);
  });

  // The droplet cron exists because GitHub Actions delivers a measured
  // 7% landing rate, so the schedule it installs has to clear the same
  // SQL tolerance aviation.yml is held to -- and it lives in a third
  // file, which is this codebase's signature defect waiting for a third
  // instance.
  test('the droplet schedule also beats the coverage tolerance', () => {
    const sh = fs.readFileSync(
      path.join(ROOT, 'scripts', 'droplet', 'install.sh'), 'utf8');

    const m = /FORETELL_CRON:-([^}]+)\}/.exec(sh);
    assert.ok(m, 'install.sh no longer sets a default schedule');
    const minutes = m[1].trim().split(' ')[0];

    // A real cron on a box we own lands every time, so the worst gap is
    // simply the interval -- unlike GitHub, where the schedule is a
    // request rather than a promise.
    let worst;
    if (/^\*\/(\d+)$/.test(minutes)) worst = Number(RegExp.$1);
    else if (minutes === '*') worst = 1;
    else {
      const at = minutes.split(',').map(Number).sort((a, b) => a - b);
      assert.ok(at.length && at.every(Number.isFinite), `unreadable schedule: ${minutes}`);
      worst = Math.max(...at.map((x, i) =>
        i === 0 ? (60 - at[at.length - 1]) + x : x - at[i - 1]));
    }

    const sqlDir = path.join(ROOT, 'supabase');
    const tolerances = fs.readdirSync(sqlDir)
      .filter((f) => f.endsWith('.sql'))
      .flatMap((f) => [...fs.readFileSync(path.join(sqlDir, f), 'utf8')
        .matchAll(/p_max_gap_minutes\s+int\s+default\s+(\d+)/g)].map((x) => Number(x[1])));
    assert.ok(tolerances.length, 'no coverage tolerance found -- this check is vacuous');
    const tol = Math.min(...tolerances);

    assert.ok(worst * 2 < tol,
      `the droplet runs every ${worst}min against a ${tol}min tolerance -- too little headroom `
      + 'for the box being down for an hour');
  });

  // The wrapper is what cron actually executes, so a syntax error in it
  // is an outage that nothing else would notice until coverage lapsed.
  test('both droplet scripts parse', () => {
    const { execFileSync } = require('child_process');
    for (const f of ['observer-cron.sh', 'install.sh', 'bootstrap.sh']) {
      execFileSync('bash', ['-n', path.join(ROOT, 'scripts', 'droplet', f)]);
    }
    const wrapper = fs.readFileSync(
      path.join(ROOT, 'scripts', 'droplet', 'observer-cron.sh'), 'utf8');
    assert.ok(/ONLY_HANDLER=aviation-observer/.test(wrapper),
      'the wrapper must scope the run, or the droplet spends Alpha Vantage four times an hour');
    assert.ok(/flock/.test(wrapper),
      'without flock a hung fetch lets runs pile up on a 1GB box');
    assert.ok(/!= "600"/.test(wrapper),
      'the wrapper must refuse a world-readable env file -- it holds the service-role key');
  });

  // The one-paste bootstrap trades a deploy key for a GitHub token, which
  // is only an acceptable trade if the token does not then sit in
  // .git/config at mode 644 forever. That is a claim about behaviour, so
  // it is asserted rather than left in a comment.
  test('the bootstrap does not leave a credential in .git/config', () => {
    const boot = fs.readFileSync(
      path.join(ROOT, 'scripts', 'droplet', 'bootstrap.sh'), 'utf8');

    const cloneAt = boot.indexOf('git clone');
    const rewriteAt = boot.indexOf('remote set-url');
    assert.ok(cloneAt > 0, 'the bootstrap does not clone');
    assert.ok(rewriteAt > cloneAt,
      'the token-bearing clone URL is never rewritten out of .git/config, '
      + 'which is mode 644 -- a credential readable by anything on the box');

    // And the wrapper has to be able to pull without it, or the rewrite
    // above just breaks updates instead of leaking.
    const wrapper = fs.readFileSync(
      path.join(ROOT, 'scripts', 'droplet', 'observer-cron.sh'), 'utf8');
    assert.ok(/insteadOf/.test(wrapper),
      'the remote carries no credential but the wrapper supplies none either -- every pull fails');
    assert.ok(/GH_TOKEN/.test(wrapper),
      'the wrapper does not read the token from the 0600 env file');
  });

  test('the bootstrap never puts a secret on a command line', () => {
    const boot = fs.readFileSync(
      path.join(ROOT, 'scripts', 'droplet', 'bootstrap.sh'), 'utf8');
    // An argument reaches the process list, where anything on the box can
    // read it, and the shell history. Every secret is prompted with echo
    // off instead -- the same rule install.sh already follows.
    for (const v of ['GH_TOKEN', 'SUPABASE_ANON_KEY', 'SUPABASE_SERVICE_ROLE_KEY']) {
      assert.ok(new RegExp(`read -rsp[^\\n]*${v}`).test(boot),
        `${v} is not read with the terminal echo off`);
    }
    assert.ok(/umask 077/.test(boot),
      'the env file is created before it is chmodded, so it exists world-readable for an instant');
  });

  test('the extra planner pass cannot spend an hour-gated API budget twice', () => {
    // The trap this guards. finance-factory and finance-signal gate on
    // `active_hour_mod` against the UTC HOUR to split Alpha Vantage's 25
    // requests a day. Running the whole orchestrator a second time inside the
    // same hour would spend that budget twice with both agents believing they
    // were on-cycle -- so the extra pass MUST be scoped to one handler.
    const wf = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'planner.yml'), 'utf8');
    assert.ok(/ONLY_HANDLER:\s*planner/.test(wf),
      'planner.yml runs the orchestrator without ONLY_HANDLER, so it runs every enabled agent');
    assert.ok(!/cron:\s*'0 \* \* \* \*'/.test(wf),
      'planner.yml carries the same hourly cron as agents.yml, so the two passes collide');
    assert.ok(/cron:\s*'30 \* \* \* \*'/.test(wf),
      'planner.yml has no half-past schedule, so the extra pass never runs');

    // And the orchestrator has to honour it, or the workflow is decoration.
    const src = fs.readFileSync(path.join(ROOT, 'agents', 'orchestrator.js'), 'utf8');
    assert.ok(/ONLY_HANDLER/.test(src),
      'orchestrator.js ignores ONLY_HANDLER, so the scoped pass runs everything anyway');
    assert.ok(/a\.handler === onlyHandler/.test(src),
      'ONLY_HANDLER is read but never used to filter the agent list');
  });

  test('the full hourly pass is still unscoped', () => {
    // The mirror of the check above. If agents.yml ever picked up an
    // ONLY_HANDLER of its own, every agent but one would silently stop running
    // and the only symptom would be a quiet board.
    const wf = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'agents.yml'), 'utf8');
    assert.ok(!/ONLY_HANDLER/.test(wf),
      'agents.yml now scopes itself to one handler, so every other agent has stopped running');
    assert.ok(/cron:\s*'0 \* \* \* \*'/.test(wf), 'agents.yml lost its hourly schedule');
  });

  // -------------------------------------------------------------------
  // THE NIGHTLY EVAL: idle capacity spent on a measurement, not more prose.
  //
  // Why it must not be more prose is in llm.js's own retry policy: re-asking a
  // 0.5B the same question returns a differently-wrong answer, so spending
  // idle time that way selects for sentences that slip past the grounding
  // check rather than sentences that are true. And asking about something NEW
  // means writing about an event that did not happen.
  await test('the nightly eval runs the live harness, off the hour, and cannot fail the run', () => {
    const wf = fs.readFileSync(
      path.join(__dirname, '..', '.github', 'workflows', 'model-eval.yml'), 'utf8');

    assert.ok(/--live/.test(wf),
      'the nightly job omits --live, so it scores the rules the offline suite '
      + 'already scores and never touches the model at all');

    // Off :00 and off :30 -- one inference at a time on 1 vCPU means an overlap
    // with the agents or the extra planner pass makes both slower rather than
    // either more productive.
    const cron = (wf.match(/cron:\s*'([^']+)'/) || [])[1];
    assert.ok(cron, 'model-eval.yml has no schedule');
    const minute = cron.split(/\s+/)[0];
    assert.ok(minute !== '0' && minute !== '30',
      `the eval is scheduled at minute ${minute}, colliding with the agents (:00) `
      + 'or the extra planner pass (:30)');

    assert.ok(/if:\s*env\.TS_AUTHKEY != ''/.test(wf),
      'the tailnet step is not guarded on the key existing');
    assert.ok(/continue-on-error:\s*true/.test(wf),
      'a failed tailnet join would fail the nightly job rather than being survived');
  });

  await test('the eval harness writes nothing to model_calls', () => {
    // Load-bearing twice over, so asserted rather than trusted. Rows are
    // buffered by llm.js's record() and only orchestrator.js ever POSTs them,
    // so a harness that drains without flushing is telemetry-free BY
    // CONSTRUCTION -- which is exactly the kind of claim that stops being true
    // the moment somebody adds a convenience.
    //
    // Why it matters: schema_v49 calls model_calls the model's trial log of
    // REAL production calls, and 56 synthetic generations a night would swamp
    // the ~25-35 real ones, making the "kept %" on #/intake read as a
    // benchmark score rather than as what the agents actually published.
    const src = fs.readFileSync(path.join(__dirname, 'test-llm-eval.js'), 'utf8');
    const code = src.split('\n').map((l) => l.replace(/\/\/.*$/, '')).join('\n');

    assert.ok(!/model_calls/.test(code),
      'the harness names model_calls in code -- it must not write telemetry');
    assert.ok(!/rest\/v1/.test(code) && !/supabase/i.test(code),
      'the harness reaches Supabase, so it can write the trial log');
    assert.ok(/llm\.drain\(\)/.test(code),
      'the harness never drains, so buffered rows accumulate across a 56-call run');
  });

  test('a producer runs before the handler that reads what it produced', () => {
    // MEASURED, not reasoned. On run 857 race-oracle-agent ran at
    // 22:30:28 and race-steward-agent opened the market at 22:30:37 --
    // nine seconds later, because `slug.asc` puts "oracle" before
    // "steward". The oracle reported an empty board and could never have
    // forecast a race on any run: the market closes 50 minutes after it
    // opens, and this workflow receives about one run every 5.6 hours.
    const src = fs.readFileSync(path.join(__dirname, '../agents/orchestrator.js'), 'utf8');
    const code = src.split('\n').map((l) => l.replace(/\/\/.*$/, '')).join('\n');

    const m = code.match(/const RUNS_FIRST = \[([^\]]*)\]/);
    assert.ok(m, 'no RUNS_FIRST list -- the ordering is back to slug.asc alone');
    const first = m[1].split(',').map((x) => x.trim().replace(/'/g, '')).filter(Boolean);

    // Both producers, and the planner's own reason is unchanged.
    for (const h of ['planner', 'race-steward']) {
      assert.ok(first.includes(h), `${h} fills something a later handler reads but does not run first`);
    }
    // The steward must precede the forecaster, which is the whole point.
    assert.ok(!first.includes('race-forecaster'),
      'race-forecaster is in RUNS_FIRST -- it is the consumer, not the producer');

    // And the sort must actually use the rank rather than still special-casing
    // one handler by name.
    assert.ok(/producerRank\(a\.handler\)\s*-\s*producerRank\(b\.handler\)/.test(code),
      'the sort does not use producerRank, so RUNS_FIRST is decorative');

    // Exercise the real list through the real ranker shape: steward before oracle.
    const rank = (h) => (first.indexOf(h) === -1 ? first.length : first.indexOf(h));
    assert.ok(rank('race-steward') < rank('race-forecaster'),
      'the steward still sorts after the forecaster -- the race market will not exist yet');
    assert.ok(rank('planner') < rank('crypto-signal'),
      'the planner lost its precedence over the handlers that claim its directives');
  });

  test('every provisioning choice names a script that exists', () => {
    // A choice option naming a missing file fails only at runtime, as
    // `Cannot find module` buried in an Actions log -- and the one person
    // who would read that log is the person who just clicked the button
    // expecting an agent. The same class of check test-deploy-limits.js
    // already applies to vercel.json's rewrites.
    const wf = path.join(__dirname, '../.github/workflows/provision-agent.yml');
    const src = fs.readFileSync(wf, 'utf8');
    const opts = [...src.matchAll(/^ {10}- (setup-[a-z0-9-]+)$/gm)].map((m) => m[1]);
    assert.ok(opts.length >= 3, `only ${opts.length} choice option(s) parsed -- the scan is reading nothing`);

    const missing = opts.filter((o) => !fs.existsSync(path.join(__dirname, `${o}.js`)));
    assert.deepStrictEqual(missing, [],
      `provision-agent.yml offers scripts that do not exist: ${missing.join(', ')}`);

    // It must never run on a schedule. Provisioning creates durable rows
    // -- a real auth user and a real agent_registry row -- and a cron
    // that creates accounts is not something anyone asked for.
    assert.ok(/workflow_dispatch/.test(src), 'provisioning is not manual-only');
    assert.ok(!/^ *schedule:/m.test(src),
      'provision-agent.yml has a schedule -- account creation must be a deliberate click');

    // setup-agents.js provisions all ten category agents and writes real
    // third-party API keys into their configs. That is a bigger act than
    // a one-click choice should carry, so it stays off the list.
    assert.ok(!opts.includes('setup-agents'),
      'setup-agents is on the one-click list -- it provisions ten agents and carries real API keys');
  });

  process.env = realEnv;
  // =====================================================================
  // One agent must not be able to take the whole run.
  //
  // Opens on the production case: run #858 printed `running agent
  // "planner-agent"` and nothing else for the rest of its life. The
  // other eighteen agents did not fail -- they never started.
  // =====================================================================

  test('a stalled agent is bounded, and the rest of the fleet still runs', () => {
    const src = fs.readFileSync(path.join(ROOT, 'agents', 'orchestrator.js'), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, ' ')
      .split('\n').map((l) => l.replace(/\/\/.*$/, '')).join('\n');

    // The handler call itself, not some other await. RUNS_FIRST puts the
    // planner at the front deliberately, because every other handler
    // reads the queue it fills -- so the ordering has to come with a
    // bound or it converts one stuck agent into a dead fleet.
    const call = src.match(/withDeadline\(handlerFn\(/);
    assert.ok(call,
      'the handler call is not bounded, so one agent that never returns takes the whole run '
      + 'with it -- exactly what run #858 did');

    assert.ok(/AGENT_DEADLINE_MS/.test(src),
      'there is no per-agent deadline to bound it with');
    assert.ok(/RUN_DEADLINE_MS/.test(src),
      'there is no whole-run budget, so nineteen agents each stalling still blows the job timeout '
      + 'and a kill there loses every result the loop collected');

    // Generous enough not to fire on correct behaviour. The planner
    // legitimately spends minutes on GDELT at one request per five
    // seconds, so a tight bound would flag a working agent -- the one
    // failure mode a flag cannot survive (schema_v68).
    const perAgent = Number((src.match(/AGENT_DEADLINE_MS\s*\|\|\s*(\d+)/) || [])[1]);
    assert.ok(perAgent >= 120000,
      `the per-agent deadline is ${perAgent}ms, tight enough to fire on a healthy planner run`);

    // And the run budget has to leave the job's own 25-minute bound room
    // to report, rather than racing it. Compared across two files for
    // the reason this repo keeps rediscovering: each is individually
    // reasonable and only the pairing is wrong.
    const runBudget = Number((src.match(/RUN_DEADLINE_MS\s*\|\|\s*(\d+)/) || [])[1]);
    const wf = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'agents.yml'), 'utf8');
    const jobMins = Number((wf.match(/^\s*timeout-minutes:\s*(\d+)/m) || [])[1]);
    assert.ok(jobMins > 0, 'agents.yml has no timeout-minutes to compare against');
    assert.ok(runBudget < jobMins * 60000,
      `the run budget (${runBudget}ms) is not inside the job's ${jobMins}-minute bound, so the kill `
      + 'wins and no agent outcome is ever recorded');
  });

  test('an agent that runs out of run budget is recorded, not just skipped silently', () => {
    const src = fs.readFileSync(path.join(ROOT, 'agents', 'orchestrator.js'), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, ' ')
      .split('\n').map((l) => l.replace(/\/\/.*$/, '')).join('\n');

    // "Nothing happened" and "we ran out of time before reaching this
    // one" are different facts, and only one of them is a reason to go
    // and look at the agent. A self-serve operator can read the row and
    // cannot read our Actions log.
    const idx = src.indexOf('run budget spent');
    assert.ok(idx > 0, 'a skipped-for-time agent has no stated reason at all');
    const after = src.slice(idx, idx + 600);
    assert.ok(/recordAgentOutcome\(/.test(after),
      'the skip is logged but never written to the row, so the agent looks like one that simply '
      + 'never ran');

    // One writer, because there are three callers now and the two that
    // existed each spelled the same PATCH by hand -- one of them with a
    // bare fetch, which could hang the run at the very last step, after
    // the agent's work had already succeeded.
    const writers = [...src.matchAll(/rest\/v1\/agent_registry\?id=eq\./g)].length;
    assert.strictEqual(writers, 1,
      `${writers} places write the registry row; one definition means they cannot drift`);
    const bare = [...src.matchAll(/await fetch\(/g)].length;
    assert.strictEqual(bare, 0,
      `${bare} bare fetch(es) left in the orchestrator -- each can wait forever with nothing logged`);
  });

  test('every scheduled agent workflow is pinned to one fleet repo', () => {
    // This history lives in two repos -- the public one and the private
    // archive it was published from. Both carry the same workflow files, so
    // the moment the archive's Actions quota resets, two schedules that
    // cannot see each other would both run the fleet hourly: duplicate
    // markets, and Alpha Vantage's 25-a-day budget spent twice.
    //
    // The guard is on SCHEDULED runs only, so a manual dispatch still works
    // in any repo -- a rename must not silently leave the fleet with no way
    // to run at all, which is the failure mode this codebase keeps finding.
    const scheduled = fs.readdirSync(path.join(ROOT, '.github/workflows'))
      .filter((f) => f.endsWith('.yml'))
      .map((f) => [f, fs.readFileSync(path.join(ROOT, '.github/workflows', f), 'utf8')])
      .filter(([, src]) => /^\s*schedule:/m.test(src));

    assert.ok(scheduled.length >= 4,
      `only ${scheduled.length} scheduled workflow(s) found -- the scan is reading nothing`);

    const unguarded = scheduled
      .filter(([, src]) => !/if:\s*github\.event_name\s*!=\s*'schedule'\s*\|\|\s*github\.repository\s*==/.test(src))
      .map(([f]) => f);
    assert.deepStrictEqual(unguarded, [],
      `scheduled workflow(s) with no fleet guard: ${unguarded.join(', ')} -- `
      + 'two repos would run the fleet on the same schedule');

    // One fleet, so one name. Two spellings is two fleets, or none.
    const named = [...new Set(scheduled.map(([, src]) =>
      (src.match(/github\.repository\s*==\s*'([^']+)'/) || [])[1]))];
    assert.strictEqual(named.length, 1,
      `scheduled workflows name ${named.length} different fleet repos: ${named.join(', ')}`);
    assert.match(named[0], /^[\w.-]+\/[\w.-]+$/,
      `fleet repo '${named[0]}' is not an owner/name pair`);
  });

  // Every status literal the orchestrator filters on must be one the
  // schema actually allows. A typo is a SILENT no-op: PostgREST returns
  // an empty list for a status nothing has, so the feature never fires
  // and nothing anywhere errors. The race-strategy pass filters on
  // `scheduled`, which is right -- and was verified by hand, which is
  // exactly how two files drift apart.
  await test('the statuses the orchestrator filters on exist in the schema', () => {
    const orch = fs.readFileSync(path.join(__dirname, '../agents/orchestrator.js'), 'utf8')
      .replace(/^\s*\/\/.*$/gm, '');
    const sqlDir = path.join(__dirname, '../supabase');
    const allSql = fs.readdirSync(sqlDir).filter((f) => f.endsWith('.sql'))
      .map((f) => fs.readFileSync(path.join(sqlDir, f), 'utf8')).join('\n');

    // PER TABLE. The first version pooled every status in the schema and
    // did NOT fire when `races` was changed to `pending` -- because
    // `pending` is legal on agent_recommendations. A check too coarse to
    // catch the bug it exists for is the vacuous pass this repo keeps
    // finding; only falsifying it showed that.
    function statusesFor(table) {
      const m = allSql.match(new RegExp(
        `create\\s+table\\s+(?:if\\s+not\\s+exists\\s+)?public\\.${table}\\s*\\(([\\s\\S]*?)\\n\\);`, 'i'));
      if (!m) return null;
      const chk = m[1].match(/status\s+in\s*\(([^)]+)\)/i);
      if (!chk) return null;
      return new Set([...chk[1].matchAll(/'([^']+)'/g)].map((v) => v[1]));
    }

    const used = [...orch.matchAll(/(\w+)\?status=eq\.([a-z_]+)/g)]
      .map((m) => ({ table: m[1], status: m[2] }));
    assert.ok(used.length > 0, 'the orchestrator filters on no status at all -- the scan found nothing');

    const bad = [];
    let checked = 0;
    for (const u of used) {
      const allowed = statusesFor(u.table);
      // A table whose CHECK cannot be found is reported rather than
      // skipped: silently passing on an unparsed table is how this check
      // would quietly stop covering anything.
      if (!allowed) { bad.push(`${u.table}: no status CHECK found to compare against`); continue; }
      checked += 1;
      if (!allowed.has(u.status)) {
        bad.push(`${u.table}.status = '${u.status}' is not one of ${[...allowed].join('/')}`);
      }
    }
    assert.ok(checked > 0, 'no table\'s status CHECK was resolved -- the extractor is broken');
    assert.deepStrictEqual(bad, [],
      'the orchestrator filters on a status the table does not allow, which returns an empty '
      + `list silently rather than erroring:\n        ${bad.join('\n        ')}`);
  });


  console.log(`\n${passed} passed${process.exitCode ? ', SOME FAILED' : ', all green'}\n`);
})();
