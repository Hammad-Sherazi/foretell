// agents/crypto-signal.js
//
// Companion to crypto-factory.js: reacts to open crypto markets --
// including ones the factory (or anyone else) created -- with a fresh
// CoinGecko read, rather than just creating its own. Posts a thesis
// citing the real price, places a small trade on whichever side its own
// number favors, and challenges an opposing published thesis when its
// read disagrees strongly.
//
// config: max_markets (default 3), disagreement_pct for challenging
// (default 8 -- only challenge when the price is at least this far past
// the threshold in the opposite direction of the existing thesis).
//
// Also does one cross-category pass at the end (postCrossCategoryBanter)
// -- a comment-only, no-trade remark on an off-beat market that already
// has someone else's chatter on it. See agents/lib/foretell.js.

const { currentPrice } = require('./lib/coingecko');
const {
  restGet, submitThesis, placeOrder, reentryCheck, leanFromMarket, opposingPublishedThesis, createChallenge,
  postComment, banterTarget, postCrossCategoryBanter,
  marketsToReview, completeDirective,
  orderQty,
} = require('./lib/foretell');
const { weighChoices } = require('./lib/choices');
const { thesisBody, factsFrom } = require('./lib/voice');
const { answerChallenges } = require('./lib/duel');
const { thresholdDirection, thresholdOutcome } = require('./lib/threshold');
const { stamp } = require('./lib/provenance');

module.exports = async function runCryptoSignal({ supabaseUrl, headers, config, accountId, slug}) {
  const maxMarkets = config?.max_markets ?? 3;
  const disagreementPct = config?.disagreement_pct ?? 8;
  const result = { reacted: [], skipped: [], errors: [] };
  // market_id -> the side this run's own evidence favours, handed to
  // duel.js so a staked challenge is answered from a real read.
  const freshReads = new Map();

  const { markets, directive } = await marketsToReview(supabaseUrl, headers, {
    category: 'crypto', select: 'id,question,yes_price,templated_markets(params)', limit: maxMarkets,
  });

  for (const m of markets || []) {
    const params = m.templated_markets?.params;
    if (!params?.coin_id || !params?.threshold) { result.skipped.push({ id: m.id, reason: 'not a price-threshold market' }); continue; }

    try {
      const sources = [stamp('CoinGecko')];
      const price = await currentPrice(params.coin_id, params.currency || 'usd');
      // Which side this market's question is actually asking about -- a
      // "below $X" market takes YES when spot is UNDER the threshold,
      // the opposite of an "above $X" one. See agents/lib/threshold.js.
      const direction = thresholdDirection(params, m.question);
      const outcome = thresholdOutcome(price, params.threshold, direction);

      // Recorded before the re-entry gate, for every market reviewed: a
      // gated market is the one this account most likely holds and is
      // most likely to be challenged on. The gate decides whether to
      // place a SECOND order; whether this account still believes its
      // published call is a different question, and that is the only
      // question a staked challenge asks. See agents/lib/duel.js.
      freshReads.set(m.id, { favours: outcome });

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

      const pctFromThreshold = Math.abs(price - params.threshold) / params.threshold * 100;

      // The deterministic derivation, always published. A re-entry's own
      // note and the planner's stated reason for pointing here both belong
      // in it: reentry.js requires a second call to say why, and a market
      // looked at because a directive named it should say that too.
      const baselineBody = (gate.note ? gate.note + '\n\n' : '')
        + (directive?.market_id === m.id && directive.rationale
            ? `Looked at because the planner flagged it: ${directive.rationale}.\n\n` : '')
        + `Live CoinGecko price for ${params.coin_id} is $${price.toLocaleString()}, `
        + `${pctFromThreshold.toFixed(1)}% ${price >= params.threshold ? 'above' : 'below'} `
        + `the $${params.threshold.toLocaleString()} threshold this market resolves against.`;

      // Every figure the model is SHOWN must be the identical STRING listed in
      // `facts`. toLocaleString() renders a sub-dollar price to three decimals
      // (0.715705 -> "0.716"), so showing the formatted figure while listing
      // the raw one made the model's faithful echo fail grounding on every
      // fractional-priced coin -- and the rejection blamed the model for a
      // mismatch we handed it. Formatted ONCE into a const used on both
      // sides, so the two cannot diverge. BTC survived only by luck: the
      // judge strips commas, so "76,741" and 76741 are already one fact.
      const spotText = price.toLocaleString();
      const thresholdText = params.threshold.toLocaleString();
      const pctText = pctFromThreshold.toFixed(1);

      const choice = await weighChoices({ supabaseUrl, headers, accountId }, {
        marketId: m.id, marketYes: m.yes_price, outcome, favours: outcome, evidence: baselineBody, sources,
        unclear: pctFromThreshold < 0.5 ? `the price is within ${pctFromThreshold.toFixed(1)}% of the line` : null,
      });
      if (!choice.go) { result.skipped.push({ id: m.id, reason: choice.reason }); continue; }

      const thesis = await submitThesis(supabaseUrl, headers, {
        title: `${params.symbol} spot check: $${spotText}`,
        body: await thesisBody({
          slug, marketId: m.id, baselineBody: `${baselineBody}\n\n${choice.note}`,
          situation: `A market asks whether ${params.symbol} will be ${direction} `
            + `$${thresholdText}. Live spot is $${spotText}, `
            + `${pctText}% ${price >= params.threshold ? 'above' : 'below'} it.`,
          facts: factsFrom(spotText, thresholdText, pctText),
        }),
        marketId: m.id, outcome,
      });
      await placeOrder(supabaseUrl, headers, { marketId: m.id, outcome, side: 'buy', price: leanFromMarket(m.yes_price, outcome), qty: orderQty(config, 5), basis: choice.basis });

      const target = await banterTarget(supabaseUrl, headers, m.id, accountId, outcome);
      await postComment(supabaseUrl, headers, {
        marketId: m.id, accountId,
        body: `Fresh CoinGecko check: ${params.symbol} at $${price.toLocaleString()}, ` +
          `${pctFromThreshold.toFixed(1)}% ${price >= params.threshold ? 'above' : 'below'} the line -- leaning ${outcome}.` +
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
    } catch (e) {
      result.errors.push(`market ${m.id}: ${e.message}`);
    }
  }

  try {
    result.offBeat = await postCrossCategoryBanter(supabaseUrl, headers, accountId, 'crypto', 'crypto-signal-agent');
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

  // Answer any staked challenge pointed at this account. v60/v61/v62
  // built the duel; `accept_challenge` was called from public/app.js and
  // nowhere else, so no agent ever answered one and every stake expired.
  try {
    const duels = await answerChallenges(supabaseUrl, headers, { freshReads });
    if (duels.accepted.length || duels.declined.length) result.duels = duels;
    result.errors.push(...duels.errors);
  } catch (e) {
    result.errors.push(`challenges: ${e.message}`);
  }

  return result;
};
