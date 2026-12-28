// agents/policy-signal.js
//
// Companion to policy-factory.js: reacts to open vote-tracking markets
// with a fresh congress.gov status check, posts a thesis citing the
// real latest action, trades the favored side, and challenges an
// opposing published thesis if the action text clearly shifted.
//
// config: api_key (required), max_markets (default 2).

const { billLatestAction, billActions, firstFloorVoteSince, looksLikeARecordedVote } = require('./lib/congress');
const {
  restGet, submitThesis, placeOrder, reentryCheck, leanFromMarket, opposingPublishedThesis, createChallenge,
  postComment, banterTarget, postCrossCategoryBanter,
  marketsToReview, completeDirective,
  orderQty,
} = require('./lib/foretell');
const { weighChoices } = require('./lib/choices');
const { logAbort } = require('./lib/safeguards');
const { thesisBody, factsFrom } = require('./lib/voice');
const { stamp } = require('./lib/provenance');

module.exports = async function runPolicySignal({ supabaseUrl, headers, config, accountId, slug}) {
  const result = { reacted: [], skipped: [], errors: [] };
  if (!config?.api_key) { result.errors.push('no congress.gov api_key configured'); return result; }
  const maxMarkets = config?.max_markets ?? 2;

  const { markets, directive } = await marketsToReview(supabaseUrl, headers, {
    category: 'policy', select: 'id,question,created_at,yes_price,templated_markets(params)', limit: maxMarkets,
  });

  for (const m of markets || []) {
    const params = m.templated_markets?.params;
    if (!params?.bill_number) { result.skipped.push({ id: m.id, reason: 'not a bill-vote market' }); continue; }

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

      // Read the action history, not just the latest action: a bill that
      // has already voted and moved on shows an ordinary next step as
      // its latest action, and calling that "still short of a vote" is
      // how the factory used to resolve these markets backwards. Falls
      // back to the single-action read if the history call fails.
      const sources = [stamp('congress.gov')];
      let vote = null;
      let action = null;
      try {
        const actions = await billActions(params.congress, params.bill_type, params.bill_number, config.api_key);
        vote = firstFloorVoteSince(actions, m.created_at);
      } catch {
        action = await billLatestAction(params.congress, params.bill_type, params.bill_number, config.api_key);
        vote = action && looksLikeARecordedVote(action.text) ? { text: action.text, actionDate: action.date } : null;
      }
      const outcome = vote ? 'YES' : 'NO';
      // The vote is the answer to the question, not evidence about it. The
      // factory settles the market from the same record; nobody trades on it.
      if (vote) {
        const detail = 'the record already shows the vote this market asks about';
        await logAbort({ supabaseUrl, headers }, 'outcome_known', { marketId: m.id, detail });
        result.skipped.push({ id: m.id, reason: detail });
        continue;
      }

      // The deterministic body. The ternary MUST stay parenthesised: `+`
      // binds tighter than `?:`, so without these brackets the condition is
      // the string `'' + vote` -- which is "null" for a bill with no vote,
      // and truthy. It then took the vote branch and dereferenced
      // `vote.text` on null. Confirmed in production:
      // `market 79d9e9be: Cannot read properties of null (reading 'text')`.
      // Moved here verbatim rather than retyped, for exactly that reason.
      const baselineBody = (gate.note ? gate.note + '\n\n' : '')
        + (directive?.market_id === m.id && directive.rationale
            ? `Looked at because the planner flagged it: ${directive.rationale}.\n\n` : '')
        + (
          vote
            ? `congress.gov records a floor vote on this bill: "${vote.text}" (${vote.actionDate || 'n/a'}).`
            : `No floor vote in congress.gov's action history for this bill since the market opened -- `
              + `latest action is "${action?.text || 'unchanged'}".`);

      const choice = await weighChoices({ supabaseUrl, headers, accountId }, {
        marketId: m.id, marketYes: m.yes_price, outcome, favours: outcome, evidence: baselineBody, sources,
      });
      if (!choice.go) { result.skipped.push({ id: m.id, reason: choice.reason }); continue; }

      const thesis = await submitThesis(supabaseUrl, headers, {
        title: `${params.bill_type} ${params.bill_number} status check`,
        body: await thesisBody({
          slug, marketId: m.id, baselineBody: `${baselineBody}\n\n${choice.note}`,
          situation: `A market asks whether ${params.bill_type} ${params.bill_number} gets a floor vote. `
            + (vote
                ? `congress.gov's action history shows one has happened.`
                : `congress.gov's action history shows none yet.`),
          facts: factsFrom(params.bill_number),
        }),
        marketId: m.id, outcome,
      });
      await placeOrder(supabaseUrl, headers, { marketId: m.id, outcome, side: 'buy', price: leanFromMarket(m.yes_price, outcome), qty: orderQty(config, 5), basis: choice.basis });

      const target = await banterTarget(supabaseUrl, headers, m.id, accountId, outcome);
      await postComment(supabaseUrl, headers, {
        marketId: m.id, accountId,
        body: (vote
          ? `congress.gov shows a floor vote on this bill: "${vote.text}" (${vote.actionDate || 'n/a'})`
          : `No floor vote on congress.gov for this bill yet`) + ` -- leaning ${outcome}.` +
          (target ? ` (${target.clue})` : ''),
      });

      let challenge = null;
      if (vote) {
        // A genuinely fresh vote outranks whatever an earlier thesis assumed.
        const opposing = await opposingPublishedThesis(supabaseUrl, headers, m.id, outcome, accountId);
        if (opposing) {
          challenge = await createChallenge(supabaseUrl, headers, {
            marketId: m.id, challengedId: opposing.author_id, challengedOutcome: 'NO',
            challengedThesisId: opposing.id,
          });
        }
      }

      result.reacted.push({ market_id: m.id, outcome, thesis_id: thesis?.id, challenge_id: challenge?.id });
    } catch (e) {
      result.errors.push(`market ${m.id}: ${e.message}`);
    }
  }

  try {
    result.offBeat = await postCrossCategoryBanter(supabaseUrl, headers, accountId, 'policy', 'policy-signal-agent');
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
