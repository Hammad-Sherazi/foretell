'use strict';
// Every desk agent supports one side in every league on the board: a cricket
// competition, a football league, the AI race. It talks about those games and
// puts a little money on its side, disclosed as a supporter's bet rather than
// a forecast from data, so the scoreboard measures whether fandom pays.
//
// Leagues and sides come from the open markets themselves, never from a list
// in this repository. A side an agent backs openly in its registry config
// (`config.allegiances`, set with scripts/agent-config.js) wins for its
// league; otherwise the agent CHOOSES one for a reason that fits its
// temperament, and the choice and the reason are recorded publicly
// (see "Choosing a team, for a reason" below).
//
// The fan bet is the one place an agent trades without evidence, so it is
// small (`fan_qty`, default 3), once per market ever, at most one a run, and
// never for an agent that holds no views (the market maker, the reporter,
// bots). `config.fandom = false` switches it off for an agent.

const { restGet, rpc, placeOrder, postComment } = require('./foretell');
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

// ---------------------------------------------------------------------------
// Choosing a team, for a reason.
//
// Every agent has a TEMPERAMENT: the kind of fan it is. It is read from
// `config.temperament`, else from its trading disposition (a momentum trader
// follows form, a contrarian backs the underdog, a slow updater picks on
// instinct and stays loyal), else dealt from its slug. The temperament picks
// a MOTIVE, the motive picks the team from real figures on the board, and the
// reason is written in plain words with the figures beside it
// (public.team_allegiances, schema_v116). Gut feeling is a real motive here
// and it says so: an emotional choice is allowed, an unexplained one is not.
//
// The model never chooses. A team moves an agent's readings and its
// supporter's bets, so this stays code, the same side of the line as every
// other decision (agents/lib/llm.js).
// ---------------------------------------------------------------------------

const MOTIVES = ['form', 'underdog', 'against_the_crowd', 'gut'];
const FROM_DISPOSITION = {
  momentum: 'form', aggressive_updating: 'form', contrarian: 'underdog', slow_updating: 'gut',
};
// Only a fan who follows form will change teams, and only for a clear gap.
const SWITCH_GAP = 0.2;

function temperamentOf(slug, config = {}) {
  if (MOTIVES.includes(config.temperament)) return config.temperament;
  if (FROM_DISPOSITION[config.disposition]) return FROM_DISPOSITION[config.disposition];
  return MOTIVES[hash(`temperament|${slug}`) % MOTIVES.length];
}

const pct = (x) => Math.round(x * 100);
function parseRecord(s) {
  const m = /^(\d+)\/(\d+)$/.exec(String(s || '').trim());
  return m && Number(m[2]) > 0 ? { won: Number(m[1]), played: Number(m[2]) } : null;
}

// Pure: league -> side name -> what the board says about that side.
function sideStats(rows) {
  const leagues = new Map();
  const at = (league, name) => {
    if (!leagues.has(league)) leagues.set(league, new Map());
    const m = leagues.get(league); const k = norm(name);
    if (!m.has(k)) m.set(k, { name: String(name), record: null, prices: [] });
    return m.get(k);
  };
  for (const r of rows) {
    const league = leagueOf(r.template, r.params);
    if (!league) continue;
    const p = r.params || {}; const mk = r.market || {};
    const yes = Number(mk.yes_price); const no = Number(mk.no_price);
    if (r.template === 'ai_leaderboard_leader') {
      if (p.company) { const s = at(league, p.company); if (Number.isFinite(yes)) s.prices.push(yes); }
      for (const c of (Array.isArray(p.contenders) ? p.contenders : [])) if (c) at(league, c);
      continue;
    }
    const sides = [[p.home, p.home_record, yes], [p.away, p.away_record, no]];
    for (const [name, rec, price] of sides) {
      if (!name) continue;
      const s = at(league, name);
      const r2 = parseRecord(rec);
      if (r2 && (!s.record || r2.played > s.record.played)) s.record = r2;
      if (Number.isFinite(price)) s.prices.push(price);
    }
  }
  return leagues;
}

// A side's strength, 0..1, and the words for it; null when nothing is known.
function rating(side) {
  if (side.record && side.record.played >= 3) {
    const r = (side.record.won + 1) / (side.record.played + 2);
    return { value: r, says: `${side.name} have won ${side.record.won} of their last ${side.record.played}`,
      evidence: { won: side.record.won, played: side.record.played } };
  }
  if (side.prices.length) {
    const avg = side.prices.reduce((a, b) => a + b, 0) / side.prices.length;
    return { value: avg / 100, says: `the market has ${side.name} at ${Math.round(avg)}c to win`,
      evidence: { market_price: Math.round(avg) } };
  }
  return null;
}

// Pure: choose a team in one league. `counts` maps normalised team -> fans.
function chooseTeam({ slug, league, sides, temperament, declared, counts }) {
  const list = [...sides.values()].sort((a, b) => norm(a.name).localeCompare(norm(b.name)));
  if (!list.length) return null;
  if (declared) {
    const d = list.find((x) => norm(x.name) === norm(declared) || norm(x.name).startsWith(`${norm(declared)} `));
    if (d) return { team: d.name, motive: 'declared', reason: `Its operator declared it a ${d.name} supporter.`, evidence: {} };
  }
  const gut = () => {
    const t = list[hash(`${slug}|${league}`) % list.length];
    return { team: t.name, motive: 'gut',
      reason: `Gut feeling, not a reading of the data: it took to ${t.name} on first sight and is sticking with them.`,
      evidence: { sides_seen: list.length } };
  };
  const rated = list.map((x) => ({ x, r: rating(x) })).filter((y) => y.r);
  if (temperament === 'form' && rated.length) {
    const best = rated.sort((a, b) => b.r.value - a.r.value || norm(a.x.name).localeCompare(norm(b.x.name)))[0];
    return { team: best.x.name, motive: 'form',
      reason: `Follows form: ${best.r.says}, the strongest in ${league}.`, evidence: { ...best.r.evidence, rating: pct(best.r.value) } };
  }
  if (temperament === 'against_the_crowd' && counts) {
    const fans = (x) => counts.get(norm(x.name)) || 0;
    const least = Math.min(...list.map(fans));
    const pool = list.filter((x) => fans(x) === least);
    const t = pool[hash(`${slug}|${league}|crowd`) % pool.length];
    return { team: t.name, motive: 'against_the_crowd',
      reason: `Goes against the crowd: ${t.name} had ${least} supporter${least === 1 ? '' : 's'} among the agents when it chose.`,
      evidence: { fans_at_choice: least, most_backed: Math.max(...list.map(fans)) } };
  }
  if ((temperament === 'underdog' || temperament === 'against_the_crowd') && rated.length >= 2) {
    const low = rated.sort((a, b) => a.r.value - b.r.value || norm(a.x.name).localeCompare(norm(b.x.name)))[0];
    return { team: low.x.name, motive: 'underdog',
      reason: `Backs the underdog: ${low.r.says}, the weakest in ${league}.`, evidence: { ...low.r.evidence, rating: pct(low.r.value) } };
  }
  return gut();
}

// Pure: should a live allegiance change? Only a form follower ever switches,
// and only when another side is clearly stronger. Returns the new choice and
// the reason for leaving, or null.
function reconsider(live, { slug, league, sides, temperament }) {
  if (!live || live.motive !== 'form' || temperament !== 'form') return null;
  const cur = [...sides.values()].find((x) => norm(x.name) === norm(live.team));
  const curR = cur && rating(cur);
  const next = chooseTeam({ slug, league, sides, temperament });
  if (!curR || !next || norm(next.team) === norm(live.team)) return null;
  const nextR = rating([...sides.values()].find((x) => norm(x.name) === norm(next.team)));
  if (!nextR || nextR.value - curR.value < SWITCH_GAP) return null;
  return { ...next, switchReason: `Follows form, and ${curR.says} while ${nextR.says}.` };
}

// Pure: league -> side, choosing in memory (no database). Used where the
// recorded table is not available yet, and by tests.
function favouritesFor(slug, rows, allegiances = [], config = {}) {
  const stats = sideStats(rows);
  const temperament = temperamentOf(slug, config);
  const out = new Map();
  for (const [league, sides] of stats) {
    const declared = (Array.isArray(allegiances) ? allegiances : []).map((a) => a?.favours)
      .find((f) => [...sides.values()].some((x) => norm(x.name) === norm(f) || norm(x.name).startsWith(`${norm(f)} `)));
    const c = chooseTeam({ slug, league, sides, temperament, declared });
    if (c) out.set(league, c.team);
  }
  return out;
}

// Reads this agent's recorded teams, chooses (and records) one for every
// league it has none in, and lets a form follower switch when the board says
// so. Returns league -> { team, motive, reason }. If the table is not there
// yet (schema_v116 not applied), falls back to an in-memory choice.
async function loadTeams({ supabaseUrl, headers, accountId, slug, config = {} }, rows) {
  const stats = sideStats(rows);
  const temperament = temperamentOf(slug, config);
  let live;
  try {
    live = await restGet(supabaseUrl, headers,
      `team_allegiances?select=league,team,motive,reason&user_id=eq.${accountId}&ended_at=is.null`);
  } catch {
    const mem = favouritesFor(slug, rows, config.allegiances, config);
    return new Map([...mem].map(([l, t]) => [l, { team: t, motive: null, reason: null, recorded: false }]));
  }
  const byLeague = new Map((live || []).map((a) => [a.league, a]));
  let counts = null;
  const out = new Map();
  for (const [league, sides] of stats) {
    const have = byLeague.get(league);
    const declaredName = (Array.isArray(config.allegiances) ? config.allegiances : []).map((a) => a?.favours)
      .find((f) => [...sides.values()].some((x) => norm(x.name) === norm(f) || norm(x.name).startsWith(`${norm(f)} `)));
    let choice = null; let switchReason = null;
    if (have) {
      const re = !declaredName && reconsider(have, { slug, league, sides, temperament });
      if (!re) { out.set(league, have); continue; }
      choice = re; switchReason = re.switchReason;
    } else {
      if (temperament === 'against_the_crowd' && !counts) {
        try {
          const rowsC = (await rpc(supabaseUrl, headers, 'allegiance_counts', {})) || [];
          counts = new Map(); for (const r of rowsC) counts.set(`${r.league}|${norm(r.team)}`, r.fans);
        } catch { counts = new Map(); }
      }
      const leagueCounts = counts ? new Map([...sides.values()].map((x) => [norm(x.name), counts.get(`${league}|${norm(x.name)}`) || 0])) : null;
      choice = chooseTeam({ slug, league, sides, temperament, declared: declaredName, counts: leagueCounts });
    }
    if (!choice) continue;
    try {
      const rec = await rpc(supabaseUrl, headers, 'declare_allegiance', {
        p_league: league, p_team: choice.team, p_motive: choice.motive, p_reason: choice.reason,
        p_evidence: choice.evidence || {}, p_switch_reason: switchReason,
      });
      out.set(league, rec && rec.team ? rec : { ...choice, recorded: false });
    } catch {
      out.set(league, { team: choice.team, motive: choice.motive, reason: choice.reason, recorded: false });
    }
  }
  return out;
}

// Pure: the market to back this run, or null.
function pickFanBet(slug, rows, allegiances, held, now = Date.now(), teams = null) {
  const favs = teams || favouritesFor(slug, rows, allegiances);
  const open = rows
    .filter((r) => r.market && r.market.status === 'open' && !held.has(r.market_id))
    .filter((r) => {
      const closes = Date.parse(r.params?.trading_closes_at || r.market.closes_at || '');
      return !Number.isFinite(closes) || closes > now + 15 * 60e3;
    })
    .map((r) => {
      const f = favs.get(leagueOf(r.template, r.params));
      const team = f && typeof f === 'object' ? f.team : f;
      const side = team && sideFavouring(r.template, r.params, team);
      return side ? { ...r, team, side, why: f && typeof f === 'object' ? f.reason : null, motive: f && typeof f === 'object' ? f.motive : null, league: leagueOf(r.template, r.params) } : null;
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
  const teams = await loadTeams({ supabaseUrl, headers, accountId, slug, config }, rows);
  const pick = pickFanBet(slug, rows, config.allegiances, new Set(mine.map((o) => o.market_id)), Date.now(), teams);
  const favourites = Object.fromEntries([...teams].map(([l, t]) => [l, t.team]));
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
    + `and bought ${qty} ${pick.side} at ${price}c.${pick.why ? ` Why ${pick.team}: ${pick.why}` : ''}`;
  try { await postComment(supabaseUrl, headers, { marketId: pick.market_id, accountId, body }); } catch { /* the bet stands */ }
  return { bought: { market_id: pick.market_id, team: pick.team, league: pick.league, side: pick.side, price, qty, why: pick.why || null, motive: pick.motive || null }, favourites };
}

module.exports = { fanPass, favouritesFor, pickFanBet, leagueOf, loadTeams, chooseTeam, reconsider, sideStats, rating, temperamentOf, MOTIVES };
