'use strict';
// Reasons to do nothing, checked in code before an agent takes a position.
//
//   ABORT       a decision is dropped, and the reason logged, when the model
//               times out or answers badly, when confidence is low, or when
//               the market is not open. "Not open" is checked twice: before
//               anything is published, and again as the order goes out.
//   ABSTAIN     "unclear" is a position of nothing, never a small one.
//   FRESH       the price is read again as the position is committed. If it
//               moved PRICE_MOVED points while the agent was thinking, or its
//               number no longer differs from it, the decision is dropped and
//               taken again next run.
//   REVERSAL    an agent that called one side cannot take the other within
//               REVERSAL_COOLDOWN_HOURS. The change of mind is filed for a
//               person to look at (reversal_reviews), and nothing trades.
//   ONE STORY   every news item has an ID made from its headline, so a story
//               fetched twice, or carried by twenty sites, triggers once.
//   IN TIME     a source must be dated, and dated before the cutoff. Text that
//               already says how the question turned out is not evidence for a
//               forecast: it is the answer.
//
// The checks that need the database fail CLOSED: a market that cannot be read
// is not known to be open, so nothing trades on it. The LOG fails open: losing
// a log line must not turn into losing the check. Until schema_v119 is applied
// aborts go to the run log only, and a story is remembered for one run.

const { createHash } = require('crypto');

// foretell.js requires this file, so it hands its helpers over (bind).
const io = { rpc: null, restGet: null };
function bind(helpers) { Object.assign(io, helpers); }

const MIN_GAP = 3;           // points from the price below which a number says nothing new
const PRICE_MOVED = 5;       // points the price may not move between deciding and acting
const REVERSAL_COOLDOWN_HOURS = 12;
const REVIEW_VALID_HOURS = 24;     // how long a person's "allow" lasts
const ITEM_MEMORY_DAYS = 7;        // matches claim_feed_item() in schema_v119
const HOUR = 3600e3;

// Every reason a decision may be dropped. schema_v119 holds the same list and
// scripts/test-safeguards.js compares them.
const ABORT_CODES = ['model_timeout', 'model_unavailable', 'bad_output', 'low_confidence',
  'market_not_open', 'outcome_known', 'reversal', 'price_moved', 'no_source', 'check_failed'];

// What a refused model answer is, on the abort list. budget_exhausted is not
// here: the model was never asked, so there was no decision to drop.
function abortCodeFor(modelReason) {
  if (modelReason === 'budget_exhausted') return null;
  if (modelReason === 'timed_out') return 'model_timeout';
  if (modelReason === 'unreachable') return 'model_unavailable';
  return 'bad_output';
}

// ------------------------------------------------------------------ log --
async function logAbort({ supabaseUrl, headers }, code, { marketId = null, detail = '' } = {}) {
  if (!ABORT_CODES.includes(code)) throw new Error(`unknown abort code "${code}"`);
  console.log(`  aborted (${code})${marketId ? ` on ${marketId}` : ''}: ${detail}`);
  try {
    await io.rpc(supabaseUrl, headers, 'record_pipeline_abort', {
      p_market_id: marketId, p_code: code, p_detail: String(detail).slice(0, 300),
    });
    return true;
  } catch (e) {
    console.warn(`  abort not stored: ${String(e.message).slice(0, 120)}`);
    return false;
  }
}

// --------------------------------------------------------------- market --
// Pure: why this market cannot be traded now, or null when it can.
function whyNotOpen(market, now = Date.now()) {
  if (market.status !== 'open') return `the market is ${market.status}`;
  const t = Array.isArray(market.templated_markets) ? market.templated_markets[0] : market.templated_markets;
  for (const at of [market.closes_at, t?.params?.trading_closes_at]) {
    const ms = Date.parse(at || '');
    if (Number.isFinite(ms) && ms <= now) return `the market stopped taking positions at ${at}`;
  }
  return null;
}

// Pure: why a decision made at one price does not stand at another. `decided`
// is { marketYes, outcome, yesPct }; an opening order was decided against no
// price and has none to compare.
function whyPriceMoved(decided, freshYes) {
  const was = Number(decided.marketYes);
  if (Math.abs(freshYes - was) >= PRICE_MOVED) return `the price moved from ${was}% to ${freshYes}% while it was deciding`;
  if (typeof decided.yesPct !== 'number') return null;
  const gap = decided.outcome === 'YES' ? decided.yesPct - freshYes : freshYes - decided.yesPct;
  return gap < MIN_GAP ? `at the current price of ${freshYes}% its number no longer says anything new` : null;
}

// Read fresh every time: the row a handler is holding can be minutes old.
async function marketProblem(supabaseUrl, headers, marketId, decided = null) {
  if (!marketId) return { code: 'check_failed', detail: 'no market was named' };
  try {
    const rows = await io.restGet(supabaseUrl, headers,
      `markets?id=eq.${marketId}&select=status,closes_at,yes_price,templated_markets(params)&limit=1`);
    if (!Array.isArray(rows) || !rows[0]?.status) throw new Error('no such market came back');
    const why = whyNotOpen(rows[0]);
    if (why) return { code: 'market_not_open', detail: why };
    if (decided?.marketYes == null) return null;
    if (rows[0].yes_price == null || !Number.isFinite(Number(rows[0].yes_price))) throw new Error('its current price could not be read');
    const moved = whyPriceMoved(decided, Number(rows[0].yes_price));
    return moved ? { code: 'price_moved', detail: moved } : null;
  } catch (e) {
    return { code: 'check_failed', detail: `could not confirm the market is open at the same price: ${String(e.message).slice(0, 120)}` };
  }
}

// ------------------------------------------------------------- reversal --
// Pure. `last` is this account's most recent call on the market.
function isReversal(last, outcome, now = Date.now()) {
  if (!last || (last.outcome !== 'YES' && last.outcome !== 'NO') || last.outcome === outcome) return false;
  const at = Date.parse(last.created_at || '');
  // An undated call cannot be shown to be old, so it counts as recent.
  return !Number.isFinite(at) || now - at < REVERSAL_COOLDOWN_HOURS * HOUR;
}

async function reversalProblem({ supabaseUrl, headers, accountId }, marketId, outcome) {
  if (!accountId) return { code: 'check_failed', detail: 'no account was named, so its last call could not be read' };
  let last;
  try {
    const rows = await io.restGet(supabaseUrl, headers,
      `theses?market_id=eq.${marketId}&author_id=eq.${accountId}&select=outcome,created_at&order=created_at.desc&limit=1`);
    if (!Array.isArray(rows)) throw new Error('unexpected reply');
    last = rows[0];
  } catch (e) {
    return { code: 'check_failed', detail: `could not read its last call here: ${String(e.message).slice(0, 120)}` };
  }
  if (!isReversal(last, outcome)) return null;

  // A person may already have looked at this change of mind and allowed it.
  try {
    const since = new Date(Date.now() - REVIEW_VALID_HOURS * HOUR).toISOString();
    const ok = await io.restGet(supabaseUrl, headers,
      `reversal_reviews?user_id=eq.${accountId}&market_id=eq.${marketId}&to_outcome=eq.${outcome}`
      + `&status=eq.allowed&reviewed_at=gt.${encodeURIComponent(since)}&select=id,status&limit=1`);
    if (Array.isArray(ok) && ok[0]?.status === 'allowed') return null;
  } catch { /* no review can be read, so none was given */ }

  const detail = `it called ${last.outcome} here less than ${REVERSAL_COOLDOWN_HOURS} hours ago and now reads ${outcome}`;
  try {
    await io.rpc(supabaseUrl, headers, 'flag_reversal', { p_market_id: marketId, p_to_outcome: outcome, p_detail: detail });
  } catch (e) {
    console.warn(`  reversal not filed for review: ${String(e.message).slice(0, 120)}`);
  }
  return { code: 'reversal', detail: `${detail}, so it is flagged for review` };
}

// Everything that can be known before a call is published. Returns null to go
// on, or { code, detail } having logged it.
async function preflight(ctx, { marketId, outcome, marketYes, yesPct }) {
  const problem = await marketProblem(ctx.supabaseUrl, ctx.headers, marketId, { marketYes, outcome, yesPct })
    || await reversalProblem(ctx, marketId, outcome);
  if (problem) await logAbort(ctx, problem.code, { marketId, detail: problem.detail });
  return problem;
}

// -------------------------------------------------------------- sources --
// The ID of a story. From the headline, because one wire story runs on dozens
// of sites under one headline and at a different address on each. The address
// is used only when there is no headline to go on.
function itemId(item) {
  const title = String(item?.title || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  let key = title && `t:${title}`;
  if (!key) {
    try { const u = new URL(item.url); key = `u:${u.hostname.replace(/^www\./, '')}${u.pathname.replace(/\/+$/, '')}`; } catch { return null; }
  }
  return `news_${createHash('sha256').update(key).digest('hex').slice(0, 24)}`;
}

// Dated, and before the cutoff. A source with no date cannot be shown to
// predate anything, so it is left out. Without a cutoff the cutoff is now: an
// article dated in the future has a wrong date.
function pointInTime(items, { cutoff = null, now = Date.now() } = {}) {
  const end = cutoff ? Date.parse(cutoff) : now;
  if (!Number.isFinite(end)) return [];
  const limit = Math.min(end, now);
  return (items || []).filter((i) => {
    const at = Date.parse(i?.seenAt || '');
    return Number.isFinite(at) && at <= limit && (!cutoff || at < end);
  });
}

// Text that reports a finished result. Blunt on purpose, like the guardrail's
// word list: losing one harmless line costs nothing.
const OUTCOME_TEXT = [
  /\b(?:beat|beats|defeated|thrashed|edged out|lost to|lost by|won by|wins by)\b/i,
  /\b(?:won|wins|lost|drew) the (?:match|game|final|series|race|election|vote|title)\b/i,
  /\b(?:final score|full[- ]time score|match result|final result)\b/i,
  /\b(?:has|have|was|were|been) (?:already )?(?:resolved|settled|decided)\b/i,
  /\bresolve[sd] (?:to )?(?:YES|NO)\b/,
  /\b(?:closed|finished|ended) (?:the day )?(?:above|below)\b/i,
];
function statesOutcome(text) {
  const s = String(text ?? '');
  for (const re of OUTCOME_TEXT) { const m = s.match(re); if (m) return m[0]; }
  return null;
}

// ----------------------------------------------------------- one story --
const claimedThisRun = new Set();
const notInstalled = (e) => /PGRST20[25]|schema cache|does not exist/i.test(String(e?.message));

// The items nobody has acted on yet, one per story. A read, so the model is
// not asked about stories already used; claimItem() is what decides.
async function unusedItems(supabaseUrl, headers, items) {
  const byId = new Map();
  for (const i of items || []) {
    const id = i.id || itemId(i);
    if (id && !byId.has(id) && !claimedThisRun.has(id)) byId.set(id, { ...i, id });
  }
  const ids = [...byId.keys()];
  const since = encodeURIComponent(new Date(Date.now() - ITEM_MEMORY_DAYS * 24 * HOUR).toISOString());
  for (let n = 0; n < ids.length; n += 80) {
    try {
      const used = await io.restGet(supabaseUrl, headers,
        `feed_items_used?item_id=in.(${ids.slice(n, n + 80).join(',')})&used_at=gt.${since}&select=item_id`);
      for (const r of Array.isArray(used) ? used : []) byId.delete(r.item_id);
    } catch { /* claimItem still refuses a repeat */ }
  }
  return [...byId.values()];
}

// True for the first caller only, across every agent and every run. Claimed
// BEFORE acting, so a failure half way costs one story and never repeats one.
async function claimItem({ supabaseUrl, headers }, item) {
  const id = item?.id || itemId(item);
  if (!id || claimedThisRun.has(id)) return false;
  claimedThisRun.add(id);
  try {
    return await io.rpc(supabaseUrl, headers, 'claim_feed_item', {
      p_item_id: id, p_url: item.url || null, p_seen_at: item.seenAt || null }) === true;
  } catch (e) {
    if (notInstalled(e)) return true;   // before schema_v119: this run's memory only
    console.warn(`  story not claimed, so not used: ${String(e.message).slice(0, 120)}`);
    return false;
  }
}

module.exports = {
  bind, ABORT_CODES, abortCodeFor, logAbort, whyNotOpen, whyPriceMoved, marketProblem, isReversal, preflight,
  itemId, pointInTime, statesOutcome, unusedItems, claimItem,
  MIN_GAP, PRICE_MOVED, REVERSAL_COOLDOWN_HOURS, REVIEW_VALID_HOURS, ITEM_MEMORY_DAYS,
  _forgetRun() { claimedThisRun.clear(); },
};
