// GET /api/home-ticker
//
// Both homepage tickers -- crypto prices and news article counts -- from
// one edge-cached endpoint.
//
// ---------------------------------------------------------------------
// Why they are fetched server-side
//
// Each used to be called directly from the visitor's browser on every
// page load. The original rationale was sound as far as it went: both
// CoinGecko and GDELT are free, keyless and CORS-permitted, so there was
// nothing secret to protect. What it missed is that both rate-limit per
// SOURCE IP, and "once per visitor per page load" is the wrong shape for
// a number that is identical for everyone and changes slowly.
//
// GDELT broke first. Its limit is one request per 5 seconds per IP; the
// component paced 5.5s between topics, but per component instance, so
// two page loads within five seconds start two independent loops and the
// cleanup's `cancelled` flag cannot recall a request already in flight.
// A reload was enough to earn a 429 -- and because GDELT omits
// Access-Control-Allow-Origin on error responses, the browser reported
// that 429 as a CORS failure, naming entirely the wrong problem.
//
// ---------------------------------------------------------------------
// Why they share one function
//
// Vercel counts every file under api/ as a Serverless Function and the
// Hobby plan allows twelve per deployment. This project was at exactly
// twelve; splitting these into api/crypto-ticker.js and
// api/news-ticker.js took it to fourteen and broke every deployment on
// the branch for about eight seconds' worth of build, while GitHub
// Actions stayed green and said nothing.
//
// They cost nothing by sharing: different hosts, so they run
// concurrently and the whole handler takes about as long as the slower
// one alone. Crypto does not wait behind GDELT's 5s pacing.

const { pricesWithChange } = require('../agents/lib/coingecko');
const { articleCount } = require('../agents/lib/gdelt');

// Eight, not three, and the count is free. CoinGecko's /simple/price
// takes every id in ONE request, so this is the same single upstream
// call three coins made -- there was never a technical ceiling here, it
// was just a short list nobody revisited.
//
// Note the asymmetry with TOPICS below, which looks like the same kind
// of list and is not: GDELT is one request PER topic, paced 5s apart, so
// topics cost real time and coins cost nothing. Do not "balance" these.
const COINS = [
  { id: 'bitcoin', label: 'BTC' },
  { id: 'ethereum', label: 'ETH' },
  { id: 'solana', label: 'SOL' },
  { id: 'ripple', label: 'XRP' },
  { id: 'binancecoin', label: 'BNB' },
  { id: 'dogecoin', label: 'DOGE' },
  { id: 'cardano', label: 'ADA' },
  { id: 'avalanche-2', label: 'AVAX' },
];

// Two topics, not three, and the reason is a hard budget rather than
// taste. gdelt.js paces requests 5s apart, so N topics take roughly
// (N-1)*5s against a 10s function ceiling. Three would put the last
// request at t~10s, and a run that always skips its last topic always
// has a non-empty `errors`, so it always takes the short cache window
// below -- turning four upstream bursts an hour into sixty, a nastier
// version of the per-IP problem this endpoint exists to fix.
const TOPICS = ['artificial intelligence', 'Federal Reserve'];
const WINDOW_HOURS = 12;

const CONFIG = { deadlineMs: 7000, topicMs: 8000 };

function within(promise, ms) {
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`did not answer within ${ms}ms`)), ms);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

// Every coin keeps its slot even when the fetch fails, so the client can
// render the labels and show the prices as absent. A missing price must never
// render as zero, which would be a lie about the market.
//
// Extracted because there are now TWO ways this can fail -- the fetch throwing
// and the deadline firing -- and a second hand-written copy of this shape is
// how they drift. The first version of the deadline returned `coins: []` and
// scripts/test-home-ticker.js caught it: `0 !== 8`.
function coinsUnavailable(reason) {
  return {
    coins: COINS.map(({ id, label }) => ({ id, label, usd: null, change24hPct: null })),
    error: reason,
  };
}

async function loadCoins() {
  try {
    const prices = await pricesWithChange(COINS.map((c) => c.id));
    return {
      coins: COINS.map(({ id, label }) => ({
        id, label,
        usd: prices[id]?.price ?? null,
        change24hPct: prices[id]?.change24hPct ?? null,
      })),
      error: null,
    };
  } catch (e) {
    return coinsUnavailable(e.message);
  }
}

async function loadTopics() {
  const started = Date.now();
  const topics = [];
  const errors = [];

  for (const topic of TOPICS) {
    if (Date.now() - started > CONFIG.deadlineMs) {
      errors.push(`${topic}: skipped, ran out of time`);
      topics.push({ topic, count: null });
      continue;
    }
    try {
      // Bounded as well as skipped: one unanswered GDELT request is retried
      // three times at 20s each, which held the whole reply for over 25s on
      // 27 December 2026 while the prices sat ready.
      topics.push({ topic, count: await within(articleCount(topic, WINDOW_HOURS), CONFIG.topicMs) });
    } catch (e) {
      errors.push(`${topic}: ${e.message}`);
      topics.push({ topic, count: null });
    }
  }
  return { topics, errors };
}

module.exports = async (req, res) => {
  // Concurrently: different hosts, no shared rate limit, and the crypto
  // half has no reason to wait behind GDELT's pacing.
  // A HARD deadline over BOTH halves, not just the GDELT loop.
  //
  // agents/lib/coingecko.js throttles module-wide (1.2s) and retries three
  // times with backoff. That is right for the orchestrator, which runs agents
  // in sequence and would rather wait than lose a market -- and wrong here,
  // where every visitor hits this and a slow upstream becomes a spinner that
  // never resolves. Same module, two callers, opposite needs: the shape this
  // codebase keeps finding.
  //
  // So whatever has arrived when the clock runs out is what ships. A ticker
  // with one half of its data is useful; a ticker still loading is not, and
  // past Vercel's function limit it is a 504 instead.
  // ONLY the crypto half is bounded here, and that is the whole point.
  //
  // loadTopics() already has its own deadline (CONFIG.deadlineMs, checked in
  // its loop) which stops STARTING new topics while letting in-flight ones
  // finish -- so it returns partial counts rather than nothing. Racing it
  // away discards those, which is what scripts/test-home-ticker.js caught
  // when the first version of this fix did exactly that.
  //
  // loadCoins() has no such bound. agents/lib/coingecko.js throttles
  // module-wide (1.2s) and retries three times with backoff -- right for the
  // orchestrator, which runs agents in sequence and would rather wait than
  // lose a market, and wrong for a page every visitor hits, where it becomes
  // a spinner that outlives Vercel's function limit. Same module, two
  // callers, opposite needs.
  //
  // The fallback shape matches what loadCoins returns, or the error assembly
  // below spreads undefined and throws.
  const [crypto, news] = await Promise.all([
    Promise.race([
      loadCoins(),
      new Promise((resolve) => setTimeout(
        () => resolve(coinsUnavailable(`did not answer within ${CONFIG.deadlineMs}ms`)),
        CONFIG.deadlineMs,
      )),
    ]),
    loadTopics(),
  ]);

  const errors = [...(crypto.error ? [`crypto: ${crypto.error}`] : []), ...news.errors];

  // Only a clean run earns the long window. Caching a rate-limited run
  // would pin an empty ticker in front of every visitor for as long as
  // the cache holds -- the original bug, centralised and longer-lived.
  //
  // 60s rather than the crypto half's natural 15, because a partial
  // response here is usually GDELT rate-limiting us and retrying every
  // 15s is how that stays true.
  res.setHeader('Cache-Control', errors.length
    ? 'public, s-maxage=60'
    : 'public, s-maxage=300, stale-while-revalidate=86400');

  res.status(200).json({
    as_of: new Date().toISOString(),
    window_hours: WINDOW_HOURS,
    coins: crypto.coins,
    topics: news.topics,
    errors,
  });
};

module.exports.CONFIG = CONFIG;
module.exports.TOPICS = TOPICS;
module.exports.COINS = COINS;
