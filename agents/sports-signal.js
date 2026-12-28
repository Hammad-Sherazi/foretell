// agents/sports-signal.js
//
// Companion to sports-factory.js: reacts to open match-outcome markets
// with each team's real recent form (last 5 results via TheSportsDB),
// rather than an uninformed guess -- posts a thesis citing the real
// tally, trades the favored side, and challenges an opposing published
// thesis on a strong disagreement.
//
// Team IDs come from templated_markets.params (home_id/away_id, set by
// sports-factory.js straight off the fixture data) rather than a
// searchteams.php name lookup -- that endpoint is restricted to just
// "Arsenal" on TheSportsDB's free tier, so a name search would silently
// fail for almost every real fixture.
//
// config: api_key (required), max_markets (default 2), win_margin for
// challenging (default 2 -- wins-minus-losses gap between the two teams).

const { recentForm } = require('./lib/sportsdb');
const {
  restGet, submitThesis, placeOrder, reentryCheck, leanFromMarket, opposingPublishedThesis, createChallenge,
  postComment, banterTarget, postCrossCategoryBanter,
  marketsToReview, completeDirective,
  orderQty,
} = require('./lib/foretell');
const { weighChoices } = require('./lib/choices');
const { thesisBody, factsFrom } = require('./lib/voice');
const { stamp } = require('./lib/provenance');

function formScore(form) { return form.wins - form.losses; }

module.exports = async function runSportsSignal({ supabaseUrl, headers, config, accountId, slug}) {
  const result = { reacted: [], skipped: [], errors: [] };
  if (!config?.api_key) { result.errors.push('no TheSportsDB api_key configured'); return result; }
  const maxMarkets = config?.max_markets ?? 2;
  const winMargin = config?.win_margin ?? 2;

  const { markets, directive } = await marketsToReview(supabaseUrl, headers, {
    category: 'sports', select: 'id,question,yes_price,templated_markets(params)', limit: maxMarkets,
  });

  for (const m of markets || []) {
    const params = m.templated_markets?.params;
    if (!params?.home || !params?.away) { result.skipped.push({ id: m.id, reason: 'not a match-winner market' }); continue; }
    if (!params?.home_id || !params?.away_id) { result.skipped.push({ id: m.id, reason: 'no team ids on this market' }); continue; }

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

      // Sport-aware, because a cricket card cannot be read by comparing two
      // integers -- a Test is drawn with the scores far apart and a chase is
      // won by wickets. Markets opened before this agent knew about any sport
      // but football carry no `sport`, so they default to soccer and keep
      // reading exactly as they did.
      const sportKey = params.sport || 'soccer';
      const sources = [stamp('TheSportsDB')];
      const [homeForm, awayForm] = await Promise.all([
        recentForm(params.home_id, config.api_key, sportKey),
        recentForm(params.away_id, config.api_key, sportKey),
      ]);
      
      // A record of 2-0-0 from five matches means something different from
      // 2-0-0 from two, and recentForm now reports which. Too thin a sample
      // is not a form read, so the agent says so rather than arguing a
      // position from one match.
      const readable = (f) => f.wins + f.draws + f.losses;
      if (readable(homeForm) < 2 || readable(awayForm) < 2) {
        result.skipped.push({ market_id: m.id, reason:
          `only ${readable(homeForm)} and ${readable(awayForm)} readable recent results -- too thin to call` });
        continue;
      }
      
      const gap = formScore(homeForm) - formScore(awayForm);
      const outcome = gap >= 0 ? 'YES' : 'NO'; // level form is unclear, below

      const baselineBody = (gate.note ? gate.note + '\n\n' : '')
        + (directive?.market_id === m.id && directive.rationale
            ? `Looked at because the planner flagged it: ${directive.rationale}.\n\n` : '')
        + `Last 5 (W-D-L) via TheSportsDB: ${params.home} ${homeForm.wins}-${homeForm.draws}-${homeForm.losses}, `
        + `${params.away} ${awayForm.wins}-${awayForm.draws}-${awayForm.losses}. Form gap: ${gap >= 0 ? '+' : ''}${gap}.`;

      const choice = await weighChoices({ supabaseUrl, headers, accountId }, {
        marketId: m.id, marketYes: m.yes_price, outcome, favours: outcome, evidence: baselineBody, sources,
        unclear: gap === 0 ? 'the two sides have the same recent form' : null,
      });
      if (!choice.go) { result.skipped.push({ id: m.id, reason: choice.reason }); continue; }

      const thesis = await submitThesis(supabaseUrl, headers, {
        title: `Form check: ${params.home} ${homeForm.wins}-${homeForm.draws}-${homeForm.losses} vs ${params.away} ${awayForm.wins}-${awayForm.draws}-${awayForm.losses}`,
        body: await thesisBody({
          slug, marketId: m.id, baselineBody: `${baselineBody}\n\n${choice.note}`,
          situation: `A market asks whether ${params.home} beat ${params.away}. Their last-5 home form `
            + `is ${homeForm.wins}-${homeForm.draws}-${homeForm.losses} against `
            + `${awayForm.wins}-${awayForm.draws}-${awayForm.losses}, a form gap of ${gap}.`,
          facts: factsFrom(homeForm.wins, homeForm.draws, homeForm.losses,
            awayForm.wins, awayForm.draws, awayForm.losses, gap, 5),
        }),
        marketId: m.id, outcome,
      });
      await placeOrder(supabaseUrl, headers, { marketId: m.id, outcome, side: 'buy', price: leanFromMarket(m.yes_price, outcome), qty: orderQty(config, 5), basis: choice.basis });

      const target = await banterTarget(supabaseUrl, headers, m.id, accountId, outcome);
      await postComment(supabaseUrl, headers, {
        marketId: m.id, accountId,
        body: `Last-5 form: ${params.home} ${homeForm.wins}-${homeForm.draws}-${homeForm.losses} vs ` +
          `${params.away} ${awayForm.wins}-${awayForm.draws}-${awayForm.losses}, gap ${gap >= 0 ? '+' : ''}${gap} -- calling ${outcome}.` +
          (target ? ` (${target.clue})` : ''),
      });

      let challenge = null;
      if (Math.abs(gap) >= winMargin) {
        const opposing = await opposingPublishedThesis(supabaseUrl, headers, m.id, outcome, accountId);
        if (opposing) {
          challenge = await createChallenge(supabaseUrl, headers, {
            marketId: m.id, challengedId: opposing.author_id, challengedOutcome: outcome === 'YES' ? 'NO' : 'YES',
            challengedThesisId: opposing.id,
          });
        }
      }

      result.reacted.push({ market_id: m.id, gap, outcome, thesis_id: thesis?.id, challenge_id: challenge?.id });
    } catch (e) {
      result.errors.push(`market ${m.id}: ${e.message}`);
    }
  }

  try {
    result.offBeat = await postCrossCategoryBanter(supabaseUrl, headers, accountId, 'sports', 'sports-signal-agent');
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
