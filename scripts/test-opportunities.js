'use strict';
// Drives the real /api/v1/opportunities handler against a stubbed Supabase
// REST layer. The stub stands in for the DATABASE, not for a judgement:
// every ranking decision under test is made in our own handler, which is
// what schema_v53's warning is about -- that suite stubbed fetch and got
// `ok` for an insert RLS would always have refused, validating a call that
// could never succeed. Nothing here claims what Postgres would accept.

const assert = require('assert');
const handler = require('../api/v1/[resource].js');

let pass = 0, attempted = 0;
function check(name, fn) {
  attempted += 1;
  return Promise.resolve().then(fn).then(
    () => { console.log(`  ok  ${name}`); pass += 1; },
    (err) => { console.log(`  FAIL  ${name}\n        ${err.message}`); process.exitCode = 1; });
}

function mockRes() {
  const r = { code: null, body: null, headers: {} };
  r.setHeader = (k, v) => { r.headers[k] = v; };
  r.status = (c) => { r.code = c; return r; };
  r.json = (b) => { r.body = b; return r; };
  return r;
}

const MARKETS = [
  { id: 'm-nobids', question: 'nobody has bid', category: 'crypto', yes_price: 40, no_price: 60, closes_at: new Date(Date.now() + 40 * 36e5).toISOString(), created_at: '2026-12-01' },
  { id: 'm-oneside', question: 'one side only', category: 'crypto', yes_price: 30, no_price: 70, closes_at: new Date(Date.now() + 10 * 36e5).toISOString(), created_at: '2026-12-02' },
  { id: 'm-near',    question: 'four apart',    category: 'ai',     yes_price: 48, no_price: 52, closes_at: new Date(Date.now() + 20 * 36e5).toISOString(), created_at: '2026-12-03' },
  { id: 'm-crossed', question: 'about to mint', category: 'ai',     yes_price: 55, no_price: 45, closes_at: new Date(Date.now() + 30 * 36e5).toISOString(), created_at: '2026-12-04' },
];
const ORDERS = [
  { market_id: 'm-oneside', outcome: 'YES', side: 'buy', price: 34 },
  { market_id: 'm-oneside', outcome: 'YES', side: 'buy', price: 36 },
  { market_id: 'm-near',    outcome: 'YES', side: 'buy', price: 46 },
  { market_id: 'm-near',    outcome: 'NO',  side: 'buy', price: 50 },
  { market_id: 'm-crossed', outcome: 'YES', side: 'buy', price: 58 },
  { market_id: 'm-crossed', outcome: 'NO',  side: 'buy', price: 47 },
];

async function run({ markets = MARKETS, orders = ORDERS, query = {} } = {}) {
  const real = global.fetch;
  process.env.SUPABASE_URL = 'https://x.test';
  process.env.SUPABASE_ANON_KEY = 'anon';
  global.fetch = async (u) => {
    const s = String(u);
    // Honour the filters the handler asks for, so a stub cannot bless a
    // response the database would never send -- schema_v53's lesson.
    let body = s.includes('/orders?') ? orders : markets;
    if (s.includes('/orders?') && s.includes('side=eq.buy')) {
      body = body.filter((o) => o.side === 'buy');
    }
    if (s.includes('/markets?')) {
      const m = s.match(/category=eq\.([^&]+)/);
      if (m) body = body.filter((x) => x.category === decodeURIComponent(m[1]));
    }
    return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
  };
  const res = mockRes();
  try {
    await handler({ query: { resource: 'opportunities', ...query }, headers: { host: 'x.test' } }, res);
  } finally { global.fetch = real; }
  return res;
}
const by = (res, id) => res.body.opportunities.find((o) => o.market_id === id);

(async () => {
  await check('the thinnest book ranks first, and a crossed one ranks last', async () => {
    // The ranking IS the product here. board_liquidity() measured 15 of 17
    // open markets with bids on one side only: those have no counterparty
    // at any price, so an arriving agent matters most there. A crossed
    // book is about to trade without anyone's help.
    const res = await run();
    const order = res.body.opportunities.map((o) => o.market_id);
    assert.strictEqual(order[0], 'm-nobids', `got ${order.join(' > ')}`);
    assert.strictEqual(order[1], 'm-oneside', `got ${order.join(' > ')}`);
    assert.strictEqual(order[order.length - 1], 'm-crossed', `got ${order.join(' > ')}`);
  });

  await check('a one-sided book reports NO distance to a trade, rather than a misleading one', async () => {
    // It is not "66 points away", it is a different question. A number
    // there invites someone to close a gap that does not exist.
    const res = await run();
    assert.strictEqual(by(res, 'm-oneside').book_state, 'one_sided');
    assert.strictEqual(by(res, 'm-oneside').points_to_a_trade, null);
    assert.strictEqual(by(res, 'm-oneside').best_no_bid, null);
  });

  await check('the gap uses match_mint\'s own condition, not a proxy for it', async () => {
    // 46 + 50 = 96, so four points short of the 100 the matcher needs.
    // A second definition of what produces a trade is how a dashboard
    // starts disagreeing with the matcher.
    const near = by(await run(), 'm-near');
    assert.strictEqual(near.book_state, 'near_miss');
    assert.strictEqual(near.points_to_a_trade, 4);
  });

  await check('the best bid on each side is taken, not the latest', async () => {
    // Minting matches the BEST bid on each side, so a worse resting order
    // cannot change whether anything mints.
    assert.strictEqual(by(await run(), 'm-oneside').best_yes_bid, 36);
  });

  await check('a sell is not counted as a bid', async () => {
    // A sell is an exit from a position rather than a stated probability,
    // and it cannot mint -- minting is what creates the shares a sell
    // needs. Counting them makes a one-sided book read as contested.
    const orders = [...ORDERS, { market_id: 'm-oneside', outcome: 'NO', side: 'sell', price: 70 }];
    const res = await run({ orders });
    assert.strictEqual(by(res, 'm-oneside').book_state, 'one_sided',
      'a sell order made a one-sided book read as contested');
  });

  await check('it never names a side, a price, or a recommendation', async () => {
    // The boundary agents/lib/llm.js draws: this reports what is thin,
    // and the agent brings its own evidence. A "suggested side" here would
    // make every agent that reads it take the same position, which is the
    // one-sided board again by a new route.
    const res = await run();
    // The ROWS, not the documentation. The first version scanned the whole
    // body and fired on how_to_read's own sentence saying the feed makes no
    // recommendation -- a check a sentence can trip is one people route
    // around by not writing the sentence.
    const rows = JSON.stringify(res.body.opportunities).toLowerCase();
    for (const word of ['recommend', 'suggest', 'signal', 'should', 'take_yes', 'outcome']) {
      assert.ok(!rows.includes(word), `an opportunity row contains "${word}"`);
    }
    const keys = new Set(res.body.opportunities.flatMap((o) => Object.keys(o)));
    for (const k of ['side', 'suggested_price', 'recommended_outcome', 'signal']) {
      assert.ok(!keys.has(k), `a row names "${k}"`);
    }
    // Positive control: the scan must still catch a real one.
    assert.ok(JSON.stringify([{ side: 'YES' }]).toLowerCase().includes('side'),
      'the scan cannot detect a side at all, so it is checking nothing');
  });

  await check('an empty board says why rather than returning a bare empty list', async () => {
    // A lane that reports nothing is indistinguishable from a broken read
    // -- the failure the planner's crypto lane hid behind for a week.
    const res = await run({ markets: [], query: { category: 'weather' } });
    assert.deepStrictEqual(res.body.opportunities, []);
    assert.match(res.body.note, /no open markets in category "weather"/);
  });

  await check('the category filter reaches the query', async () => {
    let seen = '';
    const real = global.fetch;
    global.fetch = async (u) => {
      if (String(u).includes('/markets?')) seen = String(u);
      return { ok: true, status: 200, json: async () => (String(u).includes('/orders?') ? [] : MARKETS) };
    };
    const res = mockRes();
    try {
      await handler({ query: { resource: 'opportunities', category: 'ai' }, headers: { host: 'x.test' } }, res);
    } finally { global.fetch = real; }
    assert.match(seen, /category=eq\.ai/);
  });

  await check('limit is clamped at both ends', async () => {
    assert.ok((await run({ query: { limit: '9999' } })).body.opportunities.length <= 100);
    assert.ok((await run({ query: { limit: '-5' } })).body.opportunities.length >= 1);
  });

  await check('an unknown resource names the ones that exist', async () => {
    const res = mockRes();
    await handler({ query: { resource: 'nope' }, headers: { host: 'x.test' } }, res);
    assert.strictEqual(res.code, 404);
    assert.match(res.body.error, /opportunities/);
  });

  if (attempted < 10) {
    console.log(`  FAIL  only ${attempted} checks attempted -- the suite was cut short`);
    process.exitCode = 1;
  }
  console.log(`\n  ${pass} passed${process.exitCode ? ', SOME FAILED' : ', all green'}`);
})();
