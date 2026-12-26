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
//   3. CHOICES   YES, NO and waiting, side by side: what each is worth on the
//                evidence against what it costs. Waiting is always on the list
//                and costs nothing.
//   4. CHOICE    published with its reason, so anyone can check it.
//
// Signal agents run all four through weighChoices(). Every order from any
// agent then passes checkBasis() inside foretell.placeOrder(), which refuses
// one that arrives without evidence, that goes against its own evidence, or
// that pays more than the evidence says the share is worth. That check is not
// optional and has no config switch.

// foretell.js requires this file for checkBasis, so it hands its reader over
// (bind) rather than being required back.
const io = { restGet: null };
function bind(restGet) { io.restGet = restGet; }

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
function decideChoice({ yesPct = null, favours = null, outcome, marketYes, record = null }) {
  const price = Number(marketYes);
  const hasPct = typeof yesPct === 'number' && Number.isFinite(yesPct);
  if (!hasPct && favours !== 'YES' && favours !== 'NO') {
    return { go: false, reason: 'no evidence to weigh, so it waits' };
  }
  const settled = record?.settled || 0;
  const poor = settled >= MIN_RECORD && record.right / settled < 0.5;
  const gap = hasPct && Number.isFinite(price) ? Math.abs(yesPct - price) : null;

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

// The four steps together. Returns { go, reason } to wait, or
// { go, note, basis } where note is published and basis goes to placeOrder.
async function weighChoices({ supabaseUrl, headers, accountId }, { marketYes, outcome, yesPct, favours, evidence }) {
  const record = await ownRecord(supabaseUrl, headers, accountId);
  const c = decideChoice({ yesPct, favours, outcome, marketYes, record });
  if (!c.go) return c;
  return { ...c, record, basis: { evidence, ...(typeof yesPct === 'number' ? { yesPct } : { favours }) } };
}

// Called by placeOrder on every order. Throws; never returns a softer answer.
//   { evidence, yesPct }              a probability: the price may not exceed it
//   { evidence, favours }             a direction: the side must match it
//   { evidence, role: 'liquidity' }   the market maker, quoting both sides
function checkBasis({ outcome, side = 'buy', price, basis }) {
  if (side !== 'buy') return;   // selling reduces a position it already holds
  const no = (why) => { throw new Error(`guardrail: order refused, ${why}`); };
  if (!basis || typeof basis.evidence !== 'string' || basis.evidence.trim().length < 12) {
    no('it came with no evidence');
  }
  if (basis.role === 'liquidity') return;
  if (typeof basis.yesPct === 'number' && Number.isFinite(basis.yesPct)) {
    const worth = outcome === 'YES' ? basis.yesPct : 100 - basis.yesPct;
    // One point of slack: prices are whole cents.
    if (Number(price) > worth + 1) no(`${outcome} at ${price} costs more than the ${worth.toFixed(1)} its own evidence supports`);
    return;
  }
  if (basis.favours !== 'YES' && basis.favours !== 'NO') no('its evidence points to neither side');
  if (basis.favours !== outcome) no(`its evidence points to ${basis.favours}, not ${outcome}`);
}

module.exports = { weighChoices, decideChoice, checkBasis, ownRecord, bind, MIN_RECORD, POOR_RECORD_BAR };
