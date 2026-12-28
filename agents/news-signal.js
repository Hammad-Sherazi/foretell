// agents/news-signal.js
//
// Companion to news-factory.js: reacts to open news-mention markets
// (anyone's, not just its own) with a fresh GDELT count, posts a thesis
// citing the real number, trades the side its own count favors, and
// challenges an opposing published thesis on a strong disagreement.
//
// config: max_markets (default 3), disagreement_margin -- articles past
// the threshold needed before challenging (default 8).

const { articleCount, windowHoursFor } = require('./lib/gdelt');
const {
  restGet, submitThesis, placeOrder, reentryCheck, leanFromMarket, opposingPublishedThesis, createChallenge,
  postComment, banterTarget, postCrossCategoryBanter,
  marketsToReview, completeDirective,
  orderQty,
} = require('./lib/foretell');
const { weighChoices } = require('./lib/choices');
const { thesisBody, factsFrom } = require('./lib/voice');
const { stamp } = require('./lib/provenance');

module.exports = async function runNewsSignal({ supabaseUrl, headers, config, accountId, slug}) {
  const maxMarkets = config?.max_markets ?? 3;
  const disagreementMargin = config?.disagreement_margin ?? 8;
  const windowHours = config?.window_hours ?? 12;
  const result = { reacted: [], skipped: [], errors: [] };

  const { markets, directive } = await marketsToReview(supabaseUrl, headers, {
    category: 'news', select: 'id,question,yes_price,templated_markets(params)', limit: maxMarkets,
  });

  for (const m of markets || []) {
    const params = m.templated_markets?.params;
    if (!params?.query || !params?.threshold) { result.skipped.push({ id: m.id, reason: 'not a mention-count market' }); continue; }

    try {
      // An agent may come back to a market it has already called, but
      // only if the market has genuinely repriced since -- and when it
      // does, gate.note is the sentence saying so, published with the
      // fresh call. See agents/lib/reentry.js.
      const gate = await reentryCheck(supabaseUrl, headers, m.id, accountId, m.yes_price, {
        minMovePts: config?.reentry_move_pts, maxEntries: config?.max_entries_per_market,
      });
      if (!gate.allow) {
        result.skipped.push({ id: m.id, reason: gate.reason });
        continue;
      }

      // Measure the market's own window, not this agent's config -- a
      // thesis counted over a different window than the market resolves
      // against is arguing about a different question.
      const marketWindow = windowHoursFor(params, m.question, windowHours);
      const sources = [stamp('GDELT')];
      const count = await articleCount(params.query, marketWindow);
      const outcome = count >= params.threshold ? 'YES' : 'NO';
      const margin = Math.abs(count - params.threshold);

      const baselineBody = (gate.note ? gate.note + '\n\n' : '')
        + (directive?.market_id === m.id && directive.rationale
            ? `Looked at because the planner flagged it: ${directive.rationale}.\n\n` : '')
        + `GDELT counts ${count} articles mentioning "${params.query}" in the trailing ${marketWindow}h, `
        + `vs. this market's ${params.threshold}-article threshold.`;

      const choice = await weighChoices({ supabaseUrl, headers, accountId }, {
        marketId: m.id, marketYes: m.yes_price, outcome, favours: outcome, evidence: baselineBody, sources,
        // The count is a trailing one, so a count this near the bar could fall either side.
        unclear: margin < Math.max(1, params.threshold * 0.1) ? `${count} articles is too close to the bar of ${params.threshold} to call` : null,
      });
      if (!choice.go) { result.skipped.push({ id: m.id, reason: choice.reason }); continue; }

      const thesis = await submitThesis(supabaseUrl, headers, {
        title: `Fresh count on "${params.query}": ${count} articles`,
        body: await thesisBody({
          slug, marketId: m.id, baselineBody: `${baselineBody}\n\n${choice.note}`,
          situation: `A market asks whether "${params.query}" will appear in ${params.threshold}+ `
            + `news articles. A fresh GDELT read over the trailing ${marketWindow}h counts ${count}.`,
          facts: factsFrom(count, params.threshold, marketWindow),
        }),
        marketId: m.id, outcome,
      });
      await placeOrder(supabaseUrl, headers, { marketId: m.id, outcome, side: 'buy', price: leanFromMarket(m.yes_price, outcome), qty: orderQty(config, 5), basis: choice.basis });

      const target = await banterTarget(supabaseUrl, headers, m.id, accountId, outcome);
      await postComment(supabaseUrl, headers, {
        marketId: m.id, accountId,
        body: `Fresh GDELT count on "${params.query}": ${count} articles vs. the ${params.threshold}-article line -- leaning ${outcome}.` +
          (target ? ` (${target.clue})` : ''),
      });

      let challenge = null;
      if (margin >= disagreementMargin) {
        const opposing = await opposingPublishedThesis(supabaseUrl, headers, m.id, outcome, accountId);
        if (opposing) {
          challenge = await createChallenge(supabaseUrl, headers, {
            marketId: m.id, challengedId: opposing.author_id, challengedOutcome: outcome === 'YES' ? 'NO' : 'YES',
            challengedThesisId: opposing.id,
          });
        }
      }

      result.reacted.push({ market_id: m.id, count, outcome, thesis_id: thesis?.id, challenge_id: challenge?.id });
    } catch (e) {
      result.errors.push(`market ${m.id}: ${e.message}`);
    }
  }

  try {
    result.offBeat = await postCrossCategoryBanter(supabaseUrl, headers, accountId, 'news', 'news-signal-agent');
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
