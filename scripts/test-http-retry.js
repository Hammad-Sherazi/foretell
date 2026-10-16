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
const { fetchWithRetry, jsonOrThrow, RETRYABLE_STATUS, delayFor, DEFAULTS } = require('../agents/lib/http');
const fs = require('fs');
const path = require('path');

// A Response-like object. jsonOrThrow reads the body with text() once,
// so the stub has to behave that way too -- a stub that hands back a
// pre-parsed object would test something the real path never does.
function resLike(status, body) {
  let read = 0;
  return {
    status,
    ok: status >= 200 && status < 300,
    text: async () => { read++; if (read > 1) throw new Error('body already consumed'); return body; },
  };
}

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

  console.log('\na failure must name the status, not the parse');

  // THE PRODUCTION CASE, 15 October, verbatim. Supabase answered the
  // orchestrator's first call with 500 and a plain-text body; the caller
  // parsed it blindly and the run died naming JSON instead of the 500
  // that lib/http.js had deliberately preserved.
  await test('a 500 with a plain-text body names 500, not the parse', async () => {
    await assert.rejects(
      () => jsonOrThrow(resLike(500, 'Internal Server Error'), 'load agent_registry'),
      (e) => {
        assert.ok(/HTTP 500/.test(e.message), `must name the status: ${e.message}`);
        assert.ok(/Internal Server Error/.test(e.message), `must quote the body: ${e.message}`);
        // The regression itself. If this ever passes again the message is
        // back to blaming JSON for someone else's outage.
        assert.ok(!/Unexpected token/.test(e.message),
          `must not report a JSON syntax error: ${e.message}`);
        // And it must be the NON-OK branch, not the bad-body one. Found by
        // falsifying: with the res.ok check removed, a 500 with a text body
        // falls through to JSON.parse, throws, and lands in the "not JSON"
        // message -- which also names the status, so every assertion above
        // passed against the broken code. A 500 is a status failure, not a
        // parse failure, and the message has to say which.
        assert.ok(!/not JSON/.test(e.message),
          `a 500 must read as a status failure, not a parse failure: ${e.message}`);
        return true;
      });
  });

  // A rotated key is the case that would have cost a whole cycle: under
  // the old code it read "Unexpected token" too, pointing at JSON when
  // the fact was an expired credential.
  await test('a 401 names 401, so a rotated key is diagnosable', async () => {
    await assert.rejects(
      () => jsonOrThrow(resLike(401, '{"message":"Invalid API key"}'), 'sign in x'),
      (e) => /HTTP 401/.test(e.message) && /Invalid API key/.test(e.message));
  });

  // Genuinely different from a 500, and must read differently: the
  // request succeeded and the body is not JSON.
  await test('a 200 with a non-JSON body is a distinct message', async () => {
    await assert.rejects(
      () => jsonOrThrow(resLike(200, '<html>maintenance</html>'), 'load agent_registry'),
      (e) => {
        assert.ok(/HTTP 200/.test(e.message), e.message);
        assert.ok(/not JSON/.test(e.message), e.message);
        return true;
      });
  });

  await test('a 200 with real JSON comes back parsed', async () => {
    const out = await jsonOrThrow(resLike(200, '[{"slug":"crypto-signal"}]'), 'load');
    assert.deepStrictEqual(out, [{ slug: 'crypto-signal' }]);
  });

  await test('the body is read once, never twice', async () => {
    // Reading after a failed parse gets an empty stream, so a second
    // read would silently drop the snippet from the message.
    const r = resLike(500, 'Internal Server Error');
    await assert.rejects(() => jsonOrThrow(r, 'x'), /Internal Server Error/);
  });

  // The door check. This repo's most repeated failure is a helper that
  // exists and nothing calls -- so assert the two sites that actually
  // died are the two sites that use it, rather than trusting the fix
  // stays wired up.
  await test('both orchestrator call sites parse through jsonOrThrow', () => {
    const src = fs.readFileSync(
      path.join(__dirname, '..', 'agents', 'orchestrator.js'), 'utf8')
      .split('\n').map((l) => l.replace(/\/\/.*$/, '')).join('\n');  // strip comments

    const blind = [...src.matchAll(/\.json\(\)/g)].length;
    assert.strictEqual(blind, 0,
      `${blind} blind .json() parse(s) left in orchestrator.js -- a non-2xx there reports as a syntax error`);

    const guarded = [...src.matchAll(/jsonOrThrow\(/g)].length;
    assert.ok(guarded >= 2,
      `expected both the registry load and the sign-in to use jsonOrThrow, found ${guarded}`);
  });

  global.fetch = realFetch;
  console.warn = realWarn;
  console.log(`\n${passed} passed${process.exitCode ? ', SOME FAILED' : ', all green'}\n`);
})();
