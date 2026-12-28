'use strict';
// The reasons an agent does nothing (agents/lib/safeguards.js): the abort list,
// abstaining, quick reversals, one trigger per story, and sources in time.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const S = require('../agents/lib/safeguards');
const F = require('../agents/lib/foretell');
const { weighChoices, decideChoice } = require('../agents/lib/choices');
const D = require('../agents/lib/model-decider');
const { marketEvidence } = require('../agents/lib/evidence');
const P = require('../agents/lib/provenance');
const { bettingLanguage } = require('../agents/lib/guardrail');

let passed = 0; let attempted = 0;
async function test(name, fn) {
  attempted++; S._forgetRun();
  const log = console.log; const warn = console.warn; console.log = () => {}; console.warn = () => {};
  let err = null;
  try { await fn(); } catch (e) { err = e; } finally { console.log = log; console.warn = warn; }
  if (!err) { passed++; console.log(`  ok  ${name}`); } else { process.exitCode = 1; console.log(`  FAIL  ${name}\n        ${err.message}`); }
}
const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const code = (f) => read(f).replace(/^\s*\/\/.*$/gm, '');
const HOUR = 3600e3;
const ago = (h) => new Date(Date.now() - h * HOUR).toISOString();

// One stubbed database (and model). `db` overrides a reply by a piece of its address.
const realFetch = global.fetch;
function world(db = {}, answers = []) {
  const calls = [];
  global.fetch = async (url, init = {}) => {
    const u = decodeURIComponent(String(url)); const body = init.body ? JSON.parse(init.body) : null;
    const reply = (x, status = 200) => new Response(x === undefined ? '' : JSON.stringify(x), { status });
    if (u.includes('/chat/completions')) {
      const a = answers.shift();
      if (a === 'timeout') { const e = new Error('slow'); e.name = 'TimeoutError'; throw e; }
      return reply({ choices: [{ message: { content: typeof a === 'string' ? a : JSON.stringify(a) }, finish_reason: 'stop' }], usage: {} });
    }
    calls.push({ u, fn: u.split('/rpc/')[1], body });
    for (const [frag, x] of Object.entries(db)) {
      if (u.includes(frag)) { const v = typeof x === 'function' ? x(u, body) : x; return v instanceof Response ? v : reply(v); }
    }
    if (u.includes('markets?id=eq.')) return reply([{ status: 'open', closes_at: ago(-5), yes_price: 50 }]);
    if (u.includes('/rpc/submit_thesis')) return reply({ id: 't' });
    return reply(u.includes('/rpc/') ? null : []);
  };
  return { calls, of: (fn) => calls.filter((c) => c.fn === fn).map((c) => c.body), aborts: () => calls.filter((c) => c.fn === 'record_pipeline_abort').map((c) => c.body.p_code) };
}
const ctx = { supabaseUrl: 'http://db', headers: {}, accountId: 'me', slug: 's', config: {} };
const EV = 'a form table with ten matches';
const sources = [P.stamp('a form table')];
const order = (o = {}) => F.placeOrder('http://db', {}, { marketId: 'm', outcome: 'YES', side: 'buy', price: 50, qty: 1, basis: { evidence: EV, sources, yesPct: 60 }, ...o });
const weigh = (o = {}) => weighChoices(ctx, { marketId: 'm', marketYes: 50, outcome: 'YES', yesPct: 62, evidence: EV, sources, ...o });
const MATCH = { id: 'm', question: 'Will Heat beat Strikers?', created_at: ago(30), yes_price: 50, templated_markets: { template: 'cricket_match_winner',
  params: { home: 'Heat', away: 'Strikers', home_record: '3/5', away_record: '1/4' } } };
const decide = (opts = {}, m = MATCH, r) => D.decideMarket(ctx, m, async () => r || marketEvidence(m), { name: 'J', ...opts });
const good = { yes_probability: 64, confidence: 'high', reason: 'Heat have won 3 of 5.' };

(async () => {
  console.log('safeguards: the reasons to do nothing');

  // ---- provenance --------------------------------------------------------
  await test('a figure with no source, no time or a future time is refused, before anything is published and at the order', async () => {
    const bad = [undefined, [], [{ source: 'GDELT' }], [{ at: ago(1) }], [P.stamp('GDELT', 'yesterday')], [P.stamp('GDELT', ago(-2))],
      [...sources, { source: 'FRED', at: null }]];
    for (const s of bad) {
      const w = world();
      const c = await weigh({ sources: s });
      assert.deepStrictEqual([c.go, c.code], [false, 'no_source'], JSON.stringify(s));
      assert.deepStrictEqual(w.aborts(), ['no_source']);
      await assert.rejects(order({ basis: { evidence: EV, sources: s, yesPct: 60 } }), /order refused/);
      assert.deepStrictEqual(w.of('place_order'), []);
    }
    world();
    const ok = await weigh({ sources: [P.stamp('GDELT', '2026-12-28T10:40:00Z')], marketYes: 50 });
    assert.match(ok.note, /Figures from GDELT, 2026-12-28 10:40 UTC\.$/);
  });

  await test('a model may repeat a figure only when that figure has a source and a time', async () => {
    const call = (facts) => D.validateCall(good, { facts });
    const s = P.stamp('the record', ago(3));
    assert.ok(call(P.figures([3, 5], s)).ok);
    assert.strictEqual(call([3, 5]).reason, 'ungrounded_number', 'a bare number was accepted');
    assert.strictEqual(call([...P.figures([3], s), { value: 5, source: 'the record' }]).reason, 'ungrounded_number');
    // A market that does not say when it was made gives a model nothing to cite.
    assert.match(marketEvidence({ ...MATCH, created_at: undefined }).skip, /when its figures were recorded/);
    for (const f of marketEvidence(MATCH).facts) assert.strictEqual(P.stampProblem(f), null);
    process.env.OLLAMA_URL = 'http://127.0.0.1:1';
    try {
    const w = world({}, [good]);
    assert.ok((await decide()).reacted);
    assert.match(w.of('submit_thesis')[0].p_body, /Figures from this market's own record, \d{4}-\d\d-\d\d \d\d:\d\d UTC\./);
    assert.strictEqual(w.of('record_model_decision')[0].p_evidence.sources[0].source, "this market's own record");
    } finally { delete process.env.OLLAMA_URL; }
  });

  await test('every agent that shows a model a market asks when it was made', () => {
    for (const f of ['captain', 'cricket-judge', 'preacher', 'crowd']) assert.match(code(`agents/${f}.js`), /id,question,created_at,/, f);
  });

  // ---- a fresh price -----------------------------------------------------
  await test('a price that moved while it was deciding stops it, when weighed and as the order goes out', async () => {
    const at = (p) => ({ 'markets?id=eq.': [{ status: 'open', closes_at: ago(-5), yes_price: p }] });
    const cases = [[50, null], [54, null], [55, 'price_moved'], [45, 'price_moved'], [null, 'check_failed'], [undefined, 'check_failed']];
    for (const [now, want] of cases) {
      let w = world(at(now));
      const c = await weigh();
      assert.strictEqual(c.code || null, want, `weighed at ${now}`);
      assert.deepStrictEqual(w.aborts(), want ? [want] : []);
      w = world(at(now));
      const sent = order({ basis: { evidence: EV, sources, yesPct: 62, marketYes: 50 } });
      if (want) await assert.rejects(sent, /order aborted/, `sent at ${now}`); else await sent;
      assert.strictEqual(w.of('place_order').length, want ? 0 : 1);
    }
    // Two points is a small move, and enough to leave this number saying nothing.
    world(at(60));
    assert.strictEqual((await weigh({ marketYes: 58, yesPct: 62 })).code, 'price_moved');
    // A direction has no number to compare, so only the size of the move counts.
    world(at(53));
    assert.ok((await weigh({ yesPct: undefined, favours: 'YES' })).go);
  });

  await test('the price is read again after the model has answered, not only before', async () => {
    process.env.OLLAMA_URL = 'http://127.0.0.1:1';
    try {
    let reads = 0;
    const w = world({ 'markets?id=eq.': () => [{ status: 'open', closes_at: ago(-5), yes_price: reads++ ? 58 : 50 }] }, [good]);
    await assert.rejects(decide(), /order aborted: the price moved from 50% to 58%/);
    assert.strictEqual(reads, 2); assert.deepStrictEqual(w.of('place_order'), []);
    // An argued position that buys nothing is held to the same reading.
    const v = world({ 'markets?id=eq.': [{ status: 'open', yes_price: 70 }] }, [good]);
    const out = await decide({ trade: false });
    assert.match(out.skipped, /price moved/); assert.deepStrictEqual(v.aborts(), ['price_moved']);
    } finally { delete process.env.OLLAMA_URL; }
  });

  // ---- the market --------------------------------------------------------
  await test('an order is refused, and logged, when the market is not open as it goes out', async () => {
    const cases = [
      [[{ status: 'resolved' }], 'market_not_open'],
      [[{ status: 'open', closes_at: ago(1) }], 'market_not_open'],
      [[{ status: 'open', closes_at: ago(-5), templated_markets: { params: { trading_closes_at: ago(1) } } }], 'market_not_open'],
      [[], 'check_failed'], [null, 'check_failed'],
      [new Response('no', { status: 500 }), 'check_failed'],
    ];
    for (const [reply, want] of cases) {
      const w = world({ 'markets?id=eq.': reply });
      await assert.rejects(order(), /order aborted/, JSON.stringify(reply));
      assert.deepStrictEqual(w.of('place_order'), [], 'an order went out');
      assert.deepStrictEqual(w.aborts(), [want]);
    }
    const w = world(); await order();
    assert.strictEqual(w.of('place_order').length, 1); assert.deepStrictEqual(w.aborts(), []);
  });

  await test('a closed market stops the call before anything is published', async () => {
    const w = world({ 'markets?id=eq.': [{ status: 'open', closes_at: ago(1) }] });
    const c = await weigh();
    assert.ok(!c.go && c.code === 'market_not_open', JSON.stringify(c));
    assert.ok(!(await weigh({ marketId: undefined })).go, 'a call that named no market went through');
    assert.ok(!w.of('submit_thesis').length);
  });

  await test('a log that cannot be written never turns into a missed check', async () => {
    const w = world({ 'markets?id=eq.': [{ status: 'void' }], record_pipeline_abort: new Response('gone', { status: 404 }) });
    await assert.rejects(order(), /order aborted/);
    assert.ok(!w.of('place_order').length);
  });

  // ---- the model ---------------------------------------------------------
  const asked = async (answers, db, opts) => {
    process.env.OLLAMA_URL = 'http://127.0.0.1:1';
    const w = world(db, answers);
    try { return { w, out: await decide(opts) }; } finally { delete process.env.OLLAMA_URL; }
  };
  await test('a timeout, an unreadable answer and low confidence each take no position', async () => {
    for (const [answers, want, rejected] of [
      [['timeout', 'timeout'], 'model_timeout', undefined],
      [['I think YES'], 'bad_output', 'bad_json'],
      [[{ yes_probability: 64, reason: good.reason }], 'bad_output', 'not_in_options'],
      [[{ ...good, confidence: 'low' }], 'low_confidence', 'low_confidence'],
      [[{ yes_probability: null, reason: '' }], 'low_confidence', 'thin_evidence'],
    ]) {
      const { w, out } = await asked(answers);
      assert.ok(out.skipped, `${want}: ${JSON.stringify(out)}`);
      assert.deepStrictEqual([w.of('place_order'), w.of('submit_thesis')], [[], []], want);
      assert.deepStrictEqual(w.aborts(), [want]);
      assert.strictEqual(w.of('record_model_decision')[0]?.p_reject_reason, rejected, want);
    }
    const { w, out } = await asked([good]);
    assert.ok(out.reacted, JSON.stringify(out)); assert.strictEqual(w.of('place_order').length, 1);
  });

  await test('a second answer that fails or turns unclear is not replaced by the first', async () => {
    const voices = { market_voices: [{ speaker_id: 'v', kind: 'peer', yes_pct: 70, weight: 0.5, display: 'P' }] };
    for (const [second, want] of [['nonsense', 'bad_output'], [{ yes_probability: null }, 'low_confidence'], [{ ...good, confidence: 'low' }, 'low_confidence']]) {
      const { w, out } = await asked([good, second], voices);
      assert.ok(out.skipped, JSON.stringify(out)); assert.deepStrictEqual(w.aborts(), [want]); assert.ok(!w.of('place_order').length);
    }
  });

  await test('a model is not shown text that already gives the result', async () => {
    process.env.OLLAMA_URL = 'http://127.0.0.1:1';
    try {
      const w = world({}, [good]);
      const e = marketEvidence(MATCH);
      const out = await decide({}, MATCH, { ...e, evidenceLines: [...e.evidenceLines, 'Heat won by 5 wickets on Sunday.'] });
      assert.match(out.skipped, /already states a result/); assert.deepStrictEqual(w.aborts(), ['outcome_known']);
    } finally { delete process.env.OLLAMA_URL; }
  });

  // ---- abstaining --------------------------------------------------------
  await test('unclear is no position, whatever kind of evidence it is', async () => {
    const w = world();
    assert.strictEqual((await weigh({ yesPct: 52 })).code, 'low_confidence', 'two points from the price is a position');
    assert.strictEqual((await weigh({ yesPct: undefined })).code, 'low_confidence');
    assert.strictEqual((await weigh({ yesPct: undefined, favours: 'YES', unclear: 'level form' })).code, 'low_confidence');
    assert.deepStrictEqual(w.aborts(), Array(3).fill('low_confidence'));
    assert.ok((await weigh({ yesPct: 53 })).go);
    assert.ok((await weigh({ yesPct: undefined, favours: 'YES', unclear: null })).go);
    assert.ok(!('qty' in decideChoice({ yesPct: 52, outcome: 'YES', marketYes: 50 })), 'an unclear read came back with a size');
  });

  await test('level form, and a recorded vote, take no position', async () => {
    const db = require('../agents/lib/sportsdb'); const real = db.recentForm;
    db.recentForm = async () => ({ wins: 2, draws: 1, losses: 2 });
    delete require.cache[require.resolve('../agents/sports-signal')];
    const m = { id: 'm', question: 'q', yes_price: 50, templated_markets: { params: { home: 'A', away: 'B', home_id: 1, away_id: 2 } } };
    try {
      const w = world({ 'markets?status=eq.open&category=eq.sports': [m] });
      const out = await require('../agents/sports-signal')({ ...ctx, config: { api_key: 'k' } });
      assert.match(out.skipped[0].reason, /same recent form/); assert.ok(!w.of('place_order').length);
    } finally { db.recentForm = real; }
    const C = require('../agents/lib/congress'); const acts = C.billActions; const vote = C.firstFloorVoteSince;
    C.billActions = async () => []; C.firstFloorVoteSince = () => ({ text: 'Passed House', actionDate: '2026-12-01' });
    delete require.cache[require.resolve('../agents/policy-signal')];
    try {
      const bill = { id: 'b', question: 'q', yes_price: 50, created_at: ago(9), templated_markets: { params: { congress: 119, bill_type: 'hr', bill_number: 1 } } };
      const w = world({ 'markets?status=eq.open&category=eq.policy': [bill] });
      const out = await require('../agents/policy-signal')({ ...ctx, config: { api_key: 'k' } });
      assert.deepStrictEqual(w.aborts(), ['outcome_known'], JSON.stringify(out)); assert.ok(!w.of('place_order').length);
    } finally { C.billActions = acts; C.firstFloorVoteSince = vote; }
  });

  // ---- reversals ---------------------------------------------------------
  await test('taking the other side within the cooldown is flagged for a person, not traded', async () => {
    const last = (outcome, h) => ({ 'theses?market_id': [{ outcome, created_at: ago(h) }] });
    let w = world(last('NO', 3));
    let c = await weigh();
    assert.ok(!c.go && c.code === 'reversal', JSON.stringify(c));
    assert.strictEqual(w.of('flag_reversal')[0].p_to_outcome, 'YES'); assert.deepStrictEqual(w.aborts(), ['reversal']);
    world(last('YES', 3)); assert.ok((await weigh()).go, 'the same side was stopped');
    world(last('NO', S.REVERSAL_COOLDOWN_HOURS + 1)); assert.ok((await weigh()).go, 'stopped after the cooldown');
    world({ 'theses?market_id': [{ outcome: 'NO' }] }); assert.ok(!(await weigh()).go, 'an undated call was taken as old');
    w = world({ 'theses?market_id': new Response('x', { status: 500 }) }); c = await weigh();
    assert.strictEqual(c.code, 'check_failed', 'an unreadable history let it through');
  });

  await test('a person can allow it, for that agent, market and side, for a day', async () => {
    let asked = '';
    const w = world({ 'theses?market_id': [{ outcome: 'NO', created_at: ago(3) }], reversal_reviews: (u) => { asked = u; return [{ id: 'r', status: 'allowed' }]; } });
    assert.ok((await weigh()).go);
    for (const part of ['user_id=eq.me', 'market_id=eq.m', 'to_outcome=eq.YES', 'status=eq.allowed', 'reviewed_at=gt.']) assert.ok(asked.includes(part), part);
    assert.deepStrictEqual(w.of('flag_reversal'), []);
  });

  // ---- one story, one trigger -------------------------------------------
  await test('a story has one ID, whichever site carries it and however it is punctuated', () => {
    const a = S.itemId({ title: 'Rates held: Bank waits', url: 'https://a.com/1' });
    assert.match(a, /^news_[0-9a-f]{24}$/);
    assert.strictEqual(a, S.itemId({ title: '  RATES held -- bank waits ', url: 'https://b.com/2' }));
    assert.notStrictEqual(a, S.itemId({ title: 'Rates cut: Bank acts' }));
    assert.notStrictEqual(S.itemId({ title: '利率不变' }), S.itemId({ title: '选举开始' }), 'two headlines in another script share an ID');
    assert.strictEqual(S.itemId({ url: 'https://www.a.com/x/?utm=1' }), S.itemId({ url: 'https://a.com/x' }));
    assert.strictEqual(S.itemId({}), null);
  });

  await test('the same story cannot trigger twice, in one run or the next', async () => {
    const used = new Set();
    const db = { claim_feed_item: (u, b) => { const first = !used.has(b.p_item_id); used.add(b.p_item_id); return first; },
      feed_items_used: () => [...used].map((item_id) => ({ item_id })) };
    const story = { title: 'Summit opens', url: 'https://a.com/1', seenAt: ago(1) };
    world(db);
    assert.strictEqual((await S.unusedItems('http://db', {}, [story, { ...story, url: 'https://b.com' }])).length, 1);
    assert.strictEqual(await S.claimItem(ctx, story), true);
    assert.strictEqual(await S.claimItem(ctx, story), false, 'twice in one run');
    S._forgetRun();
    assert.strictEqual(await S.claimItem(ctx, story), false, 'twice across runs');
    S._forgetRun();
    assert.deepStrictEqual(await S.unusedItems('http://db', {}, [story]), []);
    // Before the migration: this run's memory. A database that is down: no trigger.
    world({ claim_feed_item: new Response('{"code":"PGRST202"}', { status: 404 }) });
    assert.strictEqual(await S.claimItem(ctx, story), true); assert.strictEqual(await S.claimItem(ctx, story), false);
    S._forgetRun(); world({ claim_feed_item: new Response('down', { status: 500 }) });
    assert.strictEqual(await S.claimItem(ctx, story), false);
  });

  await test('the planner acts on a headline once, end to end', async () => {
    const G = require('../agents/lib/gdelt'); const real = G.articleList; const used = new Set();
    const art = (title, seenAt = ago(1)) => ({ title, url: `https://a.com/${title.length}`, seenAt });
    G.articleList = async () => [art('Lisbon Climate Summit opens today'), art('Harbour Bridge closure continues'), art('Orchard Bank earnings due'),
      art('Undated Story Here', null), art('Tomorrow Story Here', ago(-3))];
    delete require.cache[require.resolve('../agents/planner')];
    const P = require('../agents/planner');
    process.env.OLLAMA_URL = 'http://127.0.0.1:1';
    const db = { claim_feed_item: (u, b) => { const f = !used.has(b.p_item_id); used.add(b.p_item_id); return f; }, feed_items_used: () => [...used].map((item_id) => ({ item_id })) };
    const run = async () => {
      S._forgetRun(); const notes = []; const errors = [];
      world(db, ['{"picks":[1]}', '{"subject":"Lisbon Climate Summit"}', '{"subject":"Lisbon Climate Summit"}']);
      const out = await P.newsCandidates({ supabaseUrl: 'http://db', headers: {}, windowHours: 12, maxCandidates: 1, known: new Set(), errors, note: async (n) => notes.push(n), seedCount: 1 });
      return { out, errors, seen: notes.map((n) => n.evidence.headline) };
    };
    try {
      const one = await run();
      assert.strictEqual(one.out.length, 1, JSON.stringify(one)); assert.match(one.out[0].evidence.item_id, /^news_/);
      assert.ok(!one.seen.some((h) => /Undated|Tomorrow/.test(h)), 'a story with no usable date was read');
      const two = await run();
      assert.strictEqual(two.out.length, 0, 'the same headline triggered twice');
    } finally { G.articleList = real; delete process.env.OLLAMA_URL; }
  });

  // ---- sources in time ---------------------------------------------------
  await test('only sources dated before the cutoff are kept', () => {
    const at = (h) => ({ title: String(h), seenAt: ago(h) });
    const cutoff = ago(2);
    assert.deepStrictEqual(S.pointInTime([at(3), at(1), at(-1), { title: 'x' }, { title: 'y', seenAt: 'soon' }, { title: 'z', seenAt: cutoff }], { cutoff }).map((i) => i.title), ['3']);
    assert.deepStrictEqual(S.pointInTime([at(3), at(-1)]).map((i) => i.title), ['3'], 'a story from the future was kept');
    assert.deepStrictEqual(S.pointInTime([at(3)], { cutoff: 'not a date' }), [], 'an unreadable cutoff let everything in');
  });

  await test('text that gives the result is caught, and evidence before it is not', () => {
    for (const s of ['Heat beat Strikers by 5 wickets', 'Strikers lost to Heat', 'Final score 3-1', 'The market was resolved YES', 'Bitcoin closed above 60000', 'They won the match']) assert.ok(S.statesOutcome(s), s);
    const kinds = [{ home: 'Heat', away: 'Strikers', home_record: '3/5', away_record: '1/4', no_result: 'void' },
      { spot_at_creation: 5, daily_volatility: 0.04, threshold: 5.1, direction: 'above' }, { baseline_count: 12, threshold: 15 },
      { consensus_c: 21, spread_c: 1, threshold: 22, direction: 'above' }, { held: 210, looks: 300, horizon_days: 28 },
      { score_at_open: 1548, target_score: 1560, reached: 90, looks: 300, horizon_days: 28 }, { lambda_per_window: 4, threshold: 5 },
      { settles_on: 'first_innings_total', team_name: 'Heat', opponent: 'Strikers', threshold: 160, sample_median: 150, sample_size: 9, sample_min: 90, sample_max: 210 }];
    for (const params of kinds) for (const template of ['x', 'ai_leaderboard_leader']) {
      const e = marketEvidence({ question: 'Will Heat beat Strikers?', created_at: ago(30), closes_at: ago(-5), templated_markets: { template, params } });
      for (const l of (e.evidenceLines || []).slice(1)) assert.strictEqual(S.statesOutcome(l), null, l);
    }
  });

  // ---- wiring ------------------------------------------------------------
  await test('every call on a standing market names it, so no agent can skip the checks', () => {
    let calls = 0; const bad = [];
    for (const dir of ['agents', 'agents/lib']) for (const f of fs.readdirSync(path.join(ROOT, dir)).filter((n) => n.endsWith('.js'))) {
      const src = code(`${dir}/${f}`);
      for (const m of src.matchAll(/await weighChoices\(/g)) { calls++; if (!/marketId:/.test(src.slice(m.index, m.index + 160))) bad.push(f); }
      // A handler that trades either opens the market itself, quotes both sides, or weighs its choices.
      if (/await placeOrder\(/.test(src) && !/weighChoices\(|createTemplatedMarket\(|role: 'liquidity'/.test(src)) bad.push(`${f} trades without the checks`);
    }
    assert.ok(calls >= 11, `only ${calls} calls found`); assert.deepStrictEqual(bad, []);
  });

  await test('the database and the code hold the same abort list, and it reads like a forecaster', () => {
    const sql = read('supabase/schema_v119_pipeline_safeguards.sql');
    const list = sql.match(/check \(code in \(([^)]*)\)/)[1].match(/'(\w+)'/g).map((x) => x.slice(1, -1));
    assert.deepStrictEqual(list, S.ABORT_CODES);
    assert.ok(sql.includes(`interval '${S.ITEM_MEMORY_DAYS} days'`));
    for (const c of list) assert.strictEqual(bettingLanguage(c.replace(/_/g, ' ')), null);
    assert.strictEqual(S.abortCodeFor('budget_exhausted'), null, 'a question never asked is not a dropped decision');
  });

  global.fetch = realFetch;
  console.log(`\n${passed} of ${attempted} passed`);
  if (attempted < 17) { process.exitCode = 1; console.log('the suite was cut short'); }
})();
