// scripts/test-seo.js
//
//   node scripts/test-seo.js
//
// api/seo/[kind].js serves /sitemap.xml and /robots.txt from one file.
//
// The merge was forced by Vercel's twelve-function ceiling rather than
// chosen, which is the risky kind of refactor: working code moved for a
// reason unrelated to what it does. These two endpoints are also the
// least likely to be noticed if they break, because nothing in the app
// reads them -- only crawlers do, silently, and a malformed sitemap or a
// robots.txt pointing at the wrong host just quietly costs indexing.
//
// So the output gets checked, not just the file count.

const assert = require('assert');
const handler = require('../api/seo/[kind].js');

let passed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  ok  ${name}`); }
  catch (e) { console.error(`FAIL  ${name}\n      ${e.message}`); process.exitCode = 1; }
}

const realFetch = global.fetch;
const HOST = 'foretell.example';

function req(kind) {
  return { query: { kind }, headers: { host: HOST } };
}

function fakeRes() {
  const res = { headers: {}, statusCode: null, body: null };
  res.setHeader = (k, v) => { res.headers[k.toLowerCase()] = v; };
  res.status = (c) => { res.statusCode = c; return res; };
  res.send = (b) => { res.body = b; return res; };
  res.json = (b) => { res.body = b; return res; };
  return res;
}

function stubSupabase({ markets = [], users = [] } = {}) {
  global.fetch = async (url) => {
    // Accounts now come from standing_scores() rather than from `users`:
    // that function already applies standing_sandbox_threshold(), so the
    // sitemap cannot list a card for an account with no record.
    const rows = url.includes('/markets?') ? markets
      : (url.includes('/users?') || url.includes('standing_scores')) ? users : [];
    return { status: 200, ok: true, json: async () => rows };
  };
}

(async () => {
  await test('the cricket and AI pages are real HTML, escaped, and empty ones are not indexed', async () => {
    process.env.SUPABASE_URL = 'http://db'; process.env.SUPABASE_ANON_KEY = 'k';
    const page = { rankings: [{ title: '<b>M</b>', at: '2026-12-20', data: { board: 'text', board_name: 'text', rank: 1, position: 1, company: 'Acme', score: 1500 } }],
      news: [{ title: 'Bad', url: 'javascript:alert(1)', source: 'x' }, { title: 'Good', url: 'https://e.x/1', source: 'e.x' }] };
    let body = page;
    global.fetch = async (u) => ({ ok: true, status: 200, json: async () => (String(u).includes('topic_page') ? body : []) });
    const res = fakeRes();
    await handler(req('ai'), res);
    assert.strictEqual(res.statusCode, 200);
    assert.match(res.body, /&lt;b&gt;M&lt;\/b&gt;/);
    assert.ok(!res.body.includes('javascript:'), 'a script link was published');
    assert.match(res.body, /href="https:\/\/e\.x\/1"/);
    assert.match(res.body, /content="index, follow"/);
    assert.match(res.body, new RegExp(`canonical" href="https://${HOST}/ai"`));
    body = null;
    const empty = fakeRes();
    await handler(req('cricket'), empty);
    assert.match(empty.body, /content="noindex, follow"/);
    assert.match(empty.body, /Nothing here yet/);
    const none = fakeRes();
    await handler(req('constructor'), none);
    assert.strictEqual(none.statusCode, 404);
    global.fetch = realFetch; delete process.env.SUPABASE_URL; delete process.env.SUPABASE_ANON_KEY;
  });

  console.log('\nrobots.txt');

  await test('points crawlers at the sitemap on the requesting host', async () => {
    // Read from the request, never hardcoded, so a custom domain needs no
    // edit here -- the whole reason this is dynamic rather than a file.
    const res = fakeRes();
    await handler(req('robots'), res);
    assert.strictEqual(res.statusCode, 200);
    assert.match(res.body, /^User-agent: \*/m);
    assert.match(res.body, /Allow: \//);
    assert.ok(res.body.includes(`Sitemap: https://${HOST}/sitemap.xml`),
      `sitemap line wrong:\n${res.body}`);
    assert.match(res.headers['content-type'], /text\/plain/);
  });

  console.log('\nsitemap.xml');

  await test('renders valid XML with the static pages when the DB is empty', async () => {
    delete process.env.SUPABASE_URL;
    delete process.env.SUPABASE_ANON_KEY;
    const res = fakeRes();
    await handler(req('sitemap'), res);
    assert.strictEqual(res.statusCode, 200);
    assert.match(res.body, /^<\?xml version="1\.0" encoding="UTF-8"\?>/);
    assert.match(res.body, /<urlset xmlns="http:\/\/www\.sitemaps\.org\/schemas\/sitemap\/0\.9">/);
    assert.ok(res.body.trim().endsWith('</urlset>'));
    assert.ok(res.body.includes(`<loc>https://${HOST}/</loc>`));
    assert.match(res.headers['content-type'], /application\/xml/);
  });

  await test('lists markets and profiles when the DB has them', async () => {
    process.env.SUPABASE_URL = 'https://db.invalid';
    process.env.SUPABASE_ANON_KEY = 'anon';
    stubSupabase({
      markets: [{
        // Resolved, with a real outcome and question: the sitemap only lists
        // markets that earn it (lib/indexable.js).
        id: 'm-1', updated_at: '2026-09-01T00:00:00Z', status: 'resolved',
        winning_outcome: 'YES', question: 'Will Aston Villa beat Leeds United on 2026-12-26?',
      }],
      users: [{ username: 'alice', forecasts_scored: 9 }],
    });
    const res = fakeRes();
    await handler(req('sitemap'), res);
    assert.ok(res.body.includes(`<loc>https://${HOST}/market/m-1</loc>`));
    assert.ok(res.body.includes(`<loc>https://${HOST}/card/alice</loc>`));
    assert.ok(res.body.includes('<lastmod>2026-09-01T00:00:00.000Z</lastmod>'));
  });

  await test('an open market is not listed at all; a resolved one never changes', async () => {
    stubSupabase({
      markets: [
        { id: 'open-1', updated_at: '2026-09-01T00:00:00Z', status: 'open', winning_outcome: null, question: 'Will Aston Villa beat Leeds United on 2026-12-26?' },
        { id: 'done-1', updated_at: '2026-09-01T00:00:00Z', status: 'resolved', winning_outcome: 'NO', question: 'Will Aston Villa beat Leeds United on 2026-12-26?' },
      ],
    });
    const res = fakeRes();
    await handler(req('sitemap'), res);
    // Was: 'open is hourly'. Listing open markets is the behaviour the
      // guardrails deliberately removed -- the agents open them continuously,
      // most are never visited, and that is the scaled-content pattern. An open
      // market is still SERVED, with noindex; it is just not submitted.
      assert.ok(!res.body.includes('open-1'),
        'an open market reached the sitemap -- it would then serve noindex, which Search Console reports as an error');
    assert.match(res.body, /done-1<\/loc>[\s\S]*?<changefreq>never<\/changefreq>/);
  });

  await test('a username with XML metacharacters cannot break the document', async () => {
    // A username reaches this straight from the database. One stray & or
    // < would make the whole sitemap unparseable, silently dropping every
    // URL in it -- and nothing in the app would ever notice.
    //
    // The defence is encodeURIComponent, not escapeXml: the username is
    // interpolated into a path first, so & is already %26 by the time
    // escapeXml sees it. Both are applied; this asserts the result rather
    // than the mechanism, so either one changing still leaves the
    // document well-formed.
    stubSupabase({ users: [{ username: 'a&b<c>"d', forecasts_scored: 9 }] });
    const res = fakeRes();
    await handler(req('sitemap'), res);

    const locs = [...res.body.matchAll(/<loc>(.*?)<\/loc>/g)].map((m) => m[1]);
    assert.ok(locs.length > 1, 'the profile URL is missing');
    for (const loc of locs) {
      assert.ok(!/[<>&"']/.test(loc.replace(/&(amp|lt|gt|quot|#39);/g, '')),
        `unescaped XML metacharacter in <loc>: ${loc}`);
    }
    assert.ok(locs.some((l) => l.includes('a%26b')), 'the username was not percent-encoded');
  });

  await test('a database that will not answer still yields a valid sitemap', async () => {
    // Degrading to the static pages beats emitting nothing: a 500 here
    // tells a crawler the site is broken.
    global.fetch = async () => { throw new TypeError('fetch failed'); };
    const res = fakeRes();
    await handler(req('sitemap'), res).catch(() => {});
    assert.strictEqual(res.statusCode, 200, 'sitemap should not fail the request');
    assert.ok(res.body.includes('</urlset>'));
  });

  console.log('\ndispatch');

  await test('an unknown kind is a 404, not a silent empty page', async () => {
    const res = fakeRes();
    await handler(req('nonsense'), res);
    assert.strictEqual(res.statusCode, 404);
  });

  await test('both advertised kinds are handled', async () => {
    stubSupabase();
    for (const kind of handler.KINDS) {
      const res = fakeRes();
      await handler(req(kind), res);
      assert.strictEqual(res.statusCode, 200, `${kind} did not return 200`);
      assert.ok(res.body, `${kind} returned an empty body`);
    }
  });

  global.fetch = realFetch;
  console.log(`\n${passed} passed${process.exitCode ? ', SOME FAILED' : ', all green'}\n`);
})();
