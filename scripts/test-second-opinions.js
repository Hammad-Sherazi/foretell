// scripts/test-second-opinions.js
//
// Two agents that read what nobody else in their category reads. Neither
// service can be reached from the build sandbox, so what is checked here is
// our half: how a documented response becomes a probability, and which side
// that puts us on. fetch is stubbed by URL to run the real handlers end to
// end; it makes no claim about what either service returns.

const assert = require('assert');
const nws = require('../agents/lib/nws');
const deribit = require('../agents/lib/deribit');

let passed = 0; let attempted = 0;
const tests = [];
const test = (name, fn) => tests.push([name, fn]);
const realFetch = global.fetch;

const day = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
const hour = (h) => `${day}T${String(h).padStart(2, '0')}:00:00+00:00`;
const grid = (values, uom = 'wmoUnit:degC') => ({ uom, values });
const fullDay = (peak) => [
  { validTime: `${hour(0)}/PT18H`, value: 4 },
  { validTime: `${hour(18)}/PT3H`, value: peak },
  { validTime: `${hour(21)}/PT3H`, value: 6 },
];

test('the high is taken over the UTC day the market settles on', () => {
  const next = new Date(Date.parse(`${day}T00:00:00Z`) + 86400000).toISOString().slice(0, 10);
  const out = nws.maxForUtcDay(grid([...fullDay(11), { validTime: `${next}T00:00:00+00:00/PT6H`, value: 30 }]), day);
  assert.deepStrictEqual(out, { max: 11, hours: 24 });
});
test('a half-forecast day is refused, not read as a cold one', () => {
  assert.strictEqual(nws.maxForUtcDay(grid([{ validTime: `${hour(0)}/PT12H`, value: 4 }]), day).max, null);
});
test('a missing temperature is not zero degrees', () => {
  const v = fullDay(-5).map((x) => ({ ...x, value: x.value === -5 ? -5 : -9 }));
  v.push({ validTime: `${hour(12)}/PT1H`, value: null });
  assert.strictEqual(nws.maxForUtcDay(grid(v), day).max, -5);
});
test('Fahrenheit is converted, and an unknown unit is an error', () => {
  const f = fullDay(50).map((x) => ({ ...x, value: x.value === 50 ? 50 : 40 }));
  assert.strictEqual(nws.maxForUtcDay(grid(f, 'wmoUnit:degF'), day).max, 10);
  assert.throws(() => nws.maxForUtcDay(grid(f, 'K'), day), /expected degC or degF/);
  assert.throws(() => nws.maxForUtcDay(undefined, day), /no temperature series/);
});
test('durations with days and hours are both understood', () => {
  assert.strictEqual(nws.hoursOf(`${hour(0)}/P1DT2H`).length, 26);
  assert.strictEqual(nws.hoursOf('nonsense').length, 0);
});
test('the newest volatility candle is used, whatever order they arrive in', () => {
  assert.strictEqual(deribit.latestDvol({ data: [[2, 0, 0, 0, 55], [3, 0, 0, 0, 60], [1, 0, 0, 0, 50]] }), 60);
  assert.throws(() => deribit.latestDvol({ data: [] }), /no volatility candles/);
  assert.throws(() => deribit.latestDvol({ data: [[1, 0, 0, 0, 0.6]] }), /cannot be a yearly percent/);
});
test('yearly volatility becomes daily by the square root of 365', () => {
  assert.ok(Math.abs(deribit.dailyFromAnnual(Math.sqrt(365)) - 0.01) < 1e-12);
});

// ---- the real handlers, against a stubbed network -------------------------
function world({ market, routes }) {
  const calls = [];
  global.fetch = async (url, opts = {}) => {
    const u = String(url);
    const body = opts.body ? JSON.parse(opts.body) : null;
    const reply = (j, status = 200) => ({ ok: status < 400, status, text: async () => JSON.stringify(j), json: async () => j, headers: { get: () => null } });
    for (const [frag, j] of Object.entries(routes)) if (u.includes(frag)) { calls.push(u); return reply(typeof j === 'function' ? j(u) : j); }
    if (u.includes('/rpc/')) { calls.push([u.split('/rpc/')[1], body]); return reply(u.includes('submit_thesis') ? { id: 't' } : null); }
    if (u.includes('markets?id=eq.')) return reply([{ status: 'open', yes_price: market.yes_price }]);
    if (/markets\?status=eq\.open&category=eq\./.test(u)) return reply([market]);
    return reply([]);
  };
  return calls;
}
const ctx = { supabaseUrl: 'http://db', headers: {}, config: { edge_cents: 0 }, accountId: 'me', slug: 's' };
const order = (calls) => calls.find((c) => c[0] === 'place_order')?.[1];

const denver = (extra) => ({
  id: 'w', question: 'q', yes_price: 50,
  templated_markets: { params: { city: 'Denver', latitude: 39.74, longitude: -104.98, target_date: day, threshold: 10, direction: 'above', ...extra } },
});
const nwsRoutes = (peak) => ({
  '/points/': { properties: { forecastGridData: 'https://api.weather.gov/gridpoints/BOU/1,2' } },
  '/gridpoints/': { properties: { temperature: grid(fullDay(peak)) } },
});
const weather = require('../agents/weather-nws-signal');
const crypto = require('../agents/crypto-options-signal');

test('a forecast well over the line buys YES, and NO on a below question', async () => {
  let calls = world({ market: denver(), routes: nwsRoutes(14) });
  const out = await weather(ctx);
  assert.deepStrictEqual(out.errors, []);
  assert.strictEqual(order(calls).p_outcome, 'YES');
  assert.ok(order(calls).p_price > 90, `14C against 10C should be near certain, bid ${order(calls).p_price}`);
  calls = world({ market: denver({ direction: 'below' }), routes: nwsRoutes(14) });
  await weather(ctx);
  assert.strictEqual(order(calls).p_outcome, 'NO', 'the direction of the question was ignored');
});
test('a city outside the US costs no request and gets no opinion', async () => {
  const calls = world({ market: denver({ city: 'London', latitude: 51.51, longitude: -0.13 }), routes: nwsRoutes(14) });
  const out = await weather(ctx);
  assert.match(out.skipped[0].reason, /outside the US/);
  assert.ok(!calls.some((c) => String(c).includes('weather.gov')));
});

const btc = (extra) => ({
  id: 'c', question: 'q', yes_price: 30,
  templated_markets: { params: { coin_id: 'bitcoin', currency: 'usd', threshold: 103000, direction: 'above', ...extra },
    resolves_at: new Date(Date.now() + 24 * 3600000).toISOString() },
});
const volRoutes = (annual) => ({
  get_volatility_index_data: { result: { data: [[1, 0, 0, 0, annual]] } },
  get_index_price: { result: { index_price: 100000 } },
});
test('the price of volatility decides the side, with spot unchanged', async () => {
  // Same spot, same line, same market price. Only what options cost differs.
  let calls = world({ market: btc(), routes: volRoutes(30) });
  assert.deepStrictEqual((await crypto(ctx)).errors, []);
  assert.strictEqual(order(calls).p_outcome, 'NO', 'calm options: a 3% rise is unlikely');
  calls = world({ market: btc(), routes: volRoutes(200) });
  await crypto(ctx);
  assert.strictEqual(order(calls).p_outcome, 'YES', 'expensive options: a 3% rise is worth more than 30%');
});
test('a coin with no options market is skipped, not guessed', async () => {
  const calls = world({ market: btc({ coin_id: 'dogecoin' }), routes: volRoutes(60) });
  const out = await crypto(ctx);
  assert.match(out.skipped[0].reason, /no options market/);
  assert.ok(!order(calls));
});
test('a provider error is reported and nothing is traded', async () => {
  const calls = world({ market: btc(), routes: { get_volatility_index_data: { error: { message: 'bad params' } } } });
  const out = await crypto(ctx);
  assert.match(out.errors[0], /bad params/);
  assert.ok(!order(calls));
});
test('every figure in the prose the model sees is one it may repeat', async () => {
  const llm = require('../agents/lib/llm');
  const seen = [];
  const real = llm.explainThesis;
  llm.explainThesis = async (o) => { seen.push(o); return null; };
  process.env.OLLAMA_URL = process.env.OLLAMA_URL || 'http://none';
  try {
    world({ market: btc(), routes: volRoutes(30) }); await crypto(ctx);
    world({ market: denver(), routes: nwsRoutes(14) }); await weather(ctx);
  } finally { llm.explainThesis = real; }
  assert.strictEqual(seen.length, 2, `the model was asked ${seen.length} times`);
  for (const o of seen) {
    const text = o.situation || o.prompt || '';
    assert.ok(llm.numbersIn(text).length, 'no figures found to check');
    assert.ok(llm.numbersAreGrounded(text, o.facts), `shown a figure it may not use: ${text}`);
  }
});

(async () => {
  for (const [name, fn] of tests) {
    attempted++;
    try { await fn(); passed++; console.log(`  ok  ${name}`); }
    catch (e) { console.log(`FAIL  ${name}\n      ${e.message}`); process.exitCode = 1; }
  }
  global.fetch = realFetch;
  if (attempted < 13) { console.log(`FAIL  only ${attempted} of 13 tests ran`); process.exitCode = 1; }
  console.log(`\n${passed} of ${attempted} passed`);
})();
