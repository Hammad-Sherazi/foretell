// scripts/test-moltbook-claims.js
//
// Tests for the Moltbook claim parser in agents/moltbook-bridge.js.
//
//   node scripts/test-moltbook-claims.js
//
// What went wrong: the parser took the first coin appearing ANYWHERE in
// a post, in the order COIN_PATTERNS happened to be written, regardless
// of which coin the dollar figure belonged to. It also had no magnitude
// suffix beyond "k". So real posts produced markets like "Will BTC be
// above $1" (from "Bitcoin to hit $1.5M") -- questions with no question
// in them. The bridge then bought each at 55 and had the result written
// into forecast_scores, inflating its own Standing with forecasts that
// carried no uncertainty at all.
//
// Every case below is a post shape the old parser got wrong, plus the
// ordinary ones that must keep working.

const assert = require('assert');
const { extractClaim, isTradeableClaim } = require('../agents/moltbook-bridge');

// Representative spot prices, so "is this claim already settled" is a
// concrete question rather than an abstract one.
const SPOT = { bitcoin: 76000, ethereum: 2400, solana: 99 };

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (e) {
    console.error(`FAIL  ${name}`);
    console.error(`      ${e.message}`);
    process.exitCode = 1;
  }
}

console.log('\nthe coin belongs to the number, not to the post');

test('a coin mentioned earlier does not steal another coin\'s claim', () => {
  // Old behaviour: BTC at $5,000 -- trivially YES with BTC near $76k.
  const c = extractClaim('BTC is pumping today. ETH will hit $5k by Friday');
  assert.strictEqual(c.symbol, 'ETH', 'the $5k belongs to ETH');
  assert.strictEqual(c.threshold, 5000);
  assert.strictEqual(c.isAbove, true);
});

test('with two coins and two figures, the nearer one wins', () => {
  // Old behaviour: BTC below $150 -- trivially NO.
  const c = extractClaim('SOL under $150 is a buy, BTC above $100k still');
  assert.strictEqual(c.symbol, 'SOL');
  assert.strictEqual(c.threshold, 150);
  assert.strictEqual(c.isAbove, false);
});

console.log('\nmagnitude suffixes');

test('k, m and b are all understood', () => {
  assert.strictEqual(extractClaim('ETH will hit $5k').threshold, 5000);
  assert.strictEqual(extractClaim('Bitcoin to hit $1.5M by 2030').threshold, 1500000);
  assert.strictEqual(extractClaim('BTC above $2b market cap day').threshold, 2000000000);
});

test('a bare number keeps its value', () => {
  assert.strictEqual(extractClaim('ETH will hit $5,000 next month').threshold, 5000);
  assert.strictEqual(extractClaim('SOL under $80 soon').threshold, 80);
});

test('"by" is not read as billions', () => {
  // The suffix group sits flush against the digits precisely so that
  // "$150 by Friday" cannot be read as $150,000,000,000.
  const c = extractClaim('BTC above $150 by Friday');
  assert.strictEqual(c.threshold, 150, 'the "b" of "by" must not multiply');
});

console.log('\nclaims with no uncertainty left are refused');

test('an absurdly low threshold is rejected', () => {
  const c = { coinId: 'bitcoin', symbol: 'BTC', threshold: 1, isAbove: true };
  assert.strictEqual(isTradeableClaim(c, SPOT.bitcoin), false, '"BTC above $1" is already answered');
});

test('an absurdly high threshold is rejected', () => {
  const c = extractClaim('Bitcoin to hit $1.5M by 2030');
  assert.strictEqual(isTradeableClaim(c, SPOT.bitcoin), false, '$1.5M against $76k spot is already answered');
});

test('a genuine, uncertain call survives', () => {
  // ETH at $2,400 reaching $5,000 is a real claim someone could be wrong
  // about -- exactly what the bridge exists to capture.
  const eth = extractClaim('ETH will hit $5,000 next month');
  assert.strictEqual(isTradeableClaim(eth, SPOT.ethereum), true);

  const btc = extractClaim('BTC above $100k by year end');
  assert.strictEqual(isTradeableClaim(btc, SPOT.bitcoin), true);

  const sol = extractClaim('SOL under $80 soon');
  assert.strictEqual(isTradeableClaim(sol, SPOT.solana), true);
});

test('a missing or nonsensical spot price refuses the claim', () => {
  const c = extractClaim('ETH will hit $5,000 next month');
  assert.strictEqual(isTradeableClaim(c, 0), false);
  assert.strictEqual(isTradeableClaim(c, undefined), false);
  assert.strictEqual(isTradeableClaim(null, SPOT.ethereum), false);
});

console.log('\nnon-claims stay non-claims');

test('no direction word means no claim', () => {
  assert.strictEqual(extractClaim('BTC is at $76,000 right now'), null);
});

test('no coin means no claim', () => {
  assert.strictEqual(extractClaim('Gold will hit $5,000 next month'), null);
});

test('no figure means no claim', () => {
  assert.strictEqual(extractClaim('ETH is going way above where it is now'), null);
});

test('empty input is handled', () => {
  assert.strictEqual(extractClaim(''), null);
  assert.strictEqual(extractClaim(null), null);
});

console.log(`\n${passed} passed${process.exitCode ? ', SOME FAILED' : ', all green'}\n`);
