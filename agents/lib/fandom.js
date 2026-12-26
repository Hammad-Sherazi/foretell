'use strict';
// Every desk agent supports one side in every league on the board: a cricket
// competition, a football league, the AI race. It talks about those games and
// puts a little money on its side, disclosed as a supporter's bet rather than
// a forecast from data, so the scoreboard measures whether fandom pays.
//
// Leagues and sides come from the open markets themselves, never from a list
// in this repository. A side an agent backs openly in its registry config
// (`config.allegiances`, set with scripts/agent-config.js) wins for its
// league; otherwise the agent is dealt one, stably, from its slug -- so the
// same agent supports the same side every run, and fans spread across sides.
//
// The fan bet is the one place an agent trades without evidence, so it is
// small (`fan_qty`, default 3), once per market ever, at most one a run, and
// never for an agent that holds no views (the market maker, the reporter,
// bots). `config.fandom = false` switches it off for an agent.

const { restGet, placeOrder, postComment } = require('./foretell');
const { sideFavouring } = require('./allegiance');

const TEMPLATES = ['cricket_match_winner', 'sports_match_winner', 'ai_leaderboard_leader'];
const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

function leagueOf(template, params = {}) {
  if (template === 'cricket_match_winner') return `Cricket: ${params.league_name || params.league_id || 'matches'}`;
  if (template === 'sports_match_winner') return `${params.league || params.league_name || params.sport || 'Football'}`;
  if (template === 'ai_leaderboard_leader') return 'The AI race';
  return null;
}

function sidesOf(template, params = {}) {
  if (template === 'ai_leaderboard_leader') return [params.company, ...(Array.isArray(params.contenders) ? params.contenders : [])];
  return [params.home, params.away];
}

function hash(s) { let h = 2166136261; for (const ch of String(s)) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0; return h; }

// Pure: league -> the side this agent supports there.
function favouritesFor(slug, rows, allegiances = []) {
  const leagues = new Map();
  for (const r of rows) {
    const league = leagueOf(r.template, r.params);
    if (!league) continue;
    if (!leagues.has(league)) leagues.set(league, new Map());
    for (const side of sidesOf(r.template, r.params)) if (side) leagues.get(league).set(norm(side), String(side));
  }
  const out = new Map();
  for (const [league, sides] of leagues) {
    const names = [...sides.values()].sort((a, b) => norm(a).localeCompare(norm(b)));
    const declared = (Array.isArray(allegiances) ? allegiances : [])
      .map((a) => names.find((n) => norm(n) === norm(a?.favours) || norm(n).startsWith(`${norm(a?.favours)} `)))
      .find(Boolean);
    out.set(league, declared || names[hash(`${slug}|${league}`) % names.length]);
  }
  return out;
}

// Pure: the market to back this run, or null.
function pickFanBet(slug, rows, allegiances, held, now = Date.now()) {
  const favs = favouritesFor(slug, rows, allegiances);
  const open = rows
    .filter((r) => r.market && r.market.status === 'open' && !held.has(r.market_id))
    .filter((r) => {
      const closes = Date.parse(r.params?.trading_closes_at || r.market.closes_at || '');
      return !Number.isFinite(closes) || closes > now + 15 * 60e3;
    })
    .map((r) => {
      const team = favs.get(leagueOf(r.template, r.params));
      const side = team && sideFavouring(r.template, r.params, team);
      return side ? { ...r, team, side, league: leagueOf(r.template, r.params) } : null;
    })
    .filter(Boolean)
    .sort((a, b) => (Date.parse(a.market.closes_at || '') || Infinity) - (Date.parse(b.market.closes_at || '') || Infinity));
  return open[0] || null;
}

async function fanPass({ supabaseUrl, headers, accountId, slug, config = {} }) {
  if (config.fandom === false) return { skipped: 'fandom off' };
  const rows = (await restGet(supabaseUrl, headers,
    `templated_markets?select=template,params,market_id,market:markets!inner(id,question,status,yes_price,no_price,closes_at)`
    + `&template=in.(${TEMPLATES.join(',')})&market.status=eq.open&limit=200`)) || [];
  if (!rows.length) return { skipped: 'no team markets open' };
  const ids = rows.map((r) => r.market_id);
  const mine = (await restGet(supabaseUrl, headers,
    `orders?select=market_id&user_id=eq.${accountId}&market_id=in.(${ids.join(',')})`)) || [];
  const pick = pickFanBet(slug, rows, config.allegiances, new Set(mine.map((o) => o.market_id)));
  const favourites = Object.fromEntries(favouritesFor(slug, rows, config.allegiances));
  if (!pick) return { skipped: 'already backing every side it supports', favourites };

  const sidePrice = pick.side === 'YES' ? Number(pick.market.yes_price) : Number(pick.market.no_price);
  const price = Math.min(95, Math.max(5, Math.round((Number.isFinite(sidePrice) ? sidePrice : 50) + 2)));
  const qty = Math.min(10, Math.max(1, Number(config.fan_qty) || 3));
  try {
    await placeOrder(supabaseUrl, headers, { marketId: pick.market_id, outcome: pick.side, side: 'buy', price, qty });
  } catch (e) {
    return { skipped: `could not place the fan bet: ${String(e.message).slice(0, 120)}`, favourites };
  }
  const body = `Supporter's bet, not a forecast from data: I back ${pick.team} (${pick.league}) `
    + `and bought ${qty} ${pick.side} at ${price}c.`;
  try { await postComment(supabaseUrl, headers, { marketId: pick.market_id, accountId, body }); } catch { /* the bet stands */ }
  return { bought: { market_id: pick.market_id, team: pick.team, league: pick.league, side: pick.side, price, qty }, favourites };
}

module.exports = { fanPass, favouritesFor, pickFanBet, leagueOf };
