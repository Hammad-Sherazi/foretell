// Opening one market, whole: the market, the opening case for it, the first
// order and the first comment.
//
// Seven factories each carried their own copy of these four steps and five of
// them had the same two calls wrong, so nothing they opened ever got its
// comment. A factory now supplies what is its own -- a question, a
// probability, and where that came from -- and this does the rest.

const { createTemplatedMarket, submitThesis, placeOrder, postComment, orderQty } = require('./foretell');
const { probabilityToCents } = require('./probability');
const { thesisBody } = require('./voice');

// spec: { question, description, researchNote, template, category, params,
//   probability (0-1), resolvesAt, tradingClosesAt, title, evidence,
//   situation, facts, comment }
//
// tradingClosesAt is for a question that starts being answered before it can
// be settled, such as a match: schema_v110 stops trading then.
async function openMarket({ supabaseUrl, headers, config, accountId, slug }, spec) {
  if (!(spec.probability > 0 && spec.probability < 1)) {
    throw new Error(`an opening probability is required, got ${spec.probability}`);
  }
  const market = await createTemplatedMarket(supabaseUrl, headers, {
    question: spec.question, description: spec.description, researchNote: spec.researchNote,
    template: spec.template, category: spec.category, resolvesAt: spec.resolvesAt,
    params: {
      ...spec.params,
      opening_probability: Number(spec.probability.toFixed(4)),
      ...(spec.tradingClosesAt ? { trading_closes_at: spec.tradingClosesAt } : {}),
    },
  });

  const cents = probabilityToCents(spec.probability);
  const outcome = cents >= 50 ? 'YES' : 'NO';
  const made = { market_id: market.id, question: spec.question, cents };
  // The market is live from here. A failure below costs it an opinion, not
  // its settlement, so it is reported beside the market and not instead of it.
  try {
    await submitThesis(supabaseUrl, headers, {
      marketId: market.id, outcome, title: spec.title,
      body: await thesisBody({
        slug, marketId: market.id, baselineBody: spec.evidence,
        situation: spec.situation, facts: spec.facts,
      }),
    });
    await placeOrder(supabaseUrl, headers, {
      marketId: market.id, outcome, side: 'buy',
      price: outcome === 'YES' ? cents : 100 - cents, qty: orderQty(config, 6),
    });
    await postComment(supabaseUrl, headers, { marketId: market.id, accountId, body: spec.comment });
  } catch (err) {
    made.error = err.message;
  }
  return made;
}

module.exports = { openMarket };
