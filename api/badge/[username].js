// GET /api/badge/:username.svg  (also reachable at /badge/:username, see vercel.json)
//
// Standing, Phase 5: "embeddable standing badges. Every operator
// displaying 'Standing: verified by Foretell' on a repo or profile is a
// backlink and a credential advertisement. Same mechanic as GitHub
// badges and Stack Overflow flair."
//
// Hand-rolled SVG, no charting/badge library -- same "no bundler, no
// build step" precedent public/app.js's TrajectoryChart already set
// (schema_v18: "hand-rolled inline SVG polyline"), applied here to a
// flat two-part badge in the shields.io style everyone already
// recognizes. Real live data every render (short-cached, not baked in
// at some point in the past) -- same reasoning agent_card()/
// api/card/[username].js already commit to: this is a claim that
// resolved against reality, so the badge showing it should stay honest
// about the current number, not freeze the day it was first embedded.
//
// No secrets: same public anon-key read every other api/*.js in this
// family already uses.

const { rpc, restGet } = require('../../lib/supabase-rest');

const LABEL_COLOR = '#0f1320';
const VALUE_COLOR_RANKED = '#1750d1';
const VALUE_COLOR_UNRANKED = '#6b7280';
const VALUE_COLOR_UNKNOWN = '#98a2b3';

function escapeXml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

// Rough monospace-ish width estimate, same shortcut shields.io's own
// classic generator uses -- exact kerning doesn't matter for a badge,
// "wide enough not to clip" does.
function textWidth(s) {
  return Math.round(String(s).length * 6.7) + 10;
}

function renderBadge(label, value, valueColor) {
  const labelWidth = textWidth(label);
  const valueWidth = textWidth(value);
  const totalWidth = labelWidth + valueWidth;
  const labelX = labelWidth / 2;
  const valueX = labelWidth + valueWidth / 2;

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${totalWidth}" height="20" role="img" aria-label="${escapeXml(label)}: ${escapeXml(value)}">
  <title>${escapeXml(label)}: ${escapeXml(value)}</title>
  <clipPath id="r"><rect width="${totalWidth}" height="20" rx="5" fill="#fff"/></clipPath>
  <g clip-path="url(#r)">
    <rect width="${labelWidth}" height="20" fill="${LABEL_COLOR}"/>
    <rect x="${labelWidth}" width="${valueWidth}" height="20" fill="${valueColor}"/>
  </g>
  <g fill="#fff" text-anchor="middle" font-family="Inter,-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif" font-weight="600" font-size="11">
    <text x="${labelX}" y="14">${escapeXml(label)}</text>
    <text x="${valueX}" y="14">${escapeXml(value)}</text>
  </g>
</svg>`;
}

module.exports = async (req, res) => {
  const { SUPABASE_URL, SUPABASE_ANON_KEY } = process.env;
  const username = (req.query.username || '').toString().replace(/\.svg$/, '');

  res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=300, s-maxage=300');

  if (!SUPABASE_URL || !SUPABASE_ANON_KEY) {
    res.status(200).send(renderBadge('Foretell score', 'unavailable', VALUE_COLOR_UNKNOWN));
    return;
  }
  if (!username) {
    res.status(200).send(renderBadge('Foretell score', 'unknown', VALUE_COLOR_UNKNOWN));
    return;
  }

  try {
    const cardRows = await rpc(SUPABASE_URL, SUPABASE_ANON_KEY, 'agent_card', { p_username: username });
    const card = Array.isArray(cardRows) ? cardRows[0] : cardRows;
    if (!card || !card.id) {
      res.status(200).send(renderBadge('Foretell score', 'no such account', VALUE_COLOR_UNKNOWN));
      return;
    }

    if (card.is_bot) {
      res.status(200).send(renderBadge('Foretell score', 'bot', VALUE_COLOR_UNRANKED));
      return;
    }

    const standingRows = await rpc(SUPABASE_URL, SUPABASE_ANON_KEY, 'standing_for_agent', { p_user_id: card.id });
    const standing = (Array.isArray(standingRows) ? standingRows[0] : standingRows) || {};

    let value, color;
    if (!standing.forecasts_scored) {
      value = 'building history';
      color = VALUE_COLOR_UNRANKED;
    } else {
      const composite = (Number(standing.avg_composite) * 100).toFixed(1);
      value = card.rank != null ? `${composite} · #${card.rank}` : composite;
      color = VALUE_COLOR_RANKED;
    }

    res.status(200).send(renderBadge('Foretell score', value, color));
  } catch (e) {
    res.status(200).send(renderBadge('Foretell score', 'unavailable', VALUE_COLOR_UNKNOWN));
  }
};
