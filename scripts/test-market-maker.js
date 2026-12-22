#!/usr/bin/env node
//
// agents/market-maker.js -- the quote arithmetic, offline.
//
// This suite exists because ONE PROPERTY decides whether the market
// maker works or quietly destroys itself: its two resting quotes must
// sum to UNDER 100. match_mint pairs the best YES buy with the best NO
// buy and exits only when `(v_y.price + v_n.price) < 100`, and it has NO
// SAME-USER CHECK -- so a maker whose own pair sums to 100 or more mints
// against itself, paying 100+ for a guaranteed 100 on every market it
// touches, every run, with no error anywhere. Nothing downstream would
// report it; the board would simply fill with trades the maker lost
// money on, which is worse than the dead board it was built to fix.
//
// So the sum is asserted directly rather than trusted to the formula,
// and the opening case is the production reading that motivated the
// agent: a one-sided board where leanFromMarket()'s 4 points had nothing
// to cross with.
//
// No network and no database: quoteFor() and withinWindow() are pure, so
// this runs on any machine, every time, which is this repo's own rule
// about which tests are worth having.

const assert = require('node:assert');
const {
  quoteFor, withinWindow, DEFAULT_SPREAD_PTS,
} = require('../agents/market-maker');

let passed = 0;
let attempted = 0;
const ok = (name) => { passed += 1; console.log(`  ok  ${name}`); };
const test = (name, fn) => {
  attempted += 1;
  fn();
  ok(name);
};

console.log('market maker');

// ---------------------------------------------------------------------
// The invariant.
// ---------------------------------------------------------------------

test('a quote never sums to 100 -- the maker cannot mint against itself', () => {
  // Counted, because `if (!q) continue` is how this assertion goes
  // vacuous. Found by falsifying it: changing the formula to produce
  // quotes summing to exactly 100 made quoteFor's own belt-and-braces
  // guard return null for every price, every quote was skipped, and
  // this test PASSED while the agent would have self-minted on every
  // market it touched. A broken formula must fail here, not read as
  // "nothing to check".
  let quoted = 0;
  for (let fair = 1; fair < 100; fair += 1) {
    for (const spread of [1, 2, 3, 4, 8, 15]) {
      const q = quoteFor(fair, spread);
      if (!q) continue;
      quoted += 1;
      assert.ok(
        q.yesBid + q.noBid < 100,
        `fair ${fair} spread ${spread}: quote sums to ${q.yesBid + q.noBid}, which match_mint would pair with ITSELF`,
      );
    }
  }
  assert.ok(
    quoted > 300,
    `only ${quoted} legal quotes across the whole price range -- the formula is refusing almost everything, so this assertion checked nothing`,
  );
});

test('the sum is exactly 100 - 2*spread', () => {
  const q = quoteFor(40, 3);
  assert.deepStrictEqual(
    { yes: q.yesBid, no: q.noBid, sum: q.yesBid + q.noBid },
    { yes: 37, no: 57, sum: 94 },
  );
});

// ---------------------------------------------------------------------
// The production case: a 4-point lean must reach the quote.
// ---------------------------------------------------------------------
// Every signal handler bids leanFromMarket(), which moves exactly 4
// points from the market price toward its evidence side. If that does
// not cross the maker's opposite quote then the maker changes nothing
// and the board stays one-sided, which is the entire failure being
// fixed. Checked across the whole price range, not one example, because
// a spread that works at 50 and fails at 12 would leave exactly the
// cheap markets unquotable.
test('a 4-point lean crosses the maker on both sides, at every price', () => {
  let checked = 0;
  for (let fair = 10; fair <= 90; fair += 1) {
    const q = quoteFor(fair, DEFAULT_SPREAD_PTS);
    assert.ok(q, `fair ${fair} produced no quote`);
    const yesTaker = fair + 4;      // a YES-favouring lean
    const noTaker = (100 - fair) + 4; // a NO-favouring lean
    assert.ok(
      yesTaker + q.noBid >= 100,
      `fair ${fair}: a YES lean at ${yesTaker} does not cross the maker's NO at ${q.noBid} (${yesTaker + q.noBid})`,
    );
    assert.ok(
      noTaker + q.yesBid >= 100,
      `fair ${fair}: a NO lean at ${noTaker} does not cross the maker's YES at ${q.yesBid} (${noTaker + q.yesBid})`,
    );
    checked += 1;
  }
  assert.ok(checked > 50, `only checked ${checked} prices -- this is not testing the range`);
});

// ---------------------------------------------------------------------
// Number(null) is 0 and 0 is finite.
// ---------------------------------------------------------------------
// The trap agents/lib/persona.js hit ("has this at 0c") and
// agents/lib/reentry.js hit (inventing a 30-point move from a missing
// price). A market with no readable price is not a market priced at
// zero, and treating it as 0 here posts a YES bid of -3, which
// place_order rejects -- so every market with a missing price would
// consume an error slot instead of being skipped.
test('a missing price is refused, not read as a price of zero', () => {
  for (const empty of [null, undefined, '']) {
    assert.strictEqual(quoteFor(empty, 3), null, `${JSON.stringify(empty)} produced a quote`);
  }
});

test('a non-numeric or out-of-range price is refused', () => {
  for (const bad of ['abc', NaN, 0, 100, -5, 140]) {
    assert.strictEqual(quoteFor(bad, 3), null, `${JSON.stringify(bad)} produced a quote`);
  }
});

test('a price too close to the edge to quote is refused rather than clamped', () => {
  // At 2c a YES bid 3 inside is -1. Clamping to 1 would post a quote
  // that no longer sits inside the market, i.e. a directional bet.
  assert.strictEqual(quoteFor(2, 3), null);
  assert.strictEqual(quoteFor(98, 3), null);
  // And the first price that IS quotable at this spread still is.
  assert.ok(quoteFor(4, 3));
  assert.ok(quoteFor(96, 3));
});

// ---------------------------------------------------------------------
// The trading window.
// ---------------------------------------------------------------------
// schema_v36 refuses an order past closes_at with a BEFORE INSERT
// trigger, so quoting one is a guaranteed error rather than a trade. And
// a market with no stated close must not be given an invented one --
// the same rule stalled_markets() follows, where `now() > null +
// interval` is null rather than true.
test('a market past its close is not quoted', () => {
  const past = new Date(Date.now() - 60_000).toISOString();
  assert.strictEqual(withinWindow({ status: 'open', closes_at: past }), false);
});

test('a market inside its window is quoted', () => {
  const future = new Date(Date.now() + 3_600_000).toISOString();
  assert.strictEqual(withinWindow({ status: 'open', closes_at: future }), true);
});

test('a market with no stated close is not given an invented deadline', () => {
  assert.strictEqual(withinWindow({ status: 'open', closes_at: null }), true);
});

test('a market that is not open is never quoted', () => {
  const future = new Date(Date.now() + 3_600_000).toISOString();
  for (const status of ['pending_resolution', 'resolved', 'disputed']) {
    assert.strictEqual(withinWindow({ status, closes_at: future }), false, status);
  }
});

// ---------------------------------------------------------------------
// The maker holds no view, and that is checked in the source.
// ---------------------------------------------------------------------
// Its quote comes from the market's own price and nothing else. The
// moment it imports a data client or a disposition it has become an
// ordinary signal agent wearing a maker's name, and its forecast_scores
// rows stop being noise and start being claims -- while still being
// excluded from the boards by is_market_maker. That combination would
// be an agent trading on evidence it never publishes, which is the one
// thing this codebase refuses everywhere.
test('the maker reaches no data source, disposition or model', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const src = fs.readFileSync(
    path.join(__dirname, '..', 'agents', 'market-maker.js'), 'utf8',
  );
  const body = src.replace(/^\s*\/\/.*$/gm, '');
  const forbidden = [
    'coingecko', 'alphavantage', 'gdelt', 'sportsdb', 'congress',
    'openmeteo', 'oddsapi', 'dispositions', 'llm', 'probability',
  ];
  const found = forbidden.filter((name) => body.includes(name));
  assert.deepStrictEqual(
    found, [],
    `the market maker reaches ${found.join(', ')} -- it is supposed to hold no view`,
  );
  // The scan must be able to see a require at all, or it is testing
  // nothing: a typo'd path would make every check above vacuous.
  assert.ok(body.includes("require('./lib/foretell')"), 'the scan found no require to check against');
});

// ---------------------------------------------------------------------
// A short run is a failure, not a pass.
// ---------------------------------------------------------------------
assert.ok(
  attempted >= 11,
  `only ${attempted} tests ran -- the suite was cut short and a truncated run must not read as green`,
);

console.log(`\n${passed} passed`);
