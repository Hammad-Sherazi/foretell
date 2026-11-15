// agents/lib/coingecko.js
//
// CoinGecko's public simple-price endpoint -- free, no API key.
// https://www.coingecko.com/en/api/documentation
//
// THE HEADER ABOVE USED TO SAY "generous rate limit for the volume this
// needs (a couple of calls per hourly orchestrator run)". Both halves
// stopped being true and nobody revisited the sentence.
//
// Run #859, measured from its own log: momentum-crypto-agent lost ALL
// FIVE of its markets to HTTP 429, and crypto-signal-agent lost one.
// The volume is not a couple of calls -- four of the six call sites sit
// INSIDE a per-market loop (crypto-signal, generic-crypto-signal,
// crypto-factory's due-market sweep, moltbook-bridge), so N open markets
// cost N calls per agent, and every crypto agent in that run executed
// within THIRTEEN SECONDS of the others (23:28:43 -> 23:28:56). That is
// a burst, not a trickle.
//
// This is the divergence AGENTS.md keeps naming, for the third time.
// agents/lib/gdelt.js was rewritten around exactly this failure after
// the ecosystem scout lost nine of eleven entities; openmeteo.js then
// copied gdelt's throttle and left its retry behind, and the first
// transient reset cost a whole agent's run. This file took NEITHER --
// and worse, two of its three helpers used a bare `fetch` with no retry
// at all, so a single 429 killed each market outright rather than being
// retried. `pricesWithChange` escaped because it was written later, for
// web traffic, and was given fetchWithRetry at birth.
//
// Three fixes, and the order matters because each shrinks what the next
// has to absorb:
//
//   1. A CACHE, which removes most of the calls rather than spacing
//      them. Every crypto agent in a run reads the same handful of
//      coins within seconds; asking three times for bitcoin's price in
//      one burst is not three measurements, it is one measurement and
//      two rate-limit charges.
//   2. A THROTTLE, so what remains is spaced.
//   3. RETRY on every helper, so a 429 that still happens costs a
//      backoff rather than a market.
//
// CONFIDENCE: api.coingecko.com is unreachable from the build sandbox
// (measured: `fetch failed`), the same egress policy that blocks
// esm.sh, api.open-meteo.com and nasstatus.faa.gov. So the numbers below
// are chosen from the shape of our own traffic and CoinGecko's
// published free-tier guidance, and have NOT been validated against a
// real 429 boundary. The first live run is the test, and the thing to
// read is whether `errors` still names CoinGecko at all.

const { fetchWithRetry } = require('./http');

// Deliberately NOT gdelt's 5s. That number exists to clear GDELT's own
// documented one-request-per-5-seconds window; copying it here would be
// copying an answer to a different question, which is the mistake
// openmeteo.js's own header records making. CoinGecko's free tier is
// a per-MINUTE allowance, so what matters is total calls per minute,
// and the cache is what controls that. 1.2s spaces the residue without
// adding a minute to a run that legitimately needs a few distinct coins.
const MIN_INTERVAL_MS = 1200;

// Long enough to cover one orchestrator run's crypto burst end to end
// (13 seconds, measured above, with generous headroom for a slower
// run), short enough that a long-running process re-reads rather than
// trading on a stale number. The process dies between runs, so this is
// bounded by the run either way -- the TTL only decides whether a SLOW
// run reads twice.
const CACHE_TTL_MS = 120000;

let lastCallAt = 0;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function throttle() {
  const wait = lastCallAt + MIN_INTERVAL_MS - Date.now();
  if (wait > 0) await sleep(wait);
  lastCallAt = Date.now();
}

// Keyed on the full URL, so `simple/price?ids=bitcoin` and the
// `&include_24hr_change=true` variant are correctly different entries --
// they return different data and one cannot answer for the other.
//
// The PROMISE is cached rather than the resolved value. Two callers
// arriving before the first response then share one in-flight request
// instead of both missing and both fetching. Agents run sequentially in
// the orchestrator today, so this is not load-bearing right now; it is
// the correct shape and costs nothing, and the day a handler fetches
// two coins with Promise.all it is the difference between one request
// and two.
const cache = new Map();

function cachedJson(url, label) {
  const hit = cache.get(url);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.promise;

  const promise = (async () => {
    await throttle();
    const r = await fetchWithRetry(url, {}, { label, attempts: 3, baseDelayMs: 600 });
    if (!r.ok) throw new Error(`CoinGecko ${r.status}: ${(await r.text()).slice(0, 160)}`);
    return r.json();
  })();

  // A FAILED read is evicted rather than cached. Caching a rejection
  // would turn one 429 into a two-minute outage for every agent behind
  // it -- the original bug, centralised and made longer-lived, which is
  // exactly the trap api/home-ticker.js's own caching rule names.
  promise.catch(() => { if (cache.get(url)?.promise === promise) cache.delete(url); });

  cache.set(url, { at: Date.now(), promise });
  return promise;
}

// Tests only. The cache is per-process and a process is one run, so
// production never needs this -- but a suite that asserts call counts
// has to start from a known state or the second test inherits the
// first's hits.
function _resetCache() { cache.clear(); lastCallAt = 0; }

async function currentPrice(coinId, vsCurrency = 'usd') {
  const data = await cachedJson(
    `https://api.coingecko.com/api/v3/simple/price?ids=${encodeURIComponent(coinId)}&vs_currencies=${vsCurrency}`,
    `CoinGecko price ${coinId}`
  );
  const price = data?.[coinId]?.[vsCurrency];
  if (typeof price !== 'number') throw new Error(`CoinGecko: no ${vsCurrency} price for ${coinId}`);
  return price;
}

// Same endpoint, plus the real 24h change CoinGecko already computes
// server-side -- no second call, no client-side history tracking. Added
// for the momentum disposition (agents/lib/dispositions.js), which needs
// a real "which way is this actually moving" figure rather than
// remembering a previous run's own read.
async function priceWithChange(coinId, vsCurrency = 'usd') {
  const data = await cachedJson(
    `https://api.coingecko.com/api/v3/simple/price?ids=${encodeURIComponent(coinId)}&vs_currencies=${vsCurrency}&include_24hr_change=true`,
    `CoinGecko price+change ${coinId}`
  );
  const price = data?.[coinId]?.[vsCurrency];
  const changeKey = `${vsCurrency}_24h_change`;
  const change24hPct = data?.[coinId]?.[changeKey];
  if (typeof price !== 'number') throw new Error(`CoinGecko: no ${vsCurrency} price for ${coinId}`);
  return { price, change24hPct: typeof change24hPct === 'number' ? change24hPct : null };
}

// Several coins in ONE request, which the simple-price endpoint has
// always supported via a comma-separated ids list.
//
// Added for api/crypto-ticker.js. The homepage ticker used to call
// CoinGecko straight from the browser, once per page load, from every
// visitor's own IP -- three coins' worth of data that is identical for
// everyone and moves slowly. Server-side and batched, the whole site
// makes one request a minute instead.
//
// Retried, unlike the two single-coin helpers above: this one serves web
// traffic rather than an hourly agent, so a transient 502 is a blank
// ticker in front of a real person rather than a line in a log nobody
// reads until tomorrow.
async function pricesWithChange(coinIds, vsCurrency = 'usd') {
  const ids = (Array.isArray(coinIds) ? coinIds : [coinIds]).filter(Boolean);
  if (ids.length === 0) return {};

  // Through the same gate as the single-coin helpers, so a batch read
  // and a per-market read cannot race each other past the throttle.
  const data = await cachedJson(
    `https://api.coingecko.com/api/v3/simple/price?ids=${encodeURIComponent(ids.join(','))}` +
    `&vs_currencies=${vsCurrency}&include_24hr_change=true`,
    'CoinGecko simple/price'
  );
  const changeKey = `${vsCurrency}_24h_change`;
  const out = {};
  for (const id of ids) {
    const price = data?.[id]?.[vsCurrency];
    // A coin CoinGecko does not know about comes back missing rather
    // than zero. Reporting it as null keeps "we have no price" distinct
    // from "the price is nothing", which the ticker renders differently.
    out[id] = typeof price === 'number'
      ? { price, change24hPct: typeof data[id][changeKey] === 'number' ? data[id][changeKey] : null }
      : null;
  }
  return out;
}

module.exports = { currentPrice, priceWithChange, pricesWithChange, _resetCache };
