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
const { leanFor, applyLean } = require('./allegiance');
const influence = require('./influence');
const { weighChoices } = require('./choices');

// read(): { skip } or { yesPct, title, evidence, situation, facts, comment,
// leanContext? } where yesPct is the chance of YES out of 100. leanContext is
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
  // voice has earned (agents/lib/influence.js). Before the team lean, so
  // what it publishes for others to weigh is its evidence plus what it
  // heard, not its fandom.
  const sway = config?.listen
    ? influence.swayReading({ reading: opinion.yesPct, voices: await influence.loadVoices(ctx, market.id), listen: config.listen })
    : null;
  const swayNote = influence.swayNote(sway);
  if (sway) opinion.yesPct = sway.after;
  const published = opinion.yesPct;

  // A declared allegiance moves the reading before anything decides on it,
  // and the thesis says by how much. Applied here, once, so no handler can
  // lean without disclosing it.
  const t = market.templated_markets;
  const lean = leanFor(config?.allegiances, t?.template, { ...(t?.params || {}), ...(opinion.leanContext || {}) });
  const leaned = applyLean(opinion.yesPct, lean);
  opinion.yesPct = leaned.yesPct;

  // A reading may carry a real recent move on the YES axis, which is the
  // one input the momentum disposition needs (crowd.js passes the market's
  // move since it opened).
  const call = decide({ marketYesPrice: price, evidenceYesProbability: opinion.yesPct,
    ...(Number.isFinite(opinion.recentChangePct) ? { recentChangePct: opinion.recentChangePct } : {}) },
    { minGapPct: config?.min_gap_pct });
  if (!call.act) return { skipped: call.reason };

  // THE GUARDRAIL. Following a side may shade how far an agent goes; it may
  // never be the reason it goes at all. Asked again without the lean, the
  // evidence has to pick the same side on its own, or the agent waits.
  if (lean) {
    const alone = decide({ marketYesPrice: price, evidenceYesProbability: published,
      ...(Number.isFinite(opinion.recentChangePct) ? { recentChangePct: opinion.recentChangePct } : {}) },
      { minGapPct: config?.min_gap_pct });
    if (!alone.act || alone.outcome !== call.outcome) {
      return { skipped: `following ${lean.favours} is not evidence, and without it there is no case for ${call.outcome}` };
    }
  }
  // What it could do instead, weighed before it buys (agents/lib/choices.js).
  const choice = await weighChoices(ctx, {
    marketYes: price, outcome: call.outcome, yesPct: published, evidence: opinion.evidence,
  });
  if (!choice.go) return { skipped: choice.reason };

  const order = strengthToOrder(call.strength, call.outcome, opinion.yesPct, {
    maxQty: orderQty(config, 10), edgeCents: config?.edge_cents,
  });

  // Never more than the evidence alone says the share is worth.
  const worth = Math.round(call.outcome === 'YES' ? published : 100 - published);
  order.price = Math.max(1, Math.min(order.price, worth));

  const pct = opinion.yesPct.toFixed(1);
  const baselineBody = `${gate.note ? `${gate.note}\n\n` : ''}${opinion.evidence} `
    + `That makes YES ${pct}% likely, against a market price of ${price}%.`
    + (swayNote ? ` ${swayNote}` : '')
    + (leaned.disclosure ? ` ${leaned.disclosure}` : '')
    + `\n\n${choice.note}`;
  const thesis = await submitThesis(supabaseUrl, headers, {
    title: opinion.title, marketId: market.id, outcome: call.outcome,
    body: await thesisBody({
      slug, marketId: market.id, baselineBody, disposition: config?.disposition,
      allegiance: lean ? lean.favours : null,
      situation: `${opinion.situation} That puts YES at ${pct}% against a market price of ${price}%.`,
      facts: [...opinion.facts, ...factsFrom(pct, price),
        ...(swayNote ? factsFrom(sway.before.toFixed(1), sway.after.toFixed(1)) : []),
        ...(lean ? factsFrom(Math.abs(lean.pts), leaned.raw.toFixed(1)) : [])],
    }),
  });
  await placeOrder(supabaseUrl, headers, {
    marketId: market.id, outcome: call.outcome, side: 'buy', price: order.price, qty: order.qty, basis: choice.basis,
  });

  const heard = await influence.publish(ctx, market.id, published, sway);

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
      ...(lean ? { lean_pts: lean.pts, favours: lean.favours } : {}),
      ...(sway && sway.total ? { swayed_from: sway.before, swayed_by: sway.events.length } : {}),
      ...(heard.error ? { record_error: heard.error } : {}),
      price: order.price, qty: order.qty, thesis_id: thesis?.id, challenge_id: challenge?.id,
    },
  };
}

module.exports = { tradeOpinion };
