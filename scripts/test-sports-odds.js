// scripts/test-sports-odds.js
//
// The sports lane's second evidence source: a de-vigged bookmaker line.
//
// The suite opens on the case that would be catastrophic and silent --
// mapping the bookmaker's outcome names onto the wrong side of the fixture.
// A market here asks "Will HOME beat AWAY", so an inverted map does not
// error: the agent bids the opposite side with full confidence, argues it in
// a public thesis, and writes the inverted number into forecast_scores as
// its own stated probability. That is the threshold-polarity bug's shape, so
// it gets the treatment that bug earned -- the exact adversarial case first,
// and a refusal asserted wherever certainty is not available.

const assert = require('assert');
const { matchOutcomes, similarity, normalize } = require('../agents/lib/teammatch');
const { devig } = require('../lib/devig');
const { h2hFromBookmaker, priceOf, h2hOdds } = require('../agents/lib/oddsapi');

let failed = 0;
function test(name, fn) {
  try { fn(); console.log(`  ok  ${name}`); }
  catch (e) { failed++; console.log(`FAIL  ${name}\n      ${e.message}`); }
}
async function atest(name, fn) {
  try { await fn(); console.log(`  ok  ${name}`); }
  catch (e) { failed++; console.log(`FAIL  ${name}\n      ${e.message}`); }
}

(async () => {

console.log('\nthe mapping that must never be guessed');

// THE case. Both clubs share a token, both play in the same league, so a
// fixture list containing both is ordinary rather than contrived. A
// substring or token-overlap matcher picks either one happily.
test('the Manchester derby maps to the right side of the fixture', () => {
  const r = matchOutcomes('Manchester United', 'Manchester City',
    ['Manchester City', 'Draw', 'Manchester United']);
  assert.strictEqual(r.refused, undefined, `refused a mapping it should have made: ${r.refused}`);
  assert.strictEqual(r.homeIndex, 2,
    `home mapped to index ${r.homeIndex} -- an inverted map publishes the opposite side with full confidence`);
  assert.strictEqual(r.awayIndex, 0, `away mapped to index ${r.awayIndex}`);
});

// Position is never a fallback. A bookmaker may list outcomes in any order,
// and "index 0 is the home side" is exactly the silent inversion above.
test('order is never assumed -- the same fixture listed the other way round still maps correctly', () => {
  const a = matchOutcomes('Everton', 'Arsenal', ['Everton', 'Draw', 'Arsenal']);
  const b = matchOutcomes('Everton', 'Arsenal', ['Arsenal', 'Draw', 'Everton']);
  assert.strictEqual(a.homeIndex, 0);
  assert.strictEqual(b.homeIndex, 2, 'the matcher fell back to position rather than reading the names');
});

test('a real abbreviation still matches', () => {
  const r = matchOutcomes('Manchester United', 'Everton', ['Man United', 'Draw', 'Everton']);
  assert.strictEqual(r.homeIndex, 0, `"Man United" did not match "Manchester United": ${r.refused || ''}`);
});

test('a club suffix is noise, but United and City are not', () => {
  assert.strictEqual(similarity('FC Barcelona', 'Barcelona'), 1,
    'a club affix was treated as distinguishing');
  assert.ok(similarity('Manchester United', 'Manchester City') < 0.6,
    'United and City were treated as interchangeable noise -- that is the derby inversion');
});

test('an ambiguous name is refused rather than guessed', () => {
  const r = matchOutcomes('Manchester United', 'Everton', ['Manchester', 'Draw', 'Everton']);
  assert.ok(r.refused, 'a bare "Manchester" was confidently assigned to one of two Manchester clubs');
  assert.strictEqual(r.homeIndex, undefined);
});

test('two teams collapsing onto one outcome is refused', () => {
  const r = matchOutcomes('Arsenal', 'Arsenal', ['Arsenal', 'Draw', 'Chelsea']);
  assert.ok(r.refused, 'both sides mapped to the same outcome and it was accepted');
  assert.ok(/same outcome|almost equally/.test(r.refused), `unexpected reason: ${r.refused}`);
});

test('a fixture with no names at all is refused, not defaulted', () => {
  assert.ok(matchOutcomes('', 'Everton', ['Arsenal', 'Everton']).refused);
  assert.ok(matchOutcomes('Arsenal', null, ['Arsenal', 'Everton']).refused);
});

console.log('\na de-vigged 1X2 line is a probability this market can use');

// A market here asks "Will HOME beat AWAY" -- YES is a home win and a draw
// resolves it NO -- so P(YES) is the de-vigged home probability directly,
// with no stand-in confidence invented. This asserts the whole chain:
// prices -> devig -> name map -> P(YES).
test('P(YES) is the de-vigged home probability, and the book sums to exactly 1', () => {
  const names = ['Arsenal', 'Draw', 'Everton'];
  const prices = [2.10, 3.40, 3.80];            // a real 103.35% book
  const map = matchOutcomes('Arsenal', 'Everton', names);
  const fair = devig(prices, { method: 'shin' });

  const sum = fair.probabilities.reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(sum - 1) < 1e-9, `de-vigged probabilities sum to ${sum}, not 1`);
  assert.ok(fair.overround > 0.03 && fair.overround < 0.04,
    `expected a ~3.35% overround on this book, got ${(fair.overround * 100).toFixed(2)}%`);

  const pYes = fair.probabilities[map.homeIndex] * 100;
  assert.ok(pYes > 44 && pYes < 48, `P(YES) came out at ${pYes.toFixed(2)}%, expected ~46%`);
});

// The inversion check. A home favourite must read above even money and an
// away favourite below it. If the name map or the index ever flips, this is
// the assertion that says so in one line.
test('a home favourite reads above even money and an away favourite below it', () => {
  const names = ['Arsenal', 'Draw', 'Everton'];
  const homeFav = devig([1.40, 4.50, 8.00], { method: 'shin' });
  const awayFav = devig([8.00, 4.50, 1.40], { method: 'shin' });
  const map = matchOutcomes('Arsenal', 'Everton', names);

  const pHomeFav = homeFav.probabilities[map.homeIndex] * 100;
  const pAwayFav = awayFav.probabilities[map.homeIndex] * 100;
  assert.ok(pHomeFav > 60, `a heavy home favourite priced P(YES) at ${pHomeFav.toFixed(1)}% -- the map is inverted`);
  assert.ok(pAwayFav < 20, `a heavy away favourite priced P(YES) at ${pAwayFav.toFixed(1)}% -- the map is inverted`);
});

console.log('\nthe parser refuses rather than inventing');

test('a price that cannot be read is null, never 0', () => {
  // Number(null) is 0 and 0 is finite -- the trap persona.js and reentry.js
  // each hit. A decimal odd of 0 de-vigs to an infinite probability.
  assert.strictEqual(priceOf({ price: 0 }), null, 'a zero price was accepted as a real one');
  assert.strictEqual(priceOf({ price: null }), null);
  assert.strictEqual(priceOf({}), null);
  assert.strictEqual(priceOf({ price: '2.5' }), 2.5, 'a numeric string price was discarded');
});

test('a book with a hole in it is dropped whole, not de-vigged partially', () => {
  const bk = { title: 'Example', markets: [{ key: 'h2h', outcomes: [
    { name: 'Arsenal', price: 2.1 }, { name: 'Draw', price: null }, { name: 'Everton', price: 3.8 },
  ] }] };
  assert.strictEqual(h2hFromBookmaker(bk), null,
    'two of three outcomes were de-vigged, which invents a margin that is not there');
});

test('an alternative field spelling still parses', () => {
  const bk = { key: 'alt', market: { market_key: '1x2', runners: [
    { team: 'Arsenal', odds: 2.1 }, { team: 'Draw', odds: 3.4 }, { team: 'Everton', odds: 3.8 },
  ] } };
  const parsed = h2hFromBookmaker(bk);
  assert.ok(parsed, 'a documented alternative spelling failed to parse at all');
  assert.deepStrictEqual(parsed.names, ['Arsenal', 'Draw', 'Everton']);
});

await atest('events returned but none parsed THROWS rather than reporting a quiet league', async () => {
  const real = global.fetch;
  global.fetch = async () => ({
    ok: true, status: 200,
    json: async () => [{ totally: 'different', shape: true }, { also: 'unrecognised' }],
    text: async () => '[]',
  });
  try {
    await h2hOdds('soccer_epl', 'k');
    throw new Error('a shape change was reported as "no fixtures are priced"');
  } catch (e) {
    assert.ok(/none parsed|shape may have changed/.test(e.message), `unexpected error: ${e.message}`);
  } finally { global.fetch = real; }
});

await atest('a genuinely empty league is an empty list, not an error', async () => {
  const real = global.fetch;
  global.fetch = async () => ({ ok: true, status: 200, json: async () => [], text: async () => '[]' });
  try {
    const out = await h2hOdds('soccer_epl', 'k');
    assert.deepStrictEqual(out, [], 'an out-of-season league was treated as a parse failure');
  } finally { global.fetch = real; }
});

// Asking three times cannot fix a bad key. Stubbing fetch here makes a
// claim about OUR retry loop -- how many times it calls -- not about what a
// remote system accepts, which is the distinction schema_v53's mock got
// wrong and the weather suite's own stubs are justified by.
await atest('a non-retryable status is not retried', async () => {
  const real = global.fetch;
  let calls = 0;
  global.fetch = async () => { calls++; return { ok: false, status: 401, text: async () => 'bad key', json: async () => ({}) }; };
  try {
    await h2hOdds('soccer_epl', 'k').then(
      () => { throw new Error('a 401 resolved'); },
      () => {});
    assert.strictEqual(calls, 1, `a 401 was retried ${calls} times -- three times as long to report the same thing`);
  } finally { global.fetch = real; }
});

await atest('a retryable status IS retried before giving up', async () => {
  const real = global.fetch;
  let calls = 0;
  global.fetch = async () => { calls++; return { ok: false, status: 503, text: async () => 'later', json: async () => ({}) }; };
  try {
    await h2hOdds('soccer_epl', 'k').catch(() => {});
    assert.ok(calls > 1, 'a 503 was surfaced on the first attempt rather than retried');
  } finally { global.fetch = real; }
});

console.log('\nthe request budget is spent the way the arithmetic allows');

const rawHandler = require('fs').readFileSync(
  require('path').join(__dirname, '..', 'agents', 'sports-odds-signal.js'), 'utf8');

// Comments stripped FIRST. The header explains the budget arithmetic in
// prose, so an unstripped scan reads the sentence rather than the code --
// which is how test-personas.js fired on a comment and how the aviation
// cadence check passed on the workflow's own explanation of itself. A check
// a sentence can satisfy is not checking anything.
const handlerSrc = rawHandler
  .replace(/\/\*[\s\S]*?\*\//g, ' ')
  .split('\n').map((l) => l.replace(/\/\/.*$/, '')).join('\n');

// And the stripping must not quietly remove the thing being looked for:
// a positive control, the same shape test-personas.js needed.
// The control keys on something that is unambiguously CODE and always
// present, never on the token the assertions below look for. Keying it on
// that token makes a genuine removal report as a stripping bug, which sends
// a reader to debug this file instead of the handler -- found by
// falsification, by deleting the hour gate and reading what it said.
if (!/module\.exports/.test(handlerSrc)) {
  console.log('FAIL  comment stripping ate the handler body -- this suite is reading nothing');
  process.exit(1);
}

test('the handler gates on an hour cycle rather than running every hour', () => {
  // 500 credits a month. Hourly is ~720 and over budget; every second hour
  // is ~360 and fits. Without this the agent quietly exhausts the month.
  assert.ok(/active_hour_mod/.test(handlerSrc),
    'no hour gate in the handler code (only, at most, in its comments) -- '
    + 'running hourly spends ~720 calls against a 500-credit month');
  const m = handlerSrc.match(/active_hour_mod\s*\?\?\s*(\d+)/);
  assert.ok(m, 'active_hour_mod appears in the code but with no readable default');
  assert.ok(Number(m[1]) >= 2,
    `the default cadence is every ${m[1]} hour(s): ${Math.round(24 * 30 / Number(m[1]))} calls a month against a 500-credit budget`);
});

test('one odds call serves every market in the run', () => {
  // Per-market would multiply the credit cost by the board size for data
  // the provider already returned in full.
  const loopStart = handlerSrc.indexOf('for (const m of markets)');
  assert.ok(loopStart > 0, 'could not find the per-market loop');
  assert.ok(handlerSrc.indexOf('await h2hOdds(') < loopStart,
    'the odds call sits inside the per-market loop -- N markets would cost N credits');
  assert.strictEqual((handlerSrc.match(/await h2hOdds\(/g) || []).length, 1,
    'more than one odds call per run');
});

test('the handler never decides for itself', () => {
  // dispositions.js is the only thing that picks a side, a price or a size.
  assert.ok(/DISPOSITIONS\[/.test(handlerSrc), 'the handler does not route its decision through dispositions.js');
  assert.ok(/strengthToOrder\(/.test(handlerSrc), 'the handler sizes its own order rather than using strengthToOrder');
  assert.ok(!/outcome\s*[:=]\s*['"](YES|NO)['"]/.test(handlerSrc),
    'the handler hardcodes an outcome somewhere instead of taking the disposition call');
});

console.log(failed ? `\n${failed} FAILED\n` : '\nall green\n');
process.exit(failed ? 1 : 0);
})();
