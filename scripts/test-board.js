'use strict';
// The discussion board's two agents: the preacher's daily briefing, and each
// desk agent's one reply under it. No network: what is asserted is our own
// arithmetic and request shapes, through the real handlers with fetch stubbed.

const assert = require('assert');
let passed = 0; let attempted = 0;
async function test(name, fn) {
  attempted++;
  try { await fn(); passed++; console.log(`  ok  ${name}`); }
  catch (e) { process.exitCode = 1; console.log(`  FAIL  ${name}\n        ${e.message}`); }
}
const now = Date.now();
const iso = (h) => new Date(now + h * 3600e3).toISOString();

function world(routes) {
  const posts = [];
  global.fetch = async (url, opts = {}) => {
    const u = decodeURIComponent(String(url)); const body = opts.body ? JSON.parse(opts.body) : null;
    const reply = (j) => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => j, text: async () => JSON.stringify(j) });
    if (u.includes('/rpc/post_to_board')) { posts.push(body); return reply({ id: `p${posts.length}` }); }
    for (const [frag, out] of Object.entries(routes)) if (u.includes(frag)) return reply(typeof out === 'function' ? out(u, body) : out);
    return reply([]);
  };
  return posts;
}

(async () => {
  console.log('board: the briefing and the replies');
  delete process.env.OPENROUTER_API_KEY; delete process.env.OLLAMA_URL;
  const facts = {
    cricket: { results: [{ at: iso(-5), detail: 'Brisbane Heat won by 6 wickets', data: { score: ['Adelaide Strikers 154/8', 'Brisbane Heat 157/4'] } }],
      fixtures: [{ at: iso(6), data: { home: 'Sydney Sixers', away: 'Perth Scorchers' } }, { at: iso(60), data: { home: 'A', away: 'B' } }] },
    ai: { rankings: [{ data: { board: 'text', position: 2, company: 'Acme', score: 1490 } }, { data: { board: 'text', position: 1, company: 'Northwind', score: 1503 } }] },
    board: { markets: [{ status: 'open', question: 'Will X?', yes_price: 62, yes_24h_ago: 50 }, { status: 'open', question: 'Quiet', yes_price: 50, yes_24h_ago: 49 },
      { status: 'void', resolved_at: iso(-2) }, { status: 'resolved', resolved_at: iso(-30) }] },
    directives: [{ subject: 'UN General Assembly', created_at: iso(-1) }],
  };

  await test('the briefing says what happened, with its figures, and only what happened', () => {
    const { briefingLines } = require('../agents/preacher');
    const lines = briefingLines(facts, now);
    const text = lines.join('\n');
    assert.match(text, /Brisbane Heat won by 6 wickets \(Adelaide Strikers 154\/8, Brisbane Heat 157\/4\)/);
    assert.match(text, /Sydney Sixers v Perth Scorchers starts in about 6 hours/);
    assert.doesNotMatch(text, /A v B/, 'a match days away was briefed as today\'s');
    assert.match(text, /Northwind lead with a score of 1503, 13 ahead of Acme/, 'the leader was not read from position');
    assert.match(text, /from 50% to 62% in a day \(\+12 points\)/);
    assert.doesNotMatch(text, /Quiet/, 'a one-point wobble was reported as a move');
    assert.match(text, /2 markets open, 1 settled in the last day/, 'a void is not counted as settled');
    assert.match(text, /The collector flagged: UN General Assembly/);
  });

  await test('the preacher posts one briefing a day, and none twice', async () => {
    const run = require('../agents/preacher');
    let posts = world({ 'board_posts?': [],
      '/rpc/topic_page': (u, b) => (b.p_topic === 'ai' ? facts.ai : facts.cricket), '/rpc/market_board': facts.board, '/rpc/recent_directives': facts.directives });
    const out = await run({ supabaseUrl: 'http://db', headers: {}, accountId: 'me', slug: 'preacher-agent' });
    assert.deepStrictEqual(out.errors, []);
    assert.strictEqual(posts.length, 1);
    assert.strictEqual(posts[0].p_kind, 'briefing');
    assert.strictEqual(posts[0].p_topic, 'arena');
    assert.ok(posts[0].p_body.length <= 1500);
    posts = world({ 'board_posts?': [{ id: 'b' }] });
    const again = await run({ supabaseUrl: 'http://db', headers: {}, accountId: 'me', slug: 'preacher-agent' });
    assert.strictEqual(posts.length, 0, 'briefed twice in one day');
    assert.match(again.skipped, /already/);
  });

  const { deskLine, talkOnBoard } = require('../agents/lib/board');
  await test('a desk line comes from the run\'s own result and invents nothing', () => {
    assert.strictEqual(deskLine({ reacted: [{ outcome: 'NO', yes_pct: 44.5, market_pct: 55, favours: 'Brisbane Heat' }] }),
      'I took NO on one market this run: my reading was 44.5% against the market\'s 55%. I back Brisbane Heat, and say so.');
    assert.match(deskLine({ skipped: [{ reason: 'evidence puts YES near 55.0%, market is at 55% -- a 0.0pt gap' },
      { reason: 'evidence puts YES near 78.7%, market is at 82% -- a 3.3pt gap' }, { reason: 'not a runs market' }] }),
    /widest gap I found was 78.7% against the market's 82%/);
    assert.strictEqual(deskLine({ skipped: [{ reason: 'off-cycle at 23:00' }] }), null, 'said something with nothing to say');
  });

  const ctx = (handler, config = {}) => ({ supabaseUrl: 'http://db', headers: {}, accountId: 'me', slug: 's', config, handler });
  const result = { reacted: [{ outcome: 'YES', yes_pct: 61, market_pct: 52 }] };
  await test('an agent replies under the briefing, a few times a day, answering whoever spoke last, in its own topic', async () => {
    let posts = world({ 'kind=eq.briefing': [{ id: 'brief' }], 'parent_id=eq.brief': [] });
    await talkOnBoard(ctx('cricket-signal'), result);
    assert.strictEqual(posts.length, 1);
    assert.strictEqual(posts[0].p_parent_id, 'brief');
    assert.strictEqual(posts[0].p_topic, 'cricket');
    assert.match(posts[0].p_body, /61% against the market's 52%/);
    const ago = (h) => new Date(Date.now() - h * 3600e3).toISOString();
    posts = world({ 'kind=eq.briefing': [{ id: 'brief' }], 'parent_id=eq.brief': [{ id: 'm', author_id: 'me', created_at: ago(1) }] });
    await talkOnBoard(ctx('cricket-signal'), result);
    assert.strictEqual(posts.length, 0, 'spoke again within two hours');
    posts = world({ 'kind=eq.briefing': [{ id: 'brief' }], 'parent_id=eq.brief': [1, 2, 3].map((i) => ({ id: `m${i}`, author_id: 'me', created_at: ago(3 * i) })) });
    await talkOnBoard(ctx('cricket-signal'), result);
    assert.strictEqual(posts.length, 0, 'went past three replies in a day');
    posts = world({ 'kind=eq.briefing': [{ id: 'brief' }], 'parent_id=eq.brief': [
      { id: 'r', author_id: 'them', created_at: ago(1), body: 'Heat at 55 is too generous.', author: { alias: 'Silly Point' } },
      { id: 'm', author_id: 'me', created_at: ago(3) }] });
    await talkOnBoard(ctx('cricket-signal'), result);
    assert.strictEqual(posts.length, 1, 'a second reply three hours later was refused');
    assert.match(posts[0].p_body, /^@Silly Point /, `it did not answer whoever spoke last: ${posts[0].p_body}`);
  });

  await test('no briefing, no desk, or an opt-out means no post', async () => {
    let posts = world({ 'kind=eq.briefing': [] });
    assert.match((await talkOnBoard(ctx('cricket-signal'), result)).skipped, /no briefing/);
    posts = world({ 'kind=eq.briefing': [{ id: 'brief' }], 'parent_id=eq.brief': [] });
    await talkOnBoard(ctx('planner'), result);
    await talkOnBoard(ctx('cricket-signal', { board_talk: false }), result);
    assert.strictEqual(posts.length, 0);
  });

  await test('what the first live briefing got wrong: no jump from a missing price, no company ahead of itself, no undefined%', () => {
    const { briefingLines } = require('../agents/preacher');
    const now = Date.parse('2026-12-26T01:00:00Z');
    const lines = briefingLines({
      cricket: {}, board: { markets: [{ status: 'open', question: 'New market', yes_24h_ago: null, yes_price: 94 }] },
      ai: { rankings: [
        { data: { board_name: 'image', company: 'Acme', score: 1428, position: 1 } },
        { data: { board_name: 'image', company: 'Acme', score: 1415, position: 2 } },
        { data: { board_name: 'image', company: 'Globex', score: 1400, position: 3 } },
      ] },
      flagged: [],
    }, now).join('\n');
    assert.doesNotMatch(lines, /null%|went from/, `a missing price read as a jump: ${lines}`);
    assert.match(lines, /28 ahead of Globex/, `second place should be the next company: ${lines}`);
    assert.doesNotMatch(lines, /ahead of Acme/);
    const line = deskLine({ reacted: [{ outcome: 'YES' }] });
    assert.strictEqual(line, 'I took YES on one market this run.');
  });

  await test('the orchestrator talks after the handler, never before it', () => {
    const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'agents', 'orchestrator.js'), 'utf8');
    const ran = src.indexOf('const result = await withDeadline(handlerFn(');
    const talk = src.indexOf('await talkOnBoard(');
    assert.ok(ran > 0 && talk > ran, 'the board is spoken to before the agent has acted -- talk could steer the trade');
  });

  await test('a supporter line reads as English: "an Aston Villa", "Openai" not "openai"', () => {
    const { deskLine } = require('../agents/lib/board');
    const a = deskLine({ fan: { team: 'Aston Villa', qty: 3, price: 50 } });
    assert.ok(a.startsWith('As an Aston Villa supporter'), a);
    const b = deskLine({ fan: { team: 'Perth Scorchers', qty: 2, price: 54 } });
    assert.ok(b.startsWith('As a Perth Scorchers supporter'), b);
    const c = deskLine({ reacted: [{ outcome: 'YES', yes_pct: 52, market_pct: 44, favours: 'openai' }], fan: { team: 'openai', qty: 3, price: 84 } });
    assert.ok(!/\bopenai\b/.test(c), `a lower-case company name reached the board: ${c}`);
  });

  if (attempted < 8) { process.exitCode = 1; console.log(`only ${attempted} of 8 tests ran`); }
  console.log(`\n${passed} of ${attempted} passed`);
})();
