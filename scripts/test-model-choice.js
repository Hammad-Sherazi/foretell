'use strict';
// Which model each model agent thinks with (agents/lib/model-choice.js), and
// how the orchestrator uses and records it. No network.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const M = require('../agents/lib/model-choice');
const llm = require('../agents/lib/llm');
const { pickModels } = require('../agents/orchestrator');

let passed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  ok  ${name}`); } catch (e) { console.error(`  FAIL  ${name}\n        ${e.message}`); process.exitCode = 1; }
}

const POOL = ['v/a', 'v/b', 'v/c', 'v/d', 'v/e'];
const row = (model, kept, asked, extra = {}) => ({ model, task: 'judge_json', asked, kept, failed: 0, avg_cost_usd: 0.0002, scored: 0, edge: 0, ...extra });
const mid = { listens: 50, facts: 50, head: 50, commits: 50 };
const captains = ['a', 'b', 'c', 'd'].map((k) => ({ slug: `captain-${k}`, group: 'captains', personality: mid, current: `v/${k}` }));
// A day on which nobody tries anything new, unless a test says otherwise.
const quiet = (n) => { for (let d = 20000; ; d++) if (Array.from({ length: n }, (_, i) => (d + i) % M.EXPLORE_EVERY).every(Boolean)) return d * 86400e3; };
const choose = (agents, rows, now = quiet(agents.length)) => M.chooseModels({ agents, pool: POOL, records: M.trackRecords(rows, POOL), now });
const even = POOL.map((m) => row(m, 70, 100));

(async () => {
  console.log('\nmodel choice: picked from results, kept apart, slow to switch');

  await test('with nothing between them, everyone stays where it is', () => {
    for (const c of choose(captains, even).values()) assert.strictEqual(c.why, 'kept');
    for (const c of choose(captains, []).values()) assert.strictEqual(c.why, 'kept');
  });

  await test('a model whose answers keep being refused is left for a better free one', () => {
    const out = choose(captains, [row('v/a', 20, 100), row('v/b', 70, 100), row('v/c', 70, 100), row('v/d', 70, 100), row('v/e', 90, 100)]);
    assert.deepStrictEqual([out.get('captain-a').model, out.get('captain-a').why], ['v/e', 'switched']);
    assert.match(out.get('captain-a').reason, /90 of its 100 answers passed the checks \(90%\).*20 of its 100/);
  });

  await test('being closer to the truth than the market counts, and three lucky calls do not', () => {
    const one = [captains[0]];
    const good = { scored: 60, edge: 0.05 };
    assert.strictEqual(choose(one, even.map((r) => (r.model === 'v/e' ? { ...r, ...good } : r))).get('captain-a').model, 'v/e');
    assert.strictEqual(choose(one, even.map((r) => (r.model === 'v/e' ? { ...r, scored: 3, edge: 0.05 } : r))).get('captain-a').model, 'v/a');
  });

  await test('nobody moves for good to a model with a handful of answers', () => {
    const out = choose([captains[0]], [row('v/a', 10, 100), ...POOL.slice(1).map((m) => row(m, 19, 19))]);
    assert.strictEqual(out.get('captain-a').why, 'kept');
  });

  await test('a model that stopped answering loses its agents', () => {
    const out = choose([captains[0]], even.map((r) => (r.model === 'v/a' ? { ...r, asked: 200, kept: 70, failed: 100 } : r)));
    assert.notStrictEqual(out.get('captain-a').model, 'v/a');
  });

  await test('a personality that commits needs more to switch than one that adapts', () => {
    const rows = even.map((r) => (r.model === 'v/e' ? row('v/e', 78, 100) : r));
    const as = (commits) => choose([{ ...captains[0], personality: { ...mid, commits } }], rows).get('captain-a').why;
    assert.deepStrictEqual([as(0), as(100)], ['switched', 'kept']);
  });

  await test('captains never share a model and no model serves more than two, on any day and any record', () => {
    let seed = 7; const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    let agents = [...captains, { slug: 'judge', personality: mid, current: 'v/a' }, { slug: 'preacher', personality: mid, current: 'v/b' }];
    const day0 = 20000; let tried = 0; let switched = 0;
    for (let d = 0; d < 400; d++) {
      const rows = POOL.map((m) => { const asked = 10 + Math.floor(rnd() * 200); return row(m, Math.floor(asked * rnd()), asked, { scored: Math.floor(rnd() * 80), edge: (rnd() - 0.5) / 5 }); });
      const out = choose(agents, rows, (day0 + d) * 86400e3);
      const caps = agents.filter((a) => a.group).map((a) => out.get(a.slug).model);
      assert.strictEqual(new Set(caps).size, 4, `day ${d}: captains on ${caps}`);
      const use = {}; for (const c of out.values()) use[c.model] = (use[c.model] || 0) + 1;
      assert.ok(Math.max(...Object.values(use)) <= 2, `day ${d}: ${JSON.stringify(use)}`);
      tried += [...out.values()].filter((c) => c.why === 'trying').length;
      switched += [...out.values()].filter((c) => c.why === 'switched').length;
      agents = agents.map((a) => ({ ...a, current: out.get(a.slug).home || out.get(a.slug).model }));
    }
    assert.ok(tried > 50 && switched > 50, `tried ${tried}, switched ${switched}`);
  });

  await test('one day in five it tries a model we know little about, then goes home, and a known one is left alone', () => {
    const rows = even.map((r) => (r.model === 'v/e' ? row('v/e', 2, 3) : r));
    const day = quiet(1) / 86400e3; const days = Array.from({ length: 5 }, (_, k) => choose([captains[0]], rows, (day + k) * 86400e3).get('captain-a'));
    const tries = days.filter((c) => c.why === 'trying');
    assert.strictEqual(tries.length, 1);
    assert.deepStrictEqual([tries[0].model, tries[0].home], ['v/e', 'v/a']);
    assert.ok(days.filter((c) => c.why !== 'trying').every((c) => c.model === 'v/a'));
    for (let k = 0; k < 5; k++) assert.strictEqual(choose([captains[0]], even, (day + k) * 86400e3).get('captain-a').why, 'kept');
  });

  await test('an operator\'s own choice is never changed, and a missing model is replaced', () => {
    const out = choose([{ ...captains[0], pinned: 'x/mine' }, { ...captains[1], current: 'v/gone' }], even);
    assert.deepStrictEqual([out.get('captain-a').model, out.get('captain-a').why], ['x/mine', 'pinned']);
    assert.strictEqual(out.get('captain-b').why, 'unavailable');
    assert.ok(POOL.includes(out.get('captain-b').model));
  });

  await test('a model that writes badly is not asked for sentences, and three always remain', () => {
    const w = (m, kept, asked) => ({ ...row(m, kept, asked), task: 'explain_thesis' });
    assert.deepStrictEqual(M.fitForWriting(POOL, [w('v/a', 90, 100), w('v/b', 10, 100), w('v/c', 5, 10)]), ['v/a', 'v/c', 'v/d', 'v/e']);
    assert.strictEqual(M.fitForWriting(POOL, [w('v/a', 90, 100), ...POOL.slice(1).map((m) => w(m, 1, 100))]).length, 3);
  });

  await test('it is given no market, side or price', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'agents', 'lib', 'model-choice.js'), 'utf8').replace(/^\s*\/\/.*$/gm, '');
    assert.ok(!/yes_price|market_id|outcome|place_order|require\(/.test(src));
  });

  console.log('\nin a run');
  const real = global.fetch;
  const agents = [
    ...['ember', 'gale', 'quarry', 'tide'].map((k) => ({ slug: `captain-${k}`, handler: 'captain', account_id: `u-${k}`, config: { personality: mid } })),
    { slug: 'crowd-tide-01', handler: 'crowd', account_id: 'u-c', config: {} },
    { slug: 'news-signal-agent', handler: 'news-signal', account_id: 'u-n', config: {} },
  ];
  const setup = (answers) => {
    process.env.OPENROUTER_API_KEY = 'k';
    llm.configureModels(POOL.map((id) => ({ id, pricing: { prompt: '0.000001', completion: '0.000001' } })), POOL);
    const wrote = [];
    global.fetch = async (url, init = {}) => {
      const u = String(url); const method = init.method || 'GET';
      if (u.includes('model_track_record')) return answers.record();
      if (u.includes('model_choices') && method === 'POST') { wrote.push(...JSON.parse(init.body)); return answers.write ? answers.write() : reply(null, 201); }
      if (u.includes('model_choices')) return reply(answers.past || []);
      throw new Error(`unexpected ${u}`);
    };
    return wrote;
  };
  const reply = (x, status = 200) => ({ ok: status < 300, status, headers: { get: () => null }, text: async () => JSON.stringify(x), json: async () => x });
  const quietly = async (fn) => { const { log, error } = console; console.log = () => {}; console.error = () => {}; try { return await fn(); } finally { Object.assign(console, { log, error }); } };
  const now = quiet(4);

  try {
    await test('the choice is used, recorded once, and not recorded again while it holds', async () => {
      const wrote = setup({ record: () => reply(even) });
      await quietly(() => pickModels('http://db', {}, agents, agents, now));
      assert.strictEqual(wrote.length, 4);
      assert.strictEqual(new Set(wrote.map((w) => w.model)).size, 4, 'captains started on the same model');
      for (const w of wrote) assert.strictEqual(llm.modelFor(`captain-${w.user_id.slice(2)}`), w.model);
      const past = wrote.map((w) => ({ ...w, created_at: new Date(now - 3600e3).toISOString() }));
      const again = setup({ record: () => reply(even), past });
      await quietly(() => pickModels('http://db', {}, agents, agents, now));
      assert.strictEqual(again.length, 0);
    });

    await test('a run with no model agent in it chooses nothing', async () => {
      const wrote = setup({ record: () => reply(even) });
      const out = await quietly(() => pickModels('http://db', {}, agents, [agents[4]], now));
      assert.deepStrictEqual([out, wrote.length], [null, 0]);
      assert.ok(POOL.includes(llm.modelFor('crowd-tide-01')));
    });

    await test('before schema_v127, or if the record cannot be written, agents keep the model they were dealt', async () => {
      setup({ record: () => reply({ code: 'PGRST202', message: 'no such function' }, 404) });
      llm.assignModels(agents.map((a) => a.slug)); const dealt = agents.map((a) => llm.modelFor(a.slug));
      assert.strictEqual(await quietly(() => pickModels('http://db', {}, agents, agents, now)), null);
      assert.deepStrictEqual(agents.map((a) => llm.modelFor(a.slug)), dealt);
      const bad = [row('v/a', 1, 200), row('v/b', 1, 200), row('v/c', 199, 200), row('v/d', 199, 200), row('v/e', 199, 200)];
      setup({ record: () => reply(bad), write: () => reply({ message: 'refused' }, 400) });
      assert.strictEqual(await quietly(() => pickModels('http://db', {}, agents, agents, now)), null);
      assert.deepStrictEqual(agents.map((a) => llm.modelFor(a.slug)), dealt);
    });
  } finally { global.fetch = real; delete process.env.OPENROUTER_API_KEY; llm.setChosenModels(null); llm.keepForWriting((x) => x); }

  console.log(`\n${passed} passed`);
})();
