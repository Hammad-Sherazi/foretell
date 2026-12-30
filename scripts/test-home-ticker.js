// scripts/test-home-ticker.js
//
//   node scripts/test-home-ticker.js
//
// api/home-ticker.js serves both homepage tickers from one function.
//
// Neither browser version failed loudly. GDELT's 429 arrived dressed as a
// CORS error, and the crypto half's `.catch(() => setPrices({}))` turned
// every error into an empty row indistinguishable from one still loading.
// So most of what is pinned here is about failure: partial data survives,
// a missing number stays null rather than becoming zero, the reason
// reaches the response body, and -- the one that matters most -- a bad
// run is not cached for the full window. Caching a rate-limited run would
// pin an empty ticker in front of every visitor, which is the original
// bug centralised and made longer-lived.

const assert = require('assert');
const handler = require('../api/home-ticker');
const { TIMING } = require('../agents/lib/gdelt');
const { _forget } = require('../agents/lib/source-rest');

const REAL_DEADLINE = handler.CONFIG.deadlineMs;   // captured before the tests shrink it
handler.CONFIG.deadlineMs = 50;
const REAL_TIMING = { ...TIMING };
Object.assign(TIMING, { minIntervalMs: 0, baseDelayMs: 1, maxDelayMs: 2 });

let passed = 0;
const { _resetCache: resetCoinGeckoCache } = require('../agents/lib/coingecko');

async function test(name, fn) {
  _forget();   // each case starts with every source awake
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
const realWarn = console.warn;

function fakeRes() {
  const res = { headers: {}, statusCode: null, body: null };
  res.setHeader = (k, v) => { res.headers[k.toLowerCase()] = v; };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  return res;
}

// Derived from the handler's own list rather than hardcoded, so adding a
// coin cannot fail this suite for no reason. The first version pinned
// three coins by name and broke the moment the list grew from three to
// eight -- a test asserting a product decision it was never written to
// guard.
const COINS_OK = Object.fromEntries(
  handler.COINS.map((c, i) => [c.id, { usd: 1000 + i, usd_24h_change: i - 1 }]),
);
const NEWS_OK = { 'artificial intelligence': 42, 'Federal Reserve': 17 };

// One stub for both upstreams, routed by host.
function stub({ coins = COINS_OK, news = NEWS_OK } = {}) {
  const calls = { coingecko: 0, gdelt: 0 };
  global.fetch = async (url) => {
    if (url.startsWith('https://api.coingecko.com/')) {
      calls.coingecko++;
      if (coins instanceof Error) throw coins;
      return { status: 200, ok: true, json: async () => coins, text: async () => JSON.stringify(coins) };
    }
    if (url.startsWith('https://api.gdeltproject.org/')) {
      calls.gdelt++;
      const query = decodeURIComponent(new URL(url).searchParams.get('query'));
      const hit = news[query];
      if (hit instanceof Error) throw hit;
      const articles = Array.from({ length: hit ?? 0 }, (_, i) => ({ title: `a${i}`, url: `https://x/${i}` }));
      return { status: 200, ok: true, text: async () => JSON.stringify({ articles }) };
    }
    throw new Error(`unexpected host: ${url}`);
  };
  return calls;
}

(async () => {
  console.warn = () => {};

  console.log('\nboth halves in one response');

  await test('coins and topics come back together', async () => {
    stub();
    const res = fakeRes();
    await handler({}, res);
    assert.strictEqual(res.statusCode, 200);
    // Every declared coin comes back priced, whatever the list is.
    assert.deepStrictEqual(
      res.body.coins.map((c) => [c.label, c.usd]),
      handler.COINS.map((c, i) => [c.label, 1000 + i]),
    );
    assert.deepStrictEqual(res.body.topics, [
      { topic: 'artificial intelligence', count: 42 },
      { topic: 'Federal Reserve', count: 17 },
    ]);
    assert.deepStrictEqual(res.body.errors, []);
  });

  await test('one batched CoinGecko call, one GDELT call per topic', async () => {
    const calls = stub();
    await handler({}, fakeRes());
    assert.strictEqual(calls.coingecko, 1, 'coins should be fetched in one request');
    assert.strictEqual(calls.gdelt, handler.TOPICS.length);
  });

  await test('a clean run earns the long cache window', async () => {
    stub();
    const res = fakeRes();
    await handler({}, res);
    assert.match(res.headers['cache-control'], /s-maxage=300/);
    assert.match(res.headers['cache-control'], /stale-while-revalidate/);
  });

  console.log('\none half failing must not take the other with it');

  await test('CoinGecko down still returns the news counts', async () => {
    // The point of running them concurrently: they are independent.
    stub({ coins: new TypeError('fetch failed') });
    const res = fakeRes();
    await handler({}, res);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body.topics[0].count, 42);
    assert.ok(res.body.coins.every((c) => c.usd === null));
    assert.ok(res.body.errors.some((e) => /^crypto: /.test(e)));
  });

  await test('GDELT down still returns the prices', async () => {
    stub({ news: { 'artificial intelligence': new Error('GDELT 429'), 'Federal Reserve': new Error('GDELT 429') } });
    const res = fakeRes();
    await handler({}, res);
    assert.strictEqual(res.body.coins[0].usd, COINS_OK[handler.COINS[0].id].usd);
    assert.ok(res.body.topics.every((t) => t.count === null));
    assert.strictEqual(res.body.errors.length, 2);
  });

  await test('a coin CoinGecko omits stays null, never zero', async () => {
    // A ticker reading "SOL $0" would be a lie.
    stub({ coins: { bitcoin: COINS_OK.bitcoin, ethereum: COINS_OK.ethereum } });
    const res = fakeRes();
    await handler({}, res);
    assert.strictEqual(res.body.coins.find((c) => c.label === 'SOL').usd, null);
  });

  await test('a missing 24h change does not discard the price', async () => {
    stub({ coins: { ...COINS_OK, solana: { usd: 145 } } });
    const res = fakeRes();
    await handler({}, res);
    const sol = res.body.coins.find((c) => c.label === 'SOL');
    assert.strictEqual(sol.usd, 145);
    assert.strictEqual(sol.change24hPct, null);
  });

  console.log('\nfailure is named, and not cached long');

  await test('every error reaches the response body', async () => {
    stub({ news: { ...NEWS_OK, 'Federal Reserve': new Error('GDELT 429: slow down') } });
    const res = fakeRes();
    await handler({}, res);
    assert.strictEqual(res.body.errors.length, 1);
    assert.match(res.body.errors[0], /^Federal Reserve: .*429/);
  });

  await test('a bad run is NOT cached for the full window', async () => {
    stub({ news: { ...NEWS_OK, 'Federal Reserve': new Error('GDELT 429') } });
    const res = fakeRes();
    await handler({}, res);
    assert.match(res.headers['cache-control'], /s-maxage=60/);
    assert.doesNotMatch(res.headers['cache-control'], /s-maxage=300/);
  });

  await test('everything failing still returns 200 with a usable shape', async () => {
    // A ticker is decoration. It must never be the reason a page 500s.
    stub({
      coins: new Error('CoinGecko 503'),
      news: { 'artificial intelligence': new Error('GDELT 503'), 'Federal Reserve': new Error('GDELT 503') },
    });
    const res = fakeRes();
    await handler({}, res);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body.coins.length, handler.COINS.length);
    assert.strictEqual(res.body.topics.length, handler.TOPICS.length);
  });

  console.log('\nthe deadline and the budget');

  await test('a slow GDELT stops starting topics rather than being killed', async () => {
    let first = true;
    global.fetch = async (url) => {
      if (url.startsWith('https://api.coingecko.com/')) {
        return { status: 200, ok: true, json: async () => COINS_OK, text: async () => '{}' };
      }
      if (first) { first = false; await new Promise((r) => setTimeout(r, 80)); }
      return { status: 200, ok: true, text: async () => JSON.stringify({ articles: [{ title: 't', url: 'https://x/1' }] }) };
    };
    const res = fakeRes();
    await handler({}, res);
    assert.strictEqual(res.body.topics[0].count, 1, 'the first topic should have completed');
    assert.ok(res.body.errors.some((e) => /ran out of time/.test(e)));
    assert.strictEqual(res.body.topics.length, handler.TOPICS.length, 'the ticker keeps its shape');
  });

  await test('a GDELT request that never answers cannot hold the prices', async () => {
    // Production, 27 December 2026: no reply at all in 25s, because the
    // deadline only stopped the NEXT topic from starting. The first count
    // is kept: a cut-off must not discard what already arrived.
    const realTopicMs = handler.CONFIG.topicMs;
    handler.CONFIG.topicMs = 40;
    stub();
    const answered = global.fetch;
    let asked = 0;
    global.fetch = (url, opts) => {
      if (url.startsWith('https://api.gdeltproject.org/') && ++asked > 1) return new Promise(() => {});
      return answered(url, opts);
    };
    const res = fakeRes();
    let guard;
    try {
      const hung = new Promise((_, reject) => { guard = setTimeout(() => reject(new Error('the reply hung')), 2000); });
      await Promise.race([handler({}, res), hung]);
    } finally { clearTimeout(guard); handler.CONFIG.topicMs = realTopicMs; }
    assert.strictEqual(res.body.coins[0].usd, COINS_OK[handler.COINS[0].id].usd);
    assert.deepStrictEqual(res.body.topics.map((t) => t.count), [42, null]);
    assert.ok(res.body.errors.some((e) => /did not answer within/.test(e)));
  });

  await test('every topic fits inside the real deadline', async () => {
    // The constraint that decides how many topics there are. Adding a
    // third fails here and says why, rather than quietly pinning the
    // short cache window on in production.
    const needed = (handler.TOPICS.length - 1) * 5000;
    assert.ok(needed < REAL_DEADLINE,
      `${handler.TOPICS.length} topics need ${needed}ms but the deadline is ${REAL_DEADLINE}ms`);
  });

  global.fetch = realFetch;
  console.warn = realWarn;
  Object.assign(TIMING, REAL_TIMING);
  console.log(`\n${passed} passed${process.exitCode ? ', SOME FAILED' : ', all green'}\n`);
})();
