'use strict';
// The crowd and the fans: readings come only from published figures, fans
// are dealt stably and spread across sides, and following one never trades.
const assert = require('assert');
const { crowdRead } = require('../agents/crowd');
const { favouritesFor } = require('../agents/lib/fandom');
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
  await test('following a side never places an order or posts a comment', async () => {
    const { teamPass } = require('../agents/lib/fandom');
    const rows = [{ ...match('Heat', 'Strikers'), market_id: 'm1', market: { status: 'open', yes_price: 50, closes_at: '2099-01-01T00:00:00Z' } }];
    const wrote = []; const real = global.fetch;
    try {
      global.fetch = async (url, opts = {}) => {
        if (opts.method === 'POST') wrote.push(String(url));
        return new Response(JSON.stringify(String(url).includes('templated_markets?') ? rows : []), { status: 200 });
      };
      const r = await teamPass({ supabaseUrl: 'http://x', headers: {}, accountId: 'a', slug: 's', config: { fan_qty: 5 } });
      assert.ok(r.follows['Cricket: League A'], 'the team was not chosen');
    } finally { global.fetch = real; }
    assert.deepStrictEqual(wrote.filter((u) => /place_order|comments|post_to_board/.test(u)), []);
  });
  await test('each temperament chooses by its own rule and says why, with the figures it used', () => {
    const { sideStats, chooseTeam } = require('../agents/lib/fandom');
    const rows = [
      { ...match('Scorchers', 'Stars', { home_record: '4/5', away_record: '1/5' }), market: { yes_price: 62, no_price: 38 } },
      { ...match('Sixers', 'Heat', { home_record: '3/6', away_record: '2/5' }), market: { yes_price: 55, no_price: 45 } },
    ];
    const sides = sideStats(rows).get('Cricket: League A');
    const pickOf = (temperament, counts) => chooseTeam({ slug: 'x', league: 'Cricket: League A', sides, temperament, counts });
    const form = pickOf('form'); const under = pickOf('underdog');
    assert.strictEqual(form.team, 'Scorchers'); assert.match(form.reason, /won 4 of their last 5/);
    assert.strictEqual(under.team, 'Stars'); assert.match(under.reason, /won 1 of their last 5/);
    const crowd = pickOf('against_the_crowd', new Map([['scorchers', 5], ['stars', 1], ['sixers', 0], ['heat', 2]]));
    assert.strictEqual(crowd.team, 'Sixers'); assert.match(crowd.reason, /had 0 supporters/);
    const gut = pickOf('gut');
    assert.strictEqual(gut.motive, 'gut'); assert.match(gut.reason, /Gut feeling, not a reading of the data/);
    for (const c of [form, under, crowd, gut]) assert.ok(c.reason && c.reason.length > 20, `${c.motive} gave no reason`);
  });
  await test('temperament follows the trading style unless set, and an operator\'s team still wins', () => {
    const { temperamentOf, sideStats, chooseTeam } = require('../agents/lib/fandom');
    assert.strictEqual(temperamentOf('x', { disposition: 'momentum' }), 'form');
    assert.strictEqual(temperamentOf('x', { disposition: 'contrarian' }), 'underdog');
    assert.strictEqual(temperamentOf('x', { disposition: 'contrarian', temperament: 'gut' }), 'gut');
    const sides = sideStats([match('Heat', 'Strikers', { home_record: '5/5', away_record: '0/5' })]).get('Cricket: League A');
    const d = chooseTeam({ slug: 'x', league: 'L', sides, temperament: 'form', declared: 'Strikers' });
    assert.strictEqual(d.team, 'Strikers'); assert.strictEqual(d.motive, 'declared');
  });
  await test('only a form follower switches teams, only for a clear gap, and it says why', () => {
    const { sideStats, reconsider } = require('../agents/lib/fandom');
    const at = (h, a) => sideStats([match('Heat', 'Strikers', { home_record: h, away_record: a })]).get('Cricket: League A');
    const live = { team: 'Heat', motive: 'form' };
    const sw = reconsider(live, { slug: 'x', league: 'L', sides: at('1/6', '5/6'), temperament: 'form' });
    assert.ok(sw && sw.team === 'Strikers' && /won 1 of their last 6/.test(sw.switchReason), 'a form fan stayed with a fading side');
    assert.strictEqual(reconsider(live, { slug: 'x', league: 'L', sides: at('3/6', '4/6'), temperament: 'form' }), null, 'switched for a small gap');
    assert.strictEqual(reconsider({ team: 'Heat', motive: 'gut' }, { slug: 'x', league: 'L', sides: at('0/6', '6/6'), temperament: 'gut' }), null, 'a gut fan walked away');
    assert.strictEqual(reconsider({ team: 'Heat', motive: 'underdog' }, { slug: 'x', league: 'L', sides: at('0/6', '6/6'), temperament: 'underdog' }), null, 'an underdog fan walked away');
  });
  await test('a team is recorded with its reason before it is used, and the run survives a missing table', async () => {
    const { loadTeams } = require('../agents/lib/fandom');
    const rows = [{ ...match('Heat', 'Strikers', { home_record: '4/5', away_record: '1/5' }), market: { yes_price: 60, no_price: 40 } }];
    const calls = []; const real = global.fetch;
    try {
      global.fetch = async (url, opts = {}) => {
        calls.push({ url: String(url), body: opts.body ? JSON.parse(opts.body) : null });
        if (String(url).includes('team_allegiances?')) return new Response('[]', { status: 200 });
        if (String(url).endsWith('/rpc/declare_allegiance')) {
          const b = JSON.parse(opts.body);
          return new Response(JSON.stringify({ team: b.p_team, motive: b.p_motive, reason: b.p_reason }), { status: 200 });
        }
        return new Response('[]', { status: 200 });
      };
      const t = await loadTeams({ supabaseUrl: 'http://x', headers: {}, accountId: 'a', slug: 's', config: { disposition: 'momentum' } }, rows);
      const decl = calls.find((c) => c.url.endsWith('/rpc/declare_allegiance'));
      assert.ok(decl, 'the choice was never recorded');
      assert.strictEqual(decl.body.p_team, 'Heat'); assert.strictEqual(decl.body.p_motive, 'form');
      assert.match(decl.body.p_reason, /won 4 of their last 5/);
      assert.strictEqual(t.get('Cricket: League A').team, 'Heat');
      global.fetch = async () => new Response('{"code":"PGRST205"}', { status: 404 });
      const fb = await loadTeams({ supabaseUrl: 'http://x', headers: {}, accountId: 'a', slug: 's', config: {} }, rows);
      assert.ok(fb.get('Cricket: League A')?.team, 'no table, no team');
    } finally { global.fetch = real; }
  });
  await test('the plan is four teams of 25, every name unique, every agent leaning its own way', () => {
    const p = crowdPlan();
    assert.strictEqual(p.length, 100);
    assert.strictEqual(new Set(p.map((a) => a.username)).size, 100);
    assert.strictEqual(new Set(p.map((a) => a.alias)).size, 100);
    assert.deepStrictEqual([...new Set(p.map((a) => a.operator))].length, 4);
    const leanings = new Set(p.map((a) => `${a.config.disposition}|${a.config.trust_model}|${a.config.lean_pts}`));
    assert.ok(leanings.size >= 60, `only ${leanings.size} distinct leanings`);
    assert.ok(p.every((a) => a.config.fan_qty === undefined && a.config.order_qty <= 50));
  });
  await test('momentum crowd agents are handed the market\'s real move, or a quarter of the crowd never trades', () => {
    const fs = require('fs'); const path = require('path');
    const strip = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8').replace(/^\s*\/\/.*$/gm, '');
    assert.match(strip('agents/lib/opinion.js'), /decide\(\{[^}]*recentChangePct/, 'tradeOpinion no longer passes a recent move to the disposition');
    assert.match(strip('agents/crowd.js'), /recentChangePct: moved/, 'the crowd no longer computes the market\'s move since it opened');
  });

  if (attempted < 9) process.exitCode = 1;
  console.log(`\n${passed} of ${attempted} passed`);
})();
