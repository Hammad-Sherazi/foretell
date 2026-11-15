// scripts/test-coingecko.js
//
// Opens on the production case. Run #859, from its own log:
// momentum-crypto-agent lost ALL FIVE of its markets to HTTP 429 and
// crypto-signal-agent lost one, because four of the six CoinGecko call
// sites sit inside a per-market loop and every crypto agent in that run
// executed within thirteen seconds of the others.
//
// These stub `fetch`, which this repo is otherwise wary of --
// schema_v53's suite stubbed it, got `ok` back for an insert RLS would
// always have refused, and passed while validating a call that could
// never succeed. The difference is what is being claimed. That test
// asserted what a REMOTE system would accept. These assert how OUR OWN
// loop behaves -- how many times it calls, what it does with a 429, and
// whether a failure is remembered. A stub is the only way to produce a
// 429 on demand, and the loop is local code either way.

const assert = require('assert');
const path = require('path');
const {
  currentPrice, priceWithChange, pricesWithChange, _resetCache,
} = require('../agents/lib/coingecko');

let passed = 0;
const realFetch = global.fetch;
const realWarn = console.warn;

let attempted = 0;

async function test(name, fn) {
  attempted++;
  _resetCache();
  try { await fn(); passed++; console.log(`  ok  ${name}`); }
  catch (e) { console.error(`FAIL  ${name}\n      ${e.message}`); process.exitCode = 1; }
}

// Minimal Response-like object. `cachedJson` reads .ok, .status, .json()
// and .text(), so the stub has to offer exactly those.
const priceBody = (id, price, change) => ({
  ok: true, status: 200,
  json: async () => ({ [id]: { usd: price, usd_24h_change: change } }),
  text: async () => JSON.stringify({ [id]: { usd: price } }),
});
const errBody = (status, body = 'rate limited') => ({
  ok: false, status,
  json: async () => ({}),
  text: async () => body,
});

(async () => {
  console.warn = () => {};   // fetchWithRetry logs each backoff

  // ===================================================================
  // 1. The production case.
  // ===================================================================

  await test('five markets on one coin cost ONE request, not five', async () => {
    let calls = 0;
    global.fetch = async () => { calls++; return priceBody('bitcoin', 76741, 3.1); };

    // Exactly the shape of agents/generic-crypto-signal.js's loop:
    // one read per open market, all on the same coin.
    for (let i = 0; i < 5; i++) await priceWithChange('bitcoin');

    assert.strictEqual(calls, 1,
      `five per-market reads made ${calls} requests -- this is what cost momentum-crypto-agent `
      + 'all five of its markets to 429 in run #859');
  });

  await test('and two different agents in one run share that request', async () => {
    let calls = 0;
    global.fetch = async () => { calls++; return priceBody('bitcoin', 76741, 3.1); };

    // crypto-signal reads the price; generic-crypto-signal reads price
    // plus change. DIFFERENT URLs, so two requests is correct -- the
    // point is that each is fetched once however many agents ask.
    await currentPrice('bitcoin');
    await currentPrice('bitcoin');
    await priceWithChange('bitcoin');
    await priceWithChange('bitcoin');

    assert.strictEqual(calls, 2,
      `expected one request per distinct endpoint, got ${calls}`);
  });

  await test('a price read and a price+change read never answer for each other', async () => {
    // They return different data, so a cache that collapsed them would
    // hand momentum a 24h change the endpoint never sent -- and
    // `change24hPct` is what momentum derives its SIDE from.
    global.fetch = async (url) => (String(url).includes('include_24hr_change')
      ? priceBody('bitcoin', 76741, 3.1)
      : priceBody('bitcoin', 76741, undefined));

    // ORDER IS LOAD-BEARING, and the first draft of this test got it
    // wrong in a way that made it prove nothing: it read price+change
    // first, then called _resetCache() before the plain read, so the
    // two never shared a cache and a collapsed key could not show up.
    // Found by falsifying -- keying the cache on the coin id alone was
    // caught by a DIFFERENT test two cases earlier while this one
    // passed. The vacuous pass this repo keeps naming, in the check
    // written to prevent it.
    //
    // The plain read goes first so it populates the entry a collapsed
    // key would then wrongly serve, and the assertion is on the CHANGE
    // figure rather than the price, because that is the field that
    // actually differs -- and it is the field momentum derives its SIDE
    // from, so serving the wrong one picks the wrong side of a market.
    const plain = await currentPrice('bitcoin');
    assert.strictEqual(plain, 76741, 'the plain price read came back wrong');

    const withChange = await priceWithChange('bitcoin');
    assert.strictEqual(withChange.change24hPct, 3.1,
      'the price+change read was answered by the plain read\'s cache entry, so momentum '
      + 'would pick its side from a change figure the endpoint never sent');
  });

  // ===================================================================
  // 2. A 429 is retried rather than killing a market.
  // ===================================================================

  await test('a 429 is retried, not surfaced as a lost market', async () => {
    let calls = 0;
    global.fetch = async () => {
      calls++;
      return calls === 1 ? errBody(429) : priceBody('bitcoin', 76741, 3.1);
    };

    // Before this, currentPrice and priceWithChange used a bare fetch
    // with no retry at all, so ONE 429 killed each market outright --
    // which is precisely why momentum lost five rather than one.
    const price = await currentPrice('bitcoin');
    assert.strictEqual(price, 76741, 'a transient 429 was not retried');
    assert.strictEqual(calls, 2, `expected 2 attempts, got ${calls}`);
  });

  await test('a persistent 429 still names the status', async () => {
    global.fetch = async () => errBody(429, 'You have exceeded the Rate Limit');
    let err = null;
    try { await currentPrice('bitcoin'); } catch (e) { err = e; }
    assert.ok(err, 'a persistent 429 resolved anyway');
    assert.ok(/429/.test(err.message),
      `the error does not name the status: ${err.message}`);
  });

  await test('a failed read is NOT cached, so one 429 is not a two-minute outage', async () => {
    let calls = 0;
    global.fetch = async () => {
      calls++;
      // Three attempts exhaust the retry; the fourth call is a fresh
      // read and must actually reach the stub rather than replaying
      // the rejection.
      return calls <= 3 ? errBody(429) : priceBody('bitcoin', 76741, 3.1);
    };

    await assert.rejects(() => currentPrice('bitcoin'));
    const price = await currentPrice('bitcoin');
    assert.strictEqual(price, 76741,
      'a rejection was cached -- one 429 would blank every agent behind it for the whole TTL, '
      + 'which is the original bug centralised and made longer-lived');
  });

  // ===================================================================
  // 3. Shape, so the fix cannot be undone quietly.
  // ===================================================================

  await test('nothing in the client reaches fetch without the shared gate', async () => {
    const fs = require('fs');
    const src = fs.readFileSync(path.join(__dirname, '..', 'agents', 'lib', 'coingecko.js'), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, ' ')
      .split('\n').map((l) => l.replace(/\/\/.*$/, '')).join('\n');

    const bare = [...src.matchAll(/await fetch\(/g)].length;
    assert.strictEqual(bare, 0,
      `${bare} bare fetch(es) left -- each one skips the cache, the throttle AND the retry`);

    // The gate itself must still throttle and retry. Asserting the
    // behaviour above and the wiring here, because a cache that stopped
    // spacing its misses would pass every test above and still earn a
    // 429 on a cold run that reads eight distinct coins.
    assert.ok(/await throttle\(\)/.test(src), 'the shared path no longer throttles');
    assert.ok(/fetchWithRetry\(/.test(src), 'the shared path no longer retries');
  });

  await test('distinct coins are spaced rather than fired together', async () => {
    const at = [];
    global.fetch = async (url) => {
      at.push(Date.now());
      const id = decodeURIComponent(String(url).match(/ids=([^&]+)/)[1]);
      return priceBody(id, 100, 1);
    };

    const started = Date.now();
    await currentPrice('bitcoin');
    await currentPrice('ethereum');
    const gap = at[1] - at[0];

    // The real interval is 1200ms. Asserted as "spaced at all" rather
    // than pinned to the constant, so tuning the number for a measured
    // 429 boundary does not require editing a test that is really about
    // whether a gate exists.
    assert.ok(gap >= 1000,
      `two distinct coins were fetched ${gap}ms apart -- the throttle is not in the path`);
    assert.ok(Date.now() - started < 10000, 'the throttle is far slower than intended');
  });

  await test('concurrent callers share one in-flight request', async () => {
    let calls = 0;
    global.fetch = async () => {
      calls++;
      await new Promise((r) => setTimeout(r, 30));
      return priceBody('bitcoin', 76741, 3.1);
    };

    // The promise is cached rather than the resolved value, so two
    // callers arriving before the first response share it. Agents run
    // sequentially today, so this is not load-bearing yet -- it is the
    // difference between one request and two the day a handler uses
    // Promise.all.
    const [a, b] = await Promise.all([currentPrice('bitcoin'), currentPrice('bitcoin')]);
    assert.strictEqual(a, b);
    assert.strictEqual(calls, 1, `two concurrent callers made ${calls} requests`);
  });

  await test('the batch helper goes through the same gate', async () => {
    let calls = 0;
    global.fetch = async () => {
      calls++;
      return {
        ok: true, status: 200,
        json: async () => ({ bitcoin: { usd: 1, usd_24h_change: 2 }, ethereum: { usd: 3, usd_24h_change: 4 } }),
        text: async () => '{}',
      };
    };
    const first = await pricesWithChange(['bitcoin', 'ethereum']);
    const second = await pricesWithChange(['bitcoin', 'ethereum']);
    assert.deepStrictEqual(first, second);
    assert.strictEqual(calls, 1,
      `the batch read is outside the cache (${calls} requests) -- a per-market read and a batch `
      + 'read could then race each other past the throttle');
  });

  global.fetch = realFetch;
  console.warn = realWarn;

  // Counts tests ATTEMPTED, not passed. node exits cleanly when the
  // event loop empties, so a test awaiting something that never settles
  // ends the process mid-suite with exit 0 and a shorter list. But
  // counting passes instead makes an ordinary failure print "the suite
  // was cut short", which sends a reader looking for a truncation that
  // did not happen -- observed while falsifying this very file.
  const EXPECTED = 10;
  if (attempted < EXPECTED) {
    console.error(`\nFAIL  only ${attempted} of ${EXPECTED} tests ran -- the suite was cut short, `
      + 'which exits 0 and reads as green');
    process.exitCode = 1;
  }
  console.log(`\n${passed} passed${process.exitCode ? ', SOME FAILED' : ', all green'}\n`);
})();
