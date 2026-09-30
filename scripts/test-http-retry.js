// scripts/test-http-retry.js
//
// The retry policy is the whole point, so it gets tested: retry the
// statuses that mean "not now", never retry the ones that mean "not
// this".
//
// Retrying a 401 would be actively harmful -- a wrong agent password
// retried four times is how an account gets rate-limited for real, and
// the failure would take four times as long to surface.

const assert = require('assert');
const { fetchWithRetry, RETRYABLE_STATUS, delayFor, DEFAULTS } = require('../agents/lib/http');

let passed = 0;
function test(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => { passed++; console.log(`  ok  ${name}`); })
    .catch((e) => { console.error(`FAIL  ${name}\n      ${e.message}`); process.exitCode = 1; });
}

const realFetch = global.fetch;
const realWarn = console.warn;
function stubFetch(sequence) {
  let i = 0;
  const calls = [];
  global.fetch = async (url) => {
    calls.push(url);
    const next = sequence[Math.min(i++, sequence.length - 1)];
    if (next instanceof Error) throw next;
    return { status: next, ok: next >= 200 && next < 300, json: async () => ({}) };
  };
  return calls;
}

(async () => {
  console.log('\nretry the statuses that mean "not now"');
  console.warn = () => {};                       // silence the retry chatter

  await test('a 504 then a 200 succeeds, having retried once', async () => {
    const calls = stubFetch([504, 200]);
    const res = await fetchWithRetry('http://x', {}, { baseDelayMs: 1 });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(calls.length, 2);
  });

  await test('a thrown network error is retried', async () => {
    const calls = stubFetch([new Error('ECONNRESET'), 200]);
    const res = await fetchWithRetry('http://x', {}, { baseDelayMs: 1 });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(calls.length, 2);
  });

  await test('every retryable status is actually retried', async () => {
    for (const status of RETRYABLE_STATUS) {
      const calls = stubFetch([status, 200]);
      await fetchWithRetry('http://x', {}, { baseDelayMs: 1 });
      assert.strictEqual(calls.length, 2, `status ${status} was not retried`);
    }
  });

  await test('persistent failure returns the real status rather than hiding it', async () => {
    const calls = stubFetch([503]);
    const res = await fetchWithRetry('http://x', {}, { baseDelayMs: 1, attempts: 3 });
    assert.strictEqual(res.status, 503, 'the caller must still see what went wrong');
    assert.strictEqual(calls.length, 3);
  });

  await test('a persistent network error throws after the attempts are spent', async () => {
    stubFetch([new Error('ENOTFOUND')]);
    await assert.rejects(
      () => fetchWithRetry('http://x', {}, { baseDelayMs: 1, attempts: 2 }),
      /ENOTFOUND/
    );
  });

  console.log('\nnever retry the statuses that mean "not this"');

  await test('a 401 is returned immediately, not retried', async () => {
    const calls = stubFetch([401, 200]);
    const res = await fetchWithRetry('http://x', {}, { baseDelayMs: 1 });
    assert.strictEqual(res.status, 401);
    assert.strictEqual(calls.length, 1, 'a bad credential must fail on the first attempt');
  });

  await test('400, 403 and 404 are not retried either', async () => {
    for (const status of [400, 403, 404]) {
      const calls = stubFetch([status, 200]);
      const res = await fetchWithRetry('http://x', {}, { baseDelayMs: 1 });
      assert.strictEqual(res.status, status);
      assert.strictEqual(calls.length, 1, `status ${status} was retried and should not be`);
    }
  });

  await test('a 200 makes exactly one call', async () => {
    const calls = stubFetch([200]);
    await fetchWithRetry('http://x', {}, { baseDelayMs: 1 });
    assert.strictEqual(calls.length, 1);
  });

  console.log('\nbackoff');

  await test('delays grow, stay under the cap, and are jittered', async () => {
    const cfg = { ...DEFAULTS };
    const d1 = delayFor(1, cfg), d4 = delayFor(4, cfg), d99 = delayFor(99, cfg);
    assert.ok(d1 >= cfg.baseDelayMs * 0.5 && d1 <= cfg.baseDelayMs, `first delay ${d1}`);
    assert.ok(d4 > d1, 'later attempts must wait longer');
    assert.ok(d99 <= cfg.maxDelayMs, `cap exceeded: ${d99}`);
    const sample = new Set(Array.from({ length: 20 }, () => delayFor(3, cfg)));
    assert.ok(sample.size > 1, 'delays must be jittered, or every agent retries in lockstep');
  });

  global.fetch = realFetch;
  console.warn = realWarn;
  console.log(`\n${passed} passed${process.exitCode ? ', SOME FAILED' : ', all green'}\n`);
})();
