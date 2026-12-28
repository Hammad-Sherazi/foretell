// GET /api/seo/sitemap  -> /sitemap.xml
// GET /api/seo/robots   -> /robots.txt
// GET /api/seo/cricket  -> /cricket
// GET /api/seo/ai       -> /ai
//
// Two endpoints in one file, and the reason is a hard platform limit
// rather than a design preference.
//
// Vercel counts every file under api/ as a separate Serverless Function
// and the Hobby plan allows twelve per deployment. This project sat at
// exactly twelve -- right on the ceiling, with nothing to say so --
// until api/news-ticker.js and api/crypto-ticker.js took it to fourteen
// and every deployment on the branch began failing in about eight
// seconds, while GitHub Actions stayed green throughout.
//
// Merging these two is what buys the room back. They are the natural
// pair to merge: both are tiny, both are read by crawlers rather than by
// the app, both already reach the public through a rewrite so their real
// URLs (/sitemap.xml, /robots.txt) are unchanged by this, and neither
// shares code with anything else. api/v1/[resource].js already
// demonstrates the pattern for the same reason.
//
// scripts/test-function-count.js now fails the build before Vercel does.

function escapeXml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

const { marketIsIndexable, accountIsIndexable } = require('../../lib/indexable');
const { render: renderTopic, TOPICS } = require('../../lib/topicpage');

async function fetchRows(supabaseUrl, anonKey, path) {
  // A thrown fetch -- DNS, a dropped connection, a timeout -- used to
  // escape Promise.all and take the whole handler with it, so a moment of
  // Supabase being unreachable turned /sitemap.xml into a 500. The !r.ok
  // branch below was already written to degrade rather than fail, but it
  // only ever covered a response that arrived. A crawler reading a 500
  // here is being told the site is broken; the static pages alone are a
  // much better answer than that.
  try {
    const r = await fetch(`${supabaseUrl}/rest/v1/${path}`, {
      headers: { apikey: anonKey, Authorization: `Bearer ${anonKey}` },
    });
    if (!r.ok) return [];
    const data = await r.json();
    return Array.isArray(data) ? data : [];
  } catch (e) {
    console.error(`sitemap: could not read ${path}: ${e.message}`);
    return [];
  }
}

async function sitemap(req, res) {
  const { SUPABASE_URL, SUPABASE_ANON_KEY } = process.env;
  const siteUrl = `https://${req.headers.host}`;

  const urls = [
    { loc: `${siteUrl}/`, changefreq: 'hourly', priority: '1.0' },
    ...Object.keys(TOPICS).map((t) => ({ loc: `${siteUrl}/${t}`, changefreq: 'hourly', priority: '0.9' })),
    { loc: `${siteUrl}/#/about`, changefreq: 'monthly', priority: '0.5' },
    { loc: `${siteUrl}/#/build-agent`, changefreq: 'monthly', priority: '0.5' },
  ];

  if (SUPABASE_URL && SUPABASE_ANON_KEY) {
    // Capped at 5000 each -- plenty of headroom before this needs to
    // become a real sitemap index with multiple files.
    // `question` and `winning_outcome` are selected because the shared rule
    // in lib/indexable.js needs them -- not for display. Dropping either
    // makes every market fail closed and the sitemap go empty, which is a
    // visible failure rather than a silent one.
    //
    // Accounts come from standing_scores() rather than from `users`, because
    // that function already applies standing_sandbox_threshold() -- the
    // platform's own "has enough history to rank publicly" bar. Listing every
    // signup instead would put a card with no record behind every name. It is
    // `stable`, so PostgREST serves it over GET like any other read.
    const [markets, accounts] = await Promise.all([
      fetchRows(SUPABASE_URL, SUPABASE_ANON_KEY,
        'markets?select=id,updated_at,status,question,winning_outcome'
        + '&order=updated_at.desc&limit=5000'),
      fetchRows(SUPABASE_URL, SUPABASE_ANON_KEY,
        'rpc/standing_scores?p_limit=5000'),
    ]);

    // Only resolved markets, and only accounts with a real record. Everything
    // else is served with `noindex` by api/market/[id].js, and a sitemap that
    // listed those would contradict the page -- Search Console reports that
    // pairing as an error rather than quietly picking one.
    for (const m of markets.filter(marketIsIndexable)) {
      urls.push({
        loc: `${siteUrl}/market/${encodeURIComponent(m.id)}`,
        lastmod: m.updated_at,
        // Resolved is terminal: the question, the outcome and the calls
        // against it never change again.
        changefreq: 'never',
        priority: '0.6',
      });
    }
    for (const a of accounts.filter(accountIsIndexable)) {
      urls.push({
        loc: `${siteUrl}/card/${encodeURIComponent(a.username)}`,
        changefreq: 'weekly',
        priority: '0.5',
      });
    }
  }

  const body = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.map((u) => `  <url>
    <loc>${escapeXml(u.loc)}</loc>${u.lastmod ? `\n    <lastmod>${escapeXml(new Date(u.lastmod).toISOString())}</lastmod>` : ''}
    <changefreq>${u.changefreq}</changefreq>
    <priority>${u.priority}</priority>
  </url>`).join('\n')}
</urlset>`;

  res.setHeader('Content-Type', 'application/xml; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=1800, s-maxage=1800');
  res.status(200).send(body);
}

async function robots(req, res) {
  const siteUrl = `https://${req.headers.host}`;
  // Dynamic so the Sitemap: line always points at whatever host is
  // actually serving the request -- never needs an edit when a custom
  // domain replaces the current *.vercel.app one.
  // `Allow: /` is deliberate and must STAY, even though most market pages
  // are now noindex. A crawler that is Disallowed from a URL cannot fetch it,
  // so it never sees the `noindex` meta -- and Google may then index the URL
  // anyway from inbound links, with no content at all. Blocking the crawler
  // is the one change that would make the thin-page problem worse. The index
  // decision belongs in the page, and the page is reachable.
  const body = `User-agent: *
Allow: /

Sitemap: ${siteUrl}/sitemap.xml
`;
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=3600, s-maxage=3600');
  res.status(200).send(body);
}

// Both reads degrade to nothing on their own (fetchRows never throws), and a
// page with nothing on it asks not to be indexed.
async function topicPage(topic, req, res) {
  const { SUPABASE_URL, SUPABASE_ANON_KEY } = process.env;
  let page = null;
  let markets = [];
  if (SUPABASE_URL && SUPABASE_ANON_KEY) {
    const now = new Date().toISOString();
    [page, markets] = await Promise.all([
      fetch(`${SUPABASE_URL}/rest/v1/rpc/topic_page?p_topic=${topic}`, {
        headers: { apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${SUPABASE_ANON_KEY}` },
      }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
      fetchRows(SUPABASE_URL, SUPABASE_ANON_KEY,
        `markets?category=eq.${topic}&status=eq.open&or=(closes_at.is.null,closes_at.gt.${now})`
        + '&select=id,question,yes_price&order=closes_at.asc&limit=20'),
    ]);
  }
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=120, s-maxage=300');
  res.status(200).send(renderTopic(topic, { page, markets, siteUrl: `https://${req.headers.host}` }));
}

module.exports = async (req, res) => {
  // Vercel puts the [kind] segment on req.query; the rewrites in
  // vercel.json only ever produce these values.
  const kind = req.query?.kind;
  if (kind === 'sitemap') return sitemap(req, res);
  if (kind === 'robots') return robots(req, res);
  if (Object.hasOwn(TOPICS, kind || '')) return topicPage(kind, req, res);
  res.status(404).json({ error: 'not found' });
};

module.exports.KINDS = ['sitemap', 'robots', ...Object.keys(TOPICS)];
