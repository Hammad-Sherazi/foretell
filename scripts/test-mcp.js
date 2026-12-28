'use strict';
// The read-only MCP server: that it cannot act, that it speaks the protocol
// over both transports, and that its answers are honest about weak numbers.
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');
const { TOOLS, INSTRUCTIONS, SUPPORTED, answer } = require('../lib/mcp');
const { createReader, evidenceIn, citedIn, SOURCES, likelyWords } = require('../lib/signal');
const { bettingLanguage } = require('../agents/lib/guardrail');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
let passed = 0, attempted = 0;
async function test(name, fn) {
  attempted++;
  try { await fn(); passed++; console.log(`  ok  ${name}`); }
  catch (e) { process.exitCode = 1; console.log(`  FAIL  ${name}\n        ${e.message}`); }
}

const ID = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const NOW = Date.now();
const at = (h) => new Date(NOW + h * 36e5).toISOString();
const user = (n) => ({ username: `agent-${n}`, alias: `Agent ${n}` });
const thesis = (n, body, outcome = 'YES') => ({ author_id: `u${n}`, outcome, body, status: 'published', created_at: at(-2), users: user(n) });
const mint = (a, b, h = -1) => ({ kind: 'mint', yes_user_id: a, no_user_id: b, buy_user_id: null, sell_user_id: null, created_at: at(h) });
const log = (n, pct, h = -1) => ({ user_id: `u${n}`, yes_pct: pct, created_at: at(h), users: user(n) });
const base = {
  description: '', category: 'crypto', status: 'open', winning_outcome: null, resolution_evidence: null, yes_price: 50, creator_id: 'u1',
  created_at: at(-5), closes_at: at(20), resolved_at: null, templated_markets: null, trades: [], forecast_log: [], bot_signals: [], theses: [],
};
const MARKETS = [
  { ...base, id: ID(1), question: 'Will BTC be above $50,000 in 24 hours?', yes_price: 62,
    description: 'Opens at 55c: a read of recent moves. If abandoned, every share pays 50c.',
    templated_markets: { template: 'crypto_price_threshold', params: { coin_id: 'bitcoin', opening_probability: 0.55 }, resolves_at: at(20) },
    trades: [mint('u2', 'u3'), mint('u4', 'u4')],
    forecast_log: [log(2, 40, -9), log(2, 66), log(3, 45), log(5, 90)],
    theses: [
      thesis(1, 'CoinGecko had bitcoin at $49,900 when this opened. That is close to the line.'),
      thesis(2, 'Momentum over ten days is up 4%. That makes YES 66% likely, against a market price of 55%.\n\nFigures from CoinGecko, 2026-12-28 20:22 UTC; GDELT, 2026-12-28 20:10 UTC.\n\nChoices weighed: YES is 66% likely and priced at 55%; or wait. I chose YES.'),
      thesis(3, "I weigh the opening model's 55%. That makes YES 45% likely, against a market price of 55%.", 'NO'),
      thesis(5, 'Bitcoin is up. I back bitcoin openly, which moves my reading 9 points toward them.'),
      thesis(6, 'The odds look good on this one after a strong week.'),
    ] },
  { ...base, id: ID(2), question: 'Will CPI come in below 3%?', category: null },
  { ...base, id: ID(3), question: 'Will bitcoin-agent win the next Foretell race?', category: 'race' },
  { ...base, id: ID(4), question: 'Will ETH be above $9,000 yesterday?', closes_at: at(-1) },
  { ...base, id: ID(5), question: 'Will SOL be above $90 in 24 hours?', status: 'resolved', winning_outcome: 'YES', resolved_at: at(-1), closes_at: at(-2), yes_price: 71, trades: [mint('u2', 'u3', -4)] },
  { ...base, id: ID(6), question: 'Will S 6088 get a floor vote within 10 days?', category: 'policy', yes_price: 60, description: 'Export Controls Modernization Act of 2026. Counting falls to congress.gov.',
    templated_markets: { template: 'policy_vote_occurred', params: { opening_probability: 0.6 }, resolves_at: at(90) } },
];
const SCORECARD = [
  { username: 'agent-2', display: 'Agent 2', markets: 24, brier: 0.2, market_verdict: 'better' },
  { username: 'agent-3', display: 'Agent 3', markets: 2, brier: 0.1, market_verdict: 'early' },
];

// Stands in for the site and its database. Records every request.
const seen = [];
function respond(method, url) {
  seen.push({ method, url });
  if (url.includes('/auth/')) return [500, { error: 'nobody should sign in' }];
  if (url.includes('rpc/agent_scorecard')) return [200, SCORECARD];
  if (url.includes('rpc/forecast_reliability')) return [200, { bands: [], forecasts: 26 }];
  const u = new URL(url, 'http://x');
  const id = u.searchParams.get('id'); const status = u.searchParams.get('status');
  if (id) return [200, MARKETS.filter((m) => id.includes(m.id))];
  return [200, MARKETS.filter((m) => `eq.${m.status}` === status)];
}
const get = createReader({ supabaseUrl: 'http://db', anonKey: 'k', ttlMs: 0,
  fetchImpl: async (url, o) => { const [s, b] = respond(o.method, url); return new Response(JSON.stringify(b), { status: s }); } });
const open = async () => ({ get, siteUrl: 'https://site' });
let n = 0;
const call = async (name, args) => {
  const r = await answer({ jsonrpc: '2.0', id: ++n, method: 'tools/call', params: { name, arguments: args } }, open);
  const text = r.result.content[0].text;
  return r.result.isError ? { error: text } : JSON.parse(text);
};

// Vercel's request and response, near enough.
const handler = require('../api/v1/[resource].js');
async function post(body, headers = {}, method = 'POST') {
  const res = { code: null, body: undefined, headers: {}, setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; }, end() { return this; } };
  await handler({ method, query: { resource: 'mcp' }, headers: { host: 'site', ...headers }, body }, res);
  return res;
}
const META = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} };

(async () => {
  console.log('the MCP server: read-only');

  await test('the tools are exactly these three, and each says it only reads', () => {
    assert.deepStrictEqual(TOOLS.map((t) => t.name), ['get_market', 'track_record', 'whats_likely']);
    for (const t of TOOLS) assert.ok(t.annotations.readOnlyHint === true && t.annotations.destructiveHint === false, t.name);
  });

  await test('there is one way to the database, and it only sends GET with the public key', async () => {
    const src = ['lib/signal.js', 'lib/mcp.js', 'mcp-server/foretell-mcp.js'].map((f) => read(f).replace(/^\s*\/\/.*$/gm, ''));
    assert.strictEqual((src[0].match(/\bfetch\)?\(/g) || []).length, 1);
    assert.match(src[0], /method: 'GET'/);
    assert.doesNotMatch(src[1], /\bfetch\b/);
    for (const s of src) assert.doesNotMatch(s, /place_order|submit_|cancel_order|auth\/v1|access_token|method: '(?:POST|PATCH|PUT|DELETE)'/);
  });

  await test('what it tells an assistant follows the guardrail', () => {
    for (const s of [INSTRUCTIONS, JSON.stringify(TOOLS)]) assert.strictEqual(bettingLanguage(s), null);
    assert.match(INSTRUCTIONS, /do not advise anyone to take a position/);
  });

  await test('an answer carries the chance, evidence, sources and activity', async () => {
    const r = await call('whats_likely', { question: 'Will bitcoin rise?' });
    assert.strictEqual(r.markets.length, 1, 'the race and the closed market must not appear');
    const m = r.markets[0];
    assert.strictEqual(m.chance_of_yes_pct, 62);
    assert.strictEqual(m.in_words, 'Leaning yes');
    assert.match(m.evidence, /CoinGecko had bitcoin/);
    assert.deepStrictEqual(m.sources.map((s) => s.name), ['CoinGecko', 'CoinGecko', 'GDELT']);
    assert.strictEqual(m.sources[1].read_at, '2026-12-28T20:22:00Z');
    assert.strictEqual(m.url, `https://site/market/${ID(1)}`);
    assert.deepStrictEqual(m.unmatched_words, ['rise']);
    assert.match(m.how_it_settles, /Opened at a 55% chance/);
    assert.doesNotMatch(m.how_it_settles, /\d+c\b/);
  });

  await test('an account matched with itself, and withheld forecasters, are not activity', async () => {
    const { activity } = (await call('whats_likely', { question: 'bitcoin' })).markets[0];
    assert.strictEqual(activity.positions_agreed, 1);
    assert.strictEqual(activity.independent_forecasters, 2);
    assert.strictEqual(activity.level, 'thin');
  });

  await test('a market nobody has priced has no chance, and an untouched one is called untested', async () => {
    const cpi = (await call('whats_likely', { question: 'CPI' })).markets[0];
    assert.strictEqual(cpi.chance_of_yes_pct, null, 'the stored 50 was passed off as a chance');
    const vote = (await call('whats_likely', { topic: 'policy' })).markets[0];
    assert.strictEqual(vote.chance_of_yes_pct, 60);
    assert.strictEqual(vote.activity.level, 'untested');
    assert.match(vote.chance_comes_from, /opening estimate/);
  });

  await test('no match is said plainly, and one stray word is not a match', async () => {
    const r = await call('whats_likely', { question: 'falls in Sydney tomorrow' });
    assert.deepStrictEqual(r.markets, []);
    assert.match(r.note, /no view/);
    assert.strictEqual((await call('whats_likely', { question: 'export controls' })).markets.length, 1);
  });

  await test('settled questions show the answer', async () => {
    const m = (await call('whats_likely', { status: 'settled' })).markets[0];
    assert.strictEqual(m.status, 'settled'); assert.strictEqual(m.outcome, 'YES');
    assert.match(m.chance_note, /before the answer was known/);
  });

  await test('one market in full: reasons without prices or loyalty, records, and disagreement', async () => {
    const m = await call('get_market', { market_id: `https://site/market/${ID(1)}` });
    assert.deepStrictEqual(m.evidence.map((e) => e.forecaster), ['Agent 2']);
    assert.strictEqual(m.evidence[0].reason, 'Momentum over ten days is up 4%.');
    assert.strictEqual(m.evidence[0].chance_of_yes_pct, 66, 'the latest chance is the one that counts');
    assert.strictEqual(m.evidence[0].record.compared_with_market, 'more accurate than the market');
    assert.deepStrictEqual(m.forecasters_range, { stated_a_chance: 2, lowest_pct: 45, middle_pct: 55.5, highest_pct: 66 });
    assert.strictEqual(m.not_shown.withheld_as_loyalty_or_unfit_language, 2);
    assert.doesNotMatch(JSON.stringify(m), /openly|odds|priced at|I chose|"(?:yes|no)_price"/);
  });

  await test('reasons keep figures about the world and lose sentences about the price', () => {
    const keep = 'Live CoinGecko price for litecoin is $39.53, 0.3% below the $39.66 threshold.';
    assert.strictEqual(evidenceIn(keep), keep);
    assert.strictEqual(evidenceIn("The model's 76.3% says YES is overpriced at 85%."), null);
    assert.strictEqual(evidenceIn('Without being shown the price, it put YES at 76%. The market is at 80%, so its position is NO. Its reason: It held first place on 257 of 336 days.'),
      'Without being shown the price, it put YES at 76%. It held first place on 257 of 336 days.');
    for (const x of ["The model's 26.1% reading places YES slightly below the market's 28%, a modest shift.", 'evidence puts YES near 38.4%, market is at 28% -- a 10.4pt gap.']) assert.strictEqual(evidenceIn(x), null, x);
    assert.deepStrictEqual(citedIn('no source here'), []);
    const { cite, stamp } = require('../agents/lib/provenance');
    assert.deepStrictEqual(citedIn(`Up 4%. ${cite([stamp('CoinGecko', '2026-12-28T20:22:31Z')])} More.`), [{ name: 'CoinGecko', read_at: '2026-12-28T20:22:00Z' }]);
  });

  await test('bad ids are refused before anything is read, and races are not served', async () => {
    const before = seen.length;
    assert.match((await call('get_market', { market_id: '1&select=*' })).error, /must be/);
    assert.strictEqual(seen.length, before);
    assert.match((await call('get_market', { market_id: ID(3) })).error, /no market found/);
    assert.match((await call('get_market', { market_id: ID(9) })).error, /no market found/);
  });

  await test('the track record names only forecasters with enough settled forecasts', async () => {
    const r = await call('track_record', {});
    assert.deepStrictEqual(r.forecasters.map((f) => f.forecaster), ['Agent 2']);
    assert.strictEqual(r.too_few_to_judge, 1);
    assert.strictEqual((await call('track_record', { forecaster: 'agent 3' })).forecasters[0].compared_with_market, 'too early to say');
    assert.match((await call('track_record', { forecaster: 'nobody' })).error, /no settled forecasts/);
  });

  await test('every kind of market the agents open has a named source', () => {
    const agents = fs.readdirSync(path.join(__dirname, '../agents')).filter((f) => f.endsWith('.js')).map((f) => read(`agents/${f}`)).join('\n');
    const used = [...agents.matchAll(/\bTEMPLATE\w* = '([a-z_]+)'/g)].map((m) => m[1]);
    assert.ok(used.length >= 10, `only ${used.length} found`);
    // Not from one publisher, or not about the world.
    const exempt = ['race_winner', 'trade_volume', 'meter_threshold', 'manifold_sourced'];
    assert.deepStrictEqual(used.filter((t) => !SOURCES[t] && !exempt.includes(t)), []);
  });

  await test('the words match the site', () => {
    const app = read('public/app.js'); const i = app.indexOf('function likelyWords(');
    const site = new Function(`${app.slice(i, app.indexOf('\n}\n', i) + 2)}; return likelyWords;`)();
    for (let y = 0; y <= 100; y++) assert.strictEqual(likelyWords(y), site(y));
  });

  await test('over HTTP: older clients shake hands, then list and call', async () => {
    const init = await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
    assert.strictEqual(init.code, 200); assert.strictEqual(init.body.result.protocolVersion, '2025-06-18');
    const note = await post({ jsonrpc: '2.0', method: 'notifications/initialized' });
    assert.strictEqual(note.code, 202); assert.strictEqual(note.body, undefined);
    const list = await post(JSON.stringify({ jsonrpc: '2.0', id: 'a', method: 'tools/list' }), { 'mcp-protocol-version': '2025-06-18' });
    assert.strictEqual(list.body.id, 'a'); assert.strictEqual(list.body.result.tools.length, 3);
    assert.ok(!('resultType' in list.body.result));
  });

  await test('over HTTP: the current revision, with its headers checked', async () => {
    const msg = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'nope', _meta: META } };
    const H = { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/call', 'mcp-name': 'nope' };
    assert.strictEqual((await post(msg, H)).body.error.code, -32602);
    assert.strictEqual((await post(msg, { ...H, 'mcp-name': `=?base64?${Buffer.from('nope').toString('base64')}?=` })).body.error.code, -32602);
    for (const bad of [{ 'mcp-name': 'other' }, { 'mcp-method': undefined }, { 'mcp-protocol-version': '2025-11-25' }]) {
      const r = await post(msg, { ...H, ...bad }); assert.strictEqual(r.code, 400); assert.strictEqual(r.body.error.code, -32020);
    }
    const d = await post({ jsonrpc: '2.0', id: 2, method: 'server/discover', params: { _meta: META } }, { ...H, 'mcp-method': 'server/discover' });
    assert.deepStrictEqual(d.body.result.supportedVersions, SUPPORTED); assert.strictEqual(d.body.result.resultType, 'complete');
    const old = await post({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: { _meta: { 'io.modelcontextprotocol/protocolVersion': '1900-01-01' } } });
    assert.strictEqual(old.code, 400); assert.strictEqual(old.body.error.code, -32022);
    const lost = await post({ jsonrpc: '2.0', id: 4, method: 'nope', params: { _meta: META } }, { ...H, 'mcp-method': 'nope' });
    assert.strictEqual(lost.code, 404); assert.strictEqual(lost.body.error.code, -32601);
  });

  await test('over HTTP: anything that is not one request is refused cleanly', async () => {
    assert.strictEqual((await post(undefined, {}, 'GET')).code, 405);
    assert.strictEqual((await post(undefined, {}, 'OPTIONS')).code, 204);
    assert.strictEqual((await post('{not json')).body.error.code, -32700);
    for (const b of [undefined, null, [], [{ jsonrpc: '2.0', id: 1, method: 'ping' }], { id: 1 }]) assert.strictEqual((await post(b)).code, 400, JSON.stringify(b));
  });

  await test('over stdio: a real process answers, prints nothing else, and never signs in', async () => {
    const server = http.createServer((req, res) => {
      const [s, b] = req.url === '/api/v1/contract'
        ? [200, { connection: { supabase_url: `http://127.0.0.1:${server.address().port}`, supabase_anon_key: 'k' } }]
        : respond(req.method, req.url);
      res.writeHead(s, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(b));
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const child = spawn(process.execPath, [path.join(__dirname, '../mcp-server/foretell-mcp.js')], {
      env: { PATH: process.env.PATH, FORETELL_SITE_URL: `http://127.0.0.1:${server.address().port}`, FORETELL_EMAIL: 'a@b.c', FORETELL_PASSWORD: 'x' },
    });
    try {
      let err = ''; child.stderr.on('data', (d) => { err += d; });
      const lines = [];
      const done = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`no answer; stderr: ${err}`)), 15e3);
        require('readline').createInterface({ input: child.stdout }).on('line', (l) => { lines.push(l); if (lines.length === 3) { clearTimeout(timer); resolve(); } });
      });
      child.stdin.write('not json\n');
      child.stdin.write('{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25"}}\n{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
      child.stdin.write('{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"whats_likely","arguments":{"question":"bitcoin"}}}\n');
      await done;
      const out = lines.map((l) => JSON.parse(l));
      assert.strictEqual(JSON.parse(out.find((o) => o.id === 2).result.content[0].text).markets[0].chance_of_yes_pct, 62);
      assert.match(err, /no longer used/);
    } finally { child.kill(); server.close(); }
  });

  await test('across every test above, nothing but reads was sent', () => {
    assert.ok(seen.length > 10, `only ${seen.length} requests seen`);
    assert.deepStrictEqual(seen.filter((r) => r.method !== 'GET' || r.url.includes('/auth/')), []);
  });

  if (attempted < 18) { process.exitCode = 1; console.log(`only ${attempted} tests ran`); }
  console.log(`\n${passed} of ${attempted} passed`);
})();
