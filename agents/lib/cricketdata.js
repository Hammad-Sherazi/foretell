'use strict';
// CricketData.org (api.cricapi.com) -- a SECOND provider, used as a
// settlement cross-check and deliberately not as a feed.
//
// WHY IT IS NOT THE SIGNAL'S SOURCE, which is the first thing a reader
// will ask. The free plan is 100 requests/day. cricket-signal builds a
// concession record from ~20 historical fixtures per market across up to
// 4 markets -- ~80 calls in ONE run, hourly. That does not fit, and
// pretending it does would mean an agent that works for one run a day
// and silently reports a quota error for the other twenty-three.
//
// What DOES fit is one call per market resolution: a handful a day, on
// the one operation where a wrong answer moves real balances and writes
// a permanent forecast_scores row. This codebase's worst bug was a
// resolver settling backwards for weeks, so a second, independent read
// of the number a market settles on is worth more than the book-side
// independence it cannot buy.
//
// SO CRICKET IS STILL ONE SOURCE FOR THE BOOK. Both the factory's read
// and the signal's read come from Sportmonks, and
// scripts/test-handler-lanes.js is right not to count the category as
// two-sided. This closes a settlement risk, not that gap. Said plainly
// rather than let a cross-check be mistaken for independence.
//
// CONFIDENCE: this client HAS NEVER MADE A REAL REQUEST --
// api.cricapi.com is unreachable from the build sandbox, the same egress
// policy that blocks esm.sh, cricket.sportmonks.com and
// api.the-odds-api.com. Endpoint paths and response shape are from the
// provider's published docs. Two files have shipped at exactly this
// confidence level and gone opposite ways: openmeteo.js's parser held on
// the first live call, and moltbook.js was right about the endpoint and
// wrong about the shape. So this one takes gdelt.js's RETRY as well as
// its throttle -- openmeteo.js copied the throttle and left the retry
// behind, and the first transient reset cost a whole agent's run.

const { fetchWithTimeout } = require('./http');

const BASE = 'https://api.cricapi.com/v1';
const MIN_GAP_MS = 1100;
const TIMEOUT_MS = 20000;
const ATTEMPTS = 3;

// Statuses that mean "not now". 401/403 mean the key is wrong and 404
// means the path is wrong -- asking three times cannot fix either, it
// only takes three times as long to report the same thing. Same
// mechanism gdelt.js and openmeteo.js use.
const RETRYABLE = new Set([429, 500, 502, 503, 504]);

let lastRequestAt = 0;
let chain = Promise.resolve();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function describe(err, url) {
  const safe = String(url).replace(/apikey=[^&]*/i, 'apikey=***');
  const cause = err?.cause?.code ? ` (${err.cause.code})` : '';
  return `cricketdata fetch failed${cause} for ${safe}`;
}

// Serialised module-wide, then spaced. A retry IS a request and must not
// jump the queue -- gdelt.js's own correction after the ecosystem scout
// lost nine of eleven entities to a compliant-looking cadence.
async function get(path, params) {
  const run = async () => {
    const qs = new URLSearchParams(params).toString();
    const url = `${BASE}/${path}?${qs}`;
    let lastErr = null;

    for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
      const wait = Math.max(0, MIN_GAP_MS - (Date.now() - lastRequestAt));
      if (wait) await sleep(wait);
      lastRequestAt = Date.now();

      let res;
      try {
        res = await fetchWithTimeout(url, { timeoutMs: TIMEOUT_MS });
      } catch (err) {
        lastErr = new Error(describe(err, url));
        // A network failure is retryable: one dead connection is not an
        // outage, and openmeteo.js learned that from a real run where
        // the very next call a second later succeeded.
        if (attempt < ATTEMPTS) { await sleep(400 * attempt + Math.random() * 300); continue; }
        throw lastErr;
      }

      if (!res.ok) {
        const body = (await res.text().catch(() => '')).slice(0, 200);
        const err = new Error(`cricketdata ${res.status} for ${path}: ${body}`);
        if (!RETRYABLE.has(res.status)) { err.fatal = true; throw err; }
        lastErr = err;
        if (attempt < ATTEMPTS) { await sleep(400 * attempt + Math.random() * 300); continue; }
        throw err;
      }

      const json = await res.json().catch(() => null);
      // Its own envelope carries a status independent of the HTTP code --
      // a 200 with status:"failure" is how it reports a bad key or an
      // exhausted quota.
      if (json?.status && json.status !== 'success') {
        const err = new Error(`cricketdata said ${json.status}: ${String(json.reason || '').slice(0, 160)}`);
        err.fatal = true;
        throw err;
      }
      if (!json || !('data' in json)) {
        // NOT an empty result. Returning [] here would read as "this
        // match has no scorecard", which is a claim this function is
        // never entitled to make. faa.js's rule.
        throw new Error(`cricketdata: no data key for ${path} (keys: ${Object.keys(json || {}).join(', ')})`);
      }
      return json;
    }
    throw lastErr || new Error(`cricketdata: ${path} failed`);
  };

  chain = chain.then(run, run);
  return chain;
}

// How much of today's 100 is left, as the provider itself reports it.
// Worth surfacing rather than discovering at the point of failure: a
// resolver that knows it has no budget can say so instead of throwing.
function quotaFrom(json) {
  const info = json?.info || {};
  const used = Number(info.hitsToday);
  const limit = Number(info.hitsLimit);
  if (!Number.isFinite(used) || !Number.isFinite(limit)) return null;
  return { used, limit, remaining: Math.max(0, limit - used) };
}

// The provider's own list of recent and current matches. ONE call serves
// every market a run resolves -- the 100/day budget is the entire reason
// this is a cross-check and not a feed, so fetching this inside a
// per-market loop would spend it exactly the way the design avoids.
async function matches({ apiKey, offset = 0 }) {
  if (!apiKey) throw new Error('cricketdata: no api key');
  const json = await get('matches', { apikey: apiKey, offset: String(offset) });
  const data = Array.isArray(json.data) ? json.data : [];
  return { matches: data, quota: quotaFrom(json) };
}

async function matchScorecard({ apiKey, matchId }) {
  if (!apiKey) throw new Error('cricketdata: no api key');
  if (!matchId) throw new Error('cricketdata: no match id');
  const json = await get('match_scorecard', { apikey: apiKey, id: matchId });
  return { raw: json.data, quota: quotaFrom(json) };
}

// Find this provider's own id for a fixture, by date and the two sides.
// The two providers do not share ids, so a cross-check has to match the
// match before it can compare a number -- and a WRONG match compared
// confidently is worse than no cross-check at all, which is why this
// returns null rather than a best guess.
function matchIdFor(matches, { date, teamNames = [] }) {
  if (!Array.isArray(matches) || !teamNames.length) return null;
  const want = teamNames
    .map((n) => String(n || '').toLowerCase().replace(/[^a-z0-9 ]/g, '').trim())
    .filter(Boolean);
  if (want.length < 2) return null;

  const hits = matches.filter((m) => {
    if (date && !String(m?.dateTimeGMT || m?.date || '').startsWith(date)) return false;
    const names = (m?.teams || []).map((t) => String(t).toLowerCase().replace(/[^a-z0-9 ]/g, ''));
    // Both sides must appear. A token prefix of 3+ characters matches
    // "Man United" to "Manchester United" without matching "Manchester
    // City" to it -- teammatch.js's rule, and the derby problem is just
    // as real in cricket ("Sydney Sixers" vs "Sydney Thunder").
    return want.every((w) => names.some((n) => tokensMatch(w, n)));
  });
  // Exactly one, or nothing. Two candidates means the identification is
  // ambiguous, and settling on a coin flip between two real matches is
  // the failure this whole module exists to prevent.
  return hits.length === 1 ? (hits[0].id || null) : null;
}

function tokensMatch(a, b) {
  const at = a.split(/\s+/).filter(Boolean);
  const bt = b.split(/\s+/).filter(Boolean);
  if (!at.length || !bt.length) return false;
  return at.every((x) => bt.some((y) => y === x || (x.length >= 3 && y.startsWith(x))
    || (y.length >= 3 && x.startsWith(y))));
}

// The first innings total for a named side, out of this provider's
// scorecard. null, never 0 -- a side bowled out for nought and a
// scorecard we cannot read are different facts, and Number(null) is 0
// with 0 finite, which is the trap this codebase keeps re-shipping.
function firstInningsTotalFrom(raw, teamName) {
  const innings = raw?.scorecard || raw?.score || [];
  if (!Array.isArray(innings) || !innings.length) return null;
  const want = String(teamName || '').toLowerCase().replace(/[^a-z0-9 ]/g, '').trim();
  if (!want) return null;

  for (const inn of innings) {
    const label = String(inn?.inning || inn?.name || '').toLowerCase().replace(/[^a-z0-9 ]/g, '');
    if (!label || !tokensMatch(want, label)) continue;
    // The FIRST innings matching this side, not the highest -- a side
    // batting twice has two, and the market asks about the first.
    const runs = inn?.r ?? inn?.runs ?? inn?.total;
    if (runs === null || runs === undefined || runs === '') return null;
    const n = Number(runs);
    return Number.isFinite(n) && n >= 0 ? n : null;
  }
  return null;
}

// THE CROSS-CHECK, and the three states it has to distinguish.
//
//   agree       -- both providers read the same total. Settle.
//   disagree    -- they read different totals. REFUSE to settle: one of
//                  them is wrong and we cannot tell which, and a market
//                  left open for a human is recoverable where a wrong
//                  payout is not.
//   unavailable -- the second provider could not be reached, had no
//                  budget, or could not identify the match. Settle on
//                  the primary alone.
//
// That last state is the one that matters most and is easiest to get
// wrong. Treating "unavailable" as "disagree" would let one provider's
// outage, or a spent daily quota, freeze every cricket market on the
// board -- a cross-check that takes the platform down when it is absent
// is worse than no cross-check.
function crossCheck(primary, secondary) {
  if (primary === null || primary === undefined) {
    return { state: 'unavailable', reason: 'the primary read is missing -- nothing to cross-check' };
  }
  if (secondary === null || secondary === undefined) {
    return {
      state: 'unavailable',
      reason: 'the second provider could not be read -- settling on the primary alone',
      primary,
    };
  }
  if (Number(primary) === Number(secondary)) {
    return { state: 'agree', total: Number(primary), primary, secondary };
  }
  return {
    state: 'disagree',
    reason: `the two providers disagree: ${primary} against ${secondary}. Leaving this open `
      + `for a human rather than settling on a number one of them has wrong.`,
    primary, secondary,
  };
}

module.exports = {
  matches, matchScorecard, matchIdFor, firstInningsTotalFrom, crossCheck, quotaFrom, tokensMatch,
  BASE, MIN_GAP_MS,
};
