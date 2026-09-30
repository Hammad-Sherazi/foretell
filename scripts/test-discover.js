#!/usr/bin/env node
// scripts/test-discover.js
//
// The news board was limited to five strings in a config file, so a real
// event nobody had listed produced no market. Discovery fixes that by
// letting the model name subjects out of real headlines -- which makes the
// anti-fabrication gates the whole story, because a model asked to name
// subjects will confidently name one that does not exist, and a market
// about nothing is worse than no market.
//
// Everything here is a pure function over a string. No network, no model,
// no database -- the three gates are local by design, precisely so the
// cheapest one runs before anything is spent.

const assert = require('assert');
const {
  discoverTopics, phraseIsGrounded, topicIsWellFormed, significantWords, chunk, DEFAULT_SEEDS,
} = require('../agents/lib/discover');

let passed = 0;
function test(name, fn) {
  try { fn(); console.log(`  ok  ${name}`); passed++; }
  catch (e) { console.error(`  FAIL  ${name}\n        ${e.message}`); process.exitCode = 1; }
}
async function atest(name, fn) {
  try { await fn(); console.log(`  ok  ${name}`); passed++; }
  catch (e) { console.error(`  FAIL  ${name}\n        ${e.message}`); process.exitCode = 1; }
}

const HEADLINES = [
  '- Leaders arrive in New York for the UN General Assembly debate',
  '- UN General Assembly opens amid calls for ceasefire',
  '- Assembly speech draws walkout',
].join('\n');

console.log('\ngate 1: a subject has to come out of the text, not out of the model');

test('a real subject from the headlines is grounded', () => {
  assert.ok(phraseIsGrounded('UN General Assembly', HEADLINES));
  // Words spread across a headline still count -- a real subject is often
  // assembled rather than quoted, so demanding an exact run would reject
  // the true cases along with the invented ones.
  assert.ok(phraseIsGrounded('General Assembly ceasefire', HEADLINES));
});

test('an invented subject is rejected before anything is spent', () => {
  // The production worry, stated as a case: this reads exactly like a real
  // geopolitical event and appears nowhere in the source.
  assert.strictEqual(phraseIsGrounded('Zorbian Accords', HEADLINES), false);
  assert.strictEqual(phraseIsGrounded('Treaty of Valdoria', HEADLINES), false);
  // One real word is not enough when the rest is invented.
  assert.strictEqual(phraseIsGrounded('Assembly of Zorbia', HEADLINES), false);
});

test('stopwords cannot carry a phrase on their own', () => {
  // "the and for with" is grounded in every English text ever written, so
  // a phrase made only of them must not pass as evidence of anything.
  assert.strictEqual(phraseIsGrounded('the and for with', HEADLINES), false);
  assert.deepStrictEqual(significantWords('the and for with'), []);
  assert.deepStrictEqual(significantWords('UN General Assembly'), ['general', 'assembly']);
});

console.log('\na topic is a query, and has to survive being one');

test('shapes that would break the query or the question are refused', () => {
  assert.ok(topicIsWellFormed('UN General Assembly', DEFAULT_SEEDS));
  assert.strictEqual(topicIsWellFormed('UN', DEFAULT_SEEDS), false, 'too short to mean anything');
  assert.strictEqual(topicIsWellFormed('x'.repeat(81), DEFAULT_SEEDS), false, 'a paragraph is not a query');
  assert.strictEqual(topicIsWellFormed('say "hello"', DEFAULT_SEEDS), false, 'a quote breaks the query');
  assert.strictEqual(topicIsWellFormed('line\nbreak', DEFAULT_SEEDS), false);
  assert.strictEqual(topicIsWellFormed('12345', DEFAULT_SEEDS), false, 'digits alone are not a subject');
});

test('echoing the seed query back is not a discovery', () => {
  // The failure that would fill the board with markets about the phrase we
  // searched for rather than about anything in the news.
  for (const seed of DEFAULT_SEEDS) {
    assert.strictEqual(topicIsWellFormed(seed, DEFAULT_SEEDS), false, `echoed "${seed}"`);
    assert.strictEqual(topicIsWellFormed(seed.toUpperCase(), DEFAULT_SEEDS), false);
  }
});

console.log('\nthe headline pool is split so each call reads new material');

test('chunking loses nothing and duplicates nothing', () => {
  const items = [1, 2, 3, 4, 5, 6, 7];
  const parts = chunk(items, 3);
  assert.strictEqual(parts.length, 3);
  assert.deepStrictEqual(parts.flat().sort((a, b) => a - b), items, 'chunking lost or duplicated headlines');
  assert.deepStrictEqual(chunk([1], 3), [[1]], 'one headline is one chunk');
  assert.deepStrictEqual(chunk([], 1), [[]]);
});

console.log('\nthe decision boundary llm.js draws is not crossed here');

test('discovery names subjects and nothing else', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'agents', 'lib', 'discover.js'), 'utf8');
  const code = src.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
  // The same rule scripts/test-llm-guardrails.js applies to llm.js: the
  // model's output must never reach a side, a price or a size. Here it
  // reaches a GDELT query and a table, and that is all.
  for (const forbidden of ['placeOrder', 'submitThesis', 'propose_market', 'place_order', 'probabilityToCents']) {
    assert.ok(!code.includes(forbidden),
      `discover.js names ${forbidden} -- the model's subject must not reach a trade or a price`);
  }
  // And the measurement gate really is in the file, not just in the prose.
  assert.ok(/articleCount\(/.test(code), 'nothing verifies a candidate against a real article count');
});

const asyncTests = [];
asyncTests.push(['no model configured returns nothing and names why', async () => {
  // OLLAMA_URL unset is a supported state, not an outage (llm.js's own
  // posture). Discovery returns empty and news-factory carries on with its
  // curated list exactly as it did before any of this existed.
  const before = process.env.OLLAMA_URL;
  delete process.env.OLLAMA_URL;
  try {
    const r = await discoverTopics({ windowHours: 12 });
    assert.deepStrictEqual(r.candidates, [], 'candidates appeared with no model available');
    assert.ok(r.rejected.length === 1 && /no model/.test(r.rejected[0].reason),
      `expected a stated reason, got ${JSON.stringify(r.rejected)}`);
    assert.deepStrictEqual(r.errors, [], 'an unconfigured model is not an error');
  } finally {
    if (before !== undefined) process.env.OLLAMA_URL = before;
  }
}]);

(async () => {
  console.log('\nthe model is never load-bearing');
  for (const [name, fn] of asyncTests) await atest(name, fn);
  console.log(`\n${passed} passed${process.exitCode ? ', SOME FAILED' : ', all green'}\n`);
  process.exit(process.exitCode ? 1 : 0);
})();
