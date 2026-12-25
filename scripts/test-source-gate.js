'use strict';
// agents/lib/foretell.js's sourceIsFilling(): is this source feeding the
// board, or just filling it?
//
// schema_v102 made the question answerable and nothing acted on it. The
// rule under test is that it is RELATIVE -- and the test that matters
// most is the one asserting it does NOT fire on today's board, where
// 15 of 17 open markets have bids on one side only. An absolute bar
// would gate every source at once and freeze the board, and fewer
// markets with the same zero counterparties is still zero trades.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { sourceIsFilling } = require('../agents/lib/foretell');

let pass = 0, attempted = 0;
function check(name, fn) {
  attempted += 1;
  return Promise.resolve().then(fn).then(
    () => { console.log(`  ok  ${name}`); pass += 1; },
    (err) => { console.log(`  FAIL  ${name}\n        ${err.message}`); process.exitCode = 1; });
}

// Answers the two RPCs the way PostgREST would.
function stub({ rows, totals, fail = false }) {
  const real = global.fetch;
  global.fetch = async (url) => {
    if (fail) throw new Error('postgrest is down');
    const body = String(url).includes('source_coverage_totals') ? totals : rows;
    return {
      ok: true, status: 200,
      headers: { get: () => 'application/json' },
      json: async () => body, text: async () => JSON.stringify(body),
    };
  };
  return () => { global.fetch = real; };
}
const run = (o) => sourceIsFilling('https://x.test', {}, 'my_template', o.opts || {});

(async () => {
  await check('TODAY\'S BOARD: nothing trades anywhere, so no source is gated', async () => {
    // The assertion this whole design exists for. board_liquidity()
    // reports 15 of 17 markets one-sided; an absolute bar would stand
    // every factory down at once, leaving a board with no new questions
    // AND no trades. The diagnosis there is absence of a counterparty,
    // not dilution, and a factory standing down helps nobody.
    const restore = stub({
      rows: [{ source: 'my_template', markets_created: 20, markets_traded: 0 }],
      totals: [{ traded_share: 0 }],
    });
    try {
      const r = await run({});
      assert.strictEqual(r.filling, false, 'a dead board gated a source, which freezes the whole platform');
      assert.match(r.reason, /nothing on the board is trading/);
    } finally { restore(); }
  });

  await check('a source well below a trading board IS gated', async () => {
    const restore = stub({
      rows: [{ source: 'my_template', markets_created: 20, markets_traded: 1 }],
      totals: [{ traded_share: 0.5 }],
    });
    try {
      const r = await run({});
      assert.strictEqual(r.filling, true, '5% against a 50% board was not gated');
      assert.match(r.reason, /filling rather than feeding/);
    } finally { restore(); }
  });

  await check('a source at or above the board rate is not gated', async () => {
    const restore = stub({
      rows: [{ source: 'my_template', markets_created: 20, markets_traded: 12 }],
      totals: [{ traded_share: 0.5 }],
    });
    try { assert.strictEqual((await run({})).filling, false); } finally { restore(); }
  });

  await check('a new source is not judged on too few markets', async () => {
    // Otherwise a source that creates its first market and has not had
    // time to be traded gates itself immediately and never starts.
    const restore = stub({
      rows: [{ source: 'my_template', markets_created: 2, markets_traded: 0 }],
      totals: [{ traded_share: 0.5 }],
    });
    try {
      const r = await run({});
      assert.strictEqual(r.filling, false, 'a two-market-old source gated itself');
      assert.match(r.reason, /too few to judge/);
    } finally { restore(); }
  });

  await check('another source\'s bad numbers do not gate this one', async () => {
    const restore = stub({
      rows: [
        { source: 'someone_else', markets_created: 99, markets_traded: 0 },
        { source: 'my_template', markets_created: 20, markets_traded: 12 },
      ],
      totals: [{ traded_share: 0.5 }],
    });
    try { assert.strictEqual((await run({})).filling, false); } finally { restore(); }
  });

  await check('a failed read fails OPEN, and says it failed', async () => {
    // A transient PostgREST hiccup must never become a silent board-wide
    // outage. And "we could not check" is a different fact from "this
    // source is fine", so the reason says which.
    const restore = stub({ fail: true });
    try {
      const r = await run({});
      assert.strictEqual(r.filling, false, 'an unreadable coverage read stopped a factory');
      assert.match(r.reason, /unreadable/);
      assert.match(r.reason, /not gating/);
    } finally { restore(); }
  });

  await check('a missing totals row fails open rather than dividing by nothing', async () => {
    const restore = stub({ rows: [], totals: [] });
    try { assert.strictEqual((await run({})).filling, false); } finally { restore(); }
  });

  await check('every factory consults the gate', async () => {
    // The flat `price: 55` lesson: a fix reported as done after covering
    // one path was one of six. Every factory that caps its own open
    // markets is making the same "should I create one" decision, so every
    // one of them has to ask.
    const dir = path.join(__dirname, '../agents');
    // EVERY factory that creates a templated market, however it counts
    // its own open ones. The first version filtered on
    // openTemplatedMarkets and so never looked at the four that count
    // with a raw restGet -- passing green while four of eleven were
    // ungated. "One of six paths", in the test that cites it.
    const factories = fs.readdirSync(dir)
      .filter((f) => /-factory\.js$/.test(f))
      .filter((f) => fs.readFileSync(path.join(dir, f), 'utf8').includes('createTemplatedMarket'));
    assert.ok(factories.length >= 10, `only found ${factories.length} factories -- the scan is broken`);
    const ungated = factories.filter((f) => !fs.readFileSync(path.join(dir, f), 'utf8').includes('sourceIsFilling'));
    assert.deepStrictEqual(ungated, [],
      `these cap their own markets but never ask whether anyone trades them: ${ungated.join(', ')}`);
  });

  await check('the gate is asked BEFORE a market is created, not after', async () => {
    // Asking afterwards would cost the API call, the market and the
    // thesis before deciding not to have made it.
    const dir = path.join(__dirname, '../agents');
    for (const f of fs.readdirSync(dir).filter((x) => /-factory\.js$/.test(x))) {
      const src = fs.readFileSync(path.join(dir, f), 'utf8');
      if (!src.includes('sourceIsFilling')) continue;
      const gate = src.indexOf('sourceIsFilling(supabaseUrl');
      const create = Math.max(src.indexOf('createTemplatedMarket(supabaseUrl'), src.indexOf('openMarket(ctx'));
      assert.ok(gate > 0 && create > 0, `${f}: could not locate both calls`);
      assert.ok(gate < create, `${f} creates the market before asking whether to`);
    }
  });

  if (attempted < 9) {
    console.log(`  FAIL  only ${attempted} checks attempted -- the suite was cut short`);
    process.exitCode = 1;
  }
  console.log(`\n  ${pass} passed${process.exitCode ? ', SOME FAILED' : ', all green'}`);
})();
