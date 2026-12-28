// scripts/test-agent-contracts.js
//
// Do the agents call helpers that exist, the way those helpers are written?
//
// Seven of them did not. They imported a function voice.js never exported and
// passed postComment its arguments in the wrong order, so four could never
// open a market and none ever left a comment. Every suite was green, because
// each tested an agent's arithmetic and none ran the agent. So: one check on
// the source of every file, then each repaired agent run from start to finish.

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const DIR = path.join(__dirname, '..', 'agents');
let passed = 0; let attempted = 0;
async function test(name, fn) {
  attempted += 1;
  try { await fn(); passed += 1; console.log(`  ok  ${name}`); }
  catch (e) { console.log(`FAIL  ${name}\n      ${e.message}`); process.exitCode = 1; }
}
const files = ['.', 'lib'].flatMap((d) => fs.readdirSync(path.join(DIR, d))
  .filter((f) => f.endsWith('.js') && f !== 'orchestrator.js').map((f) => path.join(d, f)));
const code = (f) => fs.readFileSync(path.join(DIR, f), 'utf8').replace(/^\s*\/\/.*$/gm, '');

(async () => {
  await test('every helper an agent imports exists', () => {
    let looked = 0; const missing = [];
    for (const f of files) {
      for (const m of code(f).matchAll(/const \{([^}]*)\} = require\('(\.[^']+)'\)/g)) {
        const lib = require(path.join(DIR, path.dirname(f), m[2]));
        for (const name of m[1].split(',').map((n) => n.trim().split(':')[0].trim()).filter(Boolean)) {
          looked += 1;
          if (lib[name] === undefined) missing.push(`${f} imports ${name} from ${m[2]}`);
        }
      }
    }
    assert.ok(looked > 250, `only ${looked} imports found -- the scan is reading nothing`);
    assert.deepStrictEqual(missing, []);
  });

  await test('calls into the database layer lead with the database', () => {
    // Every function there that starts (supabaseUrl, headers, ...), and any
    // whose next argument is an object.
    const src = code('lib/foretell.js');
    const sigs = [...src.matchAll(/async function (\w+)\(supabaseUrl, headers(?:, (\{)?)?/g)].map((m) => [m[1], !!m[2]]);
    assert.ok(sigs.length > 15, `only ${sigs.length} signatures found`);
    let looked = 0; const bad = [];
    for (const f of files) {
      const body = code(f);
      for (const [fn, takesObject] of sigs) {
        for (const m of body.matchAll(new RegExp(`await ${fn}\\(([^,()]*),([^,()]*)(,\\s*(.))?`, 'g'))) {
          looked += 1;
          if (!/supabaseUrl/i.test(m[1]) || !/headers/i.test(m[2])) bad.push(`${f}: ${fn}(${m[1].trim()}, ...)`);
          else if (takesObject && m[4] && m[4] !== '{') bad.push(`${f}: ${fn} wants an object, got ${m[4]}...`);
        }
        if (new RegExp(`await ${fn}\\(\\{`).test(body)) bad.push(`${f}: ${fn}({...}) without the database`);
      }
    }
    assert.ok(looked > 100, `only ${looked} calls found`);
    assert.deepStrictEqual(bad, []);
  });

  await test('an open market carries what the duplicate check compares', () => {
    const src = code('lib/foretell.js');
    const fn = src.slice(src.indexOf('async function openTemplatedMarkets'));
    assert.match(fn.slice(0, fn.indexOf('\n}')), /select=market_id,params/);
  });

  // ---- the repaired factories, start to finish --------------------------
  const lib = (n) => require(path.join(DIR, 'lib', n));
  lib('usgs').ratePerWindow = async () => ({ lambda: 6, total: 60, windows: 10 });
  lib('arxiv').ratePerWindow = async () => ({ lambda: 40, total: 400, windows: 10 });
  lib('wikipedia').topArticles = async () => [{ article: 'Some_Page', views: 90000 }];
  lib('wikipedia').dailyViews = async () => Array.from({ length: 30 }, (_, i) => ({ day: `d${i}`, views: 80000 + (i % 5) * 9000 }));
  lib('manifold').listMarkets = async () => [{ id: 'mm', question: 'Will it?', url: 'https://m/x', binary: true, resolved: false,
    probabilityPct: 40, traders: 500, volume: 90000, closeTimeMs: Date.now() + 5 * 86400e3 }];
  const hf = lib('huggingface');
  const realCount = hf.modelsCreatedSince;
  let asked = [];
  hf.modelsCreatedSince = async (o) => { asked.push(o); return { count: 1000, complete: false, oldestSeen: Date.now() - 100 * 3600e3, unreadable: 0 }; };

  const rows = {};
  const db = (due = []) => {
    const calls = [];
    global.fetch = async (url, opts = {}) => {
      const u = String(url); const body = opts.body ? JSON.parse(opts.body) : null;
      const reply = (j) => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => j, text: async () => JSON.stringify(j) });
      if (u.includes('/rpc/')) {
        const fn = u.split('/rpc/')[1]; calls.push([fn, body]);
        if (fn === 'propose_market') return reply({ id: 'proposal' });
        if (fn === 'promote_proposal') return reply({ id: 'market' });
        return reply(null);
      }
      if (u.includes('/comments') && body) { calls.push(['comment', body[0]]); return reply([{ id: 'c' }]); }
      if (u.includes('resolves_at=lte')) return reply(due);
      if (u.includes('markets?id=eq.')) return reply([{ status: 'open' }]);
      return reply(rows[u] || []);
    };
    return calls;
  };
  const ctx = (config = {}) => ({ supabaseUrl: 'http://db', headers: {}, accountId: 'me', slug: 's', config });

  for (const [file, config] of [['quake-factory'], ['arxiv-factory'], ['wikipedia-factory'], ['manifold-scout'], ['huggingface-factory']]) {
    await test(`${file} opens a market, argues for it, bids and comments`, async () => {
      const calls = db();
      const out = await require(path.join(DIR, file))(ctx(config));
      assert.deepStrictEqual(out.errors, []);
      assert.ok(out.created?.market_id, `nothing created: ${out.skipped}`);
      const names = calls.map((c) => c[0]);
      for (const step of ['propose_market', 'promote_proposal', 'attach_market_template', 'submit_thesis', 'place_order', 'comment']) {
        assert.ok(names.includes(step), `${step} never happened`);
      }
      const comment = calls.find((c) => c[0] === 'comment')[1];
      assert.deepStrictEqual([comment.market_id, comment.user_id], ['market', 'me']);
      const p = calls.find((c) => c[0] === 'attach_market_template')[1].p_params.opening_probability;
      assert.ok(p > 0.1 && p < 0.9, `opened at ${p}`);
    });
  }

  await test('a busy Hugging Face tag gets a window short enough to count', () => {
    // 1,000 in 100 hours: 72 hours would be 720, over the 300 we can read back.
    const calls = db();
    return require(path.join(DIR, 'huggingface-factory'))(ctx()).then((out) => {
      assert.ok(out.created, String(out.skipped));
      const p = calls.find((c) => c[0] === 'attach_market_template')[1].p_params;
      const hours = (Date.parse(p.window_end) - Date.parse(p.window_start)) / 3600e3;
      assert.strictEqual(hours, 24);
    });
  });

  await test('a late sweep does not count releases from after the window', async () => {
    const now = Date.now(); const at = (h) => new Date(now - h * 3600e3).toISOString();
    db(); const base = global.fetch;
    global.fetch = async (u, o) => (String(u).includes('huggingface.co')
      ? { ok: true, status: 200, headers: { get: () => null }, json: async () => [1, 4, 6, 9].map((h) => ({ id: `m${h}`, createdAt: at(h) })), text: async () => JSON.stringify([1, 4, 6, 9].map((h) => ({ id: `m${h}`, createdAt: at(h) }))) }
      : base(u, o));
    const got = await realCount({ tag: 'x', sinceMs: now - 8 * 3600e3, untilMs: now - 3 * 3600e3 });
    assert.strictEqual(got.count, 2);
    asked = [];
    db([{ market_id: 'due', params: { tag: 'text-to-image', window_start: at(30), window_end: at(6), threshold: 5 }, markets: { status: 'open' } }]);
    await require(path.join(DIR, 'huggingface-factory'))(ctx({ max_open: 0 }));
    assert.strictEqual(asked[0].untilMs, Date.parse(at(6)), 'settlement does not pass the end of the window');
  });

  if (attempted < 10) { console.log(`FAIL  only ${attempted} of 10 tests ran`); process.exitCode = 1; }
  console.log(`\n${passed} of ${attempted} passed`);
})();
