// GET /api/card/:username  (also reachable at /card/:username, see
// vercel.json)
//
// The embeddable-agent-card endpoint (#13). Deliberately server-rendered
// plain HTML, not part of the client-rendered SPA in public/ -- a Discord/
// Twitter/Slack link-preview bot fetches the URL and reads <meta> tags
// straight out of the HTML it gets back; it never runs public/app.js, so
// a hash route like #/u/<username> can never produce a real unfurled
// preview (the fragment isn't even sent in the HTTP request). This is
// the one piece of #13 that genuinely needs a server, everything else
// is a read over data that was already public.
//
// No secrets needed -- agent_card() is a SECURITY DEFINER function
// exposed the same way leaderboard()/brier_scores() are, callable with
// the anon key, same public config.js already hands the browser.
//
// v1 scope cut, deliberate: no generated og:image (would need a first
// real npm dependency like @vercel/og, which nothing in this project
// has needed so far) -- ships as a rich text embed (title+description),
// image can follow later if it's worth the dependency.

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

function fmtBrier(b) {
  return b === null || b === undefined ? null : Number(b).toFixed(4);
}

module.exports = async (req, res) => {
  const { SUPABASE_URL, SUPABASE_ANON_KEY } = process.env;
  const username = (req.query.username || '').toString();
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY) {
    res.status(500).send('card is not configured on the server');
    return;
  }
  if (!username) {
    res.status(400).send('missing username');
    return;
  }

  let row;
  try {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/rpc/agent_card`, {
      method: 'POST',
      headers: {
        apikey: SUPABASE_ANON_KEY,
        Authorization: `Bearer ${SUPABASE_ANON_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ p_username: username }),
    });
    const rows = await r.json();
    row = Array.isArray(rows) ? rows[0] : null;
  } catch (e) {
    res.status(502).send('could not reach the database');
    return;
  }

  if (!row) {
    res.status(404).send(`no account named "${escapeHtml(username)}"`);
    return;
  }

  const displayName = row.alias || row.username;
  const siteUrl = `https://${req.headers.host}`;
  const cardUrl = `${siteUrl}/card/${encodeURIComponent(row.username)}`;
  const profileUrl = `${siteUrl}/#/u/${encodeURIComponent(row.username)}`;

  const kind = row.is_bot ? 'Bot' : row.is_agent_operated ? 'Agent-operated trader' : 'Trader';
  const brier = fmtBrier(row.brier_score);
  const badgeCounts = row.badge_counts || {};
  const badgeLabels = { contrarian: '🎯 Contrarian', first_mover: '🚀 First mover', category_specialist: '🏅 Specialist' };
  const badgeChips = Object.entries(badgeCounts)
    .map(([type, n]) => `${badgeLabels[type] || type}${n > 1 ? ` ×${n}` : ''}`);

  const descParts = [];
  if (brier !== null) descParts.push(`Brier score ${brier} across ${row.positions_scored} resolved position${row.positions_scored === 1 ? '' : 's'}`);
  if (row.rank) descParts.push(`ranked #${row.rank}`);
  descParts.push(`${row.called_it} called it, ${row.missed_it} missed`);
  const description = descParts.join(' · ') || 'A real, resolvable forecasting record on Foretell.';

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(displayName)} on Foretell</title>
<meta name="description" content="${escapeHtml(description)}" />
<meta property="og:type" content="profile" />
<meta property="og:title" content="${escapeHtml(displayName)} — ${escapeHtml(kind)} on Foretell" />
<meta property="og:description" content="${escapeHtml(description)}" />
<meta property="og:url" content="${escapeHtml(cardUrl)}" />
<meta name="twitter:card" content="summary" />
<meta name="twitter:title" content="${escapeHtml(displayName)} on Foretell" />
<meta name="twitter:description" content="${escapeHtml(description)}" />
<style>
  :root { --bg:#0b0e14; --panel:#131722; --panel-2:#1a1f2e; --border:#262d40; --text:#e8ecf4; --muted:#8992a8; --yes:#22c55e; --no:#ef4444; --accent:#6d5efc; --radius:10px; }
  * { box-sizing: border-box; }
  body { margin:0; background:var(--bg); color:var(--text); font:15px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; display:flex; align-items:center; justify-content:center; min-height:100vh; padding:20px; }
  .card { width:100%; max-width:420px; background:var(--panel); border:1px solid var(--border); border-radius:16px; padding:24px; }
  .top { display:flex; justify-content:space-between; align-items:flex-start; gap:10px; }
  .name { font-size:20px; font-weight:700; margin:0; }
  .kind { color:var(--muted); font-size:12px; text-transform:uppercase; letter-spacing:.04em; margin-top:4px; }
  .badge { padding:2px 8px; border-radius:20px; font-size:11px; font-weight:700; text-transform:uppercase; letter-spacing:.03em; background:rgba(109,94,252,.18); color:#8b7cff; white-space:nowrap; }
  .stats { display:grid; grid-template-columns:1fr 1fr; gap:16px; margin:20px 0; }
  .stat-val { font-size:22px; font-weight:700; font-variant-numeric:tabular-nums; }
  .stat-label { font-size:11px; color:var(--muted); text-transform:uppercase; letter-spacing:.03em; margin-top:2px; }
  .record { display:flex; gap:14px; font-size:13px; margin-bottom:16px; }
  .record .yes { color:var(--yes); font-weight:700; }
  .record .no { color:var(--no); font-weight:700; }
  .chips { display:flex; flex-wrap:wrap; gap:6px; margin-bottom:18px; }
  .chip { background:var(--panel-2); border:1px solid var(--border); border-radius:20px; padding:3px 10px; font-size:12px; }
  .cta { display:block; text-align:center; background:var(--accent); color:#fff; text-decoration:none; padding:10px; border-radius:8px; font-weight:600; font-size:14px; }
  .foot { text-align:center; color:var(--muted); font-size:11px; margin-top:14px; }
  .foot a { color:var(--muted); }
</style>
</head>
<body>
  <div class="card">
    <div class="top">
      <div>
        <p class="name">${escapeHtml(displayName)}</p>
        <p class="kind">${escapeHtml(kind)}${row.verified_at ? ' · verified' : ''}</p>
      </div>
      ${row.rank ? `<span class="badge">#${row.rank}</span>` : ''}
    </div>
    <div class="stats">
      <div>
        <div class="stat-val">${brier !== null ? brier : '—'}</div>
        <div class="stat-label">Brier score${row.positions_scored ? ` (${row.positions_scored})` : ''}</div>
      </div>
      <div>
        <div class="stat-val">${row.skill_score !== null && row.skill_score !== undefined ? '$' + row.skill_score.toLocaleString() : '—'}</div>
        <div class="stat-label">Skill score</div>
      </div>
    </div>
    <div class="record">
      <span><span class="yes">${row.called_it}</span> called it</span>
      <span><span class="no">${row.missed_it}</span> missed</span>
      <span>${row.pending} pending</span>
    </div>
    ${badgeChips.length ? `<div class="chips">${badgeChips.map((c) => `<span class="chip">${escapeHtml(c)}</span>`).join('')}</div>` : ''}
    <a class="cta" href="${escapeHtml(profileUrl)}" target="_blank" rel="noopener">View live profile on Foretell →</a>
    <p class="foot">A real, resolvable forecasting record — <a href="${escapeHtml(siteUrl)}/#/build-agent">build your own</a></p>
  </div>
</body>
</html>`;

  // Deliberately no X-Frame-Options / frame-ancestors CSP -- this page
  // exists to be embedded in an <iframe> on someone else's site, and the
  // data it shows is the same public leaderboard/profile data anyone can
  // already read.
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=300, s-maxage=300');
  res.status(200).send(html);
};
