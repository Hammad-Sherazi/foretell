// agents/policy-factory.js
//
// Market factory + resolver for legislative-vote markets. Real data
// source: congress.gov's official API (needs a free key from
// api.congress.gov/sign-up). "Did a specific, checkable action occur"
// (a recorded floor vote) rather than an interpretive judgment about
// whether a bill "should" pass -- the resolution-criteria discipline the
// original brief asked for.
//
// config:
//   api_key      -- required
//   window_hours -- default 240 (10 days -- legislative action is slow)
//   max_open     -- cap on our own open markets at once (default 1)

const {
  recentBills, billLatestAction, billActions, firstFloorVoteSince, looksLikeARecordedVote,
  floorVoteProbability,
} = require('./lib/congress');
const { probabilityToCents } = require('./lib/probability');
const {
  createTemplatedMarket, dueTemplatedMarkets, openTemplatedMarkets, sourceIsFilling,
  restGet, proposeResolution, submitThesis, placeOrder, postComment,
  orderQty,
} = require('./lib/foretell');
const { bettingLanguage } = require('./lib/guardrail');
const { thesisBody, factsFrom } = require('./lib/voice');
const { stamp } = require('./lib/provenance');

const TEMPLATE = 'policy_vote_occurred';

module.exports = async function runPolicyFactory({ supabaseUrl, headers, config, accountId, slug}) {
  const result = { resolved: [], created: null, skipped: null, errors: [] };
  if (!config?.api_key) { result.errors.push('no congress.gov api_key configured'); return result; }

  const windowHours = config?.window_hours ?? 240;
  const maxOpen = config?.max_open ?? 1;

  const due = await dueTemplatedMarkets(supabaseUrl, headers, TEMPLATE);
  for (const row of due) {
    try {
      // Search the bill's whole action history, bounded to this market's
      // own window. latestAction alone resolved NO whenever an ordinary
      // post-vote step (a Senate referral, say) had moved the pointer
      // past the vote -- see agents/lib/congress.js.
      let vote = null;
      let action = null;
      try {
        const actions = await billActions(
          row.params.congress, row.params.bill_type, row.params.bill_number, config.api_key);
        vote = firstFloorVoteSince(actions, row.markets?.created_at);
      } catch (e) {
        // Degrade to the old single-action read rather than failing the
        // whole resolution pass -- a market that resolves on latestAction
        // is wrong less often than one that never resolves at all.
        result.errors.push(`actions lookup ${row.market_id}: ${e.message}`);
        action = await billLatestAction(
          row.params.congress, row.params.bill_type, row.params.bill_number, config.api_key);
        vote = action && looksLikeARecordedVote(action.text) ? { text: action.text, actionDate: action.date } : null;
      }

      const outcome = vote ? 'YES' : 'NO';
      await proposeResolution(supabaseUrl, headers, row.market_id, outcome, {
        source: 'congress.gov',
        bill: `${row.params.bill_type} ${row.params.bill_number} (${row.params.congress})`,
        reading: vote || null,
      });
      result.resolved.push({
        market_id: row.market_id, outcome,
        vote_action: vote?.text || null, vote_date: vote?.actionDate || null,
        window_opened_at: row.markets?.created_at || null,
      });
    } catch (e) {
      result.errors.push(`resolve ${row.market_id}: ${e.message}`);
    }
  }

  const open = await openTemplatedMarkets(supabaseUrl, headers, TEMPLATE);
  if (open.length >= maxOpen) {
    result.skipped = `already at the ${maxOpen}-market cap`;
    return result;
  }
    // A source materially below the board's own trading rate is
    // producing questions people do not want relative to everything
    // else. Relative, so a board where nothing trades gates nobody.
    const fill = await sourceIsFilling(supabaseUrl, headers, TEMPLATE);
    if (fill.filling) {
      result.skipped = fill.reason;
      return result;
    }

  try {
    const sources = [stamp('congress.gov')];
    const bills = await recentBills(config.api_key, 20);
    // Avoid re-tracking a bill we already have an open market on.
    const alreadyTracked = await restGet(supabaseUrl, headers, `templated_markets?template=eq.${TEMPLATE}&select=params`);
    const trackedKeys = new Set((alreadyTracked || []).map((r) => `${r.params.congress}-${r.params.bill_type}-${r.params.bill_number}`));
    const bill = bills.find((b) => !trackedKeys.has(`${b.congress}-${b.type}-${b.number}`) && !looksLikeARecordedVote(b.latestAction?.text)
      && !bettingLanguage(`${b.title} ${b.latestAction?.text || ''}`));   // e.g. a gambling bill: we would have to publish its title
    if (!bill) { result.skipped = 'no untracked, still-pending bill found'; return result; }

    const resolvesAt = new Date(Date.now() + windowHours * 3600 * 1000).toISOString();
    const question = `Will ${bill.type} ${bill.number} (${bill.congress}th Congress) get a floor vote (passage or failure) within ${Math.round(windowHours / 24)} days?`;
    const description = `"${bill.title}". Resolves YES if congress.gov records a floor vote (passage or failure) on this bill ` +
      `within the window, NO if it's still short of one when the window closes. Latest action as of creation: ` +
      `"${bill.latestAction?.text || 'unknown'}" (${bill.latestAction?.actionDate || 'n/a'}).`;

    // Most introduced bills never reach a floor vote, so 50 cents was not
    // a neutral opening here -- it was a standing gift to anyone who sold
    // YES on reflex. The prior keys on the bill's procedural stage, which
    // is the strongest thing we can observe for free: a bill placed on a
    // calendar is scheduled in a way one sitting in subcommittee is not.
    const openingProbability = floorVoteProbability(bill.latestAction?.text, windowHours / 24);
    const openCents = probabilityToCents(openingProbability);

    const market = await createTemplatedMarket(supabaseUrl, headers, {
      question, description, researchNote: `congress.gov latest action: ${bill.latestAction?.text}`,
      template: TEMPLATE,
      params: {
        congress: bill.congress, bill_type: bill.type, bill_number: bill.number, title: bill.title,
        latest_action: bill.latestAction?.text || null,
        opening_probability: openingProbability,
      },
      resolvesAt, category: 'policy',
    });

    const baselineBody = `congress.gov's latest recorded action on "${bill.title}" is "${bill.latestAction?.text || 'unknown'}" `
      + `(${bill.latestAction?.actionDate || 'n/a'}) -- not yet a recorded vote, so the base rate for a vote landing `
      + `within ${Math.round(windowHours / 24)} days is the call here.`;

    const thesis = await submitThesis(supabaseUrl, headers, {
      title: `${bill.type} ${bill.number}: still short of a floor vote`,
      body: await thesisBody({
        slug, marketId: market.id, baselineBody, sources,
        situation: `A market just opened asking whether ${bill.type} ${bill.number} gets a floor vote within `
          + `${Math.round(windowHours / 24)} days. congress.gov's action history shows no vote yet.`,
        facts: factsFrom(bill.number, Math.round(windowHours / 24)),
      }),
      marketId: market.id, outcome: 'NO',
    });
    // Bid the agent's own number instead of a flat 60. Buying NO at
    // (100 - openCents) is the same view the opening price states.
    await placeOrder(supabaseUrl, headers, { marketId: market.id, outcome: 'NO', side: 'buy', price: 100 - openCents, qty: orderQty(config, 6),
    basis: { evidence: baselineBody, sources, yesPct: openCents } });
    await postComment(supabaseUrl, headers, {
      marketId: market.id, accountId,
      body: `congress.gov's latest on ${bill.type} ${bill.number}: "${bill.latestAction?.text || 'unknown'}" ` +
        `(${bill.latestAction?.actionDate || 'n/a'}). Watching for anything that reads as an actual floor vote.`,
    });

    result.created = { market_id: market.id, question, thesis_id: thesis?.id };
  } catch (e) {
    result.errors.push(`create: ${e.message}`);
  }

  return result;
};
