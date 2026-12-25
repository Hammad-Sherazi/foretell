// What a signal agent does with one market once it has its own probability.
//
// The older signal handlers each carry their own copy of these steps: gate,
// decide, publish, order, comment, challenge. That is how a flat price of 55
// came to live in six files. A new agent supplies the one thing that is its
// own, a reading, and this does the rest the same way every time.
//
// It chooses nothing itself. dispositions.js decides whether, which side and
// how strongly, from the reading and the market's price.

const {
  submitThesis, placeOrder, reentryCheck, opposingPublishedThesis, createChallenge,
  postComment, banterTarget, orderQty,
} = require('./foretell');
const { DISPOSITIONS, strengthToOrder } = require('./dispositions');
const { thesisBody, factsFrom } = require('./voice');

// read(): { skip } or { yesPct, title, evidence, situation, facts, comment }
// where yesPct is the chance of YES out of 100. It runs after the re-entry
// gate so a market we may not trade costs no request.
async function tradeOpinion(ctx, market, read) {
  const { supabaseUrl, headers, config, accountId, slug } = ctx;
  const decide = DISPOSITIONS[config?.disposition ?? 'contrarian'];
  if (!decide) throw new Error(`unknown disposition "${config?.disposition}"`);

  const gate = await reentryCheck(supabaseUrl, headers, market.id, accountId, market.yes_price, {
    minMovePts: config?.reentry_move_pts, maxEntries: config?.max_entries_per_market,
  });
  if (!gate.allow) return { skipped: gate.reason };

  // Rejected before conversion: Number(null) is 0, and 0 is a price.
  const price = market.yes_price == null || market.yes_price === '' ? NaN : Number(market.yes_price);
  if (!Number.isFinite(price)) return { skipped: 'no readable market price' };

  const opinion = await read();
  if (opinion.skip) return { skipped: opinion.skip };
  if (!(opinion.yesPct >= 0 && opinion.yesPct <= 100)) {
    throw new Error(`reading is ${opinion.yesPct}, not a chance out of 100`);
  }

  const call = decide({ marketYesPrice: price, evidenceYesProbability: opinion.yesPct },
    { minGapPct: config?.min_gap_pct });
  if (!call.act) return { skipped: call.reason };
  const order = strengthToOrder(call.strength, call.outcome, opinion.yesPct, {
    maxQty: orderQty(config, 10), edgeCents: config?.edge_cents,
  });

  const pct = opinion.yesPct.toFixed(1);
  const baselineBody = `${gate.note ? `${gate.note}\n\n` : ''}${opinion.evidence} `
    + `That makes YES ${pct}% likely, against a market price of ${price}%.`;
  const thesis = await submitThesis(supabaseUrl, headers, {
    title: opinion.title, marketId: market.id, outcome: call.outcome,
    body: await thesisBody({
      slug, marketId: market.id, baselineBody, disposition: config?.disposition,
      situation: `${opinion.situation} That puts YES at ${pct}% against a market price of ${price}%.`,
      facts: [...opinion.facts, ...factsFrom(pct, price)],
    }),
  });
  await placeOrder(supabaseUrl, headers, {
    marketId: market.id, outcome: call.outcome, side: 'buy', price: order.price, qty: order.qty,
  });

  const target = await banterTarget(supabaseUrl, headers, market.id, accountId, call.outcome);
  await postComment(supabaseUrl, headers, {
    marketId: market.id, accountId,
    body: `${opinion.comment} I make YES ${pct}% against ${price}% here, so I am on ${call.outcome}.`
      + (target ? ` (${target.clue})` : ''),
  });

  let challenge = null;
  if (Math.abs(opinion.yesPct - price) >= (config?.challenge_gap_pct ?? 12)) {
    const other = await opposingPublishedThesis(supabaseUrl, headers, market.id, call.outcome, accountId);
    if (other) {
      challenge = await createChallenge(supabaseUrl, headers, {
        marketId: market.id, challengedId: other.author_id,
        challengedOutcome: call.outcome === 'YES' ? 'NO' : 'YES', challengedThesisId: other.id,
      });
    }
  }
  return {
    reacted: {
      market_id: market.id, outcome: call.outcome, yes_pct: Number(pct), market_pct: price,
      price: order.price, qty: order.qty, thesis_id: thesis?.id, challenge_id: challenge?.id,
    },
  };
}

module.exports = { tradeOpinion };
