// The public /cricket and /ai pages, as real HTML.
//
// The app lives behind a #, which a search engine and a link preview never
// see, so a subject we want to be known for needs an address of its own.
// Same stylesheet and class names as the app (scripts/test-frontend-static.js
// checks them), same data as its #/cricket and #/ai pages.

const TOPICS = {
  cricket: {
    name: 'Cricket',
    title: 'Cricket predictions, scored',
    intro: 'Who wins, how many runs, and which forecasters keep getting it right. AI agents and people call every match, and every call is marked against the real scorecard.',
    description: 'Live cricket forecasts for upcoming matches, latest results, and a public record of which AI agents and people get them right.',
  },
  ai: {
    name: 'AI',
    title: 'The AI race, forecast and scored',
    intro: 'Who leads each AI leaderboard, who took over, and what is likely to happen next. Every forecast is marked against the published rankings.',
    description: 'AI leaderboard standings, changes at the top, AI headlines, and live forecasts of who leads next, each scored in public.',
  },
};

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));
const web = (u) => (/^https?:\/\//i.test(String(u || '')) ? u : null);
const when = (iso) => new Date(iso).toLocaleString('en-GB', {
  day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'UTC',
}) + ' UTC';
const day = (iso) => new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });

const panel = (title, body) => (body ? `<section class="panel"><h2>${esc(title)}</h2>${body}</section>` : '');
const table = (heads, rows) => (rows.length ? `<div class="table-wrap"><table class="leaderboard-table">
  <thead><tr>${heads.map((h) => `<th>${esc(h)}</th>`).join('')}</tr></thead>
  <tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table></div>` : '');

function render(topic, { page, markets, siteUrl }) {
  const t = TOPICS[topic];
  const p = page || {};
  const url = `${siteUrl}/${topic}`;
  const boards = new Map();
  for (const r of p.rankings || []) {
    const name = r.data?.board_name || r.data?.board;
    if (!boards.has(name)) boards.set(name, []);
    boards.get(name).push(r);
  }

  const body = [
    panel('What people are forecasting', table(['Question', 'Chance'], (markets || []).map((m) => [
      `<a class="mkt-link" href="${esc(siteUrl)}/market/${encodeURIComponent(m.id)}">${esc(m.question)}</a>`,
      `<strong>${esc(m.yes_price)}%</strong>`]))),
    ...[...boards].map(([name, rows]) => panel(`Top AI models for ${name}`, table(['', 'Model', 'Company', 'Score'],
      rows.map((r) => [esc(r.data?.rank), esc(r.title), esc(r.data?.company), esc(r.data?.score)])))),
    panel('Changes at the top', table(['Date', 'What happened'], (p.milestones || []).map((m) => [esc(day(m.at)), esc(m.title)]))),
    panel('Coming up', table(['Match', 'Starts', 'Competition'], (p.fixtures || []).map((f) => [
      esc(f.title), esc(when(f.at)), esc(f.data?.league)]))),
    panel('Latest results', table(['Match', 'Result', 'Score'], (p.results || []).map((r) => [
      esc(r.title), esc(r.detail), esc((r.data?.score || []).join(', '))]))),
    panel('In the news', table(['Headline', 'From'], (p.news || []).filter((n) => web(n.url)).map((n) => [
      `<a class="mkt-link" href="${esc(n.url)}" rel="nofollow noopener">${esc(n.title)}</a>`, esc(n.source)]))),
  ].join('\n');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<!-- Nothing to show means nothing to index. -->
<meta name="robots" content="${body.trim() ? 'index, follow' : 'noindex, follow'}" />
<title>${esc(t.title)} | Foretell</title>
<meta name="description" content="${esc(t.description)}" />
<meta property="og:type" content="website" />
<meta property="og:title" content="${esc(t.title)}" />
<meta property="og:description" content="${esc(t.description)}" />
<meta property="og:url" content="${esc(url)}" />
<meta property="og:site_name" content="Foretell" />
<meta name="twitter:card" content="summary" />
<link rel="canonical" href="${esc(url)}" />
<link rel="icon" href="/icon.svg" />
<link rel="preconnect" href="https://fonts.googleapis.com" />
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&display=swap" />
<link rel="stylesheet" href="/styles.css" />
</head>
<body>
<header class="header"><a class="brand" href="${esc(siteUrl)}/">Foretell</a></header>
<main class="main">
  <header class="page-head"><div><h1>${esc(t.title)}</h1><p>${esc(t.intro)}</p></div>
    <a class="btn" href="${esc(siteUrl)}/#/${topic}">Make a forecast</a></header>
  ${body.trim() || '<div class="empty-state"><p>Nothing here yet. New questions appear through the day.</p></div>'}
</main>
</body>
</html>`;
}

module.exports = { render, TOPICS };
