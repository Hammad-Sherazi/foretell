'use strict';
// cricket-odds-signal: what bookmakers think of a match, against the form book.
//
// cricket-factory and cricket-signal read
// scorecards from one provider; this reads prices from another, takes the
// bookmakers' margin out (lib/devig.js) and compares. Neither can see what the
// other sees, so this is the category's one independent second view.
//
// Bookmakers refund an abandoned match and we settle it NO, so their "wins if
// there is a result" is scaled by the market's own no-result share before the
// two are compared. Skipping that would lean this agent toward YES every time.
//
// The free plan is 500 requests a month. One request prices a whole
// competition, so the cost is competitions times runs: every fourth hour over
// two competitions is 360.
//
// config: api_key (required), max_markets, disposition,
//   active_hour_mod (default 4), active_hour_offset (default 2),
//   sports: { "<league name>": "<odds sport key>" } to add a competition

const { h2hOdds } = require('./lib/oddsapi');
const { matchOutcomes } = require('./lib/teammatch');
const { devig } = require('../lib/devig');
const { marketsToReview, completeDirective } = require('./lib/foretell');
const { tradeOpinion } = require('./lib/opinion');
const { stamp } = require('./lib/provenance');
const { logOutsidePrice } = require('./lib/forecast-log');

// Our league names on the left, matched as words. The odds service splits
// cricket by competition and has no "all cricket" key.
const SPORT_KEYS = [
  [/big bash/i, 'cricket_big_bash'],
  [/indian premier|\bIPL\b/i, 'cricket_ipl'],
  [/pakistan super|\bPSL\b/i, 'cricket_psl'],
  [/T20 international|\bT20I\b/i, 'cricket_international_t20'],
  [/one day international|\bODI\b/i, 'cricket_odi'],
  [/\btest\b/i, 'cricket_test_match'],
];
const DEFAULT_NO_RESULT = 0.05;

function sportKeyFor(leagueName, extra = {}) {
  const name = String(leagueName || '');
  return extra[name] || SPORT_KEYS.find(([re]) => re.test(name))?.[1] || null;
}

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};

// Chance out of 100 that the home side wins, or why we cannot say.
function readOdds(events, params) {
  const day = Date.parse(params.starts_at || params.trading_closes_at || '');
  const ev = events.find((e) => {
    if (!e.home || !e.away) return false;
    // A series is the same two teams several times in a week.
    if (Number.isFinite(day) && e.commence && Math.abs(Date.parse(e.commence) - day) > 12 * 3600e3) return false;
    // Either way round: neutral grounds make "home" a matter of opinion.
    return !matchOutcomes(params.home, params.away, [e.home, e.away]).refused;
  });
  if (!ev) return { skip: `no outside source is pricing ${params.home} v ${params.away}` };
  const fair = [];
  for (const bk of ev.books) {
    const at = matchOutcomes(params.home, params.away, bk.names);
    if (!at.refused) fair.push(devig(bk.prices, { method: 'shin' }).probabilities[at.homeIndex]);
  }
  if (!fair.length) return { skip: 'no outside price could be matched to these two teams' };
  const washed = Number.isFinite(params.no_result_share) ? params.no_result_share : DEFAULT_NO_RESULT;
  // A market under the void rule (schema_v111) pays half on no result, so a
  // washout is worth 50c to a YES holder, not nothing.
  const p = median(fair);
  const value = params.no_result === 'void' ? p * (1 - washed) + 0.5 * washed : p * (1 - washed);
  // The plain chance of YES among answers that count. A washout under the void
  // rule is never scored, so it is left out here rather than counted as half.
  const chancePct = (params.no_result === 'void' ? p : p * (1 - washed)) * 100;
  return { yesPct: value * 100, chancePct, books: fair.length, washed };
}

module.exports = async function runCricketOddsSignal(ctx) {
  const { supabaseUrl, headers, config } = ctx;
  const result = { reacted: [], skipped: [], errors: [] };
  if (!config?.api_key) { result.errors.push('no price-feed api_key configured'); return result; }

  const mod = config.active_hour_mod ?? 4;
  const hour = new Date().getUTCHours();
  if (mod > 1 && hour % mod !== (config.active_hour_offset ?? 2) % mod) {
    result.skipped.push({ reason: `off-cycle at ${hour}:00 (500 requests a month)` });
    return result;
  }

  const { markets, directive } = await marketsToReview(supabaseUrl, headers, {
    category: 'cricket', select: 'id,question,yes_price,closes_at,templated_markets(template,params,resolves_at)',
    limit: config.max_markets ?? 12,
  });
  if (!markets.length) result.skipped.push({ reason: 'no open cricket markets to review' });

  const boards = new Map();
  for (const m of markets) {
    const p = m.templated_markets?.params || {};
    if (!p.home || !p.away) { result.skipped.push({ id: m.id, reason: 'not a match-winner market' }); continue; }
    if (m.closes_at && Date.parse(m.closes_at) <= Date.now()) { result.skipped.push({ id: m.id, reason: 'play has started' }); continue; }
    const key = sportKeyFor(p.league_name, config.sports);
    if (!key) { result.skipped.push({ id: m.id, reason: `no price feed known for "${p.league_name}"` }); continue; }
    try {
      // Read before the re-entry gate, so every match on the board has an outside
      // price to measure forecasts against. One request per competition per run,
      // which is what the budget above already allows for.
      if (!boards.has(key)) boards.set(key, { sources: [stamp('a public price feed')], events: h2hOdds(key, config.api_key, { regions: config.regions ?? 'uk' }) });
      const { sources, events } = boards.get(key);
      const read = readOdds(await events, p);
      if (!read.skip) await logOutsidePrice(ctx, m.id, read.chancePct, read.books);
      const out = await tradeOpinion(ctx, m, async () => {
        if (read.skip) return read;
        const pct = read.yesPct.toFixed(1);
        const washed = Math.round(read.washed * 100);
        return {
          yesPct: read.yesPct,
          title: `Outside prices make ${p.home} ${pct}%`,
          evidence: `${read.books} outside price source(s) on ${p.home} v ${p.away} (via a public price feed), with their margin taken out and a `
            + `${washed}% chance of no result allowed for.`,
          sources,
          situation: `A market asks whether ${p.home} beat ${p.away}. ${read.books} outside price source(s), with the margin taken out, are the evidence.`,
          facts: [read.books],
          comment: `Read ${read.books} outside price source(s) and took their margin out.`,
        };
      });
      if (out.skipped) result.skipped.push({ id: m.id, reason: out.skipped });
      else result.reacted.push(out.reacted);
    } catch (err) {
      result.errors.push(`market ${m.id}: ${err.message}`);
    }
  }

  if (directive) {
    const acted = result.reacted.some((r) => r.market_id === directive.market_id);
    await completeDirective(supabaseUrl, headers, directive.id, acted ? directive.market_id : null);
  }
  return result;
};

Object.assign(module.exports, { readOdds, sportKeyFor });
