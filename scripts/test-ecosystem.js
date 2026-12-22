// scripts/test-ecosystem.js
//
//   node scripts/test-ecosystem.js
//
// The scout's judgment, such as it is, lives in agents/lib/ecosystem.js.
// Everything there is deliberately mechanical -- a keyword label and a
// relevance filter, not an opinion -- so all of it is testable without a
// network or a database, and it is tested here.
//
// The filter matters more than it looks. GDELT matches on full article
// text, so an entity named "MCP" or "Parallel" will pull in cricket
// fixtures and unrelated engineering posts. A feed full of those is a
// feed nobody reads, which makes Phase B's synthesis worthless before it
// is even built.

const assert = require('assert');
const {
  classifyObservation, queryFor, isPlausiblyRelevant, summariseArticle, weeklyDue,
} = require('../agents/lib/ecosystem');
const { parseSeenDate } = require('../agents/lib/gdelt');

let passed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`  ok  ${name}`); }
  catch (e) { console.error(`FAIL  ${name}\n      ${e.message}`); process.exitCode = 1; }
}

console.log('\nfiling headlines into the five buckets');

test('a funding round is funding', () => {
  for (const t of [
    'Kalshi raises $185M Series D led by Sequoia',
    'Polymarket valued at $9bn in new round',
    'Metaculus acquired by a forecasting consortium',
  ]) assert.strictEqual(classifyObservation(t), 'funding', t);
});

test('a partnership is a partnership', () => {
  for (const t of [
    'Polymarket partners with X to surface odds',
    'Two firms team up on agent payments',
    'Kalshi signs a deal with a major broker',
  ]) assert.strictEqual(classifyObservation(t), 'partnership', t);
});

test('an integration is an integration', () => {
  for (const t of [
    'New MCP connector for Slack',
    'Now works with a major desktop assistant',
    'Vendor adds SDK support for x402',
  ]) assert.strictEqual(classifyObservation(t), 'integration', t);
});

test('a launch is a feature', () => {
  for (const t of [
    'Metaculus unveils new scoring dashboard',
    'Company ships general availability of its API',
  ]) assert.strictEqual(classifyObservation(t), 'feature', t);
});

test('funding outranks the vaguer buckets when a headline is both', () => {
  // "raises $20M to launch integrations" is a funding story. Ordering the
  // patterns specific-first is what makes this come out right.
  assert.strictEqual(
    classifyObservation('Startup raises $20M to launch new integrations'), 'funding');
});

test('anything unrecognised is other, not a confident guess', () => {
  assert.strictEqual(classifyObservation('A profile of the founder'), 'other');
  assert.strictEqual(classifyObservation(''), 'other');
  assert.strictEqual(classifyObservation(null), 'other');
  assert.strictEqual(classifyObservation(42), 'other');
});

console.log('\nbuilding the query');

test('a stored query wins, because disambiguation belongs with the entity', () => {
  assert.strictEqual(
    queryFor({ name: 'MCP', search_query: '"Model Context Protocol"' }),
    '"Model Context Protocol"');
});

test('a multi-word name is quoted, so it is a phrase and not an OR', () => {
  assert.strictEqual(queryFor({ name: 'Parallel Web Systems' }), '"Parallel Web Systems"');
});

test('a single-word name needs no quotes', () => {
  assert.strictEqual(queryFor({ name: 'Kalshi' }), 'Kalshi');
});

test('a nameless entity yields no query rather than an empty search', () => {
  assert.strictEqual(queryFor({}), '');
  assert.strictEqual(queryFor(null), '');
});

console.log('\nkeeping the feed worth reading');

test('a passing mention in the body is dropped', () => {
  const kalshi = { name: 'Kalshi' };
  assert.strictEqual(
    isPlausiblyRelevant(kalshi, { title: 'Kalshi raises a round' }), true);
  assert.strictEqual(
    isPlausiblyRelevant(kalshi, { title: 'Prediction markets are having a moment' }), false,
    'an article that never names the entity in its headline is probably not about it');
});

test('matching is case-insensitive', () => {
  assert.strictEqual(
    isPlausiblyRelevant({ name: 'Polymarket' }, { title: 'POLYMARKET expands to Europe' }), true);
});

test('a stored phrase is matched without its quotes', () => {
  assert.strictEqual(
    isPlausiblyRelevant(
      { name: 'MCP', search_query: '"Model Context Protocol"' },
      { title: 'Model Context Protocol gains a new connector' }), true);
});

test('a boolean query the operator wrote is trusted, not second-guessed', () => {
  // They have expressed the relevance rule themselves; re-filtering here
  // would silently discard what they asked for.
  assert.strictEqual(
    isPlausiblyRelevant(
      { name: 'A2A', search_query: '"agent2agent" OR "agent-to-agent protocol"' },
      { title: 'Google publishes agent2agent spec' }), true);
});

test('an article with no title is never relevant', () => {
  assert.strictEqual(isPlausiblyRelevant({ name: 'Kalshi' }, { title: '' }), false);
  assert.strictEqual(isPlausiblyRelevant({ name: 'Kalshi' }, {}), false);
});

console.log('\nthe summary is the publisher’s words, not ours');

test('a normal headline passes through unchanged', () => {
  assert.strictEqual(summariseArticle({ title: 'Kalshi raises $185M' }), 'Kalshi raises $185M');
});

test('whitespace is normalised but wording is not', () => {
  assert.strictEqual(
    summariseArticle({ title: '  Kalshi\n\traises   a round  ' }),
    'Kalshi raises a round');
});

test('an over-long headline is cut on a word boundary and marked', () => {
  const long = 'word '.repeat(200).trim();
  const out = summariseArticle({ title: long }, 100);
  assert.ok(out.length <= 101, `expected <=101 chars, got ${out.length}`);
  assert.ok(out.endsWith('…'), 'a truncated summary must show it was truncated');
  assert.ok(!out.includes('  '), 'should not cut mid-word leaving ragged space');
});

test('an empty title yields an empty summary, which the agent skips', () => {
  assert.strictEqual(summariseArticle({ title: '   ' }), '');
  assert.strictEqual(summariseArticle({}), '');
});

console.log('\nrunning weekly, on an hourly orchestrator');

test('it runs on its configured day and hour, and not otherwise', () => {
  const cfg = { day_of_week: 1, hour: 9 };
  assert.strictEqual(weeklyDue(cfg, new Date('2026-09-14T09:00:00Z')), true, 'Monday 09:00 UTC');
  assert.strictEqual(weeklyDue(cfg, new Date('2026-09-14T10:00:00Z')), false, 'right day, wrong hour');
  assert.strictEqual(weeklyDue(cfg, new Date('2026-09-15T09:00:00Z')), false, 'right hour, wrong day');
});

test('it fires exactly once across a whole week of hourly runs', () => {
  const cfg = { day_of_week: 3, hour: 14 };
  let fired = 0;
  const start = Date.UTC(2026, 8, 13, 0, 0, 0);
  for (let h = 0; h < 24 * 7; h++) {
    if (weeklyDue(cfg, new Date(start + h * 3600e3))) fired++;
  }
  assert.strictEqual(fired, 1, `expected one run per week, got ${fired}`);
});

test('the default slot is Monday morning UTC', () => {
  assert.strictEqual(weeklyDue({}, new Date('2026-09-14T09:00:00Z')), true);
  assert.strictEqual(weeklyDue(undefined, new Date('2026-09-14T09:00:00Z')), true);
});

console.log('\nGDELT timestamps');

test('GDELT’s compact seendate becomes a storable ISO string', () => {
  assert.strictEqual(parseSeenDate('20260915T083000Z'), '2026-09-15T08:30:00.000Z');
});

test('an unparseable date is null rather than Invalid Date', () => {
  // The agent falls back to now() -- a wrong timestamp silently stored
  // would misorder the whole feed.
  assert.strictEqual(parseSeenDate('nonsense'), null);
  assert.strictEqual(parseSeenDate(null), null);
  assert.strictEqual(parseSeenDate(undefined), null);
});

console.log(`\n${passed} passed${process.exitCode ? ', SOME FAILED' : ', all green'}\n`);
