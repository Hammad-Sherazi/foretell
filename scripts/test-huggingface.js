'use strict';
// Offline tests for agents/lib/huggingface.js. The HTTP layer has never
// run and cannot from here; everything below is the parsing and counting
// that decides whether a market is about a real number.

const assert = require('assert');
const hf = require('../agents/lib/huggingface');

let pass = 0, attempted = 0;
function check(name, fn) {
  attempted += 1;
  return Promise.resolve().then(fn).then(
    () => { console.log(`  ok  ${name}`); pass += 1; },
    (err) => { console.log(`  FAIL  ${name}\n        ${err.message}`); process.exitCode = 1; });
}

const HOUR = 3600e3;
const now = Date.now();
function row(hoursAgo, extra = {}) {
  return { id: `acme/model-${hoursAgo}`, createdAt: new Date(now - hoursAgo * HOUR).toISOString(), ...extra };
}

function stub(body, { status = 200 } = {}) {
  const real = global.fetch;
  global.fetch = async () => ({
    ok: status >= 200 && status < 300, status,
    headers: { get: () => 'application/json' },
    json: async () => body, text: async () => JSON.stringify(body),
  });
  return () => { global.fetch = real; };
}

(async () => {
  await check('a page that reaches past the window is counted as complete', async () => {
    // The whole point of `complete`: a count that may be short must not
    // settle a market, and a caller that cannot tell is a caller that will.
    const restore = stub([row(1), row(5), row(50)]);
    try {
      const r = await hf.modelsCreatedSince({ tag: 'text-generation', sinceMs: now - 12 * HOUR });
      assert.strictEqual(r.count, 2, 'wrong count inside the window');
      assert.strictEqual(r.complete, true, 'a page reaching past the window read as incomplete');
    } finally { restore(); }
  });

  await check('a full page that never reaches the window is reported INCOMPLETE', async () => {
    // Every row is inside the window and the page filled, so there may be
    // more we did not see. Reporting this as an answer would understate a
    // real count and resolve a market the wrong way.
    const rows = Array.from({ length: 4 }, (_, i) => row(i));
    const restore = stub(rows);
    try {
      const r = await hf.modelsCreatedSince({ tag: 'x', sinceMs: now - 12 * HOUR, limit: 4 });
      assert.strictEqual(r.count, 4);
      assert.strictEqual(r.complete, false, 'a full page inside the window claimed to be complete');
    } finally { restore(); }
  });

  await check('a shape we do not understand throws rather than reading as zero', async () => {
    // "No models were published on Hugging Face today" is a claim this
    // module is never entitled to make, and an empty array reads exactly
    // like it. faa.js's rule.
    for (const body of [{ error: 'nope' }, null, 'a string', 42]) {
      const restore = stub(body);
      try {
        await hf.modelsCreatedSince({ tag: 'x', sinceMs: now - HOUR });
        assert.fail(`a ${typeof body} body returned a count instead of throwing`);
      } catch (e) {
        assert.ok(!/a count instead/.test(e.message), e.message);
      } finally { restore(); }
    }
  });

  await check('a genuinely empty list is a real zero, not an error', async () => {
    // The distinction that matters: an array with nothing in it IS an
    // answer. Only an unparseable shape is not.
    const restore = stub([]);
    try {
      const r = await hf.modelsCreatedSince({ tag: 'x', sinceMs: now - HOUR });
      assert.strictEqual(r.count, 0);
      assert.strictEqual(r.complete, true);
    } finally { restore(); }
  });

  await check('rows with no readable date throw rather than counting as zero', async () => {
    const restore = stub([{ id: 'a' }, { id: 'b' }]);
    try {
      await hf.modelsCreatedSince({ tag: 'x', sinceMs: now - HOUR });
      assert.fail('a page of undated rows returned a count');
    } catch (e) {
      assert.match(e.message, /field names have changed/);
    } finally { restore(); }
  });

  await check('one unreadable row among readable ones is skipped, not fatal', async () => {
    // Partial damage is survivable; total damage is a shape change.
    const restore = stub([row(1), { id: 'broken' }, row(2)]);
    try {
      const r = await hf.modelsCreatedSince({ tag: 'x', sinceMs: now - 12 * HOUR });
      assert.strictEqual(r.count, 2);
      assert.strictEqual(r.unreadable, 1);
    } finally { restore(); }
  });

  await check('alternate field spellings parse', async () => {
    // The field name is the thing most likely to be wrong in a client
    // written from documentation rather than from a response.
    assert.ok(hf.createdAtOf({ createdAt: '2026-01-01T00:00:00Z' }));
    assert.ok(hf.createdAtOf({ created_at: '2026-01-01T00:00:00Z' }));
    assert.ok(hf.createdAtOf({ lastModified: '2026-01-01T00:00:00Z' }));
    assert.strictEqual(hf.createdAtOf({ createdAt: 'not a date' }), null);
    assert.strictEqual(hf.createdAtOf({}), null);
    assert.strictEqual(hf.idOf({ modelId: 'acme/x' }), 'acme/x');
  });

  await check('an unreadable download count is null, never 0', async () => {
    // Number(null) is 0 and 0 is finite -- the trap persona.js shipped as
    // "has this at 0c" and reentry.js shipped as a 30-point move that
    // never happened. A model with no download figure and one with zero
    // downloads are different facts.
    assert.strictEqual(hf.downloadsOf({}), null);
    assert.strictEqual(hf.downloadsOf({ downloads: null }), null);
    assert.strictEqual(hf.downloadsOf({ downloads: 'lots' }), null);
    assert.strictEqual(hf.downloadsOf({ downloads: -5 }), null);
    assert.strictEqual(hf.downloadsOf({ downloads: 0 }), 0, 'a real zero was discarded');
    assert.strictEqual(hf.downloadsOf({ downloads: 1234 }), 1234);
  });

  await check('it throttles itself rather than bursting', async () => {
    // Our restraint rather than their documented limit -- and
    // deliberately not gdelt's 5s, which exists to clear GDELT's own
    // published window and would be copying an answer to a different
    // question.
    assert.ok(hf.MIN_GAP_MS >= 1000, `${hf.MIN_GAP_MS}ms is a burst`);
    assert.ok(hf.MIN_GAP_MS < 5000, 'spacing copied from a source with a different limit');
    const restore = stub([row(1)]);
    const t0 = Date.now();
    try {
      await hf.modelsCreatedSince({ tag: 'a', sinceMs: now - HOUR });
      await hf.modelsCreatedSince({ tag: 'b', sinceMs: now - HOUR });
    } finally { restore(); }
    assert.ok(Date.now() - t0 >= hf.MIN_GAP_MS * 0.8,
      `two calls took ${Date.now() - t0}ms -- the throttle is not applied`);
  });

  await check('a missing tag or window is refused at the door', async () => {
    for (const args of [{}, { tag: 'x' }, { sinceMs: now }, { tag: '', sinceMs: now }]) {
      try { await hf.modelsCreatedSince(args); assert.fail(`accepted ${JSON.stringify(args)}`); }
      catch (e) { assert.ok(!/accepted/.test(e.message), e.message); }
    }
  });

  // --- the factory's own judgement, with no network at all ---------------
  await check('an incomplete lookback refuses to set a threshold', async () => {
    // The same refusal the resolver makes. A count that may be short
    // cannot set a bar any more than it can settle a market, and a caller
    // that cannot tell the difference is a caller that will use a floor
    // as an answer.
    const f = require('../agents/huggingface-factory');
    const cfg = { min_lambda: 5, min_target: 0.3, max_target: 0.7 };
    const r = f.marketFor({ lambda: 20, complete: false, total: 100 }, cfg, () => 0.5);
    assert.ok(r.skip, 'an incomplete lookback produced a market');
    assert.match(r.skip, /floor, not a rate/);
  });

  await check('a rate too thin for an integer bar is refused', async () => {
    const f = require('../agents/huggingface-factory');
    const cfg = { min_lambda: 5, min_target: 0.3, max_target: 0.7 };
    assert.ok(f.marketFor({ lambda: 1.2, complete: true, total: 3 }, cfg, () => 0.5).skip);
    assert.ok(!f.marketFor({ lambda: 20, complete: true, total: 90 }, cfg, () => 0.5).skip);
  });

  await check('the opening price describes the threshold actually minted', async () => {
    // A count bar is an integer, so rounding moves the odds by a real
    // amount. Publishing the TARGET rather than the recomputed
    // probability would price a question that was never asked.
    const f = require('../agents/huggingface-factory');
    const { poissonAtLeast } = require('../agents/lib/probability');
    const cfg = { min_lambda: 5, min_target: 0.4, max_target: 0.4 };
    const r = f.marketFor({ lambda: 20, complete: true, total: 90 }, cfg, () => 0);
    assert.ok(!r.skip, r.skip);
    assert.strictEqual(r.probability, poissonAtLeast(r.threshold, 20));
    assert.ok(Math.abs(r.probability - 0.4) < 0.15, `recomputed ${r.probability} is nowhere near the target`);
  });

  await check('every tag is a Hugging Face tag, not free text', async () => {
    // A tag is a controlled vocabulary HF itself maintains, so the
    // question means the same thing at creation and at resolution. Free
    // text would not -- the windowHoursFor family of bug, where a
    // load-bearing fact quietly drifts between the two.
    const f = require('../agents/huggingface-factory');
    const tags = Object.keys(f.TAGS);
    assert.ok(tags.length >= 3, 'too few tags to rotate between');
    for (const t of tags) {
      assert.match(t, /^[a-z0-9-]+$/, `"${t}" is not a tag slug`);
      assert.ok(f.TAGS[t] && f.TAGS[t].length > 5, `"${t}" has no readable label`);
    }
  });

  if (attempted < 14) {
    console.log(`  FAIL  only ${attempted} checks attempted -- the suite was cut short`);
    process.exitCode = 1;
  }
  console.log(`\n  ${pass} passed${process.exitCode ? ', SOME FAILED' : ', all green'}`);
})();
