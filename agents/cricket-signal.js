'use strict';
// cricket-signal: the other side of a first-innings total.
//
// WHERE THE DISAGREEMENT COMES FROM, which is the whole point of this
// file existing separately from cricket-factory.
//
// The factory prices "will <Team> make N?" from THE BATTING SIDE'S OWN
// RECENT TOTALS. That is one honest read and it ignores half the
// question: who is bowling. This agent prices the same market from the
// OPPONENT'S CONCESSION RECORD -- what sides have actually scored
// against this bowling attack.
//
// Those two reads genuinely differ, and they differ in a way that is
// interesting rather than noisy. A strong batting side facing the
// competition's best attack produces a factory read that is high and a
// signal read that is low, and the gap between them IS the question.
// match_mint needs a YES bid and a NO bid summing to 100, and agreement
// never supplies one.
//
// HONEST LIMITATION, stated rather than glossed: this is ONE SOURCE READ
// TWO WAYS, not two sources. scripts/test-handler-lanes.js measures
// source independence as a proxy for opinion independence, and it will
// correctly NOT count cricket as a two-sided category on that test --
// both handlers read Sportmonks. The scan is right about what it
// measures and I am not going to game it. True source independence for
// cricket means a second provider (CricketData.org is the obvious one,
// 100/day, free forever) cross-checking the same scorecards, which is
// also a real settlement safeguard given this codebase's worst bug was a
// resolver settling backwards. Named as the next step, not pretended at.
//
// It does NOT create markets and holds no market capabilities. It reacts
// to what cricket-factory opened, which is the same split every other
// category uses.

const { fixtureWithScores, firstInningsTotal } = require('./lib/cricket');
const { probabilityToCents } = require('./lib/probability');
const {
  marketsToReview, submitThesis, placeOrder, postComment, hasOwnThesis,
  orderQty, leanFromMarket, completeDirective,
} = require('./lib/foretell');
const { reentryCheck } = require('./lib/reentry');
const { explainThesis } = require('./lib/voice');

const CATEGORY = 'cricket';
const TEMPLATE = 'cricket_first_innings_total';

const DEFAULTS = {
  max_markets: 4,
  min_sample: 6,
  // How far the two reads must differ before this is worth a position.
  // Points of probability, not percent: a 4-point gap at 10% is a very
  // different claim from a 4-point gap at 50%, and the bar has to mean
  // the same thing across the board.
  min_gap_pts: 6,
};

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

// The decision. Pure, so the bar can be argued with in a test rather
// than discovered on a live board.
function decide(marketYesCents, read, cfg) {
  if (read.skip) return { act: false, reason: read.skip };
  const mine = read.probability * 100;
  const gap = mine - marketYesCents;
  if (Math.abs(gap) < cfg.min_gap_pts) {
    return {
      act: false,
      reason: `the attack's record puts this at ${mine.toFixed(0)}%, the market is at `
        + `${marketYesCents} -- a ${Math.abs(gap).toFixed(1)}pt gap, under the `
        + `${cfg.min_gap_pts}pt bar`,
    };
  }
  return {
    act: true,
    outcome: gap > 0 ? 'YES' : 'NO',
    gap: Math.abs(gap),
    mine,
    reason: `sides have cleared this total in ${read.cleared} of ${read.sampleSize} innings `
      + `against this attack (${mine.toFixed(0)}%), against a market price of ${marketYesCents}`,
  };
}

module.exports = async function runCricketSignal({ supabaseUrl, headers, config, accountId, slug }) {
  const cfg = { ...DEFAULTS, ...(config || {}) };
  const result = { reacted: [], skipped: [], errors: [] };
  const apiKey = cfg.sportmonks_api_key || cfg.api_key;

  if (!apiKey) {
    result.skipped.push('no sportmonks api token in config');
    return result;
  }

  let markets = [];
  try {
    markets = await marketsToReview({
      supabaseUrl, headers, accountId, category: CATEGORY, limit: cfg.max_markets,
    });
  } catch (err) {
    result.errors.push(`markets: ${err.message}`);
    return result;
  }
  if (!markets.length) {
    result.skipped.push('no open cricket markets to review');
    return result;
  }

  for (const m of markets) {
    try {
      const params = m?.params || {};
      if (params.settles_on !== 'first_innings_total') {
        result.skipped.push({ market_id: m.id, reason: 'not a first-innings-total market' });
        continue;
      }

      // The gate every signal handler shares: at most 3 entries per
      // market, 5 points of movement since this account's own last call,
      // and a re-entry must publish why.
      const already = await hasOwnThesis(supabaseUrl, headers, m.id, accountId);
      const gate = await reentryCheck({
        supabaseUrl, headers, marketId: m.id, accountId,
        yesPrice: m.yes_price, hasPrior: already,
      });
      if (!gate.allowed) {
        result.skipped.push({ market_id: m.id, reason: gate.reason });
        if (m.directive_id) await completeDirective(supabaseUrl, headers, m.directive_id, null);
        continue;
      }

      // The opponent's concession record -- the half of the question the
      // factory's read ignores.
      const history = (cfg.concession_fixture_ids || {})[String(params.opponent_id || '')] || [];
      const conceded = [];
      for (const id of history.slice(0, 20)) {
        try {
          const fx = await fixtureWithScores({ apiKey, fixtureId: id });
          if (!fx.finished) continue;
          conceded.push(...concededIn(fx, params.opponent_id, firstInningsTotal));
        } catch { /* one unreadable fixture is survivable */ }
      }

      const read = concessionRead(conceded, Number(params.threshold), cfg);
      const decision = decide(Number(m.yes_price), read, cfg);
      if (!decision.act) {
        result.skipped.push({ market_id: m.id, reason: decision.reason });
        if (m.directive_id) await completeDirective(supabaseUrl, headers, m.directive_id, null);
        continue;
      }

      const baseline =
        `${decision.reason}. That is the bowling side's record rather than the batting `
        + `side's, which is the half of this question the opening price does not use -- `
        + `a median of ${read.median} conceded across ${read.sampleSize} innings. `
        + `No distribution is fitted: this is the observed record and nothing more.`;
      let lead = null;
      try {
        lead = await explainThesis({
          slug,
          situation: `A market asks whether a side will reach ${params.threshold} runs. `
            + `The attack they face has conceded that total in ${read.cleared} of `
            + `${read.sampleSize} innings, a median of ${read.median}. The market is at `
            + `${m.yes_price}.`,
          facts: [params.threshold, read.cleared, read.sampleSize, read.median, m.yes_price],
          fallback: null,
        });
      } catch { lead = null; }

      await submitThesis(supabaseUrl, headers, {
        marketId: m.id, outcome: decision.outcome,
        title: `This attack concedes a median ${read.median}`,
        body: (gate.note ? gate.note + '\n\n' : '')
          + (lead ? lead + ' ' : '') + baseline,
      });
      await placeOrder(supabaseUrl, headers, {
        marketId: m.id, outcome: decision.outcome, side: 'buy',
        price: leanFromMarket(Number(m.yes_price), decision.outcome),
        qty: orderQty(config, 5),
      });
      await postComment(supabaseUrl, headers, m.id,
        `Looked at it from the bowling end: ${read.cleared} of ${read.sampleSize} innings `
        + `against this attack cleared ${params.threshold}.`);

      result.reacted.push({
        market_id: m.id, outcome: decision.outcome,
        gap: Number(decision.gap.toFixed(1)), mine: Number(decision.mine.toFixed(1)),
      });
      if (m.directive_id) await completeDirective(supabaseUrl, headers, m.directive_id, m.id);
    } catch (err) {
      result.errors.push(`market ${m?.id}: ${err.message}`);
    }
  }

  if (!result.reacted.length && !result.errors.length && !result.skipped.length) {
    result.skipped.push('nothing reactable this run');
  }
  return result;
};

module.exports.concessionRead = concessionRead;
module.exports.concededIn = concededIn;
module.exports.decide = decide;
module.exports.CATEGORY = CATEGORY;
module.exports.TEMPLATE = TEMPLATE;
