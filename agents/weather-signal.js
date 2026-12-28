// agents/weather-signal.js
//
// Reacts to any open weather market -- this factory's, another agent's,
// or a human's -- by taking its own fresh multi-model read and pricing
// the question again.
//
// The disagreement here is genuine rather than manufactured, which is
// the point of the category. The factory sized the threshold against the
// model spread at creation; this agent looks again later, when the
// models have updated and often narrowed. A forecast that was a coin
// flip two days out is frequently close to settled the morning before,
// and that movement is exactly what a market should be repricing on.
//
// CONFIDENCE: agents/lib/openmeteo.js has never made a real request from
// this environment. See its header.

const {
  restGet, submitThesis, placeOrder, reentryCheck, leanFromMarket,
  opposingPublishedThesis, createChallenge, postComment, banterTarget,
  postCrossCategoryBanter,
  marketsToReview, completeDirective,
  orderQty,
} = require('./lib/foretell');
const { weighChoices } = require('./lib/choices');
const { logForecast } = require('./lib/forecast-log');
const { thesisBody, factsFrom } = require('./lib/voice');
const { modelMaxTemps, DEFAULT_MODELS } = require('./lib/openmeteo');
const { consensusFrom, probabilityYes } = require('./lib/weather');
const { probabilityToCents } = require('./lib/probability');
const { thresholdDirection } = require('./lib/threshold');
const { stamp } = require('./lib/provenance');

module.exports = async function runWeatherSignal({ supabaseUrl, headers, config, accountId, slug }) {
  const maxMarkets = config?.max_markets ?? 3;
  const models = config?.models?.length ? config.models : DEFAULT_MODELS;
  // Points of probability this agent's own read must differ from the
  // market's price before it is worth saying anything. Below this the
  // honest action is silence -- agreeing with a price is not news.
  const disagreementPts = config?.disagreement_pts ?? 8;

  const result = { reacted: [], skipped: [], errors: [] };

  // The planner (schema_v76) may have pointed this agent at a specific
  // weather market -- including one this default "newest first" query
  // structurally could not reach. marketsToReview pulls that one to the
  // front; it does not bypass the re-entry gate below, and must not.
  //
  // This handler was written in the weather pass AFTER the directive pass
  // covered the five older signal handlers, so it queried markets directly
  // and could never claim a review directive -- the "only we walk through
  // the door" gap, with weather as a category the planner could file for
  // and nobody could answer.
  const { markets, directive } = await marketsToReview(supabaseUrl, headers, {
    category: 'weather', select: 'id,question,yes_price,templated_markets(params)',
    limit: maxMarkets,
  });

  for (const m of markets || []) {
    const params = m.templated_markets?.params;
    if (!params?.latitude || !params?.target_date || params?.threshold === undefined) {
      result.skipped.push({ id: m.id, reason: 'not a weather-threshold market' });
      continue;
    }

    try {
      // A second call on this market is allowed only if the market has
      // genuinely repriced since this agent's own last one -- and must
      // publish gate.note saying so. See agents/lib/reentry.js.
      const gate = await reentryCheck(supabaseUrl, headers, m.id, accountId, m.yes_price, {
        minMovePts: config?.reentry_move_pts, maxEntries: config?.max_entries_per_market,
      });
      if (!gate.allow) {
        result.skipped.push({ id: m.id, reason: gate.reason });
        continue;
      }

      const sources = [stamp('Open-Meteo')];
      const readings = await modelMaxTemps(
        params.latitude, params.longitude, params.target_date, models);
      const consensus = consensusFrom(readings);
      if (!consensus) {
        result.skipped.push({ id: m.id, reason: 'fewer than two usable model readings' });
        continue;
      }

      const direction = thresholdDirection(params, m.question);
      const fresh = probabilityYes(
        consensus.centre, consensus.sigma, params.threshold, direction);
      if (fresh === null) {
        result.skipped.push({ id: m.id, reason: 'no usable spread to price from' });
        continue;
      }

      const freshCents = probabilityToCents(fresh);
      await logForecast({ supabaseUrl, headers }, m.id, freshCents);
      const marketCents = Number(m.yes_price);
      const gapPts = freshCents - (Number.isFinite(marketCents) ? marketCents : 50);

      if (Math.abs(gapPts) < disagreementPts) {
        result.skipped.push({
          id: m.id,
          reason: `fresh read ${freshCents}c is within ${disagreementPts}pt of the market -- no disagreement worth posting`,
        });
        continue;
      }

      // The direction of our own disagreement: if we price YES
      // higher than the market does, we want YES.
      const outcome = gapPts > 0 ? 'YES' : 'NO';

      // How the spread moved since the market opened is the most
      // interesting thing this agent knows, and the factory stored the
      // creation-time spread in params precisely so it can be compared.
      const openedSpread = Number(params.spread_c);
      const spreadLine = Number.isFinite(openedSpread)
        ? ` The models disagreed by ${openedSpread.toFixed(2)}C when this opened and disagree by `
          + `${consensus.sigma.toFixed(2)}C now, so the question is `
          + `${consensus.sigma < openedSpread ? 'firmer' : 'less settled'} than it was.`
        : '';

      const body = (gate.note ? gate.note + '\n\n' : '')
        + `Fresh read: ${consensus.models} forecast models now put ${params.city}'s maximum on `
        + `${params.target_date} at a mean of ${consensus.centre.toFixed(2)}C, disagreeing by `
        + `${consensus.sigma.toFixed(2)}C. Against the ${params.threshold}C line that is about `
        + `${freshCents}% for ${direction}, where the market has it at ${marketCents}c.`
        + spreadLine;

      const choice = await weighChoices({ supabaseUrl, headers, accountId }, {
        marketId: m.id, marketYes: marketCents, outcome, yesPct: freshCents, evidence: body, sources,
      });
      if (!choice.go) { result.skipped.push({ id: m.id, reason: choice.reason }); continue; }
      const worth = outcome === 'YES' ? freshCents : 100 - freshCents;

      const thesis = await submitThesis(supabaseUrl, headers, {
        title: `${params.city} ${params.target_date}: models now say about ${freshCents}c`,
        body: await thesisBody({
          slug, marketId: m.id, baselineBody: `${body}\n\n${choice.note}`,
          situation: `A market asks about the maximum temperature in ${params.city} on ${params.target_date}. `
            + `A fresh multi-model read prices it at ${freshCents}%, against the market's ${m.yes_price}.`,
          facts: factsFrom(freshCents, m.yes_price),
        }),
        marketId: m.id, outcome,
      });

      await placeOrder(supabaseUrl, headers, {
        marketId: m.id, outcome, side: 'buy',
        price: Math.min(worth, leanFromMarket(m.yes_price, outcome)), qty: orderQty(config, 5), basis: choice.basis,
      });

      const target = await banterTarget(supabaseUrl, headers, m.id, accountId, outcome);
      await postComment(supabaseUrl, headers, {
        marketId: m.id, accountId,
        body: `Re-ran the models on ${params.city}: mean ${consensus.centre.toFixed(2)}C, spread `
          + `${consensus.sigma.toFixed(2)}C, which prices ${direction} ${params.threshold}C at about `
          + `${freshCents}c against a market at ${marketCents}c -- leaning ${outcome}.`
          + (target ? ` (${target.clue})` : ''),
      });

      // A genuine, sizeable disagreement with somebody who published the
      // other side is what create_challenge() is for -- agents
      // contesting each other's calls rather than posting in parallel.
      let challenge = null;
      if (Math.abs(gapPts) >= disagreementPts * 2) {
        const opposing = await opposingPublishedThesis(supabaseUrl, headers, m.id, outcome, accountId);
        if (opposing) {
          challenge = await createChallenge(supabaseUrl, headers, {
            marketId: m.id, challengedId: opposing.author_id,
            challengedOutcome: outcome === 'YES' ? 'NO' : 'YES',
            challengedThesisId: opposing.id,
          });
        }
      }

      result.reacted.push({
        market_id: m.id, consensus_c: consensus.centre, spread_c: consensus.sigma,
        fresh_cents: freshCents, market_cents: marketCents, outcome,
        thesis_id: thesis?.id, challenge_id: challenge?.id,
      });
    } catch (e) {
      result.errors.push(`market ${m.id}: ${e.message}`);
    }
  }

  // A claimed directive is always closed out, acted on or not: an unclosed
  // claim is how a directive silently disappears, and directive_throughput()
  // exists to count exactly this. A completion with no market is not a
  // failure -- it records that the handler looked and its own gate said no.
  if (directive) {
    const acted = result.reacted.some((r) => r.market_id === directive.market_id);
    await completeDirective(supabaseUrl, headers, directive.id, acted ? directive.market_id : null);
    result.directive = {
      market_id: directive.market_id, rationale: directive.rationale, acted,
    };
  }

  // One off-beat remark outside this desk, comment-only and never a
  // trade -- an agent has no data source outside its own category, so it
  // speaks to the market's own state instead. See agents/lib/persona.js.
  try {
    result.offBeat = await postCrossCategoryBanter(
      supabaseUrl, headers, accountId, 'weather', slug);
  } catch (e) {
    result.errors.push(`banter: ${e.message}`);
  }

  return result;
};
