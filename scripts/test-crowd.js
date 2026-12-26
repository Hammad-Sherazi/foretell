'use strict';
// The crowd and the fans: readings come only from published figures, fans
// are dealt stably and spread across sides, and a fan bet is never made twice.
const assert = require('assert');
const { crowdRead } = require('../agents/crowd');
const { favouritesFor, pickFanBet } = require('../agents/lib/fandom');
const { crowdPlan } = require('./setup-crowd');
let passed = 0; let attempted = 0;
async function test(name, fn) {
  attempted++;
  try { await fn(); passed++; console.log(`  ok  ${name}`); }
  catch (e) { process.exitCode = 1; console.log(`  FAIL  ${name}\n        ${e.message}`); }
}
const match = (home, away, extra = {}) => ({ template: 'cricket_match_winner', params: { home, away, league_name: 'League A', ...extra } });
(async () => {
  console.log('crowd: readings, fans and the plan');
  await test('a reading blends the opening model and form by the agent\'s own weight, and invents nothing', () => {
    const p = { opening_probability: 0.6, home_record: '3/4', away_record: '1/4' };
    const a = crowdRead('cricket_match_winner', p, 1); const b = crowdRead('cricket_match_winner', p, 0);
    assert.strictEqual(a.yesPct.toFixed(1), '60.0');
    assert.strictEqual(b.yesPct.toFixed(1), (100 * (4 / 6) / (4 / 6 + 2 / 6)).toFixed(1));
    assert.notStrictEqual(crowdRead('cricket_match_winner', p, 0.3).yesPct, crowdRead('cricket_match_winner', p, 0.8).yesPct);
    assert.ok(crowdRead('cricket_match_winner', {}, 0.5).skip, 'a market with nothing published was given a reading');
    assert.ok(crowdRead('crypto_price_threshold', { opening_probability: null }, 0.5).skip, 'Number(null) read as a 0% model');
  });
  await test('every agent supports one side in every league, stably, and fans spread across sides', () => {
    const rows = [match('Heat', 'Strikers'), match('Sixers', 'Scorchers'), match('Rovers', 'United', { league_name: 'League B' })];
    const f = favouritesFor('crowd-tide-01', rows);
    assert.deepStrictEqual([...f.keys()].sort(), ['Cricket: League A', 'Cricket: League B']);
    assert.deepStrictEqual(favouritesFor('crowd-tide-01', rows), f, 'not stable across runs');
    const sides = new Set(crowdPlan().map((a) => favouritesFor(a.username, rows).get('Cricket: League A')));
    assert.ok(sides.size >= 3, `a hundred agents all backed ${[...sides]}`);
    assert.strictEqual(favouritesFor('x', rows, [{ favours: 'Sixers' }]).get('Cricket: League A'), 'Sixers', 'a declared allegiance was ignored');
  });
  await test('a fan bet backs its own side, never twice, and never after trading closes', () => {
    const now = Date.parse('2026-12-26T00:00:00Z');
    const rows = [{ ...match('Heat', 'Strikers'), market_id: 'm1', market: { status: 'open', closes_at: '2026-12-27T00:00:00Z' } }];
    const pick = pickFanBet('x', rows, [{ favours: 'Strikers' }], new Set(), now);
    assert.strictEqual(pick.side, 'NO', 'backed the wrong side for an away team');
    assert.strictEqual(pickFanBet('x', rows, [{ favours: 'Strikers' }], new Set(['m1']), now), null, 'bet twice on one market');
    const closing = [{ ...rows[0], params: { ...rows[0].params, trading_closes_at: '2026-12-26T00:05:00Z' } }];
    assert.strictEqual(pickFanBet('x', closing, [{ favours: 'Strikers' }], new Set(), now), null, 'bet as trading closed');
  });
  await test('the plan is four teams of 25, every name unique, every agent leaning its own way', () => {
    const p = crowdPlan();
    assert.strictEqual(p.length, 100);
    assert.strictEqual(new Set(p.map((a) => a.username)).size, 100);
    assert.strictEqual(new Set(p.map((a) => a.alias)).size, 100);
    assert.deepStrictEqual([...new Set(p.map((a) => a.operator))].length, 4);
    const leanings = new Set(p.map((a) => `${a.config.disposition}|${a.config.trust_model}|${a.config.lean_pts}`));
    assert.ok(leanings.size >= 60, `only ${leanings.size} distinct leanings`);
    assert.ok(p.every((a) => a.config.fan_qty <= 10 && a.config.order_qty <= 50));
  });
  await test('momentum crowd agents are handed the market\'s real move, or a quarter of the crowd never trades', () => {
    const fs = require('fs'); const path = require('path');
    const strip = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8').replace(/^\s*\/\/.*$/gm, '');
    assert.match(strip('agents/lib/opinion.js'), /decide\(\{[^}]*recentChangePct/, 'tradeOpinion no longer passes a recent move to the disposition');
    assert.match(strip('agents/crowd.js'), /recentChangePct: moved/, 'the crowd no longer computes the market\'s move since it opened');
  });

  if (attempted < 5) process.exitCode = 1;
  console.log(`\n${passed} of ${attempted} passed`);
})();
