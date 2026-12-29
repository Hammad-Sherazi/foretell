'use strict';
// Every stated chance is logged before the agent acts, and when it waits.
//
// The order matters twice over. Logged after the order, the "market price" can
// be the agent's own trade; logged after the decision, the scorecard sees only
// the calls an agent chose to act on.

const assert = require('assert');
const fs = require('fs');
const path = require('path');

let calls = [];
let failWith = null;
let hold = null;   // a promise the log call waits on, to stand in for a slow database
global.fetch = async (url, init = {}) => {
  const u = String(url);
  calls.push({ u, body: init.body ? JSON.parse(init.body) : null });
  if (u.includes('markets?id=eq.')) return { ok: true, status: 200, text: async () => '[{"status":"open","yes_price":40}]' };
  if (hold && u.includes('record_forecast')) { await hold; calls.push({ u: 'forecast-landed' }); }
  if (failWith && u.includes('record_')) return { ok: false, status: 404, text: async () => failWith };
  return { ok: true, status: 200, text: async () => (u.includes('/rpc/') ? 'null' : '[]'), json: async () => [] };
};

const { logForecast, logOutsidePrice, flushForecasts } = require('../agents/lib/forecast-log');
const { tradeOpinion } = require('../agents/lib/opinion');
const { stamp } = require('../agents/lib/provenance');
const { readOdds } = require('../agents/cricket-odds-signal');

const ctx = { supabaseUrl: 'http://db.test', headers: {}, accountId: 'a', slug: 't', config: {} };
let pass = 0; let tried = 0;
async function check(name, fn) {
  tried += 1; calls = []; failWith = null; hold = null;
  try { await fn(); pass += 1; console.log(`  ok  ${name}`); }
  catch (e) { console.log(`  FAIL  ${name}\n        ${e.message}`); process.exitCode = 1; }
}
const at = (s) => calls.findIndex((c) => c.u.includes(s));

(async () => {
  await check('no number means nothing is logged', async () => {
    for (const v of [null, undefined, NaN, '60', -1, 101]) assert.strictEqual(await logForecast(ctx, 'm', v), false);
    assert.strictEqual(await logOutsidePrice(ctx, 'm', 50, 0), false);
    assert.strictEqual(calls.length, 0);
  });

  await check('a failed log is printed and never stops the agent', async () => {
    failWith = 'PGRST202'; const warn = console.warn; const said = [];
    console.warn = (m) => said.push(m);
    try { assert.strictEqual(await logForecast(ctx, 'm', 60), false); } finally { console.warn = warn; }
    assert.ok(said[0].includes('PGRST202'));
  });

  const read = (yesPct) => async () => ({ yesPct, title: 'T', evidence: 'Five models agree on this figure.', sources: [stamp('five models')], situation: 'S.', facts: [], comment: 'C.' });

  await check('an agent that agrees with the market and waits is still logged', async () => {
    const out = await tradeOpinion(ctx, { id: 'm', yes_price: 60 }, read(61));
    assert.ok(out.skipped, 'expected it to wait');
    assert.deepStrictEqual(calls[at('record_forecast')].body, { p_market_id: 'm', p_yes_pct: 61 });
    assert.strictEqual(at('place_order'), -1);
  });

  await check('an agent that acts is logged before its order', async () => {
    const out = await tradeOpinion(ctx, { id: 'm', yes_price: 40 }, read(70));
    assert.ok(out.reacted, JSON.stringify(out));
    assert.ok(at('record_forecast') >= 0 && at('record_forecast') < at('place_order'));
  });

  await check('a slow log does not hold up an agent that waits, and flushing collects it', async () => {
    let release; hold = new Promise((r) => { release = r; });
    const out = await tradeOpinion(ctx, { id: 'm', yes_price: 60 }, read(61));
    assert.ok(out.skipped); assert.strictEqual(at('forecast-landed'), -1);
    const flushed = flushForecasts(); release(); await flushed;
    assert.ok(at('forecast-landed') > 0, 'flush returned before the log landed');
  });

  await check('an order waits for a slow log to land first', async () => {
    let release; hold = new Promise((r) => { release = r; });
    const run = tradeOpinion(ctx, { id: 'm', yes_price: 40 }, read(70));
    await new Promise((r) => setTimeout(r, 50));
    assert.strictEqual(at('place_order'), -1, 'ordered before its chance was on record');
    release(); await run;
    assert.ok(at('forecast-landed') >= 0 && at('forecast-landed') < at('place_order'));
  });

  await check('the orchestrator flushes before it finishes', () => {
    const src = fs.readFileSync(path.join(__dirname, '../agents/orchestrator.js'), 'utf8');
    assert.ok(src.indexOf('await flushForecasts()') > 0 && src.indexOf('await flushForecasts()') < src.indexOf('--- done:'));
  });

  await check('every handler that states a chance logs it before deciding', () => {
    const files = { 'lib/model-decider.js': 'if (final.value.unsure)', 'generic-crypto-signal.js': 'const decision = decide(',
      'race-forecaster.js': 'const decision = decide(', 'weather-signal.js': 'Math.abs(gapPts) <', 'sports-odds-signal.js': 'const call = decide(' };
    for (const [f, decides] of Object.entries(files)) {
      const src = fs.readFileSync(path.join(__dirname, '..', 'agents', f), 'utf8');
      const log = src.indexOf('await logForecast('); const d = src.indexOf(decides);
      assert.ok(log > 0 && d > 0 && log < d, `${f} must log its chance before it decides`);
    }
  });

  await check('a washout that voids the market does not pull the outside chance toward half', () => {
    const events = [{ home: 'Sydney Sixers', away: 'Perth Scorchers', books: [{ names: ['Sydney Sixers', 'Perth Scorchers'], prices: [1.25, 5] }] }];
    const p = { home: 'Sydney Sixers', away: 'Perth Scorchers', no_result_share: 0.1 };
    const voids = readOdds(events, { ...p, no_result: 'void' }); const no = readOdds(events, p);
    assert.ok(voids.chancePct > voids.yesPct, 'void rule: the plain chance');
    assert.ok(Math.abs(no.chancePct - voids.chancePct * 0.9) < 1e-9 && no.chancePct === no.yesPct, 'settles NO on a washout');
  });

  console.log(`\n${pass}/${tried} passed`);
})();
