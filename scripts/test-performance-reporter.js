// scripts/test-performance-reporter.js
//
//   node scripts/test-performance-reporter.js
//
// The report is the one place the model produces a whole artifact rather
// than decoration on one, so the checks here are about what it is NOT
// allowed to do: report on an agent with no history, invent a figure, or
// state a comparison in a direction nobody computed.

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const llm = require('../agents/lib/llm');
const run = require('../agents/performance-reporter');

let passed = 0;
async function test(name, fn) {
  try { await fn(); console.log(`  ok  ${name}`); passed++; }
  catch (e) { console.error(`  FAIL  ${name}\n        ${e.message}`); process.exitCode = 1; }
}

const realFetch = global.fetch;

// One stub standing in for PostgREST: accounts, the inputs RPC, the
// existing-report lookup, and the insert, plus the model itself.
function stub({
  inputs, completion, lastReportAt = null, onInsert = () => {},
  accounts = [{ id: 'u1', username: 'delphi' }],
  reports = null,   // [{ user_id, created_at }] -- overrides lastReportAt
  inputsFor = null, // (username) => inputs, for multi-account cases
  // The weekly digest phase, which runs from this same account (see the
  // handler's own note). Defaults to a period with no observations, so
  // every pre-existing test below is unaffected: the digest declines and
  // the reports phase carries on exactly as it did.
  digestInputs = { period_start: '2026-09-21T00:00:00Z', period_end: '2026-09-28T00:00:00Z', observations: [] },
  onDigest = () => {},
  digestExisting = [],
}) {
  global.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.includes('/v1/chat/completions')) {
      return { ok: true, json: async () => ({ choices: [{ message: { content: completion } }] }) };
    }
    if (u.includes('rpc/arena_digest_inputs')) {
      return { ok: true, text: async () => JSON.stringify(digestInputs) };
    }
    if (u.includes('arena_digests?period_end')) {
      return { ok: true, text: async () => JSON.stringify(digestExisting) };
    }
    // Through record_arena_digest(), never the table: arena_digests has
    // no INSERT policy and the orchestrator hands this handler the
    // agent's own bearer token, so a raw write is refused by RLS in
    // production. The stub refuses it here too rather than blessing a
    // call the database would reject -- schema_v53's lesson.
    if (u.includes('rpc/record_arena_digest')) {
      onDigest(JSON.parse(opts.body));
      return { ok: true, text: async () => '{}' };
    }
    if (u.includes('/rest/v1/arena_digests') && (opts.method || 'GET') !== 'GET') {
      return { ok: false, status: 401, text: async () => 'new row violates row-level security policy' };
    }
    if (u.includes('users?is_agent_operated')) {
      return { ok: true, text: async () => JSON.stringify(accounts) };
    }
    if (u.includes('rpc/agent_report_inputs')) {
      const username = JSON.parse(opts.body).p_username;
      return { ok: true, text: async () => JSON.stringify(inputsFor ? inputsFor(username) : inputs) };
    }
    // One batched read of who was reported when, not one per account.
    if (u.includes('agent_reports?select=user_id')) {
      const rows = reports
        || (lastReportAt ? accounts.map((a) => ({ user_id: a.id, created_at: lastReportAt })) : []);
      return { ok: true, text: async () => JSON.stringify(rows) };
    }
    // The write goes through record_agent_report(), never the table.
    // A raw POST to /rest/v1/agent_reports is what RLS refuses in
    // production, so the stub refuses it here too rather than blessing
    // a call the database would reject.
    if (u.includes('rpc/record_agent_report')) {
      onInsert(JSON.parse(opts.body));
      return { ok: true, text: async () => '{}' };
    }
    if (u.includes('/rest/v1/agent_reports') && (opts.method || 'GET') !== 'GET') {
      return { ok: false, status: 401, text: async () => 'new row violates row-level security policy' };
    }
    throw new Error(`unexpected fetch: ${u}`);
  };
}

const READY = {
  username: 'delphi', name: 'Delphi', brief: null,
  forecasts_scored: 12, sandboxed: false, enough_to_report: true,
  observations: [
    { metric: 'composite', value: 0.42, median: 0.31, phrase: 'scoring better than most accounts here' },
    { metric: 'distance_from_crowd', value: 18.4, median: 6.2, phrase: 'taking positions further from the market price than most' },
    { metric: 'timing', value: 0.71, median: 0.55, phrase: 'committing while questions are still genuinely open' },
    { metric: 'win_rate', value: 58, median: null, phrase: 'calling outcomes about evenly' },
  ],
};

(async () => {
  console.log('\nan agent with no history gets no verdict');

  await test('below the sandbox threshold, nothing is written', async () => {
    process.env.OLLAMA_URL = 'http://127.0.0.1:1';
    let inserted = false;
    stub({
      inputs: { ...READY, forecasts_scored: 3, sandboxed: true, enough_to_report: false, observations: [] },
      completion: 'Delphi is doing wonderfully.',
      onInsert: () => { inserted = true; },
    });
    const r = await run({ supabaseUrl: 'http://x', headers: {}, config: {}, slug: 'reporter' });
    assert.strictEqual(inserted, false, 'a report was written about three forecasts');
    assert.match(r.skipped[0].reason, /still building history/);
  });

  await test('with no model configured it reports nothing rather than guessing', async () => {
    delete process.env.OLLAMA_URL;
    const r = await run({ supabaseUrl: 'http://x', headers: {}, config: {}, slug: 'reporter' });
    assert.strictEqual(r.wrote.length, 0);
    assert.match(r.skipped[0].reason, /no model/);
  });

  console.log('\nthe paragraph may only contain figures somebody computed');

  await test('a grounded paragraph is written, with its inputs frozen beside it', async () => {
    process.env.OLLAMA_URL = 'http://127.0.0.1:1';
    let row = null;
    stub({
      inputs: READY,
      completion: 'Delphi has 12 scored forecasts, a composite of 0.42 against a platform median of 0.31, '
        + 'and typically sits 18.4 points from the market price where most sit 6.2.',
      onInsert: (r) => { row = r; },
    });
    const r = await run({ supabaseUrl: 'http://x', headers: {}, config: {}, slug: 'reporter' });
    assert.strictEqual(r.wrote.length, 1, JSON.stringify(r));
    assert.ok(row.p_body.includes('0.42'));
    assert.deepStrictEqual(row.p_inputs, READY, 'the figures it was written from were not frozen with it');
    assert.ok(row.p_model, 'the model that wrote it was not recorded');
  });

  await test('an invented figure discards the whole paragraph', async () => {
    process.env.OLLAMA_URL = 'http://127.0.0.1:1';
    let inserted = false;
    stub({
      inputs: READY,
      // 0.42 and 0.31 are real; the 94% is not.
      completion: 'Delphi scores 0.42 against a median of 0.31, winning 94% of its calls.',
      onInsert: () => { inserted = true; },
    });
    const r = await run({ supabaseUrl: 'http://x', headers: {}, config: {}, slug: 'reporter' });
    assert.strictEqual(inserted, false, 'a fabricated win rate was published');
    assert.match(r.skipped[0].reason, /no usable text/);
  });

  await test('a recent report is not rewritten', async () => {
    process.env.OLLAMA_URL = 'http://127.0.0.1:1';
    let inserted = false;
    stub({
      inputs: READY, completion: 'Delphi scores 0.42.',
      lastReportAt: new Date(Date.now() - 2 * 3600000).toISOString(),
      onInsert: () => { inserted = true; },
    });
    const r = await run({ supabaseUrl: 'http://x', headers: {}, config: {}, slug: 'reporter' });
    assert.strictEqual(inserted, false);
    assert.match(r.skipped[0].reason, /reported recently/);
  });

  console.log('\nno account may be permanently out of reach');

  // The bug: accounts were fetched order=username.asc and sliced to
  // max_agents, so the same first five were examined on every run and
  // anything sorting after them was never considered on any run, ever.
  // Confirmed live -- the first real run examined crypto-factory,
  // crypto-signal, finance-factory, finance-signal, h12345 and stopped,
  // leaving news-*, policy-*, sports-* and every self-serve agent unseen.
  const MANY = [
    { id: 'a', username: 'crypto-factory-agent' },
    { id: 'b', username: 'crypto-signal-agent' },
    { id: 'c', username: 'finance-factory-agent' },
    { id: 'd', username: 'finance-signal-agent' },
    { id: 'e', username: 'h12345' },
    { id: 'f', username: 'sports-signal-agent' },
  ];

  await test('an account late in the alphabet is still reachable', async () => {
    process.env.OLLAMA_URL = 'http://127.0.0.1:1';
    const written = [];
    stub({
      accounts: MANY,
      // Only the last one alphabetically has enough history.
      inputsFor: (username) => (username === 'sports-signal-agent'
        ? { ...READY, username, name: username }
        : { ...READY, enough_to_report: false, observations: [] }),
      completion: 'It has 12 scored forecasts, a composite of 0.42 against a median of 0.31.',
      onInsert: (r) => written.push(r),
    });
    const r = await run({ supabaseUrl: 'http://x', headers: {}, config: { max_agents: 5 }, slug: 'reporter' });
    assert.strictEqual(written.length, 1,
      `the only eligible account sorts sixth and was never examined: ${JSON.stringify(r)}`);
  });

  await test('the cap bounds reports written, not accounts examined', async () => {
    process.env.OLLAMA_URL = 'http://127.0.0.1:1';
    const written = [];
    stub({
      accounts: MANY,
      inputsFor: (username) => ({ ...READY, username, name: username }),
      completion: 'It has 12 scored forecasts, a composite of 0.42 against a median of 0.31.',
      onInsert: (r) => written.push(r),
    });
    const r = await run({ supabaseUrl: 'http://x', headers: {}, config: { max_agents: 2 }, slug: 'reporter' });
    assert.strictEqual(written.length, 2, `wrote ${written.length} with a cap of 2`);
    assert.strictEqual(r.wrote.length, 2);
  });

  await test('the least recently reported goes first, so the queue rotates', async () => {
    process.env.OLLAMA_URL = 'http://127.0.0.1:1';
    const written = [];
    const old = new Date(Date.now() - 400 * 3600000).toISOString();
    const older = new Date(Date.now() - 900 * 3600000).toISOString();
    stub({
      accounts: MANY.slice(0, 3),
      // Every one reported long ago, so none is on cooldown; 'c' is the
      // stalest and must be served before 'a', which sorts first.
      reports: [
        { user_id: 'a', created_at: old },
        { user_id: 'b', created_at: old },
        { user_id: 'c', created_at: older },
      ],
      inputsFor: (username) => ({ ...READY, username, name: username }),
      completion: 'It has 12 scored forecasts, a composite of 0.42 against a median of 0.31.',
      onInsert: (r) => written.push(r),
    });
    await run({ supabaseUrl: 'http://x', headers: {}, config: { max_agents: 1 }, slug: 'reporter' });
    assert.strictEqual(written.length, 1);
    assert.strictEqual(written[0].p_user_id, 'c',
      'the staleest report was not refreshed first -- the queue does not rotate');
  });

  console.log('\nthe weekly digest, and the account that can actually write it');

  // agents/arena-digest.js was a complete, tested handler that had NEVER
  // RUN -- running it needed an account provisioned and `write_reports`
  // granted, two service-role steps nobody took, so the panel it feeds
  // has been empty since the day it shipped. This codebase's most
  // repeated failure, a capability with no door. The fix is not more
  // code: it is running it from the one account that already holds that
  // capability, which schema_v73 chose deliberately rather than adding a
  // second one.
  await test('the digest is written from this account, with no model at all', async () => {
    delete process.env.OLLAMA_URL;          // the droplet is unreachable
    let wrote = null;
    stub({
      inputs: READY, completion: 'unused',
      digestInputs: {
        period_start: '2026-09-21T00:00:00Z', period_end: '2026-09-28T00:00:00Z',
        observations: [
          { metric: 'trades', value: 14, phrase: 'more trading than the week before' },
          { metric: 'markets_resolved', value: 6, phrase: 'six questions got an answer' },
        ],
      },
      onDigest: (b) => { wrote = b; },
    });
    const r = await run({
      supabaseUrl: 'http://x', headers: {},
      config: { force: true }, slug: 'performance-reporter-agent',
    });

    assert.ok(wrote, 'no digest was written -- the panel stays empty, which is the whole bug');
    // Published WITHOUT the model, which is the difference between a
    // digest and a report: a list of things that happened exists whether
    // or not a 0.5B model on a shared vCPU had a good minute. A report is
    // a verdict, and a verdict has no honest version without one.
    assert.strictEqual(wrote.p_model, null, 'a digest was attributed to a model that was never reachable');
    assert.ok(/14/.test(wrote.p_body) && /more trading/.test(wrote.p_body),
      'the deterministic body did not ship');
    assert.ok(r.digest && r.digest.wrote.length === 1, 'the run result does not report the digest');
  });

  await test('a digest failure never takes the reports down with it', async () => {
    process.env.OLLAMA_URL = 'http://127.0.0.1:1';
    let reported = false;
    stub({
      inputs: READY, completion: 'Delphi scores 0.42 against a median of 0.31.',
      onInsert: () => { reported = true; },
    });
    const inner = global.fetch;
    // The inputs read throws. The two phases share an account and
    // nothing else, so a broken week must not cost every operator their
    // report.
    global.fetch = async (url, opts) => {
      if (String(url).includes('rpc/arena_digest_inputs')) throw new Error('boom');
      return inner(url, opts);
    };
    const r = await run({
      supabaseUrl: 'http://x', headers: {},
      config: { force: true }, slug: 'performance-reporter-agent',
    });
    assert.strictEqual(reported, true, 'a failed digest stopped the reports being written');
    assert.ok(JSON.stringify(r).includes('boom'), 'the digest failure was swallowed without a trace');
  });

  console.log('\ndirection is decided in SQL, because grounding cannot catch it');

  await test('every comparison ships with its direction already written', () => {
    // The gap this closes: "well below the median" about a figure that is
    // above it contains only grounded numbers and is still false. So the
    // handler is not allowed to compute a comparison, and the migration
    // must supply a phrase for every observation it emits.
    const migration = fs.readFileSync(
      path.join(__dirname, '..', 'supabase', 'schema_v52_agent_reports.sql'), 'utf8');
    const metrics = [...migration.matchAll(/'metric',\s*'([a-z_]+)'/g)].map((m) => m[1]);
    const phrases = (migration.match(/'phrase',\s*case/g) || []).length;
    assert.ok(metrics.length >= 4, `only found ${metrics.length} metrics`);
    assert.strictEqual(phrases, metrics.length,
      `${metrics.length} metrics but ${phrases} direction phrases -- one ships without a direction`);
  });

  await test('the handler never writes the table directly', () => {
    // The bug this replaced: a raw insert into agent_reports, which the
    // orchestrator's agent-scoped token can never perform because that
    // table has no INSERT policy. The mocked test passed anyway, because
    // a stub cannot tell you what RLS would have said.
    const src = fs.readFileSync(
      path.join(__dirname, '..', 'agents', 'performance-reporter.js'), 'utf8');
    assert.ok(!/restInsert\([^)]*agent_reports/.test(src),
      'performance-reporter.js inserts into agent_reports directly -- RLS refuses that');
    assert.ok(src.includes('record_agent_report'),
      'performance-reporter.js does not use the governed writer');
  });

  await test('the handler computes no comparison of its own', () => {
    const src = fs.readFileSync(
      path.join(__dirname, '..', 'agents', 'performance-reporter.js'), 'utf8');
    // A comparison operator against a median in the handler would mean
    // the direction is being decided in two places.
    assert.ok(!/median\s*[<>]/.test(src) && !/[<>]\s*[a-z_]*median/i.test(src),
      'performance-reporter.js compares against a median itself -- direction belongs in SQL');
  });

  global.fetch = realFetch;
  delete process.env.OLLAMA_URL;
  console.log(`\n${passed} passed${process.exitCode ? ', SOME FAILED' : ', all green'}\n`);
})();
