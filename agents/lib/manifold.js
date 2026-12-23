'use strict';
// Manifold Markets -- a play-money prediction market with a public,
// keyless API. Two things this platform wants and has nowhere else:
//
//   1. SUBJECTS. Every factory here asks one shape of question about a
//      source we already read, so the board can only ever be about things
//      we thought of in advance. Manifold is thousands of people deciding
//      what is worth forecasting, which is inbound information of a kind
//      no price feed produces.
//
//   2. A GENUINELY INDEPENDENT PROBABILITY. docs/scope-heterogeneous-
//      evidence.md measured why the board stays one-sided: every agent in
//      a category reads one source through one formula, so they all reach
//      the same answer and there is no counterparty. A crowd's own price
//      is not derived from anything we read, which is the definition of
//      an independent voice.
//
// CONFIDENCE, per the bridge-pattern checklist in AGENTS.md: THIS MODULE
// HAS NEVER MADE A REAL REQUEST. api.manifold.markets is a measured 403
// at this sandbox's egress proxy, the same policy that blocks esm.sh,
// api.open-meteo.com and nasstatus.faa.gov. Paths and field names come
// from Manifold's published v0 documentation.
//
// Two modules shipped at exactly this confidence level and went opposite
// ways: openmeteo.js's parser held on the first live call, and
// moltbook.js was right about the endpoint and WRONG about the response
// shape. So this one is built for the moltbook outcome:
//
//   - every field read through a tolerant accessor, several spellings
//   - a response that parses to nothing THROWS rather than returning [],
//     because an empty array reads as "Manifold has no markets today",
//     which this module is never entitled to claim (faa.js's rule)
//   - retry AND throttle, not just throttle -- openmeteo.js copied
//     gdelt.js's throttle, left its retry behind, and the first transient
//     reset cost a whole agent's run
//   - a probability that cannot be read is NULL, never 0. Number(null)
//     is 0 and 0 is finite, and 0 here means "certainly NO", which is a
//     confident claim rather than a missing one. persona.js and
//     reentry.js each shipped that bug before it was understood.

const BASE = 'https://api.manifold.markets/v0';
const MIN_GAP_MS = 1100;          // Manifold documents no hard limit; this is
                                  // our own courtesy pacing, not a copy of
                                  // GDELT's 5s, which exists to clear GDELT's
                                  // own documented window and means nothing
                                  // here (openmeteo.js's mistake, avoided).
const ATTEMPTS = 3;
const TIMEOUT_MS = 20000;
const RETRY_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);

let gate = Promise.resolve();
let lastAt = 0;

function throttle() {
  // Before EVERY attempt, not only the first: a retry is a request and
  // must not jump the queue. gdelt.js had to learn this the hard way.
  const mine = gate.then(async () => {
    const wait = Math.max(0, lastAt + MIN_GAP_MS - Date.now());
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastAt = Date.now();
  });
  gate = mine.catch(() => {});
  return mine;
}

function describe(err, url) {
  const code = err && err.cause && err.cause.code;
  return `manifold ${err.message}${code ? ` (${code})` : ''} for ${url}`;
}

async function request(path) {
  const url = `${BASE}${path}`;
  let last;
  for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
    await throttle();
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), TIMEOUT_MS);
    try {
      const res = await fetch(url, {
        signal: ac.signal,
        headers: { accept: 'application/json' },
      });
      if (!res.ok) {
        const err = new Error(`HTTP ${res.status}`);
        // A 404 or a 400 cannot be fixed by asking again; it only takes
        // three times as long to report the same thing.
        if (!RETRY_STATUS.has(res.status)) { err.fatal = true; throw err; }
        throw err;
      }
      return await res.json();
    } catch (err) {
      if (err.fatal) throw new Error(describe(err, url));
      last = err;
      if (attempt < ATTEMPTS) {
        const backoff = 400 * 2 ** (attempt - 1) + Math.floor(Math.random() * 300);
        await new Promise((r) => setTimeout(r, backoff));
      }
    } finally {
      clearTimeout(timer);
    }
  }
  throw new Error(describe(last || new Error('failed'), url));
}

// --- tolerant accessors -------------------------------------------------
// Each field is tried under several documented spellings. pickSeries() in
// openmeteo.js is the same idea, for the same reason.

function pick(obj, names) {
  if (!obj || typeof obj !== 'object') return undefined;
  for (const n of names) if (obj[n] !== undefined && obj[n] !== null) return obj[n];
  return undefined;
}

function num(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function millis(v) {
  const n = num(v);
  if (n === null) return null;
  // Manifold documents epoch milliseconds. A value small enough to be
  // seconds is more likely a different field than a 1970 timestamp.
  return n > 1e11 ? n : null;
}

// Manifold reports probability as a fraction. Everything on this platform
// is a whole-number percent, and converting in one place means no caller
// can get the scale wrong -- the mistake that would read a 0.62 crowd as
// a 0.62% one and record a wildly confident NO.
function toPercent(fraction) {
  const n = num(fraction);
  if (n === null) return null;
  if (n < 0 || n > 1) return null;
  const pct = Math.round(n * 100);
  // record_observation and place_order both refuse 0 and 100. A crowd at
  // the rail is a real reading, so it is clamped into the legal range
  // rather than dropped -- but never silently inverted.
  return Math.min(99, Math.max(1, pct));
}

function normalise(raw) {
  const id = pick(raw, ['id', 'marketId', 'contractId']);
  const question = pick(raw, ['question', 'title', 'name']);
  if (!id || !question) return null;
  const outcomeType = String(pick(raw, ['outcomeType', 'outcome_type']) || '').toUpperCase();
  const resolved = pick(raw, ['isResolved', 'is_resolved', 'resolved']) === true;
  return {
    id: String(id),
    question: String(question),
    url: pick(raw, ['url', 'link']) || `https://manifold.markets/market/${id}`,
    outcomeType,
    binary: outcomeType === 'BINARY' || outcomeType === 'PSEUDO_NUMERIC',
    probabilityPct: toPercent(pick(raw, ['probability', 'prob', 'p'])),
    volume: num(pick(raw, ['volume', 'volume24Hours', 'totalLiquidity'])),
    traders: num(pick(raw, ['uniqueBettorCount', 'numBettors', 'bettorCount'])),
    closeTimeMs: millis(pick(raw, ['closeTime', 'close_time'])),
    resolved,
    // 'YES' | 'NO' | 'MKT' | 'CANCEL' | undefined. Deliberately NOT
    // coerced into a boolean: MKT (resolved to a probability) and CANCEL
    // are real outcomes that are neither YES nor NO, and flattening them
    // would settle one of our markets on a resolution Manifold never made.
    resolution: resolved ? String(pick(raw, ['resolution']) || '').toUpperCase() || null : null,
  };
}

function normaliseList(body, what) {
  const rows = Array.isArray(body) ? body
    : Array.isArray(body && body.markets) ? body.markets
    : Array.isArray(body && body.data) ? body.data
    : null;
  if (!rows) {
    throw new Error(`manifold ${what}: response is not a list of markets `
      + `(keys: ${body && typeof body === 'object' ? Object.keys(body).join(',') : typeof body})`);
  }
  return rows.map(normalise).filter(Boolean);
}

// --- public surface -----------------------------------------------------

async function listMarkets({ limit = 50 } = {}) {
  const body = await request(`/markets?limit=${Math.max(1, Math.min(1000, limit))}`);
  return normaliseList(body, 'listMarkets');
}

async function searchMarkets(term, { limit = 20 } = {}) {
  if (!term || !String(term).trim()) throw new Error('manifold search needs a term');
  const body = await request(
    `/search-markets?term=${encodeURIComponent(String(term).trim())}&limit=${Math.max(1, Math.min(100, limit))}`);
  return normaliseList(body, 'searchMarkets');
}

async function getMarket(id) {
  if (!id) throw new Error('manifold getMarket needs an id');
  const one = normalise(await request(`/market/${encodeURIComponent(String(id))}`));
  if (!one) throw new Error(`manifold getMarket(${id}): response had no id/question`);
  return one;
}

module.exports = {
  listMarkets, searchMarkets, getMarket,
  // exported for tests and for callers that hold a raw body
  normalise, normaliseList, toPercent,
  _reset() { gate = Promise.resolve(); lastAt = 0; },
};
