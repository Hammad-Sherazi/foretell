'use strict';
// The hosted-model path: which model each agent gets, what a call costs, and
// the monthly budget that stops the spending. No network: fetch is stubbed,
// and what is asserted is our own request shape and our own arithmetic.

const assert = require('assert');
const fs = require('fs');
const path = require('path');

let passed = 0; let attempted = 0;
async function test(name, fn) {
  attempted++;
  try { await fn(); passed++; console.log(`  ok  ${name}`); }
  catch (e) { process.exitCode = 1; console.log(`  FAIL  ${name}\n        ${e.message}`); }
}
const fresh = () => { delete require.cache[require.resolve('../agents/lib/llm')]; return require('../agents/lib/llm'); };
const catalogue = [
  { id: 'a/one', pricing: { prompt: '0.0000001', completion: '0.0000004' } },
  { id: 'b/two', pricing: { prompt: '0.0000002', completion: '0.0000008' } },
  { id: 'c/three', pricing: { prompt: '0.0000003', completion: '0.000001' } },
];

(async () => {
  console.log('models: provider, model choice, cost and budget');

  await test('a month\'s budget is spread over the days left and the runs in a day', () => {
    const { budgetForRun } = fresh();
    // $6, nothing spent, 30 days, 6 runs: 20c a day, 3.33c a run.
    assert.ok(Math.abs(budgetForRun({ monthlyUsd: 6, monthUsd: 0, todayUsd: 0, daysLeft: 30, runsPerDay: 6 }) - 6 / 30 / 6) < 1e-12);
    // A quiet start to the month raises every later day's share.
    const late = budgetForRun({ monthlyUsd: 6, monthUsd: 0, todayUsd: 0, daysLeft: 5, runsPerDay: 6 });
    assert.ok(Math.abs(late - 6 / 5 / 6) < 1e-12, 'unspent money did not roll forward');
    // Today's share already spent: nothing more today.
    assert.strictEqual(budgetForRun({ monthlyUsd: 6, monthUsd: 1.2, todayUsd: 0.2, daysLeft: 25, runsPerDay: 6 }), 0);
    // The month already spent: nothing at all.
    assert.strictEqual(budgetForRun({ monthlyUsd: 6, monthUsd: 6.5, todayUsd: 0, daysLeft: 3, runsPerDay: 6 }), 0);
    assert.strictEqual(budgetForRun({ monthlyUsd: 0, monthUsd: 0, todayUsd: 0, daysLeft: 3, runsPerDay: 6 }), 0);
  });

  await test('only models the catalogue has are used, and each agent keeps its own', () => {
    process.env.OPENROUTER_API_KEY = 'k';
    const llm = fresh();
    const { pool, dropped } = llm.configureModels(catalogue, ['a/one', 'gone/model', 'b/two', 'c/three']);
    assert.deepStrictEqual(pool, ['a/one', 'b/two', 'c/three']);
    assert.deepStrictEqual(dropped, ['gone/model']);
    const slugs = ['cricket-signal-agent', 'cricket-odds-agent', 'ai-leaderboard-signal-agent', 'ai-leaderboard-rival-agent', 'planner-agent'];
    const chosen = slugs.map((s) => llm.modelFor(s));
    assert.deepStrictEqual(chosen, slugs.map((s) => llm.modelFor(s)), 'the same agent got a different model on a second ask');
    assert.ok(new Set(chosen).size > 1, `five agents all got ${chosen[0]} -- one model talking to itself`);
    assert.strictEqual(llm.modelFor('x', 'c/three'), 'c/three', 'a model named in the registry row was ignored');
    assert.ok(pool.includes(llm.modelFor('x', 'gone/model')), 'a missing named model was used anyway');
    delete process.env.OPENROUTER_API_KEY;
  });

  await test('a call is priced by what the provider reports, else by the catalogue, never as a guessed zero', () => {
    process.env.OPENROUTER_API_KEY = 'k';
    const llm = fresh();
    llm.configureModels(catalogue, ['a/one']);
    assert.strictEqual(llm.costOf('a/one', { cost: 0.00042, prompt_tokens: 1, completion_tokens: 1 }), 0.00042);
    assert.ok(Math.abs(llm.costOf('a/one', { prompt_tokens: 1000, completion_tokens: 100 }) - (1000 * 1e-7 + 100 * 4e-7)) < 1e-15);
    assert.strictEqual(llm.costOf('unknown/model', { prompt_tokens: 1000, completion_tokens: 100 }), null);
    assert.strictEqual(llm.costOf('a/one', {}), null, 'a call with no usage was priced at zero');
    delete process.env.OPENROUTER_API_KEY;
  });

  await test('the request goes to OpenRouter with the key, the agent\'s model and usage accounting', async () => {
    process.env.OPENROUTER_API_KEY = 'secret-key';
    const llm = fresh();
    llm.configureModels(catalogue, ['b/two']);
    llm.useModel(llm.modelFor('cricket-signal-agent'));
    let seen;
    const real = global.fetch;
    global.fetch = async (url, opts) => {
      seen = { url: String(url), headers: opts.headers, body: JSON.parse(opts.body) };
      return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'Spot sits at 76741 and the bar is 77259.' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 300, completion_tokens: 20, cost: 0.000123 } }) };
    };
    try {
      const out = await llm.explainThesis({ prompt: 'p', facts: ['76741', '77259'], fallback: null, context: { agent_slug: 'cricket-signal-agent' } });
      assert.ok(out, 'a grounded sentence was not accepted');
    } finally { global.fetch = real; }
    assert.strictEqual(seen.url, 'https://openrouter.ai/api/v1/chat/completions');
    assert.strictEqual(seen.headers.Authorization, 'Bearer secret-key');
    assert.strictEqual(seen.body.model, 'b/two');
    assert.deepStrictEqual(seen.body.usage, { include: true });
    const rows = llm.drain();
    assert.strictEqual(rows[0].cost_usd, 0.000123, 'the call\'s cost did not reach model_calls');
    assert.strictEqual(rows[0].model, 'b/two', 'the log names a different model from the one asked');
    delete process.env.OPENROUTER_API_KEY;
  });

  await test('a run that has spent its share stops asking, and agents keep their own text', async () => {
    process.env.OPENROUTER_API_KEY = 'k';
    const llm = fresh();
    llm.configureModels(catalogue, ['a/one']);
    llm.setRunBudgetUsd(0.0001);
    let calls = 0;
    const real = global.fetch;
    global.fetch = async () => { calls++; return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'At 5 and 6.' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, cost: 0.0002 } }) }; };
    try {
      assert.ok(await llm.explainThesis({ prompt: 'p', facts: ['5', '6'], fallback: null }));
      const second = await llm.explainThesis({ prompt: 'p', facts: ['5', '6'], fallback: 'BASELINE' });
      assert.strictEqual(second, 'BASELINE', 'a call was made past the run\'s money');
    } finally { global.fetch = real; }
    assert.strictEqual(calls, 1);
    assert.strictEqual(llm.drain()[1].reject_reason, 'budget_exhausted');
    delete process.env.OPENROUTER_API_KEY;
  });

  await test('the orchestrator spends nothing when it cannot read the budget', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'agents', 'orchestrator.js'), 'utf8');
    const i = src.indexOf('async function prepareModels(');
    assert.ok(i > 0, 'prepareModels is gone');
    const body = src.slice(i, src.indexOf('\nasync function main(', i));
    assert.ok(/llm_budget_status/.test(body), 'the run is not paced by the recorded spend');
    assert.ok(/catch \(e\) \{\s*llm\.setRunBudgetUsd\(0\)/.test(body), 'a failed budget read does not stop the spending');
    assert.ok(/llm\.useModel\(llm\.modelFor\(agent\.slug/.test(src), 'agents are not each given their own model');
  });

  await test('both model-using workflows pass the key and the monthly budget', () => {
    for (const f of ['agents.yml', 'planner.yml']) {
      const y = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', f), 'utf8');
      assert.ok(/OPENROUTER_API_KEY: \$\{\{ secrets\.OPENROUTER_API_KEY \}\}/.test(y), `${f} does not pass the key`);
      assert.ok(/LLM_MONTHLY_BUDGET_USD/.test(y), `${f} does not pass the budget`);
    }
  });

  await test('every column the log writes exists in model_calls', () => {
    const dir = path.join(__dirname, '..', 'supabase');
    const sql = fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).join('\n');
    const created = sql.match(/create table if not exists public\.model_calls \(([\s\S]*?)\n\);/)[1];
    const added = [...sql.matchAll(/alter table public\.model_calls add column if not exists (\w+)/g)].map((m) => m[1]);
    const cols = new Set([...[...created.matchAll(/^\s+(\w+)\s+\w/gm)].map((m) => m[1]), ...added]);
    const src = fs.readFileSync(path.join(__dirname, '..', 'agents', 'lib', 'llm.js'), 'utf8');
    const list = src.match(/const CALL_COLUMNS = \[([\s\S]*?)\];/)[1].match(/'(\w+)'/g).map((x) => x.slice(1, -1));
    const missing = list.filter((c) => !cols.has(c));
    assert.deepStrictEqual(missing, [], `the log writes columns the table does not have, and PostgREST refuses the whole batch: ${missing}`);
  });

  await test('the ramp hands each run its share of the day\'s calls, never more than is left', () => {
    const { rampCallsForRun } = fresh();
    assert.strictEqual(rampCallsForRun({ dailyCap: 30, callsToday: 0, runsPerDay: 6 }), 5);
    assert.strictEqual(rampCallsForRun({ dailyCap: 30, callsToday: 28, runsPerDay: 6 }), 2, 'gave more than the day had left');
    assert.strictEqual(rampCallsForRun({ dailyCap: 30, callsToday: 40, runsPerDay: 6 }), 0);
    assert.strictEqual(rampCallsForRun({ dailyCap: 0, callsToday: 0, runsPerDay: 6 }), 0);
  });

  await test('a run past its call allowance stops asking, whatever money is left', async () => {
    process.env.OPENROUTER_API_KEY = 'k';
    const llm = fresh();
    llm.configureModels(catalogue, ['a/one']);
    llm.setRunCallBudget(1);
    let calls = 0;
    const real = global.fetch;
    global.fetch = async () => { calls++; return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'At 5 and 6.' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, cost: 0 } }) }; };
    try {
      await llm.explainThesis({ prompt: 'p', facts: ['5', '6'], fallback: null });
      assert.strictEqual(await llm.explainThesis({ prompt: 'p', facts: ['5', '6'], fallback: 'OWN' }), 'OWN');
    } finally { global.fetch = real; }
    assert.strictEqual(calls, 1, 'the ramp\'s call cap was ignored');
    delete process.env.OPENROUTER_API_KEY;
  });

  await test('the orchestrator climbs the ramp before each run, and a failed read allows no calls', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'agents', 'orchestrator.js'), 'utf8');
    const body = src.slice(src.indexOf('async function prepareModels('), src.indexOf('\nasync function main('));
    assert.ok(/llm_ramp_tick/.test(body), 'the ramp is never consulted');
    assert.ok(/llm\.setRunCallBudget\(calls\)/.test(body), 'the ramp\'s allowance is read and then not applied');
    assert.ok(/catch \(e\) \{\s*llm\.setRunBudgetUsd\(0\);\s*llm\.setRunCallBudget\(0\)/.test(body), 'a failed read still allows calls');
  });

  await test('a refused call says why, in the provider\'s words, and names the model', async () => {
    process.env.OPENROUTER_API_KEY = 'k';
    const llm = fresh();
    llm.configureModels(catalogue, ['a/one']);
    const real = global.fetch; const warn = console.warn; let said = '';
    console.warn = (m) => { said += m; };
    global.fetch = async () => ({ ok: false, status: 402, json: async () => ({ error: { message: 'Insufficient credits' } }) });
    try { await llm.explainThesis({ prompt: 'p', facts: ['5'], fallback: null }); }
    finally { global.fetch = real; console.warn = warn; }
    assert.match(said, /openrouter 402: Insufficient credits \(a\/one\)/, `the reason was dropped: ${said}`);
    delete process.env.OPENROUTER_API_KEY;
  });

  await test('a model nothing will serve is dropped and the next one answers the same call', async () => {
    process.env.OPENROUTER_API_KEY = 'k';
    const llm = fresh();
    llm.configureModels(catalogue, ['a/one', 'b/two']);
    llm.useModel('a/one');
    const real = global.fetch; const warn = console.warn; console.warn = () => {};
    const asked = [];
    global.fetch = async (url, o) => {
      const m = JSON.parse(o.body).model; asked.push(m);
      if (m === 'a/one') return { ok: false, status: 404, json: async () => ({ error: { message: 'No endpoints found' } }) };
      return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'Spot sits at 5 now.' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } }) };
    };
    let out;
    try { out = await llm.explainThesis({ prompt: 'p', facts: ['5'], fallback: null }); }
    finally { global.fetch = real; console.warn = warn; }
    assert.deepStrictEqual(asked, ['a/one', 'b/two'], `asked ${asked}`);
    assert.ok(out && /5/.test(out), `no answer from the second model: ${out}`);
    assert.strictEqual(llm.currentModel(), 'b/two');
    delete process.env.OPENROUTER_API_KEY;
  });

  await test('models are dealt in turn, so neighbouring rivals never share one', () => {
    process.env.OPENROUTER_API_KEY = 'k';
    const llm = fresh();
    llm.configureModels(catalogue, ['a/one', 'b/two']);
    llm.assignModels(['cricket-signal-agent', 'cricket-rival-agent', 'cricket-odds-agent']);
    assert.notStrictEqual(llm.modelFor('cricket-rival-agent'), llm.modelFor('cricket-signal-agent'));
    assert.notStrictEqual(llm.modelFor('cricket-odds-agent'), llm.modelFor('cricket-rival-agent'));
    delete process.env.OPENROUTER_API_KEY;
  });

  await test('an empty reply drops that model and the next one answers', async () => {
    process.env.OPENROUTER_API_KEY = 'k';
    const llm = fresh();
    llm.configureModels(catalogue, ['a/one', 'b/two']);
    llm.useModel('a/one');
    const real = global.fetch; const warn = console.warn; console.warn = () => {};
    global.fetch = async (url, o) => {
      const m = JSON.parse(o.body).model;
      const content = m === 'a/one' ? null : 'Spot sits at 5 now.';
      return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content }, finish_reason: content ? 'stop' : 'length' }], usage: {} }) };
    };
    let out;
    try { out = await llm.explainThesis({ prompt: 'p', facts: ['5'], fallback: null }); }
    finally { global.fetch = real; console.warn = warn; }
    assert.ok(out && /5/.test(out), `no answer: ${out}`);
    delete process.env.OPENROUTER_API_KEY;
  });

  await test('free models answer first, cost nothing, and spend none of the paid allowance', async () => {
    process.env.OPENROUTER_API_KEY = 'k'; process.env.LLM_FREE_MODELS = 'f/free:free';
    const llm = fresh();
    llm.configureModels([...catalogue, { id: 'f/free:free', pricing: { prompt: '0', completion: '0' } }], ['a/one']);
    llm.useModel('a/one'); llm.setRunCallBudget(0); llm.setFreeCallBudget(1);
    const real = global.fetch; const asked = [];
    global.fetch = async (url, o) => {
      asked.push(JSON.parse(o.body).model);
      return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'Spot sits at 5 now.' }, finish_reason: 'stop' }], usage: {} }) };
    };
    let first; let second;
    try {
      first = await llm.explainThesis({ prompt: 'p', facts: ['5'], fallback: null });
      second = await llm.explainThesis({ prompt: 'p', facts: ['5'], fallback: null });
    } finally { global.fetch = real; delete process.env.LLM_FREE_MODELS; delete process.env.OPENROUTER_API_KEY; }
    assert.ok(first, 'the free model was not asked although the paid allowance was zero');
    assert.deepStrictEqual(asked, ['f/free:free'], `asked ${asked}: the paid pool answered with no paid allowance`);
    assert.strictEqual(second, null, 'a second call ran past both allowances');
    const row = llm.drain().find((r) => r.accepted);
    assert.strictEqual(row && row.model, 'f/free:free', 'the log names the paid model for a free answer');
  });

  await test('a free model out of quota hands the same call to the paid pool', async () => {
    process.env.OPENROUTER_API_KEY = 'k'; process.env.LLM_FREE_MODELS = 'f/free:free';
    const llm = fresh();
    llm.configureModels([...catalogue, { id: 'f/free:free', pricing: { prompt: '0', completion: '0' } }], ['a/one']);
    llm.useModel('a/one'); llm.setRunCallBudget(1); llm.setFreeCallBudget(5);
    const real = global.fetch; const warn = console.warn; console.warn = () => {}; const asked = [];
    global.fetch = async (url, o) => {
      const m = JSON.parse(o.body).model; asked.push(m);
      if (m.endsWith(':free')) return { ok: false, status: 429, json: async () => ({ error: { message: 'free-models-per-day' } }) };
      return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'Spot sits at 5 now.' }, finish_reason: 'stop' }], usage: {} }) };
    };
    let out;
    try { out = await llm.explainThesis({ prompt: 'p', facts: ['5'], fallback: null }); }
    finally { global.fetch = real; console.warn = warn; delete process.env.LLM_FREE_MODELS; delete process.env.OPENROUTER_API_KEY; }
    assert.ok(out, 'no answer after the free quota ran out');
    assert.deepStrictEqual(asked, ['f/free:free', 'a/one']);
  });

  await test('a congested free model is skipped, not taken for the end of the daily quota', async () => {
    process.env.OPENROUTER_API_KEY = 'k'; process.env.LLM_FREE_MODELS = 'f/one:free,f/two:free';
    const llm = fresh();
    llm.configureModels([...catalogue, { id: 'f/one:free', pricing: { prompt: '0', completion: '0' } },
      { id: 'f/two:free', pricing: { prompt: '0', completion: '0' } }], ['a/one']);
    llm.useModel('a/one'); llm.setRunCallBudget(0); llm.setFreeCallBudget(5);
    const real = global.fetch; const warn = console.warn; console.warn = () => {}; const asked = [];
    global.fetch = async (url, o) => {
      const m = JSON.parse(o.body).model; asked.push(m);
      if (m === 'f/one:free') return { ok: false, status: 429, json: async () => ({ error: { message: 'Provider returned error' } }) };
      return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'Spot sits at 5 now.' }, finish_reason: 'stop' }], usage: {} }) };
    };
    let out;
    try { out = await llm.explainThesis({ prompt: 'p', facts: ['5'], fallback: null }); }
    finally { global.fetch = real; console.warn = warn; delete process.env.LLM_FREE_MODELS; delete process.env.OPENROUTER_API_KEY; }
    assert.deepStrictEqual(asked, ['f/one:free', 'f/two:free'], `asked ${asked}`);
    assert.ok(out, 'a congested free model ended every free call');
  });

  await test('free calls switch reasoning off, and a free model refusing that is dropped, not fatal', async () => {
    process.env.OPENROUTER_API_KEY = 'k'; process.env.LLM_FREE_MODELS = 'f/one:free,f/two:free';
    const llm = fresh();
    llm.configureModels([...catalogue, { id: 'f/one:free', pricing: { prompt: '0', completion: '0' } },
      { id: 'f/two:free', pricing: { prompt: '0', completion: '0' } }], ['a/one']);
    llm.useModel('a/one'); llm.setRunCallBudget(0); llm.setFreeCallBudget(5);
    const real = global.fetch; const warn = console.warn; console.warn = () => {}; const asked = []; const bodies = [];
    global.fetch = async (url, o) => {
      const b = JSON.parse(o.body); asked.push(b.model); bodies.push(b);
      if (b.model === 'f/one:free') return { ok: false, status: 400, json: async () => ({ error: { message: 'Reasoning is mandatory for this endpoint and cannot be disabled.' } }) };
      return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'Spot sits at 5 now.' }, finish_reason: 'stop' }], usage: {} }) };
    };
    let out;
    try { out = await llm.explainThesis({ prompt: 'p', facts: ['5'], fallback: null }); }
    finally { global.fetch = real; console.warn = warn; delete process.env.LLM_FREE_MODELS; delete process.env.OPENROUTER_API_KEY; }
    assert.ok(bodies.every((b) => b.reasoning && b.reasoning.enabled === false), 'a free call left reasoning on: it would spend the cap thinking and return nothing');
    assert.deepStrictEqual(asked, ['f/one:free', 'f/two:free'], `asked ${asked}`);
    assert.ok(out, 'a free model refusing the request ended the call');
  });

  if (attempted < 19) { process.exitCode = 1; console.log(`only ${attempted} of 19 tests ran`); }
  console.log(`\n${passed} of ${attempted} passed`);
})();
