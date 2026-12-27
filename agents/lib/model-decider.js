'use strict';
// The one place a language model's call becomes a position.
//
// Everywhere else in agents/ the model only writes a sentence, picks from a
// list or pulls out a name, and dispositions.js decides. This module is the
// deliberate exception, used only by MODEL AGENTS (agent_personas.kind =
// 'model'): the Cricket Judge, the squad captains, and the advocate's
// positions. It exists to answer a real question on the scoreboard: does a
// model making its own calls beat a rule reading the same evidence?
//
// The model answers {yes_probability, side, reason}. It is checked, not
// trusted:
//   - the probability is a whole number from 1 to 99            out_of_range
//   - buying YES needs P(YES) above the market price, NO below  incoherent
//   - at least 3 points from the market, or it waits            no_edge
//   - the reason reads like a forecaster, not a gambler         betting_language
//   - the reason uses only figures it was given, quotes one,    ungrounded_number /
//     is under 300 characters and carries no link               cites_no_facts / too_long / contained_url
// A refused answer is recorded publicly (model_decisions) and nothing trades.
//
// Positions are small by construction: at most 5 shares, at the model's own
// stated chance, so the price paid IS the forecast it is scored on.
//
// It is persuadable, and that is measured: when other forecasters have
// published numbers on the market, it decides once on the evidence alone
// and again having heard them, and the difference is recorded against the
// voices that moved it (influence_events). Only published numbers from
// verified accounts reach the prompt; free text from the board never does.

const llm = require('./llm');
const { rpc, submitThesis, placeOrder, postComment, reentryCheck } = require('./foretell');
const influence = require('./influence');
const { weighChoices } = require('./choices');
const { bettingLanguage } = require('./guardrail');

const MIN_EDGE = 3;
const MAX_QTY = 5;
const MAX_REASON = 300;
const MAX_VOICES = 6;

function describePersona(p) {
  if (!p) return '';
  const pick = (n, hi, lo) => (n >= 50 ? hi : lo);
  return [
    pick(p.listens, 'You weigh what other forecasters say', 'You keep your own counsel'),
    pick(p.facts, 'you trust recent hard data', 'you trust the bigger picture and long history'),
    pick(p.head, 'you decide with your head', 'you let your heart count'),
    pick(p.commits, 'and once you decide you hold', 'and you change your mind readily'),
  ].join(', ') + '.';
}

// Pure: the prompt. Evidence lines are built by the caller from real data;
// voices are other accounts' published numbers, never their words.
function buildPrompt({ name, typeName, personality, evidenceLines, marketYes, voices = [] }) {
  const heard = voices.slice(0, MAX_VOICES).map((v) =>
    `- ${v.display || v.username}${v.kind === 'captain' ? ' (your captain)' : v.kind === 'advocate' ? ' (the advocate)' : ''} puts YES at ${Number(v.yes_pct).toFixed(0)}%`
    + (v.record_n ? `, with ${v.record_n} settled call${v.record_n === 1 ? '' : 's'} in this topic` : ', no settled record yet'));
  return [
    `You are ${name}${typeName ? `, ${typeName}` : ''}, a forecaster on a prediction market. ${describePersona(personality)}`,
    '',
    'The market:',
    ...evidenceLines.map((l) => `- ${l}`),
    `- The market price puts YES at ${marketYes}%.`,
    ...(heard.length ? ['', 'Other forecasters have published these numbers:', ...heard] : []),
    '',
    'Your job is to tell people how likely this is. First weigh your choices:',
    `- YES, if the evidence makes it more likely than ${marketYes}%.`,
    `- NO, if the evidence makes it less likely than ${marketYes}%.`,
    `- WAIT, if the evidence is thin or you are within ${MIN_EDGE} points of ${marketYes}%. Waiting is a good answer.`,
    'Liking one side is not evidence. Reply with JSON only:',
    '{"yes_probability": <whole number 1-99, your chance that YES happens>, "side": "YES", "NO" or "WAIT", "reason": "<one or two sentences, using only figures given above>"}',
  ].join('\n');
}

// Pure: the checks. Returns the shape llm.judgeJson expects.
function validateCall(obj, { marketYes, facts = [] }) {
  const yes = Number(obj?.yes_probability);
  if (!Number.isFinite(yes) || yes < 1 || yes > 99) return { ok: false, reason: 'out_of_range' };
  const side = String(obj?.side || '').toUpperCase();
  if (side === 'WAIT') return { ok: false, reason: 'no_edge' };
  if (side !== 'YES' && side !== 'NO') return { ok: false, reason: 'bad_json' };
  const reason = String(obj?.reason ?? '').trim();
  if (!reason) return { ok: false, reason: 'empty' };
  if (reason.length > MAX_REASON) return { ok: false, reason: 'too_long' };
  if (/https?:\/\/|www\./i.test(reason)) return { ok: false, reason: 'contained_url' };
  if (bettingLanguage(reason)) return { ok: false, reason: 'betting_language' };
  const allowed = [...facts.map(String), String(Math.round(yes)), String(marketYes)];
  if (!llm.numbersAreGrounded(reason, allowed)) return { ok: false, reason: 'ungrounded_number' };
  if (!llm.citesAFact(reason, allowed)) return { ok: false, reason: 'cites_no_facts' };
  if ((side === 'YES' && yes <= marketYes) || (side === 'NO' && yes >= marketYes)) return { ok: false, reason: 'incoherent' };
  if (Math.abs(yes - marketYes) < MIN_EDGE) return { ok: false, reason: 'no_edge' };
  return { ok: true, value: { yesPct: Math.round(yes), side, reason } };
}

// Pure: which voices moved the model, and by how much each. The move from
// its first answer to its second is shared among the voices on the side it
// moved toward, by weight and distance.
function attribute(firstYes, finalYes, voices) {
  const delta = finalYes - firstYes;
  if (Math.abs(delta) < 1) return [];
  const toward = voices.filter((v) => Math.sign(Number(v.yes_pct) - firstYes) === Math.sign(delta) && Number(v.weight) > 0);
  const mass = toward.reduce((s, v) => s + Number(v.weight) * Math.abs(Number(v.yes_pct) - firstYes), 0);
  if (!mass) return [];
  return toward.map((v) => ({
    speaker_id: v.speaker_id, kind: v.kind, weight: Number(v.weight), capped: false,
    shift: Math.round((delta * Number(v.weight) * Math.abs(Number(v.yes_pct) - firstYes) / mass) * 100) / 100,
  })).filter((e) => Math.abs(e.shift) >= 0.05);
}

const clampShift = (d) => Math.max(-15, Math.min(15, d));

async function recordDecision(ctx, market, { model, evidence, yesPct, firstYes, side, reason, rejected }) {
  try {
    await rpc(ctx.supabaseUrl, ctx.headers, 'record_model_decision', {
      p_market_id: market.id, p_model: model || null, p_evidence: evidence || {},
      p_yes_pct: yesPct ?? null, p_first_yes_pct: firstYes ?? null, p_side: side || null,
      p_reason: reason || null, p_reject_reason: rejected || null,
    });
  } catch (e) { /* schema_v117 not applied: the trade still stands on its own record */ }
}

// One market, decided by the model. `read` supplies the evidence:
// { evidenceLines, facts, evidence, title }. Returns { reacted } or { skipped }.
async function decideMarket(ctx, market, read, opts = {}) {
  const { supabaseUrl, headers, accountId, config = {} } = ctx;
  const marketYes = Number(market.yes_price);
  if (!Number.isFinite(marketYes)) return { skipped: 'no readable market price' };
  // trade: false is the advocate: it states a position and argues it, and
  // never buys. Its re-entry is governed by its own daily limit instead.
  const trade = opts.trade !== false;
  const gate = trade ? await reentryCheck(supabaseUrl, headers, market.id, accountId, marketYes, {
    minMovePts: config.reentry_move_pts, maxEntries: config.max_entries_per_market,
  }) : { allow: true, note: null };
  if (!gate.allow) return { skipped: gate.reason };
  if (!llm.available()) return { skipped: 'no model configured' };

  const r = await read();
  if (r.skip) return { skipped: r.skip };
  const context = { agent_slug: ctx.slug, market_id: market.id };
  const base = { name: opts.name || ctx.slug, typeName: opts.typeName, personality: opts.personality,
    evidenceLines: r.evidenceLines, marketYes };
  const validate = (o) => validateCall(o, { marketYes, facts: r.facts });

  const first = await llm.judgeJson({ prompt: buildPrompt(base), validate, context });
  const voices = (await influence.loadVoices(ctx, market.id)).filter((v) => Number(v.weight) > 0);
  let final = first;
  let firstYes = null;
  if (opts.listen !== false && voices.length && first.value) {
    // Having been shown the other forecasters' numbers, it may quote them.
    const heardFacts = voices.slice(0, MAX_VOICES).flatMap((v) => [Math.round(Number(v.yes_pct)), v.record_n].filter((x) => x != null));
    const second = await llm.judgeJson({ prompt: buildPrompt({ ...base, voices }), context,
      validate: (o) => validateCall(o, { marketYes, facts: [...r.facts, ...heardFacts] }) });
    if (second.value) { firstYes = first.value.yesPct; final = second; }
  }

  if (!final.value) {
    // budget_exhausted / unreachable mean the model was never asked: not a decision.
    if (!['budget_exhausted', 'unreachable', 'timed_out'].includes(final.reason)) {
      await recordDecision(ctx, market, { model: final.model, evidence: r.evidence, rejected: final.reason });
    }
    return { skipped: `the model's answer was refused: ${final.reason}` };
  }
  const { yesPct, side, reason } = final.value;
  if (opts.minEdge && Math.abs(yesPct - marketYes) < opts.minEdge) {
    return { skipped: `the model is within ${opts.minEdge} points of the market` };
  }
  // Weighed before it is recorded as a decision to act (agents/lib/choices.js).
  const choice = trade ? await weighChoices(ctx, {
    marketYes, outcome: side, yesPct, evidence: [...(r.evidenceLines || []), reason].join(' '),
  }) : null;
  if (choice && !choice.go) {
    await recordDecision(ctx, market, { model: final.model, evidence: r.evidence, rejected: 'no_edge' });
    return { skipped: choice.reason };
  }
  await recordDecision(ctx, market, { model: final.model, evidence: r.evidence, yesPct, firstYes, side, reason });
  if (!trade) {
    const heard = await influence.publish(ctx, market.id, yesPct, null);
    return { stated: { market_id: market.id, outcome: side, yes_pct: yesPct, market_pct: marketYes, reason, model: final.model,
      ...(heard.error ? { record_error: heard.error } : {}) } };
  }

  const sidePct = side === 'YES' ? yesPct : 100 - yesPct;
  const qty = Math.min(MAX_QTY, Math.max(1, Number(config.order_qty) || MAX_QTY));
  const moved = firstYes != null && Math.abs(yesPct - firstYes) >= 1
    ? ` Having seen other forecasters' numbers it moved from ${firstYes}% to ${yesPct}%.` : '';
  const thesis = await submitThesis(supabaseUrl, headers, {
    title: (r.title || `Model call: ${market.question}`).slice(0, 140), marketId: market.id, outcome: side,
    body: `${gate.note ? `${gate.note}\n\n` : ''}Decided by a language model (${final.model || 'model'}), not by a fixed rule. `
      + `It puts YES at ${yesPct}% against a market price of ${marketYes}%, so its position is ${side}. `
      + `Its reason: ${reason}${moved}\n\n${choice.note}`,
  });
  await placeOrder(supabaseUrl, headers, { marketId: market.id, outcome: side, side: 'buy', price: Math.max(1, Math.min(99, sidePct)), qty, basis: choice.basis });

  const events = firstYes != null ? attribute(firstYes, yesPct, voices) : [];
  const heard = await influence.publish(ctx, market.id, yesPct,
    events.length ? { before: firstYes, after: firstYes + clampShift(yesPct - firstYes), events } : null);
  await postComment(supabaseUrl, headers, {
    marketId: market.id, accountId,
    body: `Model call: YES ${yesPct}% against ${marketYes}%, so ${side}. ${reason}`.slice(0, 600),
  });
  return {
    reacted: {
      market_id: market.id, outcome: side, yes_pct: yesPct, market_pct: marketYes, model: final.model,
      price: sidePct, qty, thesis_id: thesis?.id,
      ...(firstYes != null ? { first_yes_pct: firstYes, swayed_by: events.length } : {}),
      ...(heard.error ? { record_error: heard.error } : {}),
    },
  };
}

module.exports = { decideMarket, buildPrompt, validateCall, attribute, describePersona, MIN_EDGE, MAX_QTY };
