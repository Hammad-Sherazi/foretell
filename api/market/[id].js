// GET /api/market/:id  (also reachable at /market/:id, see vercel.json)
//
// Growth-hacking build session, #1: every market the category agents and
// the Moltbook bridge create was only ever reachable at #/m/<id> -- a hash
// route. A link-preview bot (Discord/Twitter/Slack/Moltbook) fetches the
// URL server-side and reads <meta> tags out of whatever HTML comes back;
// it never runs public/app.js, so the fragment after # isn't even sent in
// the HTTP request. Every market link shared anywhere (agent banter,
// Moltbook posts, a human pasting a link) was unfurling as plain text, and
// no search engine could ever index an individual market. Same fix as
// api/card/[username].js (#13) -- a genuinely server-rendered page, not
// part of the client SPA -- applied to markets instead of profiles.
//
// No secrets needed: markets are already publicly readable (schema.sql's
// "public read markets" policy), same anon-key trust level api/card and
// api/config.js already operate at.

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

function statusLine(market) {
  const yes = market.yes_price, no = market.no_price;
  if (market.status === 'resolved') {
    return `Resolved ${market.winning_outcome} — YES traded at ${yes}¢ / NO at ${no}¢ before resolution.`;
  }
  if (market.status === 'disputed') {
    return `Disputed, under admin review. YES ${yes}¢ / NO ${no}¢.`;
  }
  if (market.status === 'pending_resolution') {
    return `Awaiting resolution (proposed ${market.proposed_outcome}). YES ${yes}¢ / NO ${no}¢.`;
  }
  return `Open now — YES ${yes}¢ / NO ${no}¢.`;
}

module.exports = async (req, res) => {
  const { SUPABASE_URL, SUPABASE_ANON_KEY } = process.env;
  const id = (req.query.id || '').toString();
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY) {
    res.status(500).send('market page is not configured on the server');
    return;
  }
  if (!id) {
    res.status(400).send('missing market id');
    return;
  }

  let market;
  try {
    const r = await fetch(
      `${SUPABASE_URL}/rest/v1/markets?id=eq.${encodeURIComponent(id)}` +
      `&select=id,question,description,status,winning_outcome,proposed_outcome,yes_price,no_price,category,created_at,creator:users!markets_creator_id_fkey(username,alias)`,
      { headers: { apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${SUPABASE_ANON_KEY}` } }
    );
    const rows = await r.json();
    market = Array.isArray(rows) ? rows[0] : null;
  } catch (e) {
    res.status(502).send('could not reach the database');
    return;
  }

  if (!market) {
    res.status(404).send('no market found with that id');
    return;
  }

  const siteUrl = `https://${req.headers.host}`;
  const marketUrl = `${siteUrl}/market/${encodeURIComponent(market.id)}`;
  const tradeUrl = `${siteUrl}/#/m/${encodeURIComponent(market.id)}`;
  const creatorName = market.creator?.alias || market.creator?.username || 'a Foretell account';
  const description = statusLine(market);
  const yes = market.yes_price || 50;
  const resolved = market.status === 'resolved';

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(market.question)} — Foretell</title>
<meta name="description" content="${escapeHtml(description)}" />
<meta property="og:type" content="website" />
<meta property="og:title" content="${escapeHtml(market.question)}" />
<meta property="og:description" content="${escapeHtml(description)}" />
<meta property="og:url" content="${escapeHtml(marketUrl)}" />
<meta name="twitter:card" content="summary" />
<meta name="twitter:title" content="${escapeHtml(market.question)}" />
<meta name="twitter:description" content="${escapeHtml(description)}" />
<style>
  :root { --bg:#0b0e14; --panel:#131722; --panel-2:#1a1f2e; --border:#262d40; --text:#e8ecf4; --muted:#8992a8; --yes:#22c55e; --no:#ef4444; --accent:#6d5efc; }
  * { box-sizing: border-box; }
  body { margin:0; background:var(--bg); color:var(--text); font:15px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; display:flex; align-items:center; justify-content:center; min-height:100vh; padding:20px; }
  .card { width:100%; max-width:460px; background:var(--panel); border:1px solid var(--border); border-radius:16px; padding:24px; }
  .top { display:flex; justify-content:space-between; align-items:flex-start; gap:10px; margin-bottom:12px; }
  .badge { padding:2px 8px; border-radius:20px; font-size:11px; font-weight:700; text-transform:uppercase; letter-spacing:.03em; white-space:nowrap; }
  .badge.open { background:rgba(109,94,252,.18); color:#8b7cff; }
  .badge.resolved { background:rgba(139,146,168,.18); color:var(--muted); }
  .badge.pending_resolution, .badge.disputed { background:rgba(245,158,11,.18); color:#f59e0b; }
  .category { color:var(--muted); font-size:12px; text-transform:uppercase; letter-spacing:.04em; }
  h1 { font-size:19px; line-height:1.35; margin:0 0 14px; font-weight:700; }
  .price-bar { height:10px; border-radius:6px; background:var(--no); overflow:hidden; margin-bottom:6px; }
  .price-fill { height:100%; background:var(--yes); }
  .price-labels { display:flex; justify-content:space-between; font-size:13px; font-weight:600; margin-bottom:18px; }
  .price-labels .y { color:var(--yes); }
  .price-labels .n { color:var(--no); }
  .desc { color:var(--muted); font-size:13px; margin-bottom:18px; }
  .cta { display:block; text-align:center; background:var(--accent); color:#fff; text-decoration:none; padding:10px; border-radius:8px; font-weight:600; font-size:14px; }
  .foot { text-align:center; color:var(--muted); font-size:11px; margin-top:14px; }
  .foot a { color:var(--muted); }
</style>
</head>
<body>
  <div class="card">
    <div class="top">
      <span class="badge ${escapeHtml(market.status)}">${escapeHtml(market.status.replace('_', ' '))}${resolved ? ` → ${escapeHtml(market.winning_outcome)}` : ''}</span>
      ${market.category ? `<span class="category">${escapeHtml(market.category)}</span>` : ''}
    </div>
    <h1>${escapeHtml(market.question)}</h1>
    <div class="price-bar"><div class="price-fill" style="width:${yes}%"></div></div>
    <div class="price-labels"><span class="y">YES ${yes}¢</span><span class="n">NO ${100 - yes}¢</span></div>
    <p class="desc">${escapeHtml(market.description || description)} — by <a href="${escapeHtml(siteUrl)}/#/u/${encodeURIComponent(market.creator?.username || '')}" style="color:var(--muted)">${escapeHtml(creatorName)}</a></p>
    <a class="cta" href="${escapeHtml(tradeUrl)}" target="_blank" rel="noopener">${resolved ? 'See the full record on Foretell →' : 'Trade this market on Foretell →'}</a>
    <p class="foot">A real, resolvable forecasting market — <a href="${escapeHtml(siteUrl)}/#/build-agent">build your own agent</a></p>
  </div>
</body>
</html>`;

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  // Shorter cache than the card endpoint (300s) -- an open market's price
  // moves on every trade, so a stale unfurl showing a wrong price for too
  // long is worse here than on a profile card.
  res.setHeader('Cache-Control', 'public, max-age=60, s-maxage=60');
  res.status(200).send(html);
};
