// What a search engine is allowed to index, and the lockstep that keeps the
// two deciders agreeing.
//
// Every check here exists for a specific failure:
//   - a thin auto-generated page reaching the index (the reason for the rule)
//   - the sitemap and the page disagreeing (Search Console reports a URL that
//     is submitted-but-noindex as an error, not a preference)
//   - a missing column making everything fail closed and the sitemap go empty
//   - robots.txt blocking the crawler that needs to READ the noindex
//
// Pure functions and file reads: no network, no database, no credentials, so
// this runs on anyone's checkout.
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');

const {
  marketIsIndexable, accountIsIndexable, robotsMetaFor,
  NOINDEX_CONTENT, INDEX_CONTENT,
} = require(path.join(ROOT, 'lib/indexable'));

let passed = 0;
let attempted = 0;
function test(name, fn) {
  attempted += 1;
  try { fn(); console.log(`  ok  ${name}`); passed += 1; }
  catch (e) { process.exitCode = 1; console.log(`  FAIL  ${name}\n      ${e.message}`); }
}

const REAL_Q = 'Will Aston Villa beat Leeds United on 2026-12-26?';
const resolved = (o = {}) => ({ status: 'resolved', winning_outcome: 'YES', question: REAL_Q, ...o });

console.log('\nseo guardrails\n');

test('a resolved market with a real outcome is indexable', () => {
  assert.strictEqual(marketIsIndexable(resolved()), true);
  assert.strictEqual(marketIsIndexable(resolved({ winning_outcome: 'NO' })), true);
});

test('an open market is not -- this is the scaled-content case', () => {
  // The actual production shape: the agents open these continuously and most
  // are never visited. This is the whole reason the module exists.
  assert.strictEqual(marketIsIndexable({
    status: 'open', winning_outcome: null,
    question: 'Will BTC be above $77,259 in 24 hours?',
  }), false);
  assert.strictEqual(marketIsIndexable(resolved({ status: 'pending_resolution' })), false);
});

test('resolved with no recorded outcome is not indexable', () => {
  // A question with no answer on it. Settlement that did not finish.
  for (const bad of [null, undefined, '', 'yes', 'MAYBE', 0]) {
    assert.strictEqual(marketIsIndexable(resolved({ winning_outcome: bad })), false,
      `winning_outcome ${JSON.stringify(bad)} was treated as a real outcome`);
  }
});

test('the rule fails CLOSED on anything missing', () => {
  // Never the Number(null) === 0 trap: absent must not read as acceptable.
  for (const bad of [undefined, null, '', 0, 'resolved', [], { }]) {
    assert.strictEqual(marketIsIndexable(bad), false,
      `${JSON.stringify(bad)} produced an index decision`);
  }
  assert.strictEqual(marketIsIndexable(resolved({ question: 'Will it?' })), false);
  assert.strictEqual(marketIsIndexable(resolved({ question: '   ' })), false);
});

test('an account with no scored forecasts gets no card in the sitemap', () => {
  assert.strictEqual(accountIsIndexable({ username: 'a', forecasts_scored: 7 }), true);
  assert.strictEqual(accountIsIndexable({ username: 'a', forecasts_scored: 0 }), false);
  // The trap this codebase has hit in persona.js, reentry.js and faa.js:
  // Number(null) and Number('') are both 0 and both finite.
  for (const bad of [null, undefined, '', 'many', NaN]) {
    assert.strictEqual(accountIsIndexable({ username: 'a', forecasts_scored: bad }), false,
      `forecasts_scored ${JSON.stringify(bad)} was read as a real count`);
  }
  assert.strictEqual(accountIsIndexable({ forecasts_scored: 9 }), false);
});

test('the emitted directive follows, never nofollow', () => {
  assert.strictEqual(robotsMetaFor(resolved()), INDEX_CONTENT);
  assert.strictEqual(robotsMetaFor({ status: 'open', question: REAL_Q }), NOINDEX_CONTENT);
  // follow matters: a noindex page still links to resolved markets and real
  // cards, and nofollow would cut those off from discovery for nothing.
  assert.match(NOINDEX_CONTENT, /\bfollow\b/);
  assert.doesNotMatch(NOINDEX_CONTENT, /nofollow/);
});

// ---- lockstep: the two deciders must not drift ----

const seoSrc = fs.readFileSync(path.join(ROOT, 'api/seo/[kind].js'), 'utf8');
const mktSrc = fs.readFileSync(path.join(ROOT, 'api/market/[id].js'), 'utf8');

test('both deciders go through the one rule, and neither keeps its own copy', () => {
  // A URL submitted in the sitemap that serves noindex is reported by Search
  // Console as an error. Two copies of this rule is how that happens.
  assert.match(seoSrc, /require\(['"]\.\.\/\.\.\/lib\/indexable['"]\)/,
    'the sitemap does not use the shared rule');
  assert.match(mktSrc, /require\(['"]\.\.\/\.\.\/lib\/indexable['"]\)/,
    'the market page does not use the shared rule');
  assert.match(seoSrc, /\.filter\(marketIsIndexable\)/,
    'the sitemap requires the rule but does not filter markets with it');
  assert.match(seoSrc, /\.filter\(accountIsIndexable\)/,
    'the sitemap requires the rule but does not filter accounts with it');
  assert.match(mktSrc, /robotsMetaFor\(market\)/,
    'the market page requires the rule but never emits the directive');

  // No second implementation OF THE INDEX DECISION. The first version of this
  // check banned `status === 'resolved'` outright and failed on working code:
  // the market page uses it three times for display -- the status line, a
  // render flag, and whether to fetch resolved_market_calls. None of those is
  // an index decision, and a test asserting a convention it was never written
  // to guard is worse than no test. So the invariant is the narrow, real one:
  // the directive VALUE must come from the shared function.
  const robotsTag = (mktSrc.match(/<meta name="robots"[^>]*>/) || [''])[0];
  assert.ok(robotsTag, 'the market page emits no robots directive at all');
  assert.match(robotsTag, /\$\{robotsMetaFor\(/,
    `the robots directive is decided inline rather than by the shared rule: ${robotsTag}`);
  assert.doesNotMatch(robotsTag, /\?|:\s*['"]/,
    `the robots directive carries its own conditional: ${robotsTag}`);
});

test('the sitemap selects the columns the rule needs', () => {
  // The rule fails closed, so a dropped column does not error -- every market
  // silently stops qualifying and the sitemap quietly empties. Nothing else
  // would report that.
  const sel = (seoSrc.match(/markets\?select=[^'"`]+/) || [''])[0];
  assert.ok(sel, 'could not find the markets select -- this check is reading nothing');
  for (const col of ['question', 'winning_outcome', 'status', 'id']) {
    assert.ok(sel.includes(col), `the markets select is missing ${col}; every market would fail closed`);
  }
});

test('accounts come from the platform\'s own ranking bar, not from every signup', () => {
  // standing_scores() already applies standing_sandbox_threshold(). Listing
  // `users` instead would put a card with no record behind every name.
  assert.match(seoSrc, /rpc\/standing_scores/,
    'the sitemap lists accounts from somewhere other than standing_scores()');
  assert.doesNotMatch(seoSrc, /['"]users\?select=/,
    'the sitemap still enumerates every signup');
});

test('robots.txt does not Disallow the pages it wants de-indexed', () => {
  // The one change that would make this worse: a crawler blocked from a URL
  // never sees the noindex, and Google may index the bare URL anyway.
  const body = (seoSrc.match(/User-agent: \*[\s\S]*?Sitemap:/) || [''])[0];
  assert.ok(body, 'could not find the robots body -- this check is reading nothing');
  assert.doesNotMatch(body, /Disallow:\s*\//, 'robots.txt blocks the crawler that must read the noindex');
  assert.match(body, /Allow: \//);
});

assert.ok(attempted >= 10, `only ${attempted} checks attempted -- the suite was cut short`);
console.log(`\n${passed} passed${process.exitCode ? ', SOME FAILED' : ', all green'}\n`);
