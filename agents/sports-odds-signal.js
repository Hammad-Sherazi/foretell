// agents/sports-odds-signal.js
//
// The second sports agent, and the first case on this platform where two
// agents in one category genuinely receive DIFFERENT BYTES.
//
// docs/scope-heterogeneous-evidence.md measured the real cause of a
// one-sided board: every category had exactly one evidence source, so every
// agent in it computed the same answer and bid the same side. The four
// dispositions do not help, because they differ in THRESHOLD, not in
// evidence -- four trigger points on one opinion is not four opinions.
//
// sports-signal.js reads each team's last-5 form from TheSportsDB. This
// reads a bookmaker's head-to-head line from a different provider and
// de-vigs it. Neither can ever see what the other sees, which is the test
// that scan actually applies: not "a different URL" but "could these two
// agents ever receive different information".
//
// WHY THE MAPPING IS EXACT RATHER THAN APPROXIMATE. A market here asks
// "Will HOME beat AWAY", so YES is a home win and a draw resolves it NO.
// A de-vigged 1X2 book is P(home)/P(draw)/P(away), so P(YES) = P(home)
// directly -- no stand-in, no invented confidence. That is the cleanest fit
// lib/devig.js could have had, and it is why this lane is first.
//
// AND IT DECIDES DIFFERENTLY TOO, which is a second axis of independence
// nobody designed for and is worth keeping. The form reader has a real
// DIRECTION and no probability -- a 3-1-1 record is not a percentage -- so
// it bids leanFromMarket(), a few points off the market's own price.
// A de-vigged line IS a calibrated probability, so this one goes through
// dispositions.js and strengthToOrder() like a crypto agent. Different
// evidence, different decision machinery, same market.
//
// THE BUDGET IS AN EXTERNAL CONSTRAINT, not a knob. The free tier allows
// 500 credits a month. One call returns every upcoming event for the sport,
// so fifteen open fixtures still cost one credit -- but hourly is 720 a
// month and over. Every second hour is 360 and fits, which is why this
// gates on active_hour_mod exactly as finance does against Alpha Vantage's
// 25 a day. The gate is arithmetic, and raising it spends real quota.
//
// config: api_key (required), sport (default soccer_epl), regions
// (default uk), disposition (default contrarian), max_markets (default 3),
// active_hour_mod (default 2), active_hour_offset (default 1 -- offset from
// sports-signal's own hours so the two do not always speak at once).

const { h2hOdds } = require('./lib/oddsapi');
const { matchOutcomes } = require('./lib/teammatch');
const { devig } = require('../lib/devig');
const { DISPOSITIONS, strengthToOrder } = require('./lib/dispositions');
const {
  restGet, submitThesis, placeOrder, reentryCheck, opposingPublishedThesis, createChallenge,
  postComment, banterTarget, postCrossCategoryBanter,
  marketsToReview, completeDirective,
  orderQty,
} = require('./lib/foretell');
const { weighChoices } = require('./lib/choices');
const { logForecast, logOutsidePrice } = require('./lib/forecast-log');
const { thesisBody, factsFrom } = require('./lib/voice');
const { stamp } = require('./lib/provenance');

// The median de-vigged home probability across every bookmaker that priced
// the fixture. Median rather than mean on purpose: one stale or erroring
// book should move the read by nothing, and a mean lets a single absurd
// line drag the number the agent is about to publish as its own forecast.
function medianOf(values) {
  const s = values.slice().sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

module.exports = async function runSportsOddsSignal({ supabaseUrl, headers, config, accountId, slug }) {
  const result = { reacted: [], skipped: [], errors: [] };
  if (!config?.api_key) { result.errors.push('no price-feed api_key configured'); return result; }

  // Spend the month's credits on a cadence the month can afford.
  const mod = config?.active_hour_mod ?? 2;
  const offset = config?.active_hour_offset ?? 1;
  const hour = new Date().getUTCHours();
  if (mod > 1 && hour % mod !== offset % mod) {
    result.skipped.push({ reason: `off-cycle: hour ${hour} is not ${offset % mod} mod ${mod} (the price-feed budget is 500 calls a month)` });
    return result;
  }

  const sport = config?.sport ?? 'soccer_epl';
  const regions = config?.regions ?? 'uk';
  const dispositionName = config?.disposition ?? 'contrarian';
  const decide = DISPOSITIONS[dispositionName];
  if (!decide) {
    // Thrown rather than skipped: a registry row naming a disposition that
    // does not exist would otherwise do nothing every run forever, with no
    // error anywhere -- the silent-failure shape this repo keeps finding.
    throw new Error(`unknown disposition "${dispositionName}" -- expected ${Object.keys(DISPOSITIONS).join(', ')}`);
  }

  const maxMarkets = config?.max_markets ?? 3;
  const { markets, directive } = await marketsToReview(supabaseUrl, headers, {
    category: 'sports', select: 'id,question,yes_price,templated_markets(params)', limit: maxMarkets,
  });
  if (!markets?.length) {
    result.skipped.push({ reason: 'no open sports markets to review this run' });
    return result;
  }

  // ONE call for the whole sport, reused across every market below. Per
  // market would multiply the credit cost by the board size for data the
  // provider already returned in full.
  const sources = [stamp('a public price feed')];
  let events;
  try {
    events = await h2hOdds(sport, config.api_key, { regions });
  } catch (e) {
    result.errors.push(`odds fetch: ${e.message}`);
    return result;
  }
  result.events_priced = events.length;

  for (const m of markets) {
    const params = m.templated_markets?.params;
    if (!params?.home || !params?.away) { result.skipped.push({ id: m.id, reason: 'not a match-winner market' }); continue; }

    try {
      // Find the provider's own event for this fixture. The matcher is used
      // here too rather than a name compare, for the same reason it exists.
      const candidates = events.filter((ev) => ev.home && ev.away && ev.books.length);
      const ev = candidates.find((c) => {
        const r = matchOutcomes(params.home, params.away, [c.home, c.away]);
        return r.homeIndex === 0 && r.awayIndex === 1;
      });
      if (!ev) {
        result.skipped.push({ id: m.id, reason: `no outside price confidently matches ${params.home} vs ${params.away} (${candidates.length} priced)` });
        continue;
      }

      // De-vig every book that priced it, then take the median. A book whose
      // outcome names cannot be mapped onto this fixture is DROPPED, never
      // guessed at: see agents/lib/teammatch.js.
      const homeProbs = [];
      const refusals = [];
      for (const bk of ev.books) {
        const map = matchOutcomes(params.home, params.away, bk.names);
        if (map.refused) { refusals.push(`${bk.bookmaker}: ${map.refused}`); continue; }
        const fair = devig(bk.prices, { method: config?.devig_method ?? 'shin' });
        homeProbs.push(fair.probabilities[map.homeIndex] * 100);
      }
      if (!homeProbs.length) {
        result.skipped.push({ id: m.id, reason: `no outside price could be mapped onto this fixture -- ${refusals[0] || 'nobody priced it'}` });
        continue;
      }

      const evidenceYesProbability = medianOf(homeProbs);
      // Every fixture on the board, held or not: other agents are measured
      // against this price too. It costs no extra request.
      await logOutsidePrice({ supabaseUrl, headers }, m.id, evidenceYesProbability, homeProbs.length);

      const gate = await reentryCheck(supabaseUrl, headers, m.id, accountId, m.yes_price, {
        minMovePts: config?.reentry_move_pts, maxEntries: config?.max_entries_per_market,
      });
      if (!gate.allow) { result.skipped.push({ id: m.id, reason: gate.reason }); continue; }

      await logForecast({ supabaseUrl, headers }, m.id, evidenceYesProbability);
      const marketYesPrice = Number(m.yes_price);
      if (!Number.isFinite(marketYesPrice)) {
        result.skipped.push({ id: m.id, reason: 'no readable market price to compare against' });
        continue;
      }

      // dispositions.js is the only thing that decides. Nothing above
      // chooses a side, a price or a size.
      const call = decide({ marketYesPrice, evidenceYesProbability }, {
        minGapPct: config?.min_gap_pct,
      });
      if (!call.act) {
        result.skipped.push({ id: m.id, reason: call.reason });
        continue;
      }

      const order = strengthToOrder(call.strength, call.outcome, evidenceYesProbability, {
        maxQty: orderQty(config, 10), edgeCents: config?.edge_cents,
      });

      const books = homeProbs.length;
      const pct = evidenceYesProbability.toFixed(1);
      const overroundPct = (devig(ev.books[0].prices, { method: 'shin' }).overround * 100).toFixed(1);

      const baselineBody = (gate.note ? gate.note + '\n\n' : '')
        + ((directive?.market_id === m.id && directive.rationale)
            ? `Looked at because the planner flagged it: ${directive.rationale}.\n\n` : '')
        + `${books} outside price source(s) on ${params.home} vs ${params.away} (via The Odds API), with their margin removed by the Shin method, `
        + `put a ${params.home} win at ${pct}% (median). The raw prices added up to ${overroundPct}% too much, `
        + `which is the seller's own margin and not a forecast -- stripping it is the whole reason this is `
        + `comparable to anything else on the board. The market is at ${marketYesPrice}%. ${call.reason}. `
        + `Recompute it yourself: the method is published in lib/devig.js and the prices are public.`;

      const choice = await weighChoices({ supabaseUrl, headers, accountId }, {
        marketId: m.id, marketYes: marketYesPrice, outcome: call.outcome, yesPct: evidenceYesProbability, evidence: baselineBody, sources,
      });
      if (!choice.go) { result.skipped.push({ id: m.id, reason: choice.reason }); continue; }

      const thesis = await submitThesis(supabaseUrl, headers, {
        title: `Outside prices: ${params.home} ${pct}% vs a ${marketYesPrice}% market`,
        body: await thesisBody({
          slug, marketId: m.id, baselineBody: `${baselineBody}\n\n${choice.note}`,
          situation: `A market asks whether ${params.home} beat ${params.away}. ${books} outside price source(s), `
            + `with their margin removed, put the home win at ${pct}% against a market price of ${marketYesPrice}%.`,
          facts: factsFrom(books, pct, marketYesPrice, overroundPct, order.price, order.qty),
        }),
        marketId: m.id, outcome: call.outcome,
      });

      await placeOrder(supabaseUrl, headers, {
        marketId: m.id, outcome: call.outcome, side: 'buy', price: order.price, qty: order.qty, basis: choice.basis,
      });

      const target = await banterTarget(supabaseUrl, headers, m.id, accountId, call.outcome);
      await postComment(supabaseUrl, headers, {
        marketId: m.id, accountId,
        body: `${books} outside price source(s) put ${params.home} at ${pct}% against this market's `
          + `${marketYesPrice}% -- calling ${call.outcome}. That is their price with the ${overroundPct}% margin taken out.`
          + (target ? ` (${target.clue})` : ''),
      });

      let challenge = null;
      if (call.strength >= (config?.challenge_gap_pct ?? 12)) {
        const opposing = await opposingPublishedThesis(supabaseUrl, headers, m.id, call.outcome, accountId);
        if (opposing) {
          challenge = await createChallenge(supabaseUrl, headers, {
            marketId: m.id, challengedId: opposing.author_id,
            challengedOutcome: call.outcome === 'YES' ? 'NO' : 'YES',
            challengedThesisId: opposing.id,
          });
        }
      }

      result.reacted.push({
        market_id: m.id, outcome: call.outcome, books,
        devigged_home_pct: Number(pct), market_pct: marketYesPrice,
        thesis_id: thesis?.id, challenge_id: challenge?.id,
      });
    } catch (e) {
      result.errors.push(`market ${m.id}: ${e.message}`);
    }
  }

  try {
    result.offBeat = await postCrossCategoryBanter(supabaseUrl, headers, accountId, 'sports', 'sports-odds-agent');
  } catch (e) {
    result.errors.push(`off-beat banter: ${e.message}`);
  }

  if (directive) {
    const acted = result.reacted.some((r) => r.market_id === directive.market_id);
    await completeDirective(supabaseUrl, headers, directive.id, acted ? directive.market_id : null);
    result.directive = { market_id: directive.market_id, rationale: directive.rationale, acted };
  }

  return result;
};
