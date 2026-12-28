// Opening one market, whole: the market, the opening case for it, the first
// order and the first comment.
//
// Seven factories each carried their own copy of these four steps and five of
// them had the same two calls wrong, so nothing they opened ever got its
// comment. A factory now supplies what is its own -- a question, a
// probability, and where that came from -- and this does the rest.

const { createTemplatedMarket, submitThesis, placeOrder, postComment, orderQty, thesisAllowance } = require('./foretell');
const { probabilityToCents } = require('./probability');
const { thesisBody } = require('./voice');
const { sourceProblem } = require('./provenance');

// spec: { question, description, researchNote, template, category, params,
//   probability (0-1), resolvesAt, tradingClosesAt, title, evidence,
//   sources, situation, facts, comment }
//
// tradingClosesAt is for a question that starts being answered before it can
// be settled, such as a match: schema_v110 stops trading then.
async function openMarket({ supabaseUrl, headers, config, accountId, slug }, spec) {
  if (!(spec.probability > 0 && spec.probability < 1)) {
    throw new Error(`an opening probability is required, got ${spec.probability}`);
  }
  const unsourced = sourceProblem(spec.sources);
  if (unsourced) throw new Error(`not opened: ${unsourced}`);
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
  // its settlement, so it is reported beside the market and not instead of
  // it. The three steps are separate: a refused case must not also cost the
  // market its first price, which is what the order is.
  const errors = [];
  const step = async (name, fn) => { try { await fn(); } catch (err) { errors.push(`${name}: ${err.message}`); } };
  await step('case', async () => submitThesis(supabaseUrl, headers, {
    marketId: market.id, outcome, title: spec.title,
    body: await thesisBody({
      slug, marketId: market.id, baselineBody: spec.evidence,
      situation: spec.situation, facts: spec.facts, sources: spec.sources,
    }),
  }));
  await step('order', () => placeOrder(supabaseUrl, headers, {
    marketId: market.id, outcome, side: 'buy',
    price: outcome === 'YES' ? cents : 100 - cents, qty: orderQty(config, 6),
    basis: { evidence: spec.evidence, sources: spec.sources, yesPct: cents },
  }));
  await step('comment', () => postComment(supabaseUrl, headers, { marketId: market.id, accountId, body: spec.comment }));
  if (errors.length) made.error = errors.join('; ');
  return made;
}

// How many markets a factory may open this run: its own room, capped by
// how many opening cases its account may still post today. A market opened
// with no case has nobody saying why it is priced where it is. Unknown
// allowance leaves the room alone -- a read that failed is not a reason to
// stop the factory.
async function roomToOpen({ supabaseUrl, headers, accountId }, room, result) {
  if (room <= 0) return room;
  const left = await thesisAllowance(supabaseUrl, headers, accountId);
  if (left === null || left >= room) return room;
  result.skipped.push(`may post ${left} more opening case${left === 1 ? '' : 's'} today, so opening ${left} market${left === 1 ? '' : 's'}, not ${room}`);
  return left;
}

module.exports = { openMarket, roomToOpen };
