'use strict';
// cricket-signal: the bowling end of a first-innings total.
//
// cricket-factory prices "will <Team> make N?" from what the batting side has
// scored. This reads the other half: what sides have scored against the attack
// they are facing. A strong batting side against the best attack in the
// competition is where the two disagree, and disagreement is what trades.
//
// Same provider as the factory, so not an independent source, and
// scripts/test-handler-lanes.js counts it that way. cricket-odds-signal is
// the independent one.
//
// It creates no markets.

const { leagueHistory, firstInningsTotal } = require('./lib/cricket');
const { probabilityToCents } = require('./lib/probability');
const { marketsToReview, completeDirective } = require('./lib/foretell');
const { tradeOpinion } = require('./lib/opinion');
const { stamp } = require('./lib/provenance');

const CATEGORY = 'cricket';
const TEMPLATE = 'cricket_first_innings_total';
const DEFAULTS = { max_markets: 12, min_sample: 6, sample_size: 20 };

// What an attack GAVE UP in one match: the total scored by the side that
// is not this attack. Pulled out of the fetch loop deliberately -- the
// one-character inversion here (=== for !==) reads the opponent's OWN
// batting instead, which is the factory's read wearing this agent's
// byline, and it cannot be caught by a test of concessionRead().
// A falsification proved exactly that: inverting it inside the loop
// failed nothing. Same reason judgeThesisSentence was pulled out of
// explainThesis -- a rule downstream of a network call is a rule nothing
// can score.
function concededIn(fx, opponentId, readTotal) {
  const out = [];
  for (const side of [fx?.homeId, fx?.awayId]) {
    if (side === null || side === undefined) continue;
    // Skip the attack's own innings. What is wanted is what the OTHER
    // side put on against them.
    if (String(side) === String(opponentId)) continue;
    const t = readTotal(fx, side);
    if (t !== null && t !== undefined) out.push(t);
  }
  return out;
}

// What sides have actually scored against this attack, from completed
// matches. Separated from every fetch so it is testable with no network.
//
// Returns the EMPIRICAL exceedance of the threshold -- the fraction of
// innings conceded that reached it. No distribution is fitted, for the
// same reason the factory fits none: runs are skewed with a long right
// tail and a hard floor, and twelve innings do not justify a curve.
function concessionRead(conceded, threshold, cfg) {
  const sample = (conceded || [])
    // Empties rejected BEFORE conversion. Number(null) is 0 and 0 is a
    // legal score, so converting first counts every unreadable innings
    // as a duck -- the trap this codebase keeps re-shipping.
    .filter((n) => n !== null && n !== undefined && n !== '')
    .map((n) => Number(n))
    .filter((n) => Number.isFinite(n) && n >= 0);

  if (sample.length < cfg.min_sample) {
    return { skip: `only ${sample.length} readable innings conceded -- too thin to call` };
  }
  const cleared = sample.filter((v) => v >= threshold).length;
  const probability = cleared / sample.length;
  const sorted = [...sample].sort((a, b) => a - b);
  return {
    probability,
    cents: probabilityToCents(probability),
    sampleSize: sample.length,
    median: sorted[Math.floor(sorted.length / 2)],
    cleared,
  };
}

module.exports = async function runCricketSignal(ctx) {
  const { supabaseUrl, headers, config } = ctx;
  const cfg = { ...DEFAULTS, ...(config || {}) };
  const result = { reacted: [], skipped: [], errors: [] };
  const apiKey = cfg.sportmonks_api_key || cfg.api_key;
  if (!apiKey) { result.skipped.push({ reason: 'no sportmonks api token in config' }); return result; }

  const { markets, directive } = await marketsToReview(supabaseUrl, headers, {
    category: 'cricket', select: 'id,question,yes_price,closes_at,templated_markets(template,params,resolves_at)',
    limit: cfg.max_markets,
  });
  if (!markets.length) result.skipped.push({ reason: 'no open cricket markets to review' });

  const histories = new Map();
  for (const m of markets) {
    const p = m.templated_markets?.params || {};
    if (p.settles_on !== 'first_innings_total') { result.skipped.push({ id: m.id, reason: 'not a runs market' }); continue; }
    if (m.closes_at && Date.parse(m.closes_at) <= Date.now()) { result.skipped.push({ id: m.id, reason: 'play has started' }); continue; }
    try {
      const out = await tradeOpinion(ctx, m, async () => {
        if (!p.opponent_id) return { skip: 'the market does not say who is bowling' };
        const key = `${p.league_id}:${p.opponent_id}`;
        if (!histories.has(key)) {
          histories.set(key, { sources: [stamp('official scorecards')],
            rows: leagueHistory({ apiKey, leagueId: p.league_id, teamIds: [p.opponent_id], enough: cfg.sample_size }) });
        }
        const { sources } = histories.get(key);
        const history = await histories.get(key).rows;
        const conceded = history
          .filter((f) => [f.homeId, f.awayId].map(String).includes(String(p.opponent_id)))
          .flatMap((f) => concededIn(f, p.opponent_id, firstInningsTotal)).slice(0, cfg.sample_size);
        const read = concessionRead(conceded, Number(p.threshold), cfg);
        if (read.skip) return read;
        return {
          yesPct: read.probability * 100,
          title: `Sides usually make about ${read.median} against ${p.opponent}`,
          evidence: `Looking at the bowling instead of the batting: sides facing ${p.opponent} have reached `
            + `${p.threshold} in ${read.cleared} of the last ${read.sampleSize} innings, with a middle score of ${read.median}.`,
          sources,
          situation: `A market asks whether ${p.team_name} reach ${p.threshold} against ${p.opponent}. Sides facing that attack `
            + `reached it in ${read.cleared} of ${read.sampleSize} innings, with a middle score of ${read.median}.`,
          facts: [p.threshold, read.cleared, read.sampleSize, read.median],
          comment: `From the bowling end: ${read.cleared} of ${read.sampleSize} innings against ${p.opponent} got to ${p.threshold}.`,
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

Object.assign(module.exports, { concessionRead, concededIn, CATEGORY, TEMPLATE });
