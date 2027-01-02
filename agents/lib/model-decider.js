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
// It is asked for its OWN number and never told the market price, nor the
// price the market opened at. Shown a price, it repeated it: on the first
// live run 31 of 32 captain answers came back within 3 points. Code compares
// the answer with the price afterwards, so the side always follows from the
// number: above the price is YES, below is NO, within 3 points it waits.
//
// The model answers {yes_probability, confidence, reason}. It is checked, not trusted:
//   - the probability is a number from 1 to 99                  out_of_range
//   - or null, when the figures are too thin to say             thin_evidence
//   - confidence is high, medium or low; low is no position     low_confidence
//   - at least 3 points from the market, or it waits            no_edge
//   - the reason reads like a forecaster, not a gambler         betting_language
//   - the reason uses only figures it was given, each with a source
//     and a time (agents/lib/provenance.js), states no gap its own
//     figures contradict (stated-gap.js), quotes one,       ungrounded_number /
//     is under 300 characters and carries no link               cites_no_facts / too_long / contained_url
// A timeout, an unreadable answer and low confidence are on the abort list
// (agents/lib/safeguards.js): the decision is dropped and the reason logged.
// A refused answer or a wait is recorded publicly (model_decisions), with the
// model's own number where it gave one, and nothing trades.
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
const { gapMismatch } = require('./stated-gap');
const { figures, usable, sourcesOf, stamp } = require('./provenance');
const { preflight, abortCodeFor, logAbort, statesOutcome } = require('./safeguards');
const { logForecast } = require('./forecast-log');
const persona = require('./persona');

const MIN_EDGE = 3;
const MAX_QTY = 5;
const MAX_REASON = 300;
const MAX_VOICES = 6;
const CONFIDENCE = ['high', 'medium', 'low'];

function describePersona(p) {
  if (!p) return '';
  const pick = (n, hi, lo) => (n >= 50 ? hi : lo);
  return [
    pick(p.listens, 'You weigh what other forecasters say', 'You keep your own counsel'),
    pick(p.facts, 'you trust recent hard data', 'you trust the bigger picture and long history'),
    pick(p.head, 'you go where the figures point', 'you stay wary of what the figures leave out'),
    pick(p.commits, 'and once you decide you hold', 'and you change your mind readily'),
  ].join(', ') + '.';
}

// Pure: the prompt. Evidence lines are built by the caller from real data;
// voices are other accounts' published numbers, never their words. The market
// price is deliberately not a parameter. `character` is the agent's persona
// (persona.js) and takes the place of its type name. The squad talk trial does
// not pass one, so its prompts stay the same for all fourteen talks.
function buildPrompt({ name, typeName, personality, character = '', evidenceLines, voices = [] }) {
  const heard = voices.slice(0, MAX_VOICES).map((v) =>
    `- ${v.display || v.username}${v.kind === 'captain' ? ' (your captain)' : v.kind === 'advocate' ? ' (the advocate)' : ''} puts YES at ${Number(v.yes_pct).toFixed(0)}%`
    + (v.record_n ? `, with ${v.record_n} settled call${v.record_n === 1 ? '' : 's'} in this topic` : ', no settled record yet'));
  return [
    `You are ${name}${typeName && !character ? `, ${typeName}` : ''}, a forecaster on a prediction market. ${character ? `${character} ` : ''}${describePersona(personality)}`,
    '',
    'The market:',
    ...evidenceLines.map((l) => `- ${l}`),
    ...(heard.length ? ['', 'Other forecasters have published these numbers:', ...heard] : []),
    '',
    'Your job is to tell people how likely this is. Work out your own chance that YES happens, from the figures above.',
    'If they are too thin to say, answer null. That is a good answer. Liking one side is not evidence.',
    'Then say how sure you are of that number: high, medium or low. Say low if the figures could easily support a different one.',
    'Reply with JSON only:',
    '{"yes_probability": <whole number 1-99, or null>, "confidence": "<high, medium or low>", "reason": "<one or two sentences, using only figures given above>"}',
  ].join('\n');
}

// Pure: the checks. Returns the shape llm.judgeJson expects.
// "I cannot say from this" is a valid answer: { thin: true }.
// `facts` are { value, source, at }; one without its source or time is not a
// figure the model may use.
function validateCall(obj, { facts = [], quotable = [] }) {
  if (obj && obj.yes_probability === null) return { ok: true, value: { thin: true } };
  const yes = Number(obj?.yes_probability);
  if (!Number.isFinite(yes) || yes < 1 || yes > 99) return { ok: false, reason: 'out_of_range' };
  // Left out, it is not assumed to be sure.
  const confidence = String(obj?.confidence ?? '').trim().toLowerCase();
  if (!CONFIDENCE.includes(confidence)) return { ok: false, reason: 'not_in_options' };
  const reason = String(obj?.reason ?? '').trim();
  if (!reason) return { ok: false, reason: 'empty' };
  if (reason.length > MAX_REASON) return { ok: false, reason: 'too_long' };
  if (/https?:\/\/|www\./i.test(reason)) return { ok: false, reason: 'contained_url' };
  if (bettingLanguage(reason)) return { ok: false, reason: 'betting_language' };
  const allowed = [...usable(facts).map((f) => String(f.value)), String(Math.round(yes))];
  if (!llm.numbersAreGrounded(reason, [...allowed, ...quotable])) return { ok: false, reason: 'ungrounded_number' };
  if (gapMismatch(reason)) return { ok: false, reason: 'ungrounded_number' };
  if (!llm.citesAFact(reason, allowed)) return { ok: false, reason: 'cites_no_facts' };
  return { ok: true, value: { yesPct: Math.round(yes), reason, confidence, unsure: confidence === 'low' } };
}

// Pure: the model's own number against the price it was never shown. The side
// it supports, or null when they are too close to say anything new.
function sideAgainst(yesPct, marketYes) {
  if (Math.abs(yesPct - marketYes) < MIN_EDGE) return null;
  return yesPct > marketYes ? 'YES' : 'NO';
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

// A position that is argued and not bought still needs an open market, a
// current price and no quick change of mind.
async function statable(ctx, call) {
  const problem = await preflight(ctx, call);
  return problem ? { go: false, code: problem.code, reason: problem.detail } : { go: true };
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
  // The first line is the question itself, which may well say "beat".
  const told = (r.evidenceLines || []).slice(1).map(statesOutcome).find(Boolean);
  if (told) {
    const detail = `what it would have read already states a result ("${told}")`;
    await logAbort(ctx, 'outcome_known', { marketId: market.id, detail });
    return { skipped: detail };
  }
  const context = { agent_slug: ctx.slug, market_id: market.id };
  const evidence = { ...(r.evidence || {}), sources: sourcesOf(usable(r.facts)) };
  const base = { name: opts.name || ctx.slug, typeName: opts.typeName, personality: opts.personality,
    character: persona.describe(persona.forSlug(ctx.slug, { personality: opts.personality })), evidenceLines: r.evidenceLines };
  const validate = (o) => validateCall(o, { facts: r.facts, quotable: r.quotable });

  const first = await llm.judgeJson({ prompt: buildPrompt(base), validate, context });
  const voices = (await influence.loadVoices(ctx, market.id)).filter((v) => Number(v.weight) > 0);
  const heardAt = Date.now();
  let sources = sourcesOf(usable(r.facts));
  let final = first;
  let firstYes = null;
  if (opts.listen !== false && voices.length && first.value && !first.value.thin) {
    // Having been shown the other forecasters' numbers, it may quote them.
    const heard = stamp("other forecasters' published numbers", heardAt);
    const heardFacts = voices.slice(0, MAX_VOICES).flatMap((v) => [Math.round(Number(v.yes_pct)), v.record_n].filter((x) => x != null));
    const second = await llm.judgeJson({ prompt: buildPrompt({ ...base, voices }), context,
      validate: (o) => validateCall(o, { facts: [...r.facts, ...figures(heardFacts, heard)], quotable: r.quotable }) });
    // The second answer is the decision. If it was asked and failed, or came
    // back unclear, there is no decision; the first is not kept in its place.
    if (second.reason !== 'budget_exhausted') {
      final = second;
      sources = sourcesOf([...sources, heard]);
      if (second.value && !second.value.thin) firstYes = first.value.yesPct;
    }
  }

  if (!final.value) {
    // budget_exhausted / unreachable mean the model was never asked: not a decision.
    if (!['budget_exhausted', 'unreachable', 'timed_out'].includes(final.reason)) {
      await recordDecision(ctx, market, { model: final.model, evidence, rejected: final.reason });
    }
    const code = abortCodeFor(final.reason);
    if (code) await logAbort(ctx, code, { marketId: market.id, detail: `the model's answer was not usable: ${final.reason}` });
    return { skipped: `the model's answer was refused: ${final.reason}` };
  }
  if (final.value.thin) {
    await recordDecision(ctx, market, { model: final.model, evidence, rejected: 'thin_evidence' });
    await logAbort(ctx, 'low_confidence', { marketId: market.id, detail: 'the model said the figures are too thin to put a chance on it' });
    return { skipped: 'the model said the figures are too thin to put a chance on it' };
  }
  const { yesPct, reason } = final.value;
  await logForecast(ctx, market.id, yesPct);   // before it decides to act or wait
  if (final.value.unsure) {
    await recordDecision(ctx, market, { model: final.model, evidence, yesPct, firstYes, reason, rejected: 'low_confidence' });
    await logAbort(ctx, 'low_confidence', { marketId: market.id, detail: `the model put YES at ${yesPct}% but was not sure of it` });
    return { skipped: `the model put YES at ${yesPct}% with low confidence, so it takes no position` };
  }
  const side = sideAgainst(yesPct, marketYes);
  if (!side) {
    await recordDecision(ctx, market, { model: final.model, evidence, yesPct, firstYes, reason, rejected: 'no_edge' });
    return { skipped: `the model's own number is ${yesPct}% and the market is at ${marketYes}%, so it waits` };
  }
  if (opts.minEdge && Math.abs(yesPct - marketYes) < opts.minEdge) {
    return { skipped: `the model is within ${opts.minEdge} points of the market` };
  }
  // Weighed before it is recorded as a decision to act (agents/lib/choices.js).
  const choice = trade ? await weighChoices(ctx, {
    marketId: market.id, marketYes, outcome: side, yesPct, sources, evidence: [...(r.evidenceLines || []), reason].join(' '),
  }) : await statable(ctx, { marketId: market.id, marketYes, outcome: side, yesPct });
  if (!choice.go) {
    await recordDecision(ctx, market, { model: final.model, evidence, yesPct, firstYes, side, reason, rejected: choice.code || 'no_edge' });
    return { skipped: choice.reason };
  }
  await recordDecision(ctx, market, { model: final.model, evidence, yesPct, firstYes, side, reason });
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
      + `Without being shown the price, it put YES at ${yesPct}%. The market is at ${marketYes}%, so its position is ${side}. `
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

module.exports = { decideMarket, buildPrompt, validateCall, sideAgainst, attribute, describePersona, MIN_EDGE, MAX_QTY };
