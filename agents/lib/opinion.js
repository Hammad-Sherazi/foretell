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
const { followedIn, disclosure } = require('./allegiance');
const influence = require('./influence');
const { weighChoices } = require('./choices');
const { stamp } = require('./provenance');
const { logForecast } = require('./forecast-log');

// read(): { skip } or { yesPct, title, evidence, sources, situation, facts, comment,
// followContext? } where yesPct is the chance of YES out of 100. followContext is
// merged over the market's params for an allegiance only (see allegiance.js),
// e.g. the companies on a board today. It runs after the re-entry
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

  // Other forecasters' published numbers move it next, by how much this
  // agent listens (config.listen, from its personality) and by how much each
  // voice has earned (agents/lib/influence.js).
  const heardAt = Date.now();
  const sway = config?.listen
    ? influence.swayReading({ reading: opinion.yesPct, voices: await influence.loadVoices(ctx, market.id), listen: config.listen })
    : null;
  const swayNote = influence.swayNote(sway);
  if (sway) opinion.yesPct = sway.after;
  // Sent before it decides, and waited for only if it acts: a crowd run states
  // about a thousand chances, most of them on the way to waiting.
  const logged = logForecast(ctx, market.id, opinion.yesPct);

  // A team or company it follows is disclosed in the thesis and never touches
  // the number. Looked up here, once, so no handler can leave it out.
  const t = market.templated_markets;
  const follows = followedIn(config?.allegiances, t?.template, { ...(t?.params || {}), ...(opinion.followContext || {}) });

  // A reading may carry a real recent move on the YES axis, which is the
  // one input the momentum disposition needs (crowd.js passes the market's
  // move since it opened).
  const call = decide({ marketYesPrice: price, evidenceYesProbability: opinion.yesPct,
    ...(Number.isFinite(opinion.recentChangePct) ? { recentChangePct: opinion.recentChangePct } : {}) },
    { minGapPct: config?.min_gap_pct });
  if (!call.act) return { skipped: call.reason };

  // What it could do instead, weighed before it buys (agents/lib/choices.js).
  const choice = await weighChoices(ctx, {
    marketId: market.id, marketYes: price, outcome: call.outcome, yesPct: opinion.yesPct, evidence: opinion.evidence,
    sources: opinion.sources && [...opinion.sources, ...(swayNote ? [stamp("other forecasters' published numbers", heardAt)] : [])],
  });
  if (!choice.go) return { skipped: choice.reason };
  await logged;   // the price beside it must not be this agent's own order

  const order = strengthToOrder(call.strength, call.outcome, opinion.yesPct, {
    maxQty: orderQty(config, 10), edgeCents: config?.edge_cents,
  });

  const pct = opinion.yesPct.toFixed(1);
  const baselineBody = `${gate.note ? `${gate.note}\n\n` : ''}${opinion.evidence} `
    + `That makes YES ${pct}% likely, against a market price of ${price}%.`
    + (swayNote ? ` ${swayNote}` : '')
    + (follows ? ` ${disclosure(follows)}` : '')
    + `\n\n${choice.note}`;
  const thesis = await submitThesis(supabaseUrl, headers, {
    title: opinion.title, marketId: market.id, outcome: call.outcome,
    body: await thesisBody({
      slug, marketId: market.id, baselineBody, disposition: config?.disposition,
      allegiance: follows,
      situation: `${opinion.situation} That puts YES at ${pct}% against a market price of ${price}%.`,
      facts: [...opinion.facts, ...factsFrom(pct, price),
        ...(swayNote ? factsFrom(sway.before.toFixed(1), sway.after.toFixed(1)) : [])],
    }),
  });
  await placeOrder(supabaseUrl, headers, {
    marketId: market.id, outcome: call.outcome, side: 'buy', price: order.price, qty: order.qty, basis: choice.basis,
  });

  const heard = await influence.publish(ctx, market.id, opinion.yesPct, sway);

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
      ...(follows ? { favours: follows } : {}),
      ...(sway && sway.total ? { swayed_from: sway.before, swayed_by: sway.events.length } : {}),
      ...(heard.error ? { record_error: heard.error } : {}),
      price: order.price, qty: order.qty, thesis_id: thesis?.id, challenge_id: challenge?.id,
    },
  };
}

module.exports = { tradeOpinion };
