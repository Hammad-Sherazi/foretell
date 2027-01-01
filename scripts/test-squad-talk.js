'use strict';
// A squad that talks one at a time: numbers locked first, no copying, no
// hogging, no team loyalty, and no way for talk to become an order.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const T = require('../agents/lib/squad-talk');
const { gather } = require('../agents/lib/squad-evidence');
const { bettingLanguage } = require('../agents/lib/guardrail');
const runner = require('./run-squad-talk');

let passed = 0; let attempted = 0;
const realFetch = global.fetch;
async function test(name, fn) {
  attempted += 1;
  try { await fn(); passed += 1; console.log(`  ok  ${name}`); } catch (e) { process.exitCode = 1; console.log(`  FAIL  ${name}\n        ${e.stack}`); }
  finally { global.fetch = realFetch; }
}

const NOW = Date.parse('2026-12-31T01:20:00Z');
const market = {
  id: 'm1', question: 'Will Adelaide Strikers beat Melbourne Stars on 2026-12-31?', created_at: '2026-12-28T00:00:00Z', closes_at: '2026-12-31T08:15:00Z',
  templated_markets: { template: 'cricket_match_winner', params: { home: 'Adelaide Strikers', away: 'Melbourne Stars', home_id: 47, away_id: 51, league_id: 5,
    home_record: '8/20', away_record: '13/20', no_result: 'void', trading_closes_at: '2026-12-31T08:15:00Z' } },
};
const fx = (n, home, away, winner, extra = {}) => ({ id: n, startsAt: new Date(NOW - n * 864e5).toISOString(), homeId: home, awayId: away, finished: true, noResult: false, winnerId: winner, ...extra });
const history = [fx(1, 47, 9, 9), fx(2, 51, 9, 51), fx(3, 47, 51, 51), fx(4, 47, 8, 8), fx(5, 51, 8, 51), fx(6, 47, 51, 47), fx(7, 47, 7, 47),
  fx(8, 51, 7, 7), fx(9, 47, 51, 51), fx(10, 47, 51, null, { noResult: true, finished: false }), fx(11, 47, 51, 51)];
const outsideRow = { yes_pct: 46.14, sources: 7, created_at: '2026-12-31T00:09:00Z' };
const evidence = () => gather({ market, history, historyAt: NOW, outsideRow, now: NOW });

const persona = { listens: 60, facts: 60, head: 60, commits: 40 };
const seat = (locked = [38, 30, 25, 46]) => ['record', 'form', 'meetings', 'outside'].map((k, i) => ({
  slug: `m${i}`, name: ['Amber Owl', 'Flint Heron', 'Kestrel Owl', 'Night Heron'][i], typeName: 'The Analyst', personality: persona,
  evidence: evidence()[k], locked: locked[i], now: locked[i], turns: 0,
}));
const ctxFor = (members, me, said = [], more = {}) => ({ me: members[me], members, said, question: null, wordsLeft: 400, ...more });
const saidBy = (m, text, figures, more = {}) => ({ slug: m.slug, name: m.name, move: 'add', text, figures, ...more });

(async () => {
  await test('each member holds a different kind of evidence, sourced and dated', () => {
    const e = evidence();
    assert.match(e.record.line, /won 8 of their last 20.*That is 40% and 65%/);
    assert.match(e.form.line, /most recent 5 .*Adelaide Strikers won 2 \(40%\) and Melbourne Stars won 3 \(60%\)/);
    assert.match(e.meetings.line, /met 4 times.*Adelaide Strikers won 1 \(25%\) and Melbourne Stars won 3 \(75%\)/);
    assert.match(e.outside.line, /7 outside sources, averaged, put the chance of YES at 46.14%/);
    for (const x of Object.values(e)) for (const f of x.facts) assert.ok(f.source && f.at, x.key);
    for (const x of Object.values(e)) assert.strictEqual(bettingLanguage(x.line), null);
  });

  await test('a source with too little, or a stale one, gives nothing to say', () => {
    const e = gather({ market, history: history.slice(0, 3), historyAt: NOW, outsideRow: { ...outsideRow, created_at: '2026-12-20T00:00:00Z' }, now: NOW });
    assert.strictEqual(e.form, null); assert.strictEqual(e.meetings, null); assert.strictEqual(e.outside, null);
    assert.strictEqual(gather({ market, history: [], historyAt: NOW, outsideRow: null, now: NOW }).outside, null);
  });

  await test('numbers are locked from own evidence only, before anyone is heard', async () => {
    const prompts = [];
    const members = seat().map(({ locked, now, ...m }) => m);
    const { seated, out } = await T.lockNumbers(members, { marketId: 'm1', ask: async (q) => {
      prompts.push(q.prompt);
      if (prompts.length === 4) return { value: { thin: true } };
      const v = q.validate({ yes_probability: 40, confidence: 'medium', reason: `The figures say ${members[prompts.length - 1].evidence.facts[0].value}.` });
      return { value: v.value };
    } });
    assert.deepStrictEqual(seated.map((m) => m.locked), [40, 40, 40, null]);
    assert.strictEqual(out.length, 0);
    prompts.forEach((p, i) => members.forEach((m, j) => assert.strictEqual(p.includes(m.evidence.line), i === j, `prompt ${i} and evidence ${j}`)));
  });

  await test('the first live answers: a worked-out rate, a chance written another way, one more try', async () => {
    const lock = (answers) => T.lockNumbers([seat().map(({ locked, now, ...m }) => m)[0]], { ask: async (q) => {
      const v = q.validate(answers.shift()); return v.ok ? { value: v.value } : { value: null, reason: v.reason };
    } });
    const a = { yes_probability: 40, confidence: 'medium', reason: 'They won 40% of their matches against 65%.' };
    assert.strictEqual((await lock([a])).seated[0].locked, 40);
    for (const p of ['40%', 0.4, '40']) assert.strictEqual((await lock([{ ...a, yes_probability: p }])).seated[0].locked, 40, String(p));
    assert.strictEqual((await lock([{ ...a, reason: 'They won 52.5%.' }, a])).seated[0].locked, 40);
    const { seated, out } = await lock([{ ...a, yes_probability: 'unlikely' }, { ...a, yes_probability: 140 }]);
    assert.strictEqual(seated.length, 0); assert.deepStrictEqual(out[0].refused, ['out_of_range', 'out_of_range']);
    assert.deepStrictEqual(out[0].got, { chance: '140', figures: ['40', '65'] });
  });

  await test('a speaker is never shown a teammate\'s number', () => {
    const m = seat([38, 61, 64, 67]);
    const p = T.turnPrompt(m[0], m, [saidBy(m[1], 'Melbourne won 4 of their last 5.', ['4', '5'])], null, 400);
    assert.ok(p.includes('38%'));
    m[0].now = null; assert.match(T.turnPrompt(m[0], m, [], null, 400), /too thin to put a number/); m[0].now = 38;
    for (const n of ['61', '64', '67']) assert.ok(!p.includes(n), `it was shown ${n}`);
    assert.match(p, /\[QUOTED /);
  });

  await test('who speaks: the one asked, then unheard evidence furthest from the middle, never twice running', () => {
    const m = seat([38, 30, 25, 60]);
    assert.strictEqual(T.nextSpeaker(m, [], null).slug, 'm3');
    m[3].turns = 1;
    const said = [saidBy(m[3], 'x', [])];
    assert.strictEqual(T.nextSpeaker(m, said, null).slug, 'm2');
    assert.strictEqual(T.nextSpeaker(m, said, { to: 'm0', from: 'x' }).slug, 'm0');
    for (const x of m) x.turns = 2;
    assert.strictEqual(T.nextSpeaker(m, said, null), null);
  });

  await test('adding needs a new figure of one\'s own; a repeat is refused; passing is always fine', () => {
    const m = seat();
    const ok = T.validateTurn({ move: 'add', text: 'Adelaide have won only 8 of their last 20 matches, a long weak run.' }, ctxFor(m, 0));
    assert.ok(ok.ok, ok.why); assert.deepStrictEqual(ok.value.figures, ['8', '20']);
    const said = [saidBy(m[0], ok.value.text, ok.value.figures)];
    assert.match(T.validateTurn({ move: 'add', text: 'Again, 8 of 20 is what matters most to this forecast.' }, ctxFor(m, 0, said)).why, /already made that point|not used/);
    assert.match(T.validateTurn({ move: 'disagree', to: 'Amber Owl', text: 'Adelaide have won only 8 of their last 20 matches.' }, ctxFor(m, 1, said)).why, /already been said/);
    assert.strictEqual(T.validateTurn({ move: 'add', text: 'I think Adelaide look rather weak lately.' }, ctxFor(m, 1, said)).reason, 'cites_no_facts');
    assert.ok(T.validateTurn({ move: 'pass' }, ctxFor(m, 0, said)).ok);
    assert.match(T.validateTurn({ move: 'pass' }, ctxFor(m, 1, said)).why, /nobody has heard/);
    assert.ok(!T.turnPrompt(m[1], m, said, null, 400).includes('- pass') && T.turnPrompt(m[0], m, said, null, 400).includes('- pass'));
  });

  await test('a second turn may not make the same point in other words (from the first practice talk)', () => {
    const m = seat();
    const first = saidBy(m[3], 'A four-match sample is too small to be conclusive. My broader evidence, averaging 7 sources, finds a 46% probability, suggesting the historical disadvantage is not as severe.', ['7', '46']);
    const said = [saidBy(m[2], 'They met 4 times and Melbourne won 75%.', ['4', '75']), first];
    const again = T.validateTurn({ move: 'disagree', to: 'Kestrel Owl', text: 'A 75% rate from past meetings is too narrow. My broader evidence from 7 sources finds a 46% chance, suggesting historical data alone overstates the disadvantage.' }, ctxFor(m, 3, said));
    assert.match(again.why, /already made that point/);
    assert.match(T.validateTurn({ move: 'disagree', to: 'Kestrel Owl', text: 'Those games happened under other captains, so I hold with 7.' }, ctxFor(m, 3, said)).why, /figure you have not used/);
    assert.ok(T.validateTurn({ move: 'disagree', to: 'Kestrel Owl', text: 'Only 4 games is hardly enough to judge either side by.' }, ctxFor(m, 3, said)).ok);
  });

  await test('hogging, inventing, loyalty, head counts and gambling talk are refused', () => {
    const m = seat(); const r = (text, more = {}) => T.validateTurn({ move: 'add', text, ...more }, ctxFor(m, 0)).reason;
    assert.strictEqual(r(`8 of 20 ${'word '.repeat(60)}`), 'too_long');
    assert.strictEqual(T.validateTurn({ move: 'add', text: `They won 8 of 20 ${'word '.repeat(20)}` }, ctxFor(m, 0, [], { wordsLeft: 16 })).reason, 'too_long');
    assert.strictEqual(r('Adelaide won 8 of 20 and average 171 runs.'), 'ungrounded_number');
    assert.strictEqual(r('I back Adelaide, 8 of 20 or not.'), 'betting_language');
    assert.strictEqual(r('Everyone agrees, 8 of 20 is weak.'), 'betting_language');
    assert.strictEqual(r('8 of 20 makes the odds poor.'), 'betting_language');
    assert.strictEqual(r('See www.example.com, 8 of 20.'), 'contained_url');
    assert.ok(T.validateTurn({ move: 'add', text: 'In T20 cricket 8 wins from 20 is weak.' }, ctxFor(m, 0)).ok);
    // A figure a teammate holds but has not said is not known to the squad.
    assert.strictEqual(r('8 of 20 here, though outside sources say 46.14%.'), 'ungrounded_number');
  });

  await test('questions: one each, to a real teammate, and only the one asked may answer', () => {
    const m = seat(); const ask = { move: 'ask', to: 'Night Heron', text: 'How many outside sources are behind your figure?' };
    const v = T.validateTurn(ask, ctxFor(m, 0)); assert.ok(v.ok, v.why); assert.strictEqual(v.value.to, 'm3');
    assert.ok(!T.validateTurn({ ...ask, to: 'Nobody' }, ctxFor(m, 0)).ok);
    assert.ok(!T.validateTurn({ ...ask, text: 'Which year were those numbers gathered?' }, ctxFor(m, 0, [saidBy(m[0], ask.text, [], { move: 'ask' })])).ok);
    const answer = { move: 'answer', text: 'It is an average of 7.' };
    assert.ok(!T.validateTurn(answer, ctxFor(m, 3)).ok);
    assert.ok(T.validateTurn(answer, ctxFor(m, 3, [], { question: { to: 'm3', from: 'Amber Owl' } })).ok);
  });

  await test('a number moves only on named evidence that was really said, and never far', () => {
    const m = seat(); const said = [saidBy(m[2], 'They met 4 times and Melbourne won 3.', ['4', '3'])];
    const turn = (more) => T.validateTurn({ move: 'add', text: 'Losing 3 of 4 meetings fits the 8 of 20 record.', ...more }, ctxFor(m, 0, said));
    assert.deepStrictEqual(turn({ new_chance: 34, because_of: 'Kestrel Owl' }).value.change, { from: 38, to: 34, because: 'm2', evidence: 'past meetings' });
    assert.strictEqual(turn({ new_chance: 5, because_of: 'Kestrel Owl' }).value.change.to, 23);
    for (const bad of [{ new_chance: 34 }, { new_chance: 34, because_of: 'Amber Owl' }, { new_chance: 34, because_of: 'Night Heron' }, { new_chance: 340, because_of: 'Kestrel Owl' }]) {
      const v = turn(bad).value; assert.strictEqual(v.change, null); assert.strictEqual(v.refusedChange, true);
    }
    const quiet = T.validateTurn({ move: 'add', text: 'A record of 8 from 20 is weak.', new_chance: 30, because_of: 'Kestrel Owl' }, ctxFor(m, 0, said));
    assert.strictEqual(quiet.value.change, null, 'it moved without quoting what it heard');
  });

  const scripted = (fn) => { const asked = []; return { asked, ask: async (q) => { asked.push(q); const v = q.validate(fn(q, asked.length)); return v.ok ? { value: v.value } : { value: null, reason: v.reason }; } }; };

  await test('two passes in a row end it, and a refused answer gets one more try', async () => {
    const m = seat(); const s = scripted((q) => (/may not pass/.test(q.prompt) ? { move: 'add', text: m.find((x) => x.slug === q.context.agent_slug).evidence.line } : { move: 'pass' }));
    const { said } = await T.converse(m, { ask: s.ask });
    assert.deepStrictEqual(said.map((t) => t.move), ['add', 'add', 'add', 'add', 'pass', 'pass']);
    const m2 = seat(); const bad = scripted(() => ({ move: 'add', text: 'We will win.' }));
    const r = await T.converse(m2, { ask: bad.ask });
    assert.strictEqual(r.said.length, 8, 'a refused answer was taken for a finished conversation'); assert.strictEqual(bad.asked.length, 16);
    assert.ok(r.said.every((t) => t.move === 'pass' && t.refused === 2));
    assert.match(bad.asked[1].prompt, /refused: quote a figure/);
  });

  await test('nobody speaks more than twice and the squad stays inside its words', async () => {
    const m = seat(); let n = 0;
    const s = scripted((q) => { n += 1; const me = m.find((x) => x.slug === q.context.agent_slug);
      const f = me.evidence.facts[me.turns % me.evidence.facts.length].value;
      return { move: 'add', text: `${f} ${Array.from({ length: 45 }, (_, i) => `w${'abcdefghijklmnopqrstuvwxyz'[n % 26]}${'abcdefghijklmnopqrstuvwxyz'[i % 26]}${i > 25 ? 'zz' : 'yy'}`).join(' ')}` }; });
    const { said, words } = await T.converse(m, { ask: s.ask });
    assert.ok(words <= T.LIMITS.squadWords, String(words)); assert.ok(said.filter((t) => t.move === 'add').length >= 6);
    for (const x of m) assert.ok(x.turns <= 2);
    said.forEach((t, i) => i && assert.notStrictEqual(t.slug, said[i - 1].slug));
  });

  await test('the briefing carries locked numbers, changes, disagreement and gaps, in 120 words', async () => {
    const m = seat(); m[0].now = 34;
    const said = [saidBy(m[2], 'They met 4 times and Melbourne won 3.', ['4', '3']),
      saidBy(m[0], 'Losing 3 of 4 fits.', ['3', '4'], { change: { from: 38, to: 34, because: 'm2', evidence: 'past meetings' } }), { slug: 'm1', move: 'pass', text: '', figures: [] }];
    const input = { captain: { slug: 'c', name: 'Captain Undertow', personality: persona }, squad: 'Team Tide', market, members: m, said };
    const good = await T.writeBriefing(input, scripted(() => ({ disagreement: 'Kestrel Owl leans on 3 defeats in 4 meetings, while Night Heron holds the outside view', unknown: 'We have nothing on the pitch or the teams.' })));
    assert.ok(good.written); assert.match(good.body, /ran from 25% to 46%, with 34% in the middle/);
    assert.match(good.body, /Amber Owl moved from 38% to 34% on past meetings/); assert.match(good.body, /Figures from /);
    assert.ok(good.words <= T.LIMITS.briefingWords, String(good.words)); assert.strictEqual(bettingLanguage(good.body), null);
    const bad = await T.writeBriefing(input, scripted(() => ({ disagreement: 'It is 99% certain.', unknown: 'Nothing.' })));
    assert.ok(!bad.written); assert.match(bad.body, /Nobody brought evidence on the pitch/); assert.ok(!bad.body.includes('99'));
    const made = await T.writeBriefing(input, scripted(() => ({ disagreement: 'Amber Owl and Flint Heron disagree on the record.', unknown: 'We have nothing on the pitch.' })));
    assert.ok(!made.written, 'a disagreement between the wrong two was published');
    const known = scripted((q, n) => ({ disagreement: 'Kestrel Owl has 3 defeats in 4 meetings, Night Heron the outside view.', unknown: n === 1 ? 'Recent form data could change the answer.' : 'Nobody looked at the pitch.' }));
    const second = await T.writeBriefing(input, known);
    assert.strictEqual(known.asked.length, 2, 'it called recent form unknown'); assert.match(second.body, /looked at the pitch/);
    assert.deepStrictEqual([good.summary.locked_mid, good.summary.changes, good.summary.passes, good.summary.locked_spread], [34, 1, 1, 21]);
  });

  await test('a member with no number still talks, is never counted, and cannot pick one up', async () => {
    const m = seat([38, null, 25, 46]);
    assert.strictEqual(T.nextSpeaker(m, [], null).slug, 'm2');
    const said = [saidBy(m[2], 'They met 4 times and Melbourne won 3.', ['4', '3'])];
    const v = T.validateTurn({ move: 'add', text: 'Winning 3 of the last 5 fits 3 of 4 meetings.', new_chance: 30, because_of: 'Kestrel Owl' }, ctxFor(m, 1, said)).value;
    assert.strictEqual(v.change, null);
    const b = await T.writeBriefing({ captain: { slug: 'c', name: 'Captain Undertow', personality: persona }, squad: 'Team Tide', market, members: m,
      said: [...said, saidBy(m[1], v.text, v.figures)] }, scripted(() => ({})));
    assert.match(b.body, /our 3 numbers ran from 25% to 46%, with 38% in the middle\. Flint Heron put no number on it/);
    assert.ok(!/null|NaN/.test(b.body)); assert.strictEqual(b.summary.locked_spread, 21);
    assert.match(T.turnPost(saidBy(m[1], 'x', []), m, true), /I put no number on it/);
  });

  await test('recent form carries runs when every scorecard can be read', () => {
    const scored = history.map((f) => ({ ...f, innings: [{ teamId: f.homeId, inning: 1, score: 150 }, { teamId: f.awayId, inning: 2, score: 170 }] }));
    const f = (h) => gather({ market, history: h, historyAt: NOW, outsideRow, now: NOW }).form;
    assert.match(f(scored).line, /Adelaide Strikers averaged 150 runs and Melbourne Stars averaged 158/);
    assert.ok(f(scored).facts.some((x) => x.value === 158));
    assert.ok(!/averaged/.test(f([{ ...scored[0], innings: [] }, ...scored.slice(1)]).line));
  });

  await test('the trial is judged on new points and on numbers closing up', () => {
    const t = T.trialSummary([{ summary: { spoken: 6, refused: 1, passes: 2, locked_spread: 20, after_spread: 18 } }, { summary: { spoken: 2, refused: 1, locked_spread: 10, after_spread: 10 } }]);
    assert.strictEqual(t.new_share, 80); assert.strictEqual(t.avg_spread_before, 15); assert.strictEqual(t.avg_spread_after, 14);
  });

  await test('talk has no road to an order', () => {
    for (const f of ['agents/lib/squad-talk.js', 'agents/lib/squad-evidence.js', 'scripts/run-squad-talk.js']) {
      const code = fs.readFileSync(path.join(__dirname, '..', f), 'utf8').replace(/^\s*\/\/.*$/gm, '');
      assert.ok(!/placeOrder|place_order|submit_bot_signal|submitThesis|decideMarket|tradeOpinion/.test(code), f);
    }
  });

  // ------------------------------------------------------------ the runner --
  const world = (over = {}) => {
    const w = { posts: [], forecasts: [], talks: [], signed: [], stop: false, ...over };
    const slugs = [runner.SQUAD.captain, ...runner.SQUAD.members];
    const json = (b, status = 200) => new Response(JSON.stringify(b), { status });
    global.fetch = async (u, init = {}) => {
      const url = String(u); const body = init.body ? JSON.parse(init.body) : null; const who = init.headers?.Authorization;
      if (url.includes('/auth/')) { w.signed.push(body.email.split('@')[0]); return json({ access_token: body.email.split('@')[0] }); }
      if (url.includes('agent_stops')) return json([{ stopped: w.stop, reason: 'test' }]);
      if (url.includes('/rpc/post_to_board')) { const row = { id: `p${w.posts.length}`, who, ...body }; w.posts.push(row); return json(row); }
      if (url.includes('/rpc/record_forecast')) { w.forecasts.push([who, body.p_yes_pct]); return json({}); }
      if (url.includes('squad_talks')) {
        if (init.method === 'POST') { if (w.talks.some((t) => t.day === body.day)) return json({ message: 'duplicate' }, 409); w.talks.push({ id: 't1', status: 'running', ...body }); return json([w.talks[w.talks.length - 1]]); }
        if (init.method === 'PATCH') { const t = w.talks.find((x) => !url.includes('status=eq.failed') || x.status === 'failed'); if (!t) return json([]); Object.assign(t, body); return json([t]); }
        return json(w.talks);
      }
      if (url.includes('handler=eq.cricket-signal')) return json([{ config: { api_key: 'k' } }]);
      if (url.includes('agent_registry')) return json(slugs.map((s, i) => ({ slug: s, account_id: s, config: {}, credential_password: 'x', users: { username: s, alias: ['Captain Undertow', 'Amber Owl', 'Flint Heron', 'Kestrel Owl', 'Night Heron'][i] } })));
      if (url.includes('outside_prices')) return json([outsideRow]);
      if (url.includes('sportmonks')) return json({ data: history.map((f) => ({ id: f.id, starting_at: f.startsAt, league_id: 5, localteam_id: f.homeId, visitorteam_id: f.awayId, localteam: { name: `T${f.homeId}` }, visitorteam: { name: `T${f.awayId}` }, status: f.finished ? 'Finished' : 'Aban.', winner_team_id: f.winnerId })), meta: { last_page: 1 } });
      if (url.includes('/markets?')) return json([market]);
      throw new Error(`unexpected ${url}`);
    };
    return w;
  };
  const model = scripted((q, n) => {
    if (/yes_probability/.test(q.prompt)) return { yes_probability: 30 + n, confidence: 'medium', reason: `It rests on ${q.prompt.match(/won (\d+)|(\d+) outside/).slice(1).find(Boolean)}.` };
    if (/"disagreement"/.test(q.prompt)) return { disagreement: 'Amber Owl and Night Heron read it differently.', unknown: 'We know nothing about the pitch.' };
    const line = q.prompt.match(/which only you hold[^:]*: (.*)/)[1];
    return /the last two turns/.test(q.prompt) && !/only you hold \(outside|record\)|form\)|meetings\)/.test(q.prompt) ? { move: 'pass' } : { move: 'add', text: line };
  });
  const go = () => runner.run({ url: 'https://db.test', anonKey: 'anon', serviceHeaders: { Authorization: 'service' }, now: NOW, ask: model.ask });

  await test('a whole day: locked first, then said under the captain\'s briefing, each as itself, once', async () => {
    const w = world(); const r = await go();
    assert.ok(r.posted, JSON.stringify(r));
    assert.strictEqual(w.posts[0].who, 'Bearer captain-tide'); assert.strictEqual(w.posts[0].p_market_id, 'm1');
    assert.ok(w.posts.length >= 5);
    for (const p of w.posts.slice(1)) { assert.strictEqual(p.p_parent_id, 'p0'); assert.match(p.who, /^Bearer crowd-tide-/); }
    assert.strictEqual(new Set(w.posts.slice(1).map((p) => p.who)).size, 4);
    assert.match(w.posts[1].p_body, /My number before we spoke: \d+%/);
    assert.strictEqual(w.forecasts.length, 4);
    assert.strictEqual(w.talks[0].status, 'done'); assert.strictEqual(w.talks[0].day, '2026-12-31');
    assert.strictEqual(w.talks[0].record.members.length, 4);
    assert.match((await go()).skipped, /already held/);
    w.talks[0].day = '2026-12-30';
    assert.match((await go()).skipped, /nothing has changed/);
  });

  await test('a practice run prints the conversation and writes nothing', async () => {
    const w = world(); const r = await runner.run({ url: 'https://db.test', anonKey: 'a', serviceHeaders: {}, now: NOW, ask: model.ask, practice: true });
    assert.match(r.briefing, /Team Tide on/); assert.ok(r.turns.length >= 4);
    assert.deepStrictEqual([w.posts.length, w.forecasts.length, w.talks.length, w.signed.length], [0, 0, 0, 0]);
  });

  await test('the stop switch, a finished trial and thin evidence each keep it quiet', async () => {
    let w = world({ stop: true }); assert.match((await go()).skipped, /stopped by an admin/); assert.strictEqual(w.posts.length, 0);
    w = world({ talks: Array.from({ length: runner.TRIAL_TALKS }, (_, i) => ({ id: `t${i}`, day: `2026-11-${10 + i}`, status: 'done', record: {} })) });
    assert.match((await go()).skipped, /trial is complete/);
    w = world(); const f = global.fetch; global.fetch = (u, i) => (String(u).includes('sportmonks') ? Promise.resolve(new Response('{"message":"no"}', { status: 403 })) : f(u, i));
    const err = console.error; console.error = () => {};
    try { assert.match((await go()).skipped, /only 2 kinds of evidence/); } finally { console.error = err; }
    assert.strictEqual(w.talks.length, 0, 'a source that is down used up the day');
  });

  await test('a run that fails before posting says nothing and can be taken up again', async () => {
    const w = world(); const mute = async () => ({ value: null, reason: 'unreachable' });
    await assert.rejects(runner.run({ url: 'https://db.test', anonKey: 'a', serviceHeaders: {}, now: NOW, ask: mute }), /only 0 numbers from 0 members/);
    assert.strictEqual(w.posts.length, 0); assert.strictEqual(w.talks[0].status, 'failed');
    assert.ok((await go()).posted); assert.strictEqual(w.talks.length, 1);
  });

  await test('the day is Melbourne\'s, and a match about to start is left alone', () => {
    assert.strictEqual(runner.melbourneDay(Date.parse('2026-12-30T21:20:00Z')), '2026-12-31');
    assert.strictEqual(runner.pickMarket([market], Date.parse('2026-12-31T07:30:00Z')), null);
  });

  console.log(`\n${passed}/${attempted} checks passed`);
})();
