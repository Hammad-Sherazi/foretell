// scripts/test-ai-leaderboard.js
//
// The AI and cricket desks: prices, settlement, and every agent run start to
// finish against a stubbed network. Company and team names are invented. The
// stub answers in the shapes each provider documents; it proves our half.

const assert = require('assert');
const arena = require('../agents/lib/arena');
const F = require('../agents/ai-leaderboard-factory');
const { leadRead } = require('../agents/ai-leaderboard-signal');
const { headlines } = require('../agents/lib/topics');
const odds = require('../agents/cricket-odds-signal');

// The clients pace themselves a second or more apart. Nothing here is a real
// service, so do not wait.
const wait = global.setTimeout;
global.setTimeout = (fn, ms, ...a) => wait(fn, ms > 5000 ? ms : 0, ...a);

let passed = 0; let attempted = 0;
async function test(name, fn) {
  attempted += 1;
  try { await fn(); passed += 1; console.log(`  ok  ${name}`); }
  catch (e) { console.log(`FAIL  ${name}\n      ${e.message}`); process.exitCode = 1; }
}
const today = new Date().toISOString().slice(0, 10);
const ed = (daysAgo, orgs, score) => ({ date: arena.addDays(today, -daysAgo), orgs: [].concat(orgs), models: ['m'], score });
// First place swaps every 20 days; the score climbs a point every 5.
const swapping = Array.from({ length: 73 }, (_, i) => ed((72 - i) * 5, Math.floor(i / 4) % 2 ? 'Acme' : 'Northwind', 1400 + i));

(async () => {
  await test('the edition in force is the newest one on or before the day', () => {
    const l = [ed(10, 'A', 1), ed(5, 'B', 2)];
    assert.strictEqual(arena.editionOn(l, arena.addDays(today, -6)).orgs[0], 'A');
    assert.strictEqual(arena.editionOn(l, arena.addDays(today, -5)).orgs[0], 'B');
    assert.strictEqual(arena.editionOn(l, arena.addDays(today, -11)), null);
  });

  await test('both published spellings of the columns are read, and neither is an error', async () => {
    const row = { leaderboard_publish_date: '2026-12-20T00:00:00', rank: 1, model_name: 'm', organization: 'Acme' };
    assert.strictEqual(arena.readRow({ ...row, rating: 1500, rating_lower: 1490 }).score, 1500);
    assert.strictEqual(arena.readRow({ ...row, score: 1500, score_ci_lower: 1490 }).lower, 1490);
    assert.strictEqual(arena.readRow(row).score, null, 'a missing score became a number');
    assert.strictEqual(arena.readRow(row).date, '2026-12-20');
  });

  await test('a company spelled in lower case is shown capitalised, and compared as it was', async () => {
    assert.strictEqual(arena.displayName('northwind'), 'Northwind');
    assert.strictEqual(arena.displayName('blue-sky labs'), 'Blue-Sky Labs');
    assert.strictEqual(arena.displayName('NorthWind AI'), 'NorthWind AI', 'a name with its own capitals was changed');
    const low = swapping.map((e) => ({ ...e, orgs: e.orgs.map((o) => o.toLowerCase()) }));
    const spec = F.leaderSpec('text', 'northwind', 'm', F.leaderQuestion(low), arena.addDays(today, 7));
    assert.match(spec.question, /^Will Northwind still/, spec.question);
    assert.strictEqual(spec.params.company, 'northwind', 'settlement would compare against a name the data never uses');
  });

  await test('first place is priced from how often it really held', () => {
    // In place 20 days at a time, so 7 days on it has held about 13 in 20.
    const q = F.holdRate(swapping, 7);
    assert.ok(Math.abs(q.probability - 0.65) < 0.04, `priced at ${q.probability}`);
    assert.strictEqual(F.holdRate(swapping.slice(-3), 7), null, 'priced on a fortnight of history');
    const never = swapping.map((e) => ({ ...e, orgs: ['Acme'] }));
    assert.match(F.leaderQuestion(never).skip, /not in doubt/, 'asked a question with an obvious answer');
  });

  await test('the score question asks for a rise that has really happened', () => {
    const q = F.scoreQuestion(swapping.map((e, i) => ({ ...e, score: 1400 + i + (i % 7) })));
    assert.ok(!q.skip, q.skip);
    assert.ok(q.target > q.now, 'the bar is already met');
    assert.ok(q.probability >= 0.12 && q.probability <= 0.88);
    assert.match(F.scoreQuestion(swapping.map((e) => ({ ...e, score: 1400 }))).skip, /not moved/);
  });

  await test('settlement reads the edition for the day, not the newest', () => {
    const list = [ed(9, 'Acme', 1500), ed(2, 'Northwind', 1520)];
    const p = { target_date: arena.addDays(today, -4), company: 'Acme', target_score: 1510 };
    assert.strictEqual(F.settle(F.LEADER, p, list, today).outcome, 'YES');
    assert.strictEqual(F.settle(F.SCORE, p, list, today).outcome, 'NO');
    assert.strictEqual(F.settle(F.SCORE, { ...p, target_score: 1500 }, list, today).outcome, 'YES', 'N exactly is "N or more"');
    assert.strictEqual(F.settle(F.LEADER, p, [ed(9, ['Northwind', 'Acme'], 1)], today).outcome, 'YES', 'a tie for first counts');
    assert.strictEqual(F.settle(F.LEADER, p, [ed(90, 'Acme', 1500)], today).outcome, null, 'settled from a board abandoned months ago');
  });

  await test('a bigger lead is a safer lead, and being behind is under even', () => {
    const row = (org, score) => ({ org, score, model: 'm', lower: score - 5, upper: score + 5 });
    const p = (gap) => leadRead([row('Acme', 1500), row('Northwind', 1500 - gap)], 'Acme', swapping, 14).yesPct;
    assert.ok(p(40) > p(5) && p(5) > 50 && p(-5) < 50, `${p(40)} ${p(5)} ${p(-5)}`);
    assert.ok(leadRead([row('Acme', 1500)], 'Acme', swapping, 14).skip, 'no rival, but a probability anyway');
    assert.ok(leadRead([{ ...row('Acme', 1500), lower: null }, row('B', 1)], 'Acme', swapping, 14).skip);
  });

  await test('news is on topic, once, and linked', () => {
    const a = (title, n) => ({ title, url: `https://e.x/${n}`, domain: 'e.x', seenAt: null });
    const got = headlines('ai', [a('New AI model tops chart', 1), a('New AI Model Tops Chart!', 2), a('He said it would rain', 3), a('Chatbot use doubles', 4)]);
    assert.deepStrictEqual(got.map((g) => g.url), ['https://e.x/1', 'https://e.x/4']);
    assert.strictEqual(headlines('cricket', [a('Cricketer hits fifty', 1), a('Parliament sits', 2)]).length, 1);
  });

  // ---- bookmakers on cricket --------------------------------------------
  const start = new Date(Date.now() + 24 * 3600e3).toISOString();
  const event = (home, away, commence, names, prices) => ({ home, away, commence, books: [{ bookmaker: 'b', names, prices }] });
  await test('bookmaker prices land on the right team, on the right day', () => {
    const p = { home: 'Sydney Sixers', away: 'Sydney Thunder', starts_at: start, no_result_share: 0.1 };
    const good = event('Sydney Thunder', 'Sydney Sixers', start, ['Sydney Thunder', 'Sydney Sixers'], [4, 1.25]);
    const r = odds.readOdds([good], p);
    assert.ok(r.yesPct > 65 && r.yesPct < 75, `a 1.25 favourite less a 10% washout should be near 71, got ${r.yesPct}`);
    const nextWeek = { ...good, commence: new Date(Date.now() + 8 * 86400e3).toISOString() };
    assert.match(odds.readOdds([nextWeek], p).skip, /no outside source/, 'used the return match');
    assert.strictEqual(odds.sportKeyFor('Australian Big Bash League'), 'cricket_big_bash');
    assert.strictEqual(odds.sportKeyFor('Village Cup'), null);
  });

  // ---- each agent, start to finish --------------------------------------
  function world({ due = {}, open = [], review = [], routes = {} } = {}) {
    const calls = [];
    global.fetch = async (url, opts = {}) => {
      const u = decodeURIComponent(String(url)); const body = opts.body ? JSON.parse(opts.body) : null;
      const reply = (j) => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => j, text: async () => JSON.stringify(j) });
      for (const [frag, fn] of Object.entries(routes)) if (u.includes(frag)) {
        calls.push(['fetch', u]);
        const out = typeof fn === 'function' ? fn(u) : fn;
        if (out && out.__refuse) return { ok: false, status: 400, headers: { get: () => null }, json: async () => out, text: async () => JSON.stringify({ message: out.__refuse }) };
        if (body && frag.includes('/rpc/')) calls.push([frag.split('/rpc/')[1], body]);
        return reply(out);
      }
      if (u.includes('/rpc/')) {
        const fn = u.split('/rpc/')[1]; calls.push([fn, body]);
        if (fn === 'propose_market') return reply({ id: 'p' });
        if (fn === 'promote_proposal') return reply({ id: `m${calls.length}` });
        if (fn === 'record_topic_updates') return reply(body.p_items.length);
        return reply(null);
      }
      if (u.includes('/comments') && body) { calls.push(['comment', body[0]]); return reply([{}]); }
      if (u.includes('resolves_at=lte')) return reply(due[u.match(/template=eq\.(\w+)/)[1]] || []);
      if (u.includes('markets.status=eq.open')) return reply(open);
      if (/markets\?status=eq\.open&category=eq\./.test(u)) return reply(review);
      return reply([]);
    };
    const of = (n) => calls.filter((c) => c[0] === n).map((c) => c[1]);
    return { calls, of };
  }
  const ctx = (config = {}) => ({ supabaseUrl: 'http://db', headers: {}, accountId: 'me', slug: 's', config });

  const boardRows = (n = 12) => Array.from({ length: n }, (_, i) => ({ row: {
    leaderboard_publish_date: arena.addDays(today, -1), rank: i + 1, model_name: `Model ${i + 1}`,
    organization: ['Northwind', 'Acme', 'Initech'][i % 3], rating: 1500 - i * 6, rating_lower: 1496 - i * 6, rating_upper: 1504 - i * 6, category: 'overall' } }));
  const pastRows = swapping.map((e, i) => ({ row: { leaderboard_publish_date: e.date, rank: 1, model_name: 'm', organization: e.orgs[0], rating: 1400 + i + (i % 7) } })).reverse();
  const board = { 'datasets-server': (u) => ({ rows: u.includes('split=latest') ? boardRows() : pastRows, num_rows_total: 73 }) };

  await test('the AI factory posts standings, opens markets and settles them', async () => {
    const w = world({ routes: board, due: { ai_leaderboard_leader: [{ market_id: 'due', params: { board: 'text', target_date: arena.addDays(today, -2), company: 'Nobody' }, markets: { status: 'open' } }] } });
    const out = await require('../agents/ai-leaderboard-factory')(ctx({ boards: ['text'] }));
    assert.deepStrictEqual(out.errors, []);
    assert.strictEqual(w.of('propose_resolution')[0].p_outcome, 'NO');
    assert.strictEqual(out.created.length, 2, JSON.stringify(out.skipped));
    const kinds = w.of('record_topic_updates')[0].p_items.map((i) => i.kind);
    assert.strictEqual(kinds.filter((k) => k === 'ranking').length, 10);
    assert.ok(kinds.includes('milestone'), 'a change at the top was not reported');
    for (const t of w.of('attach_market_template')) {
      assert.ok(t.p_params.opening_probability > 0.1 && t.p_params.opening_probability < 0.9);
      assert.ok(Date.parse(t.p_params.trading_closes_at) < Date.parse(t.p_resolves_at));
    }
    assert.strictEqual(w.of('place_order').length, 2);
    assert.strictEqual(w.of('comment')[0].user_id, 'me');
  });

  await test('a factory opens no more markets than it may argue for today', async () => {
    const w = world({ routes: { ...board, '/rpc/trust_tier': 1, '/rpc/rate_limit_for': [{ max_events: 5, window_minutes: 1440 }],
      'theses?author_id=eq.me': [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }] } });
    const out = await require('../agents/ai-leaderboard-factory')(ctx({ boards: ['text'] }));
    assert.strictEqual(out.created.length, 1, JSON.stringify(out.skipped));
    assert.ok(out.skipped.some((x) => /1 more opening case/.test(x)), 'the reason for opening fewer is not given');
    const since = Date.parse(decodeURIComponent(w.of('fetch').find((u) => u.includes('theses?author_id')).match(/created_at=gt\.([^&]+)/)[1]));
    assert.ok(Math.abs(Date.now() - 1440 * 60e3 - since) < 60e3, 'counted cases over the wrong window');
  });

  await test('a refused case still leaves the market its first price and comment', async () => {
    const w = world({ routes: { ...board, '/rpc/submit_thesis': { __refuse: 'rate limit reached for thesis -- try again later' } } });
    const out = await require('../agents/ai-leaderboard-factory')(ctx({ boards: ['text'] }));
    assert.strictEqual(out.created.length, 2);
    assert.strictEqual(w.of('place_order').length, 2, 'no opening order after the case was refused');
    assert.strictEqual(w.of('comment').length, 2);
    assert.match(out.created[0].error, /^case: /);
  });

  await test('an open question is not asked again', async () => {
    const w = world({ routes: board, open: [{ template: F.LEADER, params: { board: 'text' } }] });
    await require('../agents/ai-leaderboard-factory')(ctx({ boards: ['text'] }));
    assert.strictEqual(w.of('propose_market').length, 0);
  });

  await test('the AI signal trades on the size of the lead', async () => {
    const m = { id: 'x', yes_price: 60, templated_markets: { template: F.LEADER, params: { board: 'text', company: 'Northwind', target_date: arena.addDays(today, 14) } } };
    const w = world({ routes: board, review: [m] });
    const out = await require('../agents/ai-leaderboard-signal')(ctx({ edge_cents: 0 }));
    assert.deepStrictEqual(out.errors, []);
    assert.strictEqual(w.of('place_order')[0]?.p_outcome, 'YES', `a 6-point lead on a slow board is worth more than 60%: ${JSON.stringify(out)}`);
  });

  // A declared fan leans, says so, and leans the RIGHT way: a fan of the
  // leader toward YES, a fan of a rival on the same board toward NO.
  await test('a declared allegiance moves the reading by its stated points and is disclosed', async () => {
    const m = () => ({ id: 'x', yes_price: 60, templated_markets: { template: F.LEADER, params: { board: 'text', company: 'Northwind', target_date: arena.addDays(today, 14) } } });
    world({ routes: board, review: [m()] });
    const base = await require('../agents/ai-leaderboard-signal')(ctx({ edge_cents: 0 }));
    const raw = base.reacted[0].yes_pct;

    let w = world({ routes: board, review: [m()] });
    const rival = await require('../agents/ai-leaderboard-signal')(ctx({ edge_cents: 0, allegiances: [{ favours: 'Acme', lean_pts: 7 }] }));
    assert.strictEqual(rival.reacted[0].lean_pts, -7, `a fan of a rival on the board did not lean NO: ${JSON.stringify(rival)}`);
    assert.ok(Math.abs(rival.reacted[0].yes_pct - Math.max(1, raw - 7)) < 0.051, `${rival.reacted[0].yes_pct} vs ${raw} - 7`);
    const body = w.of('submit_thesis')[0].p_body;
    assert.match(body, /I follow Acme openly, which moves my reading 7 points toward them/, 'the lean was not disclosed in the thesis');

    w = world({ routes: board, review: [m()] });
    const fan = await require('../agents/ai-leaderboard-signal')(ctx({ edge_cents: 0, allegiances: [{ favours: 'northwind', lean_pts: 40 }] }));
    assert.strictEqual(fan.reacted[0].lean_pts, 10, 'a lean above the 10-point ceiling was obeyed');

    w = world({ routes: board, review: [m()] });
    const stranger = await require('../agents/ai-leaderboard-signal')(ctx({ edge_cents: 0, allegiances: [{ favours: 'Globex', lean_pts: 7 }] }));
    assert.strictEqual(stranger.reacted[0].lean_pts, undefined, 'a fan of a company not on this board leaned anyway');
    assert.doesNotMatch(w.of('submit_thesis')[0].p_body, /I follow/);

    // The guardrail: following a side is never the reason to act. Priced where
    // the evidence sees no gap, a 10-point lean must not create one.
    const level = m(); level.yes_price = Math.round(raw);
    w = world({ routes: board, review: [level] });
    const loyal = await require('../agents/ai-leaderboard-signal')(ctx({ edge_cents: 0, allegiances: [{ favours: 'Acme', lean_pts: 10 }] }));
    assert.strictEqual(w.of('place_order').length, 0, 'an agent bought on loyalty alone');
    assert.match(JSON.stringify(loyal.skipped), /is not evidence/);
  });

  // Two years of a league: team 1 strong, team 2 weak.
  const T = { 1: 'Sydney Sixers', 2: 'Perth Scorchers', 3: 'Hobart Hurricanes', 4: 'Melbourne Stars' };
  const match = (id, h, a, days, over) => ({ id, league_id: 5, league: { name: 'Big Bash League' }, type: 'T20', localteam_id: h, visitorteam_id: a,
    localteam: { name: T[h] }, visitorteam: { name: T[a] }, starting_at: new Date(Date.now() + days * 86400e3).toISOString(), status: 'NS', runs: [], ...over });
  const played = Array.from({ length: 24 }, (_, i) => {
    const h = [1, 2][i % 2]; const a = [3, 4][Math.floor(i / 2) % 2]; const homeWon = h === 1 ? i % 8 !== 0 : i % 8 === 1;
    return match(100 + i, h, a, -5 - i * 7, { status: 'Finished', winner_team_id: homeWon ? h : a, note: `${T[homeWon ? h : a]} won by 5 runs`,
      runs: [{ team_id: h, inning: 1, score: 140 + (i * 7) % 50, wickets: 6 }, { team_id: a, inning: 2, score: 130 + (i * 11) % 60, wickets: 8 }] });
  });
  const coming = match(900, 1, 2, 1);
  const feed = (extra = {}) => ({ 'cricket.sportmonks.com': (u) => {
    const one = u.match(/\/fixtures\/(\d+)/);
    if (one) return { data: extra[one[1]] };
    return { data: u.includes('sort=-') ? played : [...played.slice(0, 1).map((f) => ({ ...f, starting_at: new Date(Date.now() - 86400e3).toISOString() })), coming], meta: { last_page: 1 } };
  } });

  await test('the cricket factory asks who wins and how many, from a cold start', async () => {
    const w = world({ routes: feed() });
    const out = await require('../agents/cricket-factory')(ctx({ api_key: 'k' }));
    assert.deepStrictEqual(out.errors, []);
    assert.strictEqual(out.created.length, 3, JSON.stringify(out.skipped));
    const made = w.of('attach_market_template');
    assert.ok(made.every((t) => t.p_params.trading_closes_at === new Date(coming.starting_at).toISOString()), 'trading runs into the match');
    assert.ok(made[0].p_params.opening_probability > 0.6, 'the strong side is not favoured');
    assert.ok(made[1].p_params.opponent_id, 'the bowling side is missing, so the signal agent cannot price it');
    assert.ok(w.of('propose_market').every((q) => /abandoned/.test(q.p_description)), 'rain is not explained');
    assert.deepStrictEqual(w.of('record_topic_updates')[0].p_items.map((i) => i.kind).sort(), ['fixture', 'result']);
  });

  await test('another provider already asking who wins stops a second copy', async () => {
    const w = world({ routes: feed(), open: [{ template: 'sports_match_winner', params: { home: 'Sydney Sixers', away: 'Perth Scorchers', starts_at: coming.starting_at } }] });
    await require('../agents/cricket-factory')(ctx({ api_key: 'k' }));
    assert.ok(w.of('attach_market_template').length, 'nothing was opened at all');
    assert.ok(w.of('attach_market_template').every((t) => t.p_template !== 'cricket_match_winner'));
  });

  await test('cricket settles both kinds from one request, and waits for an unfinished match', async () => {
    const card = match(7, 1, 2, -1, { status: 'Finished', winner_team_id: 2, note: 'Perth Scorchers won by 3 wickets', runs: [{ team_id: 1, inning: 1, score: 150 }, { team_id: 2, inning: 2, score: 151 }] });
    const row = (id, p) => ({ market_id: id, params: { fixture_id: 7, ...p }, markets: { status: 'open' } });
    const due = { cricket_match_winner: [row('w', { home_id: 1 })], cricket_first_innings_total: [row('t', { team_id: 1, threshold: 150 })] };
    let w = world({ routes: feed({ 7: card }), due });
    await require('../agents/cricket-factory')(ctx({ api_key: 'k', max_open: 0 }));
    assert.deepStrictEqual(w.of('propose_resolution').map((r) => [r.p_market_id, r.p_outcome]), [['w', 'NO'], ['t', 'YES']]);
    assert.strictEqual(w.of('fetch').filter((u) => u.includes('/fixtures/7')).length, 1);
    w = world({ routes: feed({ 7: { ...card, status: '2nd Innings', winner_team_id: null, note: '' } }), due: { cricket_match_winner: due.cricket_match_winner } });
    const out = await require('../agents/cricket-factory')(ctx({ api_key: 'k', max_open: 0 }));
    assert.strictEqual(w.of('propose_resolution').length, 0);
    assert.match(out.errors[0], /leaving this open/);
  });

  await test('the bowling-end signal trades with no hand-typed history', async () => {
    const m = { id: 'x', yes_price: 90, closes_at: coming.starting_at, templated_markets: { params: { settles_on: 'first_innings_total', threshold: 165, league_id: 5, team_name: T[1], opponent_id: 2, opponent: T[2] } } };
    const w = world({ routes: feed(), review: [m] });
    const out = await require('../agents/cricket-signal')(ctx({ api_key: 'k', edge_cents: 0 }));
    assert.deepStrictEqual(out.errors, []);
    assert.strictEqual(w.of('place_order')[0]?.p_outcome, 'NO', JSON.stringify(out));
  });

  await test('the odds signal prices a winner market from either provider', async () => {
    const m = { id: 'x', yes_price: 40, closes_at: coming.starting_at, templated_markets: { params: { home: T[1], away: T[2], starts_at: coming.starting_at, league_name: 'Australian Big Bash League' } } };
    const w = world({ review: [m], routes: { 'the-odds-api.com': [{ id: 'e', home_team: T[1], away_team: T[2], commence_time: coming.starting_at,
      bookmakers: [{ title: 'b', markets: [{ key: 'h2h', outcomes: [{ name: T[2], price: 3 }, { name: T[1], price: 1.4 }] }] }] }] } });
    const out = await odds(ctx({ api_key: 'k', edge_cents: 0, active_hour_mod: 1 }));
    assert.deepStrictEqual(out.errors, []);
    assert.strictEqual(w.of('place_order')[0]?.p_outcome, 'YES', JSON.stringify(out));
  });

  await test('what the model is shown, it may repeat', async () => {
    const llm = require('../agents/lib/llm');
    const real = llm.explainThesis; const seen = [];
    llm.explainThesis = async (o) => { seen.push(o); return null; };
    process.env.OLLAMA_URL = process.env.OLLAMA_URL || 'http://none';
    try {
      world({ routes: board }); await require('../agents/ai-leaderboard-factory')(ctx({ boards: ['text'] }));
      world({ routes: feed() }); await require('../agents/cricket-factory')(ctx({ api_key: 'k' }));
    } finally { llm.explainThesis = real; }
    assert.strictEqual(seen.length, 5, `asked ${seen.length} times`);
    for (const o of seen) assert.ok(llm.numbersAreGrounded(o.prompt, o.facts), `shown a figure it may not use: ${o.prompt}`);
  });

  if (attempted < 20) { console.log(`FAIL  only ${attempted} of 20 tests ran`); process.exitCode = 1; }
  console.log(`\n${passed} of ${attempted} passed`);
})();
