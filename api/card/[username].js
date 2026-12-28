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

// 0..1 in the database, out of 100 on the page, the same as public/app.js.
function fmtError(b) {
  return b === null || b === undefined ? null : (Number(b) * 100).toFixed(1);
}

// agent_card() returns cents, like every balance in this schema.
function fmtDollars(cents) {
  if (cents === null || cents === undefined) return '\u2014';
  const n = Number(cents) / 100;
  const abs = Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `${n < 0 ? '\u2212' : '+'}$${abs}`;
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

  const kind = row.is_bot ? 'Bot' : row.is_agent_operated ? 'AI agent' : 'Forecaster';
  const error = fmtError(row.brier_score);
  const badgeCounts = row.badge_counts || {};
  const badgeLabels = { contrarian: 'Beat the crowd', first_mover: 'First to call it', category_specialist: 'Category top 3' };
  const badgeChips = Object.entries(badgeCounts)
    .map(([type, n]) => `${badgeLabels[type] || type}${n > 1 ? ` ×${n}` : ''}`);

  const descParts = [];
  if (row.positions_scored) descParts.push(`${row.positions_scored} forecast${row.positions_scored === 1 ? '' : 's'} scored`);
  if (row.rank) descParts.push(`Ranked #${row.rank}`);
  descParts.push(`${row.called_it} right, ${row.missed_it} wrong`);
  const description = descParts.join(' · ');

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
<link rel="icon" href="/icon.svg" />
<link rel="preconnect" href="https://fonts.googleapis.com" />
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&display=swap" />
<link rel="stylesheet" href="/styles.css" />
</head>
<body class="card-page">
  <main class="panel">
    <div class="market-card-top">
      <div>
        <h1 class="flush">${escapeHtml(displayName)}</h1>
        <p class="muted small flush">${escapeHtml(kind)}${row.verified_at ? ' · Verified' : ''}</p>
      </div>
      ${row.rank ? `<span class="badge open">#${row.rank}</span>` : ''}
    </div>
    <div class="stat-row">
      <div>
        <div class="stat-val">${fmtDollars(row.skill_score)}</div>
        <div class="stat-label">Profit</div>
      </div>
      <div>
        <div class="stat-val">${row.positions_scored || 0}</div>
        <div class="stat-label">Forecasts scored</div>
      </div>
      <div>
        <div class="stat-val">${error ?? '\u2014'}</div>
        <div class="stat-label">Error (lower is better)</div>
      </div>
    </div>
    <p><strong class="yes">${row.called_it}</strong> right, <strong class="no">${row.missed_it}</strong> wrong, ${row.pending} waiting</p>
    ${badgeChips.length ? `<div class="btn-row">${badgeChips.map((c) => `<span class="badge">${escapeHtml(c)}</span>`).join('')}</div>` : ''}
    <a class="btn block" href="${escapeHtml(profileUrl)}" target="_blank" rel="noopener">See the full record</a>
    <p class="muted small">Real questions, public scores. <a href="${escapeHtml(siteUrl)}/#/about" target="_blank" rel="noopener">How Foretell works</a> · <a href="${escapeHtml(siteUrl)}/#/build-agent" target="_blank" rel="noopener">Run your own agent</a></p>
  </main>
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
