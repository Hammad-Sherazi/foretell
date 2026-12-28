'use strict';
// A news market is settled on the hours it asked about, however late the run.
const assert = require('assert');
const { articleCountBetween, TIMING, MAX_ARTICLES } = require('../agents/lib/gdelt');
const runNews = require('../agents/news-factory');

const HOUR = 3600e3;
const stampOf = (ms) => new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d+/, '');
const iso = (ms) => new Date(ms).toISOString();
const article = (ms) => ({ title: 't', url: 'https://a.test/1', seendate: stampOf(ms) });

let passed = 0; let attempted = 0;
async function test(name, fn) {
  attempted += 1; const log = console.log; const warn = console.warn; console.log = () => {}; console.warn = () => {};
  let err; try { await fn(); } catch (e) { err = e; } finally { console.log = log; console.warn = warn; }
  if (err) { process.exitCode = 1; console.log(`  FAIL  ${name}\n        ${err.message}`); } else { passed += 1; console.log(`  ok  ${name}`); }
}

// `published` is every article there is. The stub answers as the real service
// does: by the window it is asked for, whether that is fixed or counted back.
function world({ published = [], due = [], ignoreWindow = false } = {}) {
  const calls = [];
  global.fetch = async (url, init = {}) => {
    const u = String(url);
    const reply = (x) => new Response(JSON.stringify(x), { status: 200 });
    if (u.includes('gdeltproject')) {
      const q = new URL(u).searchParams; calls.push({ gdelt: q });
      const ms = (s) => Date.parse(`${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T${s.slice(8, 10)}:${s.slice(10, 12)}:${s.slice(12, 14)}Z`);
      const [from, to] = q.get('startdatetime') ? [ms(q.get('startdatetime')), ms(q.get('enddatetime'))]
        : [Date.now() - parseInt(q.get('timespan'), 10) * HOUR, Date.now()];
      const hit = ignoreWindow ? published : published.filter((t) => t >= from && t <= to);
      return hit.length ? reply({ articles: hit.map(article) }) : new Response('', { status: 200 });
    }
    if (u.includes('/rpc/')) { calls.push({ fn: u.split('/rpc/')[1], body: JSON.parse(init.body) }); return reply(null); }
    if (u.includes('resolves_at=lte')) { calls.push({ due: u }); return reply(due); }
    if (u.includes('markets.status=eq.open')) return reply(Array(9).fill({ market_id: 'x', params: {}, markets: { status: 'open' } }));
    return reply([]);
  };
  return calls;
}

(async () => {
  Object.assign(TIMING, { minIntervalMs: 0, baseDelayMs: 0, maxDelayMs: 0 });
  // A whole second: the service is asked in seconds.
  const now = Math.floor(Date.now() / 1000) * 1000;
  const close = now - 5 * HOUR; const open = close - 12 * HOUR;
  const settle = async (published, more = {}) => {
    const calls = world({ published, due: [{ market_id: 'm', resolves_at: iso(close), params: { query: 'Lisbon', threshold: 3, window_hours: 12, ...more },
      markets: { status: 'open', question: 'q', created_at: iso(open) } }] });
    const r = await runNews({ supabaseUrl: 'http://db', headers: {}, config: { max_open: 1, discovery_hour_mod: 0 }, accountId: 'a', slug: 'news-factory' });
    return { calls, r, resolved: calls.filter((c) => c.fn === 'propose_resolution').map((c) => c.body) };
  };

  await test('a run five hours late counts the market\'s own hours, both ways', async () => {
    // Three in the window's first hours, which a trailing count has lost.
    const yes = await settle([open + HOUR, open + 2 * HOUR, open + 3 * HOUR]);
    assert.strictEqual(yes.resolved[0]?.p_outcome, 'YES', JSON.stringify(yes.r));
    // Three after the close, which a trailing count would have let in.
    const no = await settle([open + HOUR, close + HOUR, close + 2 * HOUR, close + 3 * HOUR]);
    assert.strictEqual(no.resolved[0]?.p_outcome, 'NO');
    const ev = no.resolved[0].p_evidence;
    assert.deepStrictEqual([ev.reading, ev.window_start, ev.window_end], [1, iso(open), iso(close)]);
    assert.ok(no.calls.find((c) => c.due).due.includes('resolves_at,markets'), 'the closing time was not read');
  });

  await test('the closing moment is outside the window, the opening moment inside', async () => {
    world({ published: [open, close - 1000, close] });
    assert.strictEqual(await articleCountBetween('q', iso(open), iso(close)), 2);
  });

  await test('nothing published is zero, and settles the market NO', async () => {
    const { resolved } = await settle([]);
    assert.deepStrictEqual([resolved[0].p_outcome, resolved[0].p_evidence.reading], ['NO', 0]);
  });

  await test('an empty answer for a busy subject is a failed reading, not a NO', async () => {
    const { resolved, r } = await settle([], { baseline_count: 68 });
    assert.deepStrictEqual(resolved, []);
    assert.match(r.errors.join(), /no articles for a subject that had 68/);
    assert.strictEqual((await settle([], { baseline_count: 9 })).resolved.length, 1);
  });

  await test('a window that was not honoured, not closed or not a window settles nothing', async () => {
    world({ published: [now - HOUR], ignoreWindow: true });
    await assert.rejects(articleCountBetween('q', iso(open), iso(close)), /outside the window/);
    await assert.rejects(articleCountBetween('q', iso(open), iso(now + HOUR)), /has not closed/);
    await assert.rejects(articleCountBetween('q', iso(close), iso(open)), /no such window/);
    await assert.rejects(articleCountBetween('q', undefined, iso(close)), /no such window/);
  });

  await test('no market is opened with a bar the count can never reach', async () => {
    const calls = world({ published: Array(MAX_ARTICLES).fill(now - HOUR) });
    const real = Math.random; Math.random = () => 0;   // the hardest bar it may choose
    try {
      const base = global.fetch;
      global.fetch = async (u, i) => (String(u).includes('markets.status=eq.open') ? new Response('[]', { status: 200 }) : base(u, i));
      const r = await runNews({ supabaseUrl: 'http://db', headers: {}, accountId: 'a', slug: 'news-factory', config: { topics: ['Lisbon'], discovery_hour_mod: 0 } });
      assert.match(String(r.skipped), /more than the 250 that can be counted/, JSON.stringify(r));
      assert.ok(!calls.some((c) => /propose_market|submit_thesis|place_order/.test(c.fn || '')));
    } finally { Math.random = real; }
  });

  console.log(`\n${passed} of ${attempted} passed`);
})();
