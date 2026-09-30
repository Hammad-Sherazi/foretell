// scripts/test-gdelt-retry.js
//
//   node scripts/test-gdelt-retry.js
//
// GDELT's transport, which on 15 September was the difference between an
// agent that works and one that reports nine errors out of eleven.
//
// That run paced itself correctly -- one request every five seconds,
// exactly as documented -- and still collected six 429s and three bare
// `fetch failed`s, because the limit is per source IP and GitHub Actions
// runners share Azure egress pools with everyone else's workflows. The
// only defence against a neighbour's traffic is to try again later, and
// the old code's "later" was a single retry five seconds on, into the
// same contended window.
//
// So the properties worth pinning down are: a retry is throttled like
// any other request, the backoff actually grows, a permanent error is
// not retried at all, and GDELT's several-hundred-word 429 body does not
// end up stored whole in an agent's last_result.

const assert = require('assert');
const { articleCount, articleList, TIMING, RETRYABLE_STATUS } = require('../agents/lib/gdelt');

let passed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  ok  ${name}`); }
  catch (e) { console.error(`FAIL  ${name}\n      ${e.message}`); process.exitCode = 1; }
}

const realFetch = global.fetch;

// Scaled down so the suite runs in milliseconds rather than minutes.
// Kept non-zero: a zero interval would let a broken throttle pass.
const REAL_TIMING = { ...TIMING };
Object.assign(TIMING, { minIntervalMs: 60, baseDelayMs: 10, maxDelayMs: 40 });

// setTimeout(n) may resolve a millisecond or two before Date.now() has
// advanced n, so an exact >= minIntervalMs assertion fails roughly one
// run in ten at this scale. The slop is here to tolerate the timer, not
// the throttle: skipping the throttle entirely leaves a gap near zero,
// which this still catches. Against the real 5000ms window it is noise.
const TIMER_SLOP_MS = 5;

// Each entry is a status, or an Error to throw. The last entry repeats.
function stubFetch(sequence, body = '{"articles":[]}') {
  const at = [];
  let i = 0;
  global.fetch = async (url) => {
    at.push(Date.now());
    const next = sequence[Math.min(i++, sequence.length - 1)];
    if (next instanceof Error) throw next;
    const text = typeof next === 'object' ? next.body : body;
    const status = typeof next === 'object' ? next.status : next;
    return {
      status,
      ok: status >= 200 && status < 300,
      text: async () => (status >= 200 && status < 300 ? text : (text || 'upstream said no')),
    };
  };
  return at;
}

const GDELT_429_BODY =
  'Please limit requests to one every 5 seconds or contact someone for larger queries. ' +
  'All high-traffic users should switch to our ngrams dataset: https://example.invalid/ngrams. ' +
  'For trend analysis, please see our daily newsletter briefings: https://example.invalid/briefings.';

(async () => {
  console.log('\nretrying what "not now" means, and nothing else');

  await test('a 429 then a 200 succeeds, having tried twice', async () => {
    const at = stubFetch([429, 200]);
    assert.deepStrictEqual(await articleList('Kalshi', 168), []);
    assert.strictEqual(at.length, 2);
  });

  await test('a bare "fetch failed" is retried, not surfaced', async () => {
    // undici reports a dropped connection this way, and three of the
    // scout's eleven entities died on exactly this string.
    const at = stubFetch([new TypeError('fetch failed'), 200]);
    assert.deepStrictEqual(await articleList('Kalshi', 168), []);
    assert.strictEqual(at.length, 2);
  });

  await test('a timeout is retried and named, not left as an abort', async () => {
    const timeout = new Error('The operation was aborted due to timeout');
    timeout.name = 'TimeoutError';
    const at = stubFetch([timeout]);
    await assert.rejects(articleList('Kalshi', 168), /GDELT timed out after \d+ms/);
    assert.strictEqual(at.length, TIMING.attempts);
  });

  await test('every retryable status is actually retried', async () => {
    for (const status of RETRYABLE_STATUS) {
      const at = stubFetch([status, 200]);
      await articleList('x', 24);
      assert.strictEqual(at.length, 2, `status ${status} was not retried`);
    }
  });

  await test('a 404 is not retried -- asking again returns the same answer', async () => {
    const at = stubFetch([404]);
    await assert.rejects(articleList('x', 24), /GDELT 404/);
    assert.strictEqual(at.length, 1);
  });

  await test('a 400 is not retried either', async () => {
    const at = stubFetch([400]);
    await assert.rejects(articleCount('x', 24), /GDELT 400/);
    assert.strictEqual(at.length, 1);
  });

  console.log('\npacing, including the retries');

  await test('a retry waits out the 5s window like any other request', async () => {
    // The whole failure mode: the old code retried immediately after one
    // throttle, so a contended window got a second request into it.
    const at = stubFetch([429, 429, 200]);
    await articleList('x', 24);
    assert.strictEqual(at.length, 3);
    for (let i = 1; i < at.length; i++) {
      const gap = at[i] - at[i - 1];
      assert.ok(gap >= TIMING.minIntervalMs - TIMER_SLOP_MS,
        `attempt ${i + 1} came ${gap}ms after the last, inside the ${TIMING.minIntervalMs}ms window`);
    }
  });

  await test('two separate calls are paced apart', async () => {
    const at = stubFetch([200]);
    await articleList('a', 24);
    await articleCount('b', 24);
    assert.strictEqual(at.length, 2);
    assert.ok(at[1] - at[0] >= TIMING.minIntervalMs - TIMER_SLOP_MS, 'second call jumped the window');
  });

  await test('the backoff grows rather than repeating one delay', async () => {
    Object.assign(TIMING, { minIntervalMs: 1, baseDelayMs: 60, maxDelayMs: 1000 });
    const at = stubFetch([500, 500, 200]);
    await articleList('x', 24);
    // jitter is 0.5-1.0 of the exponential, so the second wait (60-120ms)
    // can never be shorter than the first's floor (30ms).
    assert.ok(at[2] - at[1] > 30, `second backoff was only ${at[2] - at[1]}ms`);
    Object.assign(TIMING, { minIntervalMs: 60, baseDelayMs: 10, maxDelayMs: 40 });
  });

  console.log('\nwhat the error says');

  await test('GDELT’s essay-length 429 body is truncated', async () => {
    const at = stubFetch([{ status: 429, body: GDELT_429_BODY }]);
    await assert.rejects(articleList('x', 24), (e) => {
      assert.ok(/^GDELT 429: /.test(e.message), e.message);
      assert.ok(e.message.length <= 200, `message was ${e.message.length} chars`);
      assert.ok(e.message.endsWith('...'), 'truncation is not marked');
      return true;
    });
    assert.strictEqual(at.length, TIMING.attempts);
  });

  await test('a short error body is kept whole', async () => {
    stubFetch([{ status: 404, body: 'no such query' }]);
    await assert.rejects(articleList('x', 24), /GDELT 404: no such query/);
  });

  console.log('\nzero matches is an answer, not an error');

  await test('GDELT’s empty body means zero, not a parse failure', async () => {
    stubFetch([200], '');
    assert.strictEqual(await articleCount('x', 24), 0);
    stubFetch([200], '');
    assert.deepStrictEqual(await articleList('x', 24), []);
  });

  global.fetch = realFetch;
  Object.assign(TIMING, REAL_TIMING);
  console.log(`\n${passed} passed${process.exitCode ? ', SOME FAILED' : ', all green'}\n`);
})();
