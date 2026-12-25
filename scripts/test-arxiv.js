'use strict';
// Offline tests for agents/lib/arxiv.js and the AI factory.
//
// The HTTP layer is not covered and cannot be: export.arxiv.org is
// unreachable from this sandbox. What IS covered is the query that gets
// built, the one field that gets read out of the response, and the gate
// that decides whether a question is worth minting.

const assert = require('assert');
const fs = require('fs');
const arxiv = require('../agents/lib/arxiv');
const { marketFor, subjects } = require('../agents/arxiv-factory');
const { poissonAtLeast } = require('../agents/lib/probability');

let pass = 0, attempted = 0;
function check(name, fn) {
  attempted += 1;
  try { fn(); console.log(`  ok  ${name}`); pass += 1; }
  catch (err) { console.log(`  FAIL  ${name}\n        ${err.message}`); process.exitCode = 1; }
}

const FROM = new Date(Date.UTC(2026, 11, 16, 0, 0));
const TO = new Date(Date.UTC(2026, 11, 23, 0, 0));
const CFG = { min_target: 0.3, max_target: 0.7, min_lambda: 5, terms: [] };
const rate = (lambda) => ({ lambda, total: Math.round(lambda * 26), windows: 26, lookbackDays: 180 });

// --- the query, which is silently wrong when mishandled ----------------
check('a window renders as arXiv wants it, in UTC', () => {
  assert.strictEqual(arxiv.stamp(FROM), '202612160000');
  // Built by hand rather than sliced from toISOString(), so an upstream
  // format change fails here instead of producing a plausible wrong window.
  assert.strictEqual(arxiv.stamp(new Date(Date.UTC(2026, 0, 5, 9, 7))), '202601050907');
});
check('a multi-word term is quoted as one phrase', () => {
  // Unquoted, "language model" becomes an OR across two very common words
  // and the count stops meaning anything.
  const q = arxiv.buildQuery({ category: 'cs.LG', term: 'language model', from: FROM, to: TO });
  assert.ok(q.includes('all:"language model"'), q);
});
check('an unknown category is refused rather than queried', () => {
  // A typo returns zero results, which reads as nobody working on it --
  // the one claim a count must never make by accident.
  assert.throws(() => arxiv.buildQuery({ category: 'cs.XX', from: FROM, to: TO }),
    /not a known category/);
});
check('the count is asked for with a single entry, which the live service accepts', () => {
  const q = arxiv.buildQuery({ category: 'cs.AI', from: FROM, to: TO });
  assert.ok(q.includes('max_results=1'), q);
});
check('an error feed reports its reason, not its boilerplate', () => {
  const feed = `<?xml version='1.0' encoding='UTF-8'?><feed xmlns="http://www.w3.org/2005/Atom"><id>https://arxiv.org/api/x</id>
    <entry><id>https://arxiv.org/api/errors#bad</id><title>Error</title>
    <summary>max_results must be at least 1</summary></entry></feed>`;
  assert.strictEqual(arxiv.errorText(feed), 'max_results must be at least 1');
  assert.strictEqual(arxiv.errorText('plain text'), 'plain text');
});

// --- the one field read out of the XML ----------------------------------
check('totalResults is read out of a real-shaped Atom response', () => {
  const xml = '<?xml version="1.0"?><feed xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/">'
    + '<opensearch:totalResults xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/">1234'
    + '</opensearch:totalResults></feed>';
  assert.strictEqual(arxiv.parseTotal(xml), 1234);
});
check('a response without the field is null, never 0', () => {
  // Reported as zero it would mint a market on the claim that nobody
  // published anything. Number(null) being 0 is the trap persona.js and
  // reentry.js each shipped.
  assert.strictEqual(arxiv.parseTotal('<feed><error>rate limited</error></feed>'), null);
  assert.strictEqual(arxiv.parseTotal(''), null);
  assert.strictEqual(arxiv.parseTotal(null), null);
});
check('a genuine zero is still read as zero', () => {
  // The null-vs-zero rule must not swallow a real empty result: a term
  // nobody has published on this week is a true 0, and only an unreadable
  // response is null.
  const xml = '<feed><opensearch:totalResults>0</opensearch:totalResults></feed>';
  assert.strictEqual(arxiv.parseTotal(xml), 0);
});

// --- the question --------------------------------------------------------
check('the price describes the threshold actually used', () => {
  for (const lambda of [10, 40, 300, 1200]) {
    for (const r of [0, 0.5, 1]) {
      const m = marketFor(rate(lambda), CFG, () => r);
      assert.ok(!m.skip, m.skip);
      const exact = poissonAtLeast(m.threshold, lambda);
      assert.ok(Math.abs(m.probability - exact) < 1e-9,
        `lambda ${lambda}: published ${m.probability} but P(X >= ${m.threshold}) is ${exact}`);
    }
  }
});
check('a category too quiet for an integer bar in doubt is refused', () => {
  assert.match(marketFor(rate(2), CFG, () => 0.5).skip, /too coarse/);
});
check('a category with no submissions carries no rate to extrapolate', () => {
  assert.match(marketFor(null, CFG, () => 0.5).skip, /no submissions on record/);
  assert.match(marketFor({ lambda: 0 }, CFG, () => 0.5).skip, /no submissions on record/);
});
check('a busier category produces a higher bar for the same odds', () => {
  const quiet = marketFor(rate(20), CFG, () => 0);
  const busy = marketFor(rate(400), CFG, () => 0);
  assert.ok(busy.threshold > quiet.threshold);
});
check('terms multiply the subject pool, and a bare category is always offered', () => {
  const bare = subjects({ terms: [] });
  const withTerms = subjects({ terms: ['language model', 'diffusion'] });
  assert.ok(withTerms.length > bare.length);
  assert.ok(bare.every((s) => s.term === null), 'a bare run asked about terms');
  assert.ok(withTerms.some((s) => s.term === null), 'no bare-category subject is offered');
});

// --- the modelling decision, read from source ---------------------------
const AX = fs.readFileSync(`${__dirname}/../agents/arxiv-factory.js`, 'utf8');
const WIKI = fs.readFileSync(`${__dirname}/../agents/wikipedia-factory.js`, 'utf8');
const code = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

check('arXiv uses Poisson and pageviews still do not', () => {
  // Third time this repo has had to decide, second yes. The rule is the
  // regime, not the units: variance tied to the mean is right for
  // near-independent arrivals in small counts and catastrophic at 50,000.
  assert.match(code(AX), /poissonThresholdFor\(/);
  assert.ok(!/poissonThresholdFor\(/.test(code(WIKI)),
    'the pageview factory now CALLS Poisson -- wrong model at that scale');
  // Positive control, so stripping comments cannot turn this into a check
  // that passes on anything.
  assert.ok(/poissonThresholdFor\(/.test(code(WIKI + '\nconst x = poissonThresholdFor(1, 0.5);')));
});
check('the conference-deadline limitation is stated rather than papered over', () => {
  // Deadlines genuinely violate the stable-rate assumption, the way
  // aftershocks violate independence for earthquakes.
  assert.match(AX, /conference deadline/i);
  assert.match(AX, /NeurIPS|ICML|ICLR/);
});
check('the market says it counts volume rather than quality', () => {
  // A paper count is a measurement of activity. Letting it imply progress
  // would be the market claiming something its source cannot support.
  assert.match(AX, /not how good it is|volume, not quality/i);
});

// --- settlement ----------------------------------------------------------
check('the window and the exact query stamps travel in params', () => {
  // Re-deriving the stamps at resolution risks an off-by-a-minute window,
  // which on a count question is a different question.
  for (const k of ['window_stamp_start', 'window_stamp_end', 'arxiv_category', 'threshold']) {
    assert.ok(new RegExp(`${k}[:,]`).test(AX), `params carry no ${k}`);
  }
  assert.match(AX, /comparison: 'gte'/);
  assert.match(AX, /actual >= Number\(p\.threshold\)/);
});

if (attempted < 16) {
  console.log(`  FAIL  only ${attempted} checks attempted -- the suite was cut short`);
  process.exitCode = 1;
}
console.log(`\n  ${pass} passed${process.exitCode ? ', SOME FAILED' : ', all green'}`);
