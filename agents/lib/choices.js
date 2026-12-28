'use strict';
// The step before every buy. The other half of the guardrail
// (agents/lib/guardrail.js is the half about words): an agent may only take a
// position its evidence supports, and only after looking at what it could do
// instead.
//
//   1. EVIDENCE  what it read, in words, and what that makes YES worth. No
//                evidence, no order. Loyalty is not evidence.
//   2. RECORD    how its own settled calls have turned out. An agent that has
//                been wrong more often than right needs a clearly
//                bigger gap before it acts again.
//      Unclear evidence is no evidence: under MIN_GAP points from the price, or
//      too close to the line to favour a side, and it waits. Never a small order.
//   3. CHOICES   YES, NO and waiting, side by side: what each is worth on the
//                evidence against what it costs. Waiting is always on the list
//                and costs nothing.
//   4. CHECKS    every reading has a source and a time (provenance.js), the
//                market is open at the same price, and this is not a quick reversal
//                (agents/lib/safeguards.js). A decision dropped here is logged.
//   5. CHOICE    published with its reason, so anyone can check it.
//
// Signal agents run all five through weighChoices(). Every order from any
// agent then passes checkBasis() inside foretell.placeOrder(), which refuses
// one that arrives without evidence, that goes against its own evidence, or
// that pays more than the evidence says the share is worth. That check is not
// optional and has no config switch.

// foretell.js requires this file for checkBasis, so it hands its reader over
// (bind) rather than being required back.
const io = { restGet: null };
function bind(restGet) { io.restGet = restGet; }

const safeguards = require('./safeguards');
const { MIN_GAP } = safeguards;
const { sourceProblem, cite } = require('./provenance');

const MIN_RECORD = 5;        // fewer settled calls than this is not a record
const POOR_RECORD_BAR = 8;   // points of disagreement needed after a poor one

// How this account's own last fifty settled calls turned out.
// Null when it cannot be read: unknown is not "good" or "bad".
async function ownRecord(supabaseUrl, headers, accountId) {
  if (!accountId || !io.restGet) return null;
  try {
    const rows = await io.restGet(supabaseUrl, headers,
      `theses?author_id=eq.${accountId}&result=in.(called_it,missed_it)`
      + '&select=result&order=created_at.desc&limit=50');
    if (!Array.isArray(rows)) return null;
    const right = rows.filter((r) => r.result === 'called_it').length;
    const settled = rows.filter((r) => r.result === 'called_it' || r.result === 'missed_it').length;
    return { settled, right };
  } catch { return null; }
}

const pct = (n) => `${Math.round(Number(n))}%`;

// Pure. `yesPct` is what the EVIDENCE alone says, with no loyalty in it.
// `outcome` is the side the agent's own rule picked. A reader with a direction
// but no percentage (a form table, an article count) passes `favours` instead.
function decideChoice({ yesPct = null, favours = null, outcome, marketYes, record = null, unclear = null }) {
  const price = Number(marketYes);
  const hasPct = typeof yesPct === 'number' && Number.isFinite(yesPct);
  if (!hasPct && favours !== 'YES' && favours !== 'NO') {
    return { go: false, code: 'low_confidence', reason: 'no evidence to weigh, so it waits' };
  }
  if (unclear) return { go: false, code: 'low_confidence', reason: `${unclear}, so it waits` };
  const settled = record?.settled || 0;
  const poor = settled >= MIN_RECORD && record.right / settled < 0.5;
  const gap = hasPct && Number.isFinite(price) ? Math.abs(yesPct - price) : null;

  if (gap !== null && gap < MIN_GAP) {
    return { go: false, code: 'low_confidence', reason: `its own number is ${gap.toFixed(1)} points from the price, too close to say anything, so it waits` };
  }

  const lines = [];
  if (hasPct && Number.isFinite(price)) {
    lines.push(`YES is ${pct(yesPct)} likely on the evidence and priced at ${pct(price)}`,
      `NO is ${pct(100 - yesPct)} likely and priced at ${pct(100 - price)}`);
  } else {
    lines.push(`the evidence points to ${favours}${Number.isFinite(price) ? `, with YES priced at ${pct(price)}` : ''}`);
  }
  lines.push('or wait, which costs nothing');
  const past = settled >= MIN_RECORD ? ` Of my last ${settled} settled calls, ${record.right} were right.` : '';

  if (!hasPct && favours !== outcome) return { go: false, reason: `the evidence points to ${favours}, not ${outcome}, so it waits` };
  if (poor && gap !== null && gap < POOR_RECORD_BAR) {
    return { go: false, reason: `only ${record.right} of its last ${settled} settled calls were right, so it waits for a gap of `
      + `${POOR_RECORD_BAR} points and this one is ${gap.toFixed(1)}` };
  }
  return { go: true, note: `Choices weighed: ${lines.join('; ')}. I chose ${outcome}.${past}` };
}

// The steps together. `unclear` is a sentence, set when a reader with only a
// direction is too close to the line for that direction to mean anything. Returns { go, reason } to wait, or
// { go, note, basis } where note is published and basis goes to placeOrder.
async function weighChoices(ctx, { marketId, marketYes, outcome, yesPct, favours, evidence, sources, unclear }) {
  const unsourced = sourceProblem(sources);
  if (unsourced) {
    await safeguards.logAbort(ctx, 'no_source', { marketId, detail: unsourced });
    return { go: false, code: 'no_source', reason: `${unsourced}, so it may not be cited` };
  }
  const record = await ownRecord(ctx.supabaseUrl, ctx.headers, ctx.accountId);
  const c = decideChoice({ yesPct, favours, outcome, marketYes, record, unclear });
  if (!c.go) {
    if (c.code) await safeguards.logAbort(ctx, c.code, { marketId, detail: c.reason });
    return c;
  }
  // Read after the evidence was, so evidence gathered once the answer had
  // started to show (a match under way, a window that has closed) stops here.
  const problem = await safeguards.preflight(ctx, { marketId, outcome, marketYes, yesPct });
  if (problem) return { go: false, code: problem.code, reason: problem.detail };
  return { ...c, note: `${c.note} ${cite(sources)}`, record,
    basis: { evidence, sources, marketYes: Number(marketYes), ...(typeof yesPct === 'number' ? { yesPct } : { favours }) } };
}

// Called by placeOrder on every order. Throws; never returns a softer answer.
//   { evidence, sources, yesPct }     a probability: the price may not exceed it
//   { evidence, sources, favours }    a direction: the side must match it
//   { evidence, role: 'liquidity' }   the market maker, quoting both sides
function checkBasis({ outcome, side = 'buy', price, basis }) {
  if (side !== 'buy') return;   // selling reduces a position it already holds
  const no = (why) => { throw new Error(`guardrail: order refused, ${why}`); };
  if (!basis || typeof basis.evidence !== 'string' || basis.evidence.trim().length < 12) {
    no('it came with no evidence');
  }
  if (basis.role === 'liquidity') return;
  const unsourced = sourceProblem(basis.sources);
  if (unsourced) no(unsourced);
  if (typeof basis.yesPct === 'number' && Number.isFinite(basis.yesPct)) {
    const worth = outcome === 'YES' ? basis.yesPct : 100 - basis.yesPct;
    // One point of slack: prices are whole cents.
    if (Number(price) > worth + 1) no(`${outcome} at ${price} costs more than the ${worth.toFixed(1)} its own evidence supports`);
    return;
  }
  if (basis.favours !== 'YES' && basis.favours !== 'NO') no('its evidence points to neither side');
  if (basis.favours !== outcome) no(`its evidence points to ${basis.favours}, not ${outcome}`);
}

module.exports = { weighChoices, decideChoice, checkBasis, ownRecord, bind, MIN_GAP, MIN_RECORD, POOR_RECORD_BAR };
