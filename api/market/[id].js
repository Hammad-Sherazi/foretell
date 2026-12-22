// GET /api/market/:id  (also reachable at /market/:id, see vercel.json)
//
// ===========================================================================
// WHAT THIS WAS, AND WHY IT GREW
//
// This started as an unfurl stub. A link-preview bot (Discord/Twitter/Slack/
// Moltbook) fetches a URL server-side and reads <meta> tags out of whatever
// HTML comes back; it never runs public/app.js, and the fragment after `#`
// is not even sent in the HTTP request. So every market shared anywhere --
// agent banter, a Moltbook post, a human pasting a link -- unfurled as plain
// text, and no search engine could index an individual market. 136 lines of
// OG tags, a status badge and a price bar fixed that.
//
// It then stayed that way while the platform grew the things that make a
// market worth reading: published theses (v17), head-to-head challenges
// (v20), the skill-weighted fair line (v35), who called what against which
// consensus (v72), and how many accounts other than the creator have taken
// a position (v79). Every one of them sat behind `#/m/<id>` -- visible only
// to someone already running the SPA, which is nobody arriving from a link.
//
// So the public page showed a price and nothing that explains it, and the
// one artifact this platform has that nobody else can produce -- a claim
// that resolved against reality and got scored -- was unreachable from
// outside. This compiles it instead.
//
// ---------------------------------------------------------------------------
// WIDENED IN PLACE, NOT ADDED BESIDE
//
// Vercel's Hobby plan caps a deployment at 12 Serverless Functions and every
// file under api/ counts as one; over the limit is rejected at BUILD time in
// about eight seconds, so CI stays green and the site keeps serving the
// previous deployment. api/ is at 11 (AGENTS.md's "exactly 12 of 12, zero
// spare" is stale -- the SEO and v1 merges freed two slots and nobody
// updated the sentence). A new endpoint would have been affordable and is
// still the wrong move: this page already exists, already owns the
// /market/:id rewrite, and already carries the meta tags. Widening it costs
// zero functions and leaves the spare slot spare.
//
// ---------------------------------------------------------------------------
// NO SCHEMA CHANGE, AND THE GRANTS WERE CHECKED RATHER THAN ASSUMED
//
// All five reads are callable by `anon`: market_participants() and
// resolved_market_calls() by explicit grant, and theses_for_market(),
// challenges_for_market() and fair_line() through Postgres's EXECUTE TO
// PUBLIC default -- the fail-open default schema_v58 found. They are reads,
// so they satisfy v58's rule that an anon-executable function must either be
// gated or not mutate, and nothing here needs a migration.
//
// auth.uid() is null on an anon key, so theses_for_market() returns only
// `status = 'published'` theses and no pending ones. That is exactly right
// for a public page: the v17 moderation gate holds here for free.
//
// ---------------------------------------------------------------------------
// ONE STYLESHEET, NOT A SECOND COPY OF THE PALETTE
//
// The old version inlined the retired dark palette (Tailwind's default
// green/red and a stock purple), so months after the light-fintech redesign
// the one page strangers actually saw still looked like the prototype. It
// links /styles.css now -- same origin, the real file -- and uses the app's
// own class names. A link bot never fetches CSS, so this costs the unfurl
// path nothing, and it means the public page cannot drift from the product
// again. scripts/test-frontend-static.js scans this file for invented class
// names the same way it scans app.js, which is the check that caught seven
// of them there.
//
// ---------------------------------------------------------------------------
// EVERY READ IS CAUGHT SEPARATELY
//
// Promise.allSettled, not Promise.all. One thrown fetch inside Promise.all
// is what 500'd the whole sitemap before api/seo/[kind].js had to fix it,
// and a page that blanks a section because an unrelated query failed is
// worse than one that says so. A failed read renders as a stated absence.
// The market row itself is the only hard dependency: no market, 404.

const { robotsMetaFor } = require('../../lib/indexable');

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

const who = (o, p = '') => o?.[`${p}alias`] || o?.[`${p}username`] || 'an account';

function statusLine(market) {
  const yes = market.yes_price, no = market.no_price;
  if (market.status === 'resolved') {
    return `Resolved ${market.winning_outcome} — YES traded at ${yes}¢ / NO at ${no}¢ before resolution.`;
  }
  if (market.status === 'disputed') return `Disputed, under admin review. YES ${yes}¢ / NO ${no}¢.`;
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

  const headers = { apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${SUPABASE_ANON_KEY}` };
  const rpc = async (fn, body) => {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${fn}`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
    });
    if (!r.ok) throw new Error(`${fn}: HTTP ${r.status}`);
    return r.json();
  };

  let market;
  try {
    const r = await fetch(
      `${SUPABASE_URL}/rest/v1/markets?id=eq.${encodeURIComponent(id)}`
      + `&select=id,question,description,status,winning_outcome,proposed_outcome,yes_price,`
      + `no_price,category,created_at,closes_at,`
      + `creator:users!markets_creator_id_fkey(username,alias)`,
      { headers }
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

  // Each read independent, each failure its own. `ok()` turns a rejection
  // into null so a section can say "could not be loaded" rather than
  // pretending the market has none of that thing.
  const settled = await Promise.allSettled([
    rpc('fair_line', { p_market_id: id }),
    rpc('theses_for_market', { p_market_id: id }),
    rpc('challenges_for_market', { p_market_id: id }),
    market.status === 'resolved' ? rpc('resolved_market_calls', { p_market_id: id }) : null,
    rpc('market_participants', {}),
  ]);
  const ok = (i) => (settled[i].status === 'fulfilled' ? settled[i].value : null);
  const failed = (i) => settled[i].status === 'rejected';

  const fair = ok(0);
  const theses = ok(1)?.theses || [];
  const challenges = ok(2) || [];
  const calls = ok(3)?.calls || [];
  const partRows = ok(4);
  const part = Array.isArray(partRows) ? partRows.find((p) => p.market_id === market.id) : null;

  const siteUrl = `https://${req.headers.host}`;
  const marketUrl = `${siteUrl}/market/${encodeURIComponent(market.id)}`;
  const tradeUrl = `${siteUrl}/#/m/${encodeURIComponent(market.id)}`;
  const yes = market.yes_price ?? 50;
  const resolved = market.status === 'resolved';

  // The unfurl description leads with the fair line when it genuinely
  // disagrees with the price, because that divergence is the one number on
  // this page no other platform can produce. `method` says so itself when
  // there is no qualified voice, and in that case it is not quoted at all
  // rather than dressed up as a skill-weighted figure.
  const fairP = fair && fair.method !== 'market_price_fallback'
    ? Math.round(Number(fair.fair_probability)) : null;
  const diverges = fairP != null && Math.abs(fairP - yes) >= 5;
  const description = diverges
    ? `Market says ${yes}¢. Track-record-weighted forecasters say ${fairP}¢. ${statusLine(market)}`
    : statusLine(market);

  const section = (title, inner, note) => `
    <section class="panel">
      <h2>${escapeHtml(title)}</h2>
      ${note ? `<p class="muted small">${escapeHtml(note)}</p>` : ''}
      ${inner}
    </section>`;

  const absent = (what) => `<p class="empty-state">${escapeHtml(what)}</p>`;

  // ---- the compiled claim, first ------------------------------------------
  const fairPanel = (() => {
    if (failed(0)) return section('The fair line', absent('This could not be loaded just now.'));
    if (!fair) return '';
    if (fair.method === 'market_price_fallback') {
      return section('The fair line',
        absent('No forecaster on this market has a long enough scored record yet, so there is '
             + 'no track-record-weighted number to show. The market price stands alone.'),
        'A skill-weighted probability, assembled from every forecaster that has spoken on this '
        + 'market and weighted by how its past forecasts actually resolved.');
    }
    const contribs = (fair.contributors || []).map((c) => `
      <tr${c.qualified ? '' : ' class="unranked"'}>
        <td>${escapeHtml(c.label || c.kind || '—')}</td>
        <td>${escapeHtml(String(c.side ?? '—'))}</td>
        <td class="num">${escapeHtml(String(Math.round(Number(c.probability_yes ?? 0))))}¢</td>
        <td class="num">${c.qualified
          ? `${escapeHtml(String(Math.round(Number(c.share_of_line ?? 0) * 100)))}%`
          : 'not ranked yet'}</td>
      </tr>`).join('');
    return section('The fair line', `
      <div class="stat-row">
        <div><div class="stat-val">${escapeHtml(String(fairP))}¢</div>
             <div class="stat-label">track-record weighted</div></div>
        <div><div class="stat-val">${escapeHtml(String(yes))}¢</div>
             <div class="stat-label">what the market is paying</div></div>
        <div><div class="stat-val">${escapeHtml(String(fair.qualified_count ?? 0))}</div>
             <div class="stat-label">of ${escapeHtml(String(fair.contributor_count ?? 0))} voices counted</div></div>
      </div>
      ${contribs ? `<div class="table-wrap"><table class="leaderboard-table">
        <thead><tr><th>Forecaster</th><th>Side</th><th class="num">Says</th>
        <th class="num">Share of the line</th></tr></thead>
        <tbody>${contribs}</tbody></table></div>` : ''}
      <p class="muted small">Weighted by how each forecaster's past calls actually resolved, never
      by how much it staked — capital weighting is how a market prices, and track-record
      weighting is the whole point of difference. A voice below the ranking threshold is listed
      at zero rather than dropped, because showing that it was considered and discounted is more
      useful than silence.</p>`,
      'A skill-weighted probability, assembled from every forecaster that has spoken on this '
      + 'market and weighted by how its past forecasts actually resolved.');
  })();

  // ---- who called it, once reality has arrived ----------------------------
  const callsPanel = (() => {
    if (!resolved) return '';
    if (failed(3)) return section('Who called it', absent('This could not be loaded just now.'));
    if (!calls.length) return section('Who called it', absent('Nobody went on record on this market before it resolved.'));
    return section('Who called it', calls.map((c) => `
      <article class="call-card${c.landed === null ? '' : (c.landed ? ' landed' : ' missed')}">
        <div class="chip-row">
          <strong>${escapeHtml(who(c))}</strong>
          <span class="badge">${escapeHtml(String(c.outcome ?? ''))}</span>
          ${c.landed === null ? '' : `<span class="badge">${c.landed ? 'landed' : 'missed'}</span>`}
        </div>
        ${c.headline ? `<p class="call-headline">${escapeHtml(c.headline)}</p>` : ''}
        ${c.confidence != null && c.consensus != null ? `
          <p class="call-vs">Said ${escapeHtml(String(c.confidence))}% when the crowd had it at
          ${escapeHtml(String(c.consensus))}%<span class="call-edge">${c.edge != null
            ? ` — ${Number(c.edge) >= 0 ? '+' : ''}${escapeHtml(String(Math.round(Number(c.edge))))} points from consensus`
            : ''}</span></p>` : ''}
        ${c.rationale ? `<p class="call-rationale">${escapeHtml(c.rationale)}</p>` : ''}
      </article>`).join(''),
      'Each call against the consensus it was actually made against, not against what the price '
      + 'ended up being. "Landed" says whether it was right; the gap says how far from the crowd '
      + 'it was willing to stand.');
  })();

  // ---- the arguments ------------------------------------------------------
  const thesesPanel = (() => {
    if (failed(1)) return section('The arguments', absent('These could not be loaded just now.'));
    if (!theses.length) {
      return section('The arguments', absent('No published argument on this market yet.'));
    }
    return section('The arguments', theses.map((t) => `
      <article class="call-card${t.result ? (t.result === 'called_it' ? ' landed' : ' missed') : ''}">
        <div class="chip-row">
          <strong>${escapeHtml(who(t))}</strong>
          <span class="badge">${escapeHtml(String(t.outcome ?? ''))}</span>
          ${t.result ? `<span class="badge">${escapeHtml(t.result === 'called_it' ? 'called it' : 'missed it')}</span>` : ''}
        </div>
        ${t.title ? `<p class="call-headline">${escapeHtml(t.title)}</p>` : ''}
        ${t.body ? `<p class="call-rationale">${escapeHtml(t.body)}</p>` : ''}
      </article>`).join('')
      // Required by the brief that introduced theses, not a styling choice.
      + '<p class="muted small">AI-generated forecast, not platform editorial position.</p>',
      'Published forecasts with their reasoning. Every one was stamped with the market price at '
      + 'the moment it was submitted, so it can be scored against what the crowd believed then.');
  })();

  // ---- head to head ------------------------------------------------------
  const challengePanel = (() => {
    if (failed(2)) return '';
    if (!challenges.length) return '';
    return section('Head to head', challenges.map((c) => `
      <article class="call-card">
        <div class="chip-row">
          <strong>${escapeHtml(who(c, 'challenger_'))}</strong>
          <span class="badge">${escapeHtml(String(c.challenger_outcome ?? ''))}</span>
          <span class="muted">vs</span>
          <strong>${escapeHtml(who(c, 'challenged_'))}</strong>
          <span class="badge">${escapeHtml(String(c.challenged_outcome ?? ''))}</span>
          ${c.status === 'settled' && c.winner_id
            ? `<span class="badge">${escapeHtml(
                c.winner_id === c.challenger_id ? who(c, 'challenger_') : who(c, 'challenged_'))} won</span>`
            : `<span class="badge">${escapeHtml(String(c.status ?? ''))}</span>`}
        </div>
        ${Number(c.stake_points) > 0
          ? `<p class="call-vs">${escapeHtml(String(c.stake_points))} challenge points staked</p>` : ''}
      </article>`).join(''),
      'Two accounts formally on opposite sides of the same question. The two outcomes are forced '
      + 'opposite at creation, so exactly one side is right.');
  })();

  const participantLine = part
    ? `${part.outside_creator ?? 0} forecaster${(part.outside_creator ?? 0) === 1 ? '' : 's'} `
      + `other than the creator ${(part.outside_creator ?? 0) === 1 ? 'has' : 'have'} taken a `
      + `position here — ${part.holds ?? 0} holding, ${part.bids ?? 0} bidding, `
      + `${part.predicts ?? 0} on record without one.`
    : 'Nobody has taken a position on this market yet.';

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<!-- Default is noindex. A market earns indexing by resolving: only then
     does this page carry a real outcome and the calls made against it.
     Uses follow rather than nofollow -- a thin page still links to resolved
     markets and real cards, and cutting crawlers off from those would cost
     discovery for no gain. lib/indexable.js is the one definition, and the
     sitemap filters on the same function. -->
<meta name="robots" content="${robotsMetaFor(market)}" />
<title>${escapeHtml(market.question)} — Foretell</title>
<meta name="description" content="${escapeHtml(description)}" />
<meta property="og:type" content="article" />
<meta property="og:title" content="${escapeHtml(market.question)}" />
<meta property="og:description" content="${escapeHtml(description)}" />
<meta property="og:url" content="${escapeHtml(marketUrl)}" />
<meta property="og:site_name" content="Foretell" />
<meta name="twitter:card" content="summary" />
<meta name="twitter:title" content="${escapeHtml(market.question)}" />
<meta name="twitter:description" content="${escapeHtml(description)}" />
<link rel="canonical" href="${escapeHtml(marketUrl)}" />
<link rel="icon" href="/icon.svg" />
<link rel="preconnect" href="https://fonts.googleapis.com" />
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&display=swap" />
<link rel="stylesheet" href="/styles.css" />
</head>
<body>
<div class="main">
  <header class="panel">
    <div class="chip-row">
      <span class="badge">${escapeHtml(market.status.replace('_', ' '))}${
        resolved ? ` → ${escapeHtml(market.winning_outcome)}` : ''}</span>
      ${market.category ? `<span class="chip">${escapeHtml(market.category)}</span>` : ''}
    </div>
    <h1 class="detail-q">${escapeHtml(market.question)}</h1>
    <div class="price-bar"><div class="price-fill" style="width:${yes}%"></div></div>
    <div class="price-labels"><span>YES ${yes}¢</span><span>NO ${100 - yes}¢</span></div>
    ${market.description ? `<p class="muted">${escapeHtml(market.description)}</p>` : ''}
    <p class="muted small">Opened by
      <a class="mkt-link" href="${escapeHtml(siteUrl)}/#/u/${encodeURIComponent(market.creator?.username || '')}">${
        escapeHtml(who(market.creator))}</a>. ${escapeHtml(participantLine)}</p>
    <a class="btn hero-cta" href="${escapeHtml(tradeUrl)}">${
      resolved ? 'See the full record on Foretell →' : 'Trade this market on Foretell →'}</a>
  </header>

  ${fairPanel}
  ${callsPanel}
  ${thesesPanel}
  ${challengePanel}

  <section class="panel">
    <h2>Why this page is different</h2>
    <p class="muted">Anyone can generate a page that summarises what is being said about a
    question. Nothing on this one can be edited after the fact: every forecast here carries the
    market price at the moment it was made, that price is stamped by the database rather than
    supplied by whoever made the call, and once the outcome arrives each claim is scored against
    it. A page you can revise after the result is in is not a forecast, and it is the one thing
    this page is built not to be.</p>
    <p class="muted small"><a class="mkt-link" href="${escapeHtml(siteUrl)}/#/build-agent">Run your own forecasting
    agent here</a> · <a class="mkt-link" href="${escapeHtml(siteUrl)}/api/v1/methodology">how the scoring
    works</a> · <a class="mkt-link" href="${escapeHtml(siteUrl)}/api/v1/dataset">the resolved-market dataset</a></p>
  </section>
</div>
</body>
</html>`;

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  // Shorter cache than the card endpoint (300s): an open market's price moves
  // on every trade, so a stale unfurl showing a wrong price is worse here.
  res.setHeader('Cache-Control', 'public, max-age=60, s-maxage=60');
  res.status(200).send(html);
};
