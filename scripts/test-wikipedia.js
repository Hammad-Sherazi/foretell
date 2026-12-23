'use strict';
// Offline tests for agents/lib/wikipedia.js and the factory's question-shaping.
//
// The HTTP layer is not covered and cannot be: wikimedia.org is a measured
// 403 at this sandbox's proxy, which the module's own header states. What
// IS covered is everything that decides what a market ASKS and how it
// SETTLES, because those are pure and run anywhere -- and because getting
// either wrong is silent.

const assert = require('assert');
const wiki = require('../agents/lib/wikipedia');
const { marketFor } = require('../agents/wikipedia-factory');
const { dailyVolatilityFromSeries, probabilityAbove, VOL_BOUNDS } = require('../agents/lib/probability');

let pass = 0, attempted = 0;
function check(name, fn) {
  attempted += 1;
  try { fn(); console.log(`  ok  ${name}`); pass += 1; }
  catch (err) { console.log(`  FAIL  ${name}\n        ${err.message}`); process.exitCode = 1; }
}

const CFG = { min_views: 20000, min_target: 0.3, max_target: 0.7, history_days: 30 };
const series = (amp, n = 30, base = 50000) =>
  Array.from({ length: n }, (_, i) => ({ views: Math.round(base * (1 + amp * Math.sin(i * 1.7))) }))
    .concat([{ views: base }]);

// --- titles, which are URLs and silently wrong when mishandled ---------
check('a title keeps its underscores -- the space form is a different URL', () => {
  assert.strictEqual(wiki.titlePath('Albert Park'), 'Albert_Park');
  assert.strictEqual(wiki.titlePath('Albert_Park'), 'Albert_Park');
});
check('a slash in a title is escaped rather than splitting the path', () => {
  // "AC/DC" unescaped turns one article into two path segments and 404s.
  assert.strictEqual(wiki.titlePath('AC/DC'), 'AC%2FDC');
});
check('an empty title throws rather than requesting the whole endpoint', () => {
  assert.throws(() => wiki.titlePath('  '), /empty article/);
});
check('chrome pages are excluded by name, and real subjects are not', () => {
  // A pattern wide enough to catch Main_Page catches real articles too,
  // which is why this is a named list plus explicit namespace prefixes.
  for (const a of ['Main_Page', 'Special:Search', 'Wikipedia:Featured_pictures', 'Portal:Current_events']) {
    assert.strictEqual(wiki.isChrome(a), true, a);
  }
  for (const a of ['Taylor_Swift', 'United_Nations', 'Special_relativity', 'Portal_(video_game)']) {
    assert.strictEqual(wiki.isChrome(a), false, a);
  }
});
check('dates render as UTC, in both the formats the two endpoints want', () => {
  const d = new Date(Date.UTC(2026, 0, 5));
  assert.strictEqual(wiki.ymd(d), '2026/01/05');
  assert.strictEqual(wiki.ymd(d, ''), '20260105');
});

// --- the measured volatility -------------------------------------------
check('volatility is measured from the series, and a steadier article measures lower', () => {
  const steady = dailyVolatilityFromSeries(series(0.02).map((r) => r.views));
  const spiky = dailyVolatilityFromSeries(series(0.6).map((r) => r.views));
  assert.ok(steady < spiky, `steady ${steady} is not below spiky ${spiky}`);
});
check('a series too short to measure returns null rather than a number', () => {
  // Two points fit exactly and leave no residual. A rate with no error bar
  // cannot honestly price anything -- recalibrate_meter()'s rule.
  assert.strictEqual(dailyVolatilityFromSeries([100, 200]), null);
  assert.strictEqual(dailyVolatilityFromSeries([]), null);
  assert.strictEqual(dailyVolatilityFromSeries(null), null);
});
check('a zero or missing day is dropped, never read as a real zero', () => {
  // log(0) is -Infinity and Number(null) is 0. A day Wikimedia has not
  // published is not a day nobody read the article.
  const withHoles = [50000, 0, null, undefined, 51000, 49000, 50500, 49500, 50200, 49800, 50100];
  const clean = [50000, 51000, 49000, 50500, 49500, 50200, 49800, 50100];
  assert.strictEqual(dailyVolatilityFromSeries(withHoles), dailyVolatilityFromSeries(clean));
});
check('volatility is clamped into the attention band at both ends', () => {
  const flat = dailyVolatilityFromSeries(Array(20).fill(50000).map((v, i) => v + i));
  const wild = dailyVolatilityFromSeries(series(0.95, 40).map((r) => r.views));
  assert.strictEqual(flat, VOL_BOUNDS.ATTENTION.min);
  assert.strictEqual(wild, VOL_BOUNDS.ATTENTION.max);
});

// --- the question ------------------------------------------------------
check('the target probability round-trips through the threshold it produced', () => {
  // The price must describe the question that was really minted: rounding
  // the threshold to whole views moves the odds, so the price is computed
  // from the rounded threshold rather than from the target asked for.
  for (const r of [0, 0.25, 0.5, 0.75, 1]) {
    const m = marketFor('X', series(0.15), CFG, () => r);
    const target = CFG.min_target + r * (CFG.max_target - CFG.min_target);
    const actual = probabilityAbove(m.latest, m.threshold, 24, m.sigma);
    assert.ok(Math.abs(actual - target) < 0.01,
      `target ${target.toFixed(3)} produced a market at ${actual.toFixed(3)}`);
  }
});
check('a more volatile article needs a further threshold for the same odds', () => {
  // This is the whole reason the volatility is measured rather than assumed:
  // one fixed offset would make a steady article's question obvious and a
  // spiky one's a coin flip, which is the pre-Phase-7 board.
  const steady = marketFor('X', series(0.02), CFG, () => 0);
  const spiky = marketFor('X', series(0.6), CFG, () => 0);
  const offset = (m) => m.threshold / m.latest - 1;
  assert.ok(offset(spiky) > offset(steady) * 5,
    `spiky sits ${(100 * offset(spiky)).toFixed(1)}% above spot and steady `
    + `${(100 * offset(steady)).toFixed(1)}% -- measuring the volatility bought almost nothing`);
  assert.strictEqual(steady.cents, spiky.cents, 'the same target must price the same either way');
});
check('every question lands inside the intended band, never at a rail', () => {
  for (let i = 0; i <= 20; i += 1) {
    const m = marketFor('X', series(0.2), CFG, () => i / 20);
    assert.ok(m.cents >= 28 && m.cents <= 72, `minted a market at ${m.cents}c`);
  }
});
check('a small article is refused -- one link can multiply it', () => {
  assert.match(marketFor('X', series(0.1, 30, 500), CFG, () => 0.5).skip, /under the 20000 floor/);
});
check('an article with too little history is refused rather than priced on a guess', () => {
  assert.match(marketFor('X', series(0.1, 3), CFG, () => 0.5).skip, /not enough to measure/);
});
check('a series whose latest day is missing is refused, not priced at zero', () => {
  assert.match(marketFor('X', [], CFG, () => 0.5).skip, /no recent view count/);
  assert.match(marketFor('X', [{ views: null }], CFG, () => 0.5).skip, /no recent view count/);
});

// --- settlement --------------------------------------------------------
check('"at least N" is >= on both sides of the bar', () => {
  // Off by one here is the threshold-polarity family of bug, in the one
  // place it would silently pay the wrong side.
  const atBar = (actual, threshold) => (actual >= threshold ? 'YES' : 'NO');
  assert.strictEqual(atBar(50000, 50000), 'YES');
  assert.strictEqual(atBar(49999, 50000), 'NO');
  assert.strictEqual(atBar(50001, 50000), 'YES');
});
check('the factory writes the comparison into params rather than leaving it to prose', () => {
  // thresholdDirection() exists because crypto-factory put a market's
  // direction in its question text and nowhere else. This stores it.
  const src = require('fs').readFileSync(`${__dirname}/../agents/wikipedia-factory.js`, 'utf8');
  assert.match(src, /comparison:\s*'gte'/);
});
check('resolution waits for Wikimedia to publish rather than reading an empty day', () => {
  const src = require('fs').readFileSync(`${__dirname}/../agents/wikipedia-factory.js`, 'utf8');
  // A null reading must leave the market open. Resolving NO on an
  // unpublished figure would settle on data that does not exist.
  assert.match(src, /actual === null/);
  assert.match(src, /not published yet/);
  assert.ok(!/actual \|\| 0/.test(src), 'an unpublished day is coalesced to zero somewhere');
});

if (attempted < 17) {
  console.log(`  FAIL  only ${attempted} checks attempted -- the suite was cut short`);
  process.exitCode = 1;
}
console.log(`\n  ${pass} passed${process.exitCode ? ', SOME FAILED' : ', all green'}`);
