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
const { fetchWithRetry, fetchWithTimeout, jsonOrThrow, RETRYABLE_STATUS, delayFor, DEFAULTS } = require('../agents/lib/http');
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

  // ===================================================================
  // The deadline. Opens on the production case: a socket that accepts
  // the connection and then never answers. Both incidents this module
  // was written for were a RESPONSE (504, then 500), so the retry saw
  // them; this one it cannot, and the symptom is a run that never ends.
  // ===================================================================

  await test('a socket that never answers is abandoned, not waited on forever', async () => {
    // Honours the abort signal, like a real fetch, and otherwise never
    // settles. A stub that resolved late would test a slow server --
    // a different and far more benign thing.
    global.fetch = (_url, opts) => new Promise((_resolve, reject) => {
      if (opts && opts.signal) {
        opts.signal.addEventListener('abort', () => {
          const e = new Error('aborted'); e.name = 'AbortError'; reject(e);
        });
      }
    });

    // RACED AGAINST A WATCHDOG, and that is not belt and braces.
    // Removing the deadline altogether makes this stub's promise never
    // settle and register no handle, so node's event loop empties and
    // the PROCESS EXITS silently in the middle of the suite -- fewer ok
    // lines and no failure anywhere. Found by this very falsification
    // not firing. The watchdog's own timer keeps the loop alive, so the
    // run survives long enough to report the real fault.
    const started = Date.now();
    let err = null;
    let watchdog;
    const WATCHDOG_MS = 1500;
    try {
      await Promise.race([
        fetchWithTimeout('https://example.test/hang', {}, { timeoutMs: 120, label: 'rpc place_order' }),
        new Promise((_r, reject) => {
          watchdog = setTimeout(
            () => reject(new Error(`WATCHDOG: no deadline -- the call was still waiting after ${WATCHDOG_MS}ms`)),
            WATCHDOG_MS);
        }),
      ]);
    } catch (e) { err = e; } finally { clearTimeout(watchdog); }
    const took = Date.now() - started;

    assert.ok(err, 'a request that never answers resolved anyway -- the stub is wrong, not the code');
    assert.ok(!/WATCHDOG/.test(err.message), err.message);
    assert.ok(took < 2000, `the request was not abandoned: it ran for ${took}ms`);

    // The abort's own message is "This operation was aborted", which
    // names neither the deadline nor the call. A reader of an Actions
    // log needs both, which is exactly the correction openmeteo.js had
    // to make for `fetch failed`.
    assert.ok(/no response after 120ms/.test(err.message),
      `the error does not name the deadline: ${err.message}`);
    assert.ok(/rpc place_order/.test(err.message),
      `the error does not name the call: ${err.message}`);
    assert.ok(err.timedOut === true,
      'the error is not flagged timedOut, so the retry loop would have to match on message text');
  });

  await test('a stalled socket is retried, because it means "not now"', async () => {
    // One stall then a real answer. A timeout is the same class of
    // event as a 504 and has to be retried for the same reason: a
    // single bad socket must not cost an agent its run.
    let calls = 0;
    global.fetch = (_url, opts) => {
      calls++;
      if (calls === 1) {
        return new Promise((_r, reject) => {
          if (opts && opts.signal) opts.signal.addEventListener('abort', () => {
            const e = new Error('aborted'); e.name = 'AbortError'; reject(e);
          });
        });
      }
      return Promise.resolve(resLike(200, '{"ok":true}'));
    };

    const res = await fetchWithRetry('https://example.test/x', {},
      { timeoutMs: 80, baseDelayMs: 1, label: 'registry' });
    assert.strictEqual(res.status, 200, 'a stalled first attempt was not retried');
    assert.strictEqual(calls, 2, `expected 2 attempts, got ${calls}`);
  });

  await test('a timer is never left holding the event loop open', async () => {
    // An uncleared timeout keeps node alive after the work is done, so
    // a run that finished would sit there not exiting -- the same
    // silence the deadline exists to end, arriving by a new route.
    global.fetch = async () => resLike(200, '{}');
    const before = process.getActiveResourcesInfo
      ? process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length : 0;
    await fetchWithTimeout('https://example.test/ok', {}, { timeoutMs: 60000 });
    const after = process.getActiveResourcesInfo
      ? process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length : 0;
    assert.strictEqual(after, before,
      'a 60s timer survived a successful request, so the process would not exit for a minute');
  });

  await test('every Supabase call has a deadline, and the mutating ones are not retried', async () => {
    // The whole fleet's database access goes through these three
    // helpers. A bare fetch here is an unbounded wait with no symptom.
    const src = fs.readFileSync(
      path.join(__dirname, '..', 'agents', 'lib', 'foretell.js'), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, ' ')
      .split('\n').map((l) => l.replace(/\/\/.*$/, '')).join('\n');

    const bare = [...src.matchAll(/await fetch\(/g)].length;
    assert.strictEqual(bare, 0,
      `${bare} bare fetch(es) left in foretell.js -- each one can wait forever with nothing logged`);

    // And NOT retried. restInsert and rpc both mutate: a POST that
    // stalled may already have been applied, so a retry can place the
    // order twice, and `orders` has no idempotency key to detect it
    // afterwards. "Add a retry here too" is exactly the tidy-up a
    // later pass would reach for, so it has to argue with this.
    assert.ok(!/fetchWithRetry\(/.test(src),
      'foretell.js retries a mutating call -- a stalled POST may already have been applied, '
      + 'so this can double-place an order with no way to tell afterwards');

    const bounded = [...src.matchAll(/fetchWithTimeout\(/g)].length;
    assert.ok(bounded >= 3,
      `expected rpc, restGet and restInsert to be bounded, found ${bounded}`);
  });

  await test('a hung run cannot overlap the next scheduled one', async () => {
    // GitHub's default is 360 minutes against an hourly cron, so one
    // hang means several orchestrators signing in as the same agents at
    // once. The backstop lives in a different file from the code it
    // backstops, so the two are compared rather than each assumed.
    const wf = fs.readFileSync(
      path.join(__dirname, '..', '.github', 'workflows', 'agents.yml'), 'utf8');
    const m = wf.match(/^\s*timeout-minutes:\s*(\d+)/m);
    assert.ok(m, 'agents.yml has no timeout-minutes, so a hung run holds a runner for six hours');
    const mins = Number(m[1]);
    const cron = wf.match(/cron:\s*'([^']+)'/);
    assert.ok(cron, 'agents.yml has no cron, so this check is comparing against nothing');
    assert.ok(/^0 \* \* \* \*$/.test(cron[1]),
      `the schedule changed to "${cron[1]}" -- re-derive the bound against it`);
    assert.ok(mins < 60,
      `timeout-minutes is ${mins} against an hourly cron, so two runs can overlap`);
  });

  await test('a live market is never left without its template', async () => {
    // promote_proposal makes the market live. If the attach that follows is
    // lost, the market has no closing time and no resolver, for good.
    const { createTemplatedMarket } = require('../agents/lib/foretell');
    const run = async (attachReplies) => {
      let n = 0;
      global.fetch = async (url) => {
        const reply = (status, body) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });
        if (/propose_market/.test(url)) return reply(200, { id: 'p' });
        if (/promote_proposal/.test(url)) return reply(200, { id: 'm' });
        const r = attachReplies[n++];
        if (r === 'drop') throw new Error('fetch failed');
        return reply(r[0], r[1]);
      };
      const market = await createTemplatedMarket('http://x', {}, { template: 't', params: {} });
      return { market, n };
    };
    assert.strictEqual((await run([[200, {}]])).n, 1, 'a clean attach was repeated');
    assert.strictEqual((await run(['drop', [200, {}]])).market.id, 'm');
    assert.strictEqual((await run(['drop', [409, { code: '23505' }]])).market.id, 'm',
      'the first try landed, so a duplicate is success');
    await assert.rejects(run(['drop', [400, { message: 'nope' }]]), /market m is live without a template/);
  });

  global.fetch = realFetch;
  console.warn = realWarn;

  // A COUNT FLOOR. node exits cleanly when the event loop empties, so a
  // test that awaits something which never settles ends the process
  // mid-suite with exit 0 and a shorter list of oks. Nothing else here
  // would notice. Raise this when adding a test.
  const EXPECTED = 21;
  if (passed < EXPECTED) {
    console.error(`\nFAIL  only ${passed} of ${EXPECTED} tests ran -- the suite was cut short, `
      + 'which exits 0 and reads as green');
    process.exitCode = 1;
  }
  console.log(`\n${passed} passed${process.exitCode ? ', SOME FAILED' : ', all green'}\n`);
})();
