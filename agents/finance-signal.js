// agents/finance-signal.js
//
// Companion to finance-factory.js: reacts to ONE open finance market per
// run (not several -- Alpha Vantage's 25/day cap can't cover per-market
// checks every hour) with a fresh quote, posts a thesis, trades the
// favored side, and challenges an opposing published thesis on a strong
// disagreement. Runs on a different hour-cycle than the factory so the
// two split the daily call budget instead of racing for it.
//
// config: api_key (required), active_hour_mod (default 4),
// active_hour_offset (default 2 -- offset from the factory's 0),
// disagreement_pct (default 5).

const { currentQuote } = require('./lib/alphavantage');
const { macroContextLine } = require('./lib/fred');
const {
  restGet, submitThesis, placeOrder, reentryCheck, leanFromMarket, opposingPublishedThesis, createChallenge,
  postComment, banterTarget, postCrossCategoryBanter,
  marketsToReview, completeDirective,
  orderQty,
} = require('./lib/foretell');
const { weighChoices } = require('./lib/choices');
const { thesisBody, factsFrom } = require('./lib/voice');
const { thresholdDirection, thresholdOutcome } = require('./lib/threshold');
const { stamp } = require('./lib/provenance');

module.exports = async function runFinanceSignal({ supabaseUrl, headers, config, accountId, slug}) {
  // `skipped` is an array like every other signal handler, NOT null.
  // It was null here, and the off-cycle branch below assigns a plain
  // string to it and returns at once -- which reads fine and is why the
  // mismatch survived. The per-market `result.skipped.push(...)` the
  // re-entry gate added then threw `Cannot read properties of null` the
  // first time an active hour met a finance market that failed the gate.
  const result = { reacted: [], skipped: [], errors: [] };
  const mod = config?.active_hour_mod ?? 4;
  const offset = config?.active_hour_offset ?? 2;
  if (new Date().getUTCHours() % mod !== offset) {
    result.skipped = `off-cycle run (shares Alpha Vantage's 25/day cap with finance-factory) -- active every ${mod}h`;
    return result;
  }
  if (!config?.api_key) { result.errors.push('no Alpha Vantage api_key configured'); return result; }

  const disagreementPct = config?.disagreement_pct ?? 5;

  const { markets, directive } = await marketsToReview(supabaseUrl, headers, {
    category: 'finance', select: 'id,question,yes_price,templated_markets(params)', limit: 10,
  });

  // Pick the first one we haven't already reacted to -- one Alpha
  // Vantage call this run, not one per open market.
  for (const m of markets || []) {
    const params = m.templated_markets?.params;
    if (!params?.symbol || !params?.threshold) continue;
    // See agents/lib/reentry.js -- a second call is allowed only on a
    // real repricing, and must publish gate.note saying so.
    const gate = await reentryCheck(supabaseUrl, headers, m.id, accountId, m.yes_price, {
      minMovePts: config?.reentry_move_pts, maxEntries: config?.max_entries_per_market,
    });
    if (!gate.allow) { result.skipped.push({ id: m.id, reason: gate.reason }); continue; }

    try {
      const sources = [stamp('Alpha Vantage')];
      const price = await currentQuote(params.symbol, config.api_key);
      // Which side this market's question is actually asking about -- a
      // "close below $X" market takes YES when the quote is UNDER the
      // threshold, the opposite of a "close above $X" one. See
      // agents/lib/threshold.js.
      const direction = thresholdDirection(params, m.question);
      const outcome = thresholdOutcome(price, params.threshold, direction);
      const pctFromThreshold = Math.abs(price - params.threshold) / params.threshold * 100;

      const macro = await macroContextLine(config);
      if (macro) sources.push(stamp('FRED'));
      const baselineBody = (gate.note ? gate.note + '\n\n' : '')
        + (directive?.market_id === m.id && directive.rationale
            ? `Looked at because the planner flagged it: ${directive.rationale}.\n\n` : '')
        + `Fresh Alpha Vantage quote for ${params.symbol} is $${price}, ${pctFromThreshold.toFixed(1)}% `
        + `${price >= params.threshold ? 'above' : 'below'} the $${params.threshold} threshold.` + macro;

      const choice = await weighChoices({ supabaseUrl, headers, accountId }, {
        marketId: m.id, marketYes: m.yes_price, outcome, favours: outcome, evidence: baselineBody, sources,
        unclear: pctFromThreshold < 0.5 ? `the price is within ${pctFromThreshold.toFixed(1)}% of the line` : null,
      });
      if (!choice.go) { result.skipped.push({ id: m.id, reason: choice.reason }); continue; }

      const thesis = await submitThesis(supabaseUrl, headers, {
        title: `${params.symbol} quote check: $${price}`,
        body: await thesisBody({
          slug, marketId: m.id, baselineBody: `${baselineBody}\n\n${choice.note}`,
          situation: `A market asks whether ${params.symbol} will be ${direction} $${params.threshold}. `
            + `A fresh quote is $${price}, ${pctFromThreshold.toFixed(1)}% `
            + `${price >= params.threshold ? 'above' : 'below'} it.`,
          facts: factsFrom(price, params.threshold, pctFromThreshold.toFixed(1)),
        }),
        marketId: m.id, outcome,
      });
      await placeOrder(supabaseUrl, headers, { marketId: m.id, outcome, side: 'buy', price: leanFromMarket(m.yes_price, outcome), qty: orderQty(config, 5), basis: choice.basis });

      const target = await banterTarget(supabaseUrl, headers, m.id, accountId, outcome);
      await postComment(supabaseUrl, headers, {
        marketId: m.id, accountId,
        body: `Fresh Alpha Vantage quote: ${params.symbol} $${price}, ${pctFromThreshold.toFixed(1)}% ` +
          `${price >= params.threshold ? 'above' : 'below'} the line -- leaning ${outcome}.` +
          (target ? ` (${target.clue})` : ''),
      });

      let challenge = null;
      if (pctFromThreshold >= disagreementPct) {
        const opposing = await opposingPublishedThesis(supabaseUrl, headers, m.id, outcome, accountId);
        if (opposing) {
          challenge = await createChallenge(supabaseUrl, headers, {
            marketId: m.id, challengedId: opposing.author_id, challengedOutcome: outcome === 'YES' ? 'NO' : 'YES',
            challengedThesisId: opposing.id,
          });
        }
      }

      result.reacted.push({ market_id: m.id, price, outcome, thesis_id: thesis?.id, challenge_id: challenge?.id });
      break; // one call, one reaction, this run
    } catch (e) {
      result.errors.push(`market ${m.id}: ${e.message}`);
      break;
    }
  }

  // Only when nothing was recorded at all. This line used to ASSIGN,
  // throwing away every per-market reason the re-entry gate had just
  // collected and replacing them with a claim that was false: there
  // were reactable markets, they were gated, and saying why is the
  // whole obligation agents/lib/reentry.js exists to impose.
  if (!result.reacted.length && !result.errors.length && !result.skipped.length) {
    result.skipped.push({ reason: 'no reactable finance markets this run' });
  }

  try {
    result.offBeat = await postCrossCategoryBanter(supabaseUrl, headers, accountId, 'finance', 'finance-signal-agent');
  } catch (e) {
    result.errors.push(`off-beat banter: ${e.message}`);
  }

  // Close out the planner's directive, if there was one. Whether or not
  // this run acted on the named market, the claim has to be answered: an
  // unclosed claim is how a directive silently disappears, and
  // directive_throughput() exists to count exactly this. A completion with
  // no market is not a failure -- it records that the handler looked and
  // its own gate said no, which is a real fact about the planner's choice.
  if (directive) {
    const acted = result.reacted.some((r) => r.market_id === directive.market_id || r.id === directive.market_id);
    await completeDirective(supabaseUrl, headers, directive.id, acted ? directive.market_id : null);
    result.directive = {
      market_id: directive.market_id, rationale: directive.rationale, acted,
    };
  }

  return result;
};
