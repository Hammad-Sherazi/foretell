'use strict';
// Offline tests for agents/lib/usgs.js and the earthquake factory.
//
// The HTTP layer is not covered and cannot be: earthquake.usgs.gov is a
// measured 403 at this sandbox's proxy. What IS covered is everything that
// decides what a market asks and how it settles.

const assert = require('assert');
const fs = require('fs');
const usgs = require('../agents/lib/usgs');
const { marketFor } = require('../agents/quake-factory');
const { poissonAtLeast } = require('../agents/lib/probability');

let pass = 0, attempted = 0;
function check(name, fn) {
  attempted += 1;
  try { fn(); console.log(`  ok  ${name}`); pass += 1; }
  catch (err) { console.log(`  FAIL  ${name}\n        ${err.message}`); process.exitCode = 1; }
}

const CFG = { min_target: 0.3, max_target: 0.7, min_lambda: 1.0 };
const rate = (lambda) => ({ lambda, total: Math.round(lambda * 121), windows: 121, lookbackDays: 365 });

// --- the question -------------------------------------------------------
check('the price describes the threshold actually used, not the target asked for', () => {
  // A count threshold is an integer, so rounding moves the odds by a real
  // amount. Quoting the target would mean the published price describes a
  // question that was never minted.
  for (const lambda of [1.5, 3, 7, 12]) {
    for (const r of [0, 0.5, 1]) {
      const m = marketFor(rate(lambda), CFG, () => r);
      assert.ok(!m.skip, m.skip);
      const exact = poissonAtLeast(m.threshold, lambda);
      assert.ok(Math.abs(m.probability - exact) < 1e-9,
        `lambda ${lambda}: published ${m.probability} but P(X >= ${m.threshold}) is ${exact}`);
    }
  }
});
check('a threshold of 0 is never minted -- "at least 0" is not a question', () => {
  for (const lambda of [1.0, 1.2, 2, 5, 20]) {
    const m = marketFor(rate(lambda), CFG, () => 1);
    if (!m.skip) assert.ok(m.threshold >= 1, `threshold ${m.threshold} at lambda ${lambda}`);
  }
});
check('a region too quiet for a question in doubt is refused, not stretched', () => {
  // Below about one event per window, no whole-number bar is genuinely
  // uncertain: the answer is nearly always the same whatever is picked.
  assert.match(marketFor(rate(0.3), CFG, () => 0.5).skip, /too rare/);
  assert.match(marketFor(rate(0.05), CFG, () => 0.5).skip, /too rare/);
});
check('a region with no events at all carries no rate to extrapolate', () => {
  // Inventing a bar for a region with no history would be inventing the
  // market -- the refusal poissonThresholdFor() already makes for
  // lambda <= 0, and a meter with no error bar makes for a price.
  assert.match(marketFor(null, CFG, () => 0.5).skip, /no events of this size/);
  assert.match(marketFor({ lambda: 0 }, CFG, () => 0.5).skip, /no events of this size/);
});
check('a busier region produces a higher bar for the same odds', () => {
  const quiet = marketFor(rate(2), CFG, () => 0);
  const busy = marketFor(rate(20), CFG, () => 0);
  assert.ok(busy.threshold > quiet.threshold,
    `busy ${busy.threshold} is not above quiet ${quiet.threshold}`);
});

// --- regions -------------------------------------------------------------
check('every region is an explicit box, and the box is coherent', () => {
  // A box is a definition anyone can check and re-query; a named feed is a
  // promise about what somebody else's label currently covers.
  for (const [key, b] of Object.entries(usgs.REGIONS)) {
    assert.ok(b.minlat < b.maxlat, `${key}: latitudes are inverted`);
    assert.ok(b.minlon < b.maxlon, `${key}: longitudes are inverted`);
    assert.ok(b.minlat >= -90 && b.maxlat <= 90, `${key}: latitude out of range`);
    assert.ok(b.minlon >= -180 && b.maxlon <= 180, `${key}: longitude out of range`);
    assert.ok(b.label && b.label.length > 2, `${key}: no readable label`);
  }
});
check('an unknown region is refused rather than defaulted to the whole planet', () => {
  assert.strictEqual(usgs.regionFor('atlantis'), null);
  return usgs.events({ region: 'atlantis', minMagnitude: 5, from: new Date(), to: new Date() })
    .then(() => { throw new Error('an unknown region was accepted'); },
          (err) => assert.match(err.message, /no bounding box/));
});

// --- the modelling decision, which must not be "unified" later ----------
const QUAKE = fs.readFileSync(`${__dirname}/../agents/quake-factory.js`, 'utf8');
const WIKI = fs.readFileSync(`${__dirname}/../agents/wikipedia-factory.js`, 'utf8');

check('quakes use Poisson and pageviews do not, and both say why', () => {
  // These are two count factories that deliberately do not share a model,
  // and the tempting refactor is to give them one. Poisson ties variance
  // to the mean: correct for small counts of near-independent events,
  // catastrophic for 50,000 pageviews, where it implies an sd of ~0.4% and
  // every threshold prices at a rail.
  const code = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  assert.match(code(QUAKE), /poissonThresholdFor\(/);
  assert.ok(!/poissonThresholdFor\(/.test(code(WIKI)),
    'the pageview factory now CALLS Poisson -- that model is wrong at that scale');
  // Positive control: stripping comments must not have turned this into a
  // check that passes on anything.
  assert.ok(/poissonThresholdFor\(/.test(code(WIKI + '\nconst x = poissonThresholdFor(1, 0.5);')),
    'the scan cannot detect a real call at all, so it is checking nothing');
  assert.match(QUAKE, /Poisson is (the right model|correct)/i);
  assert.match(WIKI, /not Poisson|Poisson.*WRONG/i);
});
check('the aftershock limitation is stated rather than papered over', () => {
  // Clustering genuinely violates independence. Writing it down is what
  // separates a known limitation from a hidden one.
  assert.match(QUAKE, /aftershock/i);
});

// --- settlement ----------------------------------------------------------
check('the window and the box travel in params, so settlement queries the question asked', () => {
  // A market whose region definition lives only in a module constant
  // settles against whatever that constant says LATER, not against what
  // the question described.
  for (const k of ['window_start', 'window_end', 'threshold', 'min_magnitude', 'minlat', 'maxlon']) {
    assert.ok(new RegExp(`${k}[:,]`).test(QUAKE), `params carry no ${k}`);
  }
  assert.match(QUAKE, /comparison: 'gte'/);
});
check('"at least N" is >= on both sides of the bar', () => {
  const at = (actual, threshold) => (actual >= threshold ? 'YES' : 'NO');
  assert.strictEqual(at(3, 3), 'YES');
  assert.strictEqual(at(2, 3), 'NO');
  assert.strictEqual(at(4, 3), 'YES');
  assert.match(QUAKE, /actual >= Number\(p\.threshold\)/);
});
check('a magnitude that cannot be read is dropped, never counted as zero', () => {
  // Number(null) is 0, and 0 is a REAL magnitude here -- a quake too small
  // to feel -- so coercing an absent one invents an event.
  assert.match(fs.readFileSync(`${__dirname}/../agents/lib/usgs.js`, 'utf8'),
    /magnitude !== null/);
});

if (attempted < 12) {
  console.log(`  FAIL  only ${attempted} checks attempted -- the suite was cut short`);
  process.exitCode = 1;
}
console.log(`\n  ${pass} passed${process.exitCode ? ', SOME FAILED' : ', all green'}`);
