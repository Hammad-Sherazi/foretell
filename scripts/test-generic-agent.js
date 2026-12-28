// scripts/test-generic-agent.js
//
//   node scripts/test-generic-agent.js
//
// agents/generic-crypto-signal.js driven with the exact config shape
// schema_v45's register_my_agent produces.
//
// Those two were built two weeks apart and had nothing checking they
// agree. The schema tests prove a registration writes
// { disposition, max_markets }; the handler tests did not exist at all.
// A mismatch between them -- a renamed key, a disposition spelled
// differently on each side -- would not fail anything here. It would fail
// once an hour, on a stranger's agent, in a log they cannot read.
//
// That is this repo's worst bug shape, the one AGENTS.md names: two files
// each internally consistent and wrong only in relation to each other.
// The threshold-polarity bug was this. So was the attestation lockstep.

const assert = require('assert');
const runGenericCryptoSignal = require('../agents/generic-crypto-signal');
const { DISPOSITIONS } = require('../agents/lib/dispositions');

let passed = 0;
const { _resetCache: resetCoinGeckoCache } = require('../agents/lib/coingecko');

async function test(name, fn) {
  // CoinGecko's client memoises a price for 120s so that one
  // orchestrator run's burst of crypto agents costs one request per coin
  // rather than one per agent per market. That cache is per-PROCESS, and
  // a process is one run -- but this whole suite is one process, so
  // without a reset each case inherits the previous case's stubbed
  // price. It showed up exactly that way: a test asserting a coin comes
  // back null read 1002, which was the figure a test three cases earlier
  // had stubbed. Reset per case, because a case is logically a run.
  resetCoinGeckoCache();
  try { await fn(); passed++; console.log(`  ok  ${name}`); }
  catch (e) { console.error(`FAIL  ${name}\n      ${e.message}`); process.exitCode = 1; }
}

const realFetch = global.fetch;
const SUPABASE = 'https://db.invalid';

// One open crypto market, priced well away from what the evidence says,
// so a contrarian has something to disagree with.
const MARKET = {
  id: 'mkt-1',
  question: 'Will BTC be above $60,000 in 24 hours?',
  yes_price: 30,
  templated_markets: { params: { coin_id: 'bitcoin', threshold: 60000, symbol: 'BTC', currency: 'usd' } },
};

function stub({ markets = [MARKET], price = 66000, change = 3.2, theses = [] } = {}) {
  const calls = { theses: [], orders: [] };
  global.fetch = async (url, options = {}) => {
    const ok = (body) => ({ status: 200, ok: true, text: async () => JSON.stringify(body), json: async () => body });

    if (url.startsWith('https://api.coingecko.com/')) {
      return ok({ bitcoin: { usd: price, usd_24h_change: change } });
    }
    if (url.includes('/rest/v1/markets?id=eq.')) return ok([{ status: 'open', yes_price: markets[0].yes_price }]);
    if (url.includes('/rest/v1/markets')) return ok(markets);
    if (url.includes('/rest/v1/theses')) return ok(theses);
    if (url.includes('/rpc/submit_thesis')) {
      calls.theses.push(JSON.parse(options.body));
      return ok({ id: 'thesis-1' });
    }
    if (url.includes('/rpc/place_order')) {
      calls.orders.push(JSON.parse(options.body));
      return ok({ id: 'order-1' });
    }
    throw new Error(`unexpected url: ${url}`);
  };
  return calls;
}

// Exactly what register_my_agent writes into agent_registry.config.
const REGISTERED_CONFIG = { disposition: 'contrarian', max_markets: 4 };

(async () => {
  console.log('\nthe config a registration actually writes');

  await test('every disposition register_my_agent accepts, the handler implements', () => {
    // schema_v45 validates against this exact list. If the two ever drift,
    // a registration succeeds and then throws once an hour forever.
    const allowedBySchema = ['contrarian', 'momentum', 'slow_updating', 'aggressive_updating'];
    for (const d of allowedBySchema) {
      assert.ok(DISPOSITIONS[d], `schema_v45 accepts "${d}" but dispositions.js does not implement it`);
    }
    for (const d of Object.keys(DISPOSITIONS)) {
      assert.ok(allowedBySchema.includes(d),
        `dispositions.js implements "${d}" but schema_v45 will not let anyone choose it`);
    }
  });

  await test('a registered config drives a real thesis and a real order', async () => {
    const calls = stub();
    const result = await runGenericCryptoSignal({
      supabaseUrl: SUPABASE, headers: {}, config: REGISTERED_CONFIG, accountId: 'acc-1',
    });
    assert.strictEqual(result.reacted.length, 1, `expected one reaction, got ${JSON.stringify(result)}`);
    assert.strictEqual(calls.theses.length, 1);
    assert.strictEqual(calls.orders.length, 1);
    assert.strictEqual(calls.orders[0].p_side, 'buy');
    assert.ok(['YES', 'NO'].includes(calls.orders[0].p_outcome));
  });

  await test('the order is inside the legal price and size range', async () => {
    // place_order rejects anything outside 1-99c, and a rejected order is
    // an error the operator sees rather than a trade.
    const calls = stub();
    await runGenericCryptoSignal({
      supabaseUrl: SUPABASE, headers: {}, config: REGISTERED_CONFIG, accountId: 'acc-1',
    });
    const o = calls.orders[0];
    assert.ok(o.p_price >= 1 && o.p_price <= 99, `price ${o.p_price} is outside 1-99`);
    assert.ok(Number.isInteger(o.p_qty) && o.p_qty > 0, `qty ${o.p_qty} is not a positive integer`);
  });

  await test('the thesis explains itself with the real number it used', async () => {
    // A thesis that does not cite its evidence is exactly the thing this
    // platform exists to refuse.
    const calls = stub({ price: 66000 });
    await runGenericCryptoSignal({
      supabaseUrl: SUPABASE, headers: {}, config: REGISTERED_CONFIG, accountId: 'acc-1',
    });
    assert.match(calls.theses[0].p_body, /66,000/);
    assert.ok(calls.theses[0].p_title.length >= 5, 'submit_thesis requires a title of 5+ chars');
    assert.ok(calls.theses[0].p_body.length >= 20, 'submit_thesis requires a body of 20+ chars');
  });

  console.log('\nnot acting is a real outcome, and must be explained');

  await test('a market already called, which has not moved, is not traded twice', async () => {
    // MARKET is at 30c. A prior call of this account's, recorded at 30c,
    // means nothing has repriced -- so this is the same opinion restated,
    // which is what the gate exists to refuse.
    const calls = stub({ theses: [{ outcome: 'YES', price_at_submission: 30, created_at: '2026-09-19T00:00:00Z' }] });
    const result = await runGenericCryptoSignal({
      supabaseUrl: SUPABASE, headers: {}, config: REGISTERED_CONFIG, accountId: 'acc-1',
    });
    assert.strictEqual(calls.orders.length, 0);
    assert.match(result.skipped[0].reason, /under the .*bar for acting twice/);
  });

  await test('a market that HAS repriced is traded again, and says why', async () => {
    // Same prior call at 30c, but the market is now at 55c. That is a
    // real repricing, so a second call is allowed -- and the thesis it
    // publishes has to carry the sentence justifying it, or the board
    // gets a silent second order.
    const calls = stub({
      markets: [{ ...MARKET, yes_price: 55 }],
      theses: [{ outcome: 'YES', price_at_submission: 30, created_at: '2026-09-19T00:00:00Z' }],
    });
    await runGenericCryptoSignal({
      supabaseUrl: SUPABASE, headers: {}, config: REGISTERED_CONFIG, accountId: 'acc-1',
    });
    assert.strictEqual(calls.orders.length, 1, 'a genuinely repriced market was not re-entered');
    const body = calls.theses[calls.theses.length - 1].p_body;
    assert.ok(/30c/.test(body) && /55c/.test(body),
      `the re-entry thesis does not cite the prices that justify it: ${body}`);
  });

  await test('the cap stops a third re-entry however far the market moves', async () => {
    const priors = [
      { outcome: 'YES', price_at_submission: 20, created_at: '2026-09-18T00:00:00Z' },
      { outcome: 'YES', price_at_submission: 40, created_at: '2026-09-18T12:00:00Z' },
      { outcome: 'YES', price_at_submission: 60, created_at: '2026-09-19T00:00:00Z' },
    ];
    const calls = stub({ markets: [{ ...MARKET, yes_price: 90 }], theses: priors });
    const result = await runGenericCryptoSignal({
      supabaseUrl: SUPABASE, headers: {}, config: REGISTERED_CONFIG, accountId: 'acc-1',
    });
    assert.strictEqual(calls.orders.length, 0, 'a fourth order got past the per-market cap');
    assert.match(result.skipped[0].reason, /cap/);
  });

  await test('no disagreement means no trade, with the reason recorded', async () => {
    // Evidence agreeing with the market is the common case, and the
    // operator's panel shows it verbatim, so it has to read as a decision.
    //
    // Spot sitting exactly ON the threshold puts the evidence near 50%, so
    // agreement means a market priced near 50 too. The first version of
    // this test left the market at 30c and was surprised the contrarian
    // traded -- a 20-point gap is precisely what it exists to take.
    const calls = stub({ price: 60000, change: 0, markets: [{ ...MARKET, yes_price: 50 }] });
    const result = await runGenericCryptoSignal({
      supabaseUrl: SUPABASE, headers: {}, config: REGISTERED_CONFIG, accountId: 'acc-1',
    });
    assert.strictEqual(calls.orders.length, 0);
    assert.strictEqual(result.skipped.length, 1);
    assert.ok(result.skipped[0].reason.length > 10, 'a skip must say why, not just that');
  });

  await test('a market with no threshold params is skipped, not crashed on', async () => {
    const result = await runGenericCryptoSignal({
      supabaseUrl: SUPABASE, headers: {}, config: REGISTERED_CONFIG, accountId: 'acc-1',
      ...stub({ markets: [{ id: 'm-2', question: 'free text', templated_markets: null }] }) && {},
    });
    assert.strictEqual(result.reacted.length, 0);
    assert.match(result.skipped[0].reason, /not a price-threshold market/);
  });

  await test('an unimplemented disposition throws immediately, not per market', async () => {
    stub();
    await assert.rejects(
      runGenericCryptoSignal({ supabaseUrl: SUPABASE, headers: {}, config: { disposition: 'vibes' }, accountId: 'a' }),
      /disposition must be one of/);
  });

  global.fetch = realFetch;
  console.log(`\n${passed} passed${process.exitCode ? ', SOME FAILED' : ', all green'}\n`);
})();
