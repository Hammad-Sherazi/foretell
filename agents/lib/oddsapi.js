// agents/lib/oddsapi.js
//
// A bookmaker's head-to-head line, for the sports lane.
//
// CONFIDENCE, per AGENTS.md's bridge-pattern checklist: this module has
// NEVER MADE A REAL REQUEST. api.the-odds-api.com is unreachable from the
// build sandbox -- a measured 403 at the egress proxy, the same policy that
// blocks esm.sh, api.open-meteo.com and nasstatus.faa.gov. Path and response
// shape come from the provider's published v4 documentation.
//
// Two files in this repo shipped at exactly this confidence level and they
// went opposite ways: openmeteo.js's parser held on the first live call,
// moltbook.js was right about the endpoint and WRONG about the shape. So the
// parser is written to survive being wrong about the shape, and the first
// live run is the test:
//
//   - every field is read through a tolerant accessor rather than a fixed
//     path, so an extra wrapper or a renamed key still parses;
//   - a response that parses to nothing THROWS naming the URL, because an
//     empty array here reads as "no bookmaker is pricing this fixture",
//     which this module is never entitled to claim (faa.js's rule);
//   - a price that cannot be read is null, never 0. Number(null) is 0 and 0
//     is finite -- the trap persona.js and reentry.js each hit -- and a
//     decimal odd of 0 would de-vig to an infinite probability.
//
// RETRY, not just throttle. openmeteo.js copied gdelt.js's throttle and left
// its retry behind, and the first transient ECONNRESET cost a whole agent's
// run. This takes both: throttle before EVERY attempt (a retry is a request),
// jittered backoff, network errors retried alongside the statuses that mean
// "not now", and a non-retryable status thrown past the retry loop because
// asking three times cannot fix a malformed request or a bad key.
//
// THE REQUEST BUDGET IS A REAL EXTERNAL CONSTRAINT, like Alpha Vantage's 25
// a day. The free tier allows 500 credits a month and one call costs one
// credit per market per region -- but that single call returns EVERY
// upcoming event for the sport, so fifteen open fixtures still cost one.
// Hourly is 720/month and over budget; every second hour is 360 and fits.
// That is why the handler gates on active_hour_mod rather than running every
// hour, and the number is arithmetic rather than taste.

const BASE = 'https://api.the-odds-api.com/v4';
const MIN_GAP_MS = 1200;
const ATTEMPTS = 3;
const TIMEOUT_MS = 20000;
const RETRYABLE = new Set([408, 429, 500, 502, 503, 504]);

let lastRequestAt = 0;
let chain = Promise.resolve();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function throttle() {
  const wait = lastRequestAt + MIN_GAP_MS - Date.now();
  if (wait > 0) await sleep(wait);
  lastRequestAt = Date.now();
}

function describe(err, url) {
  const code = err && err.cause && err.cause.code;
  const base = err && err.message ? err.message : String(err);
  return code ? `odds-api ${base} (${code}) for ${url}` : `odds-api ${base} for ${url}`;
}

async function request(url) {
  let lastErr;
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    await throttle();
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
      let res;
      try {
        res = await fetch(url, { signal: ctrl.signal });
      } finally {
        clearTimeout(timer);
      }
      if (res.ok) return await res.json();

      const body = (await res.text().catch(() => '')).slice(0, 300);
      const err = new Error(`odds-api ${res.status}: ${body}`);
      // Asking three times cannot fix a 401 or a 422, it only takes three
      // times as long to report the same thing. Thrown past the retry loop.
      if (!RETRYABLE.has(res.status)) { err.fatal = true; throw err; }
      lastErr = err;
    } catch (e) {
      if (e && e.fatal) throw e;
      lastErr = new Error(describe(e, url));
    }
    if (attempt < ATTEMPTS) await sleep(600 * attempt + Math.floor(Math.random() * 400));
  }
  throw lastErr;
}

// Serialised module-wide, the same shape gdelt.js uses: two handlers in one
// process must not each start their own 1.2s cadence.
function queued(fn) {
  const next = chain.then(fn, fn);
  chain = next.then(() => {}, () => {});
  return next;
}

// --- tolerant readers -------------------------------------------------
// Each tries several documented spellings. pickSeries()'s reasoning: being
// wrong about one key name must cost a field, not the whole parse.

const first = (obj, keys) => {
  for (const k of keys) {
    if (obj && obj[k] !== undefined && obj[k] !== null) return obj[k];
  }
  return undefined;
};

function priceOf(outcome) {
  const v = first(outcome, ['price', 'odds', 'decimal', 'decimalOdds']);
  const n = typeof v === 'number' ? v : (typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN);
  // Decimal odds below 1 are not a price. Null, never 0.
  return Number.isFinite(n) && n > 1 ? n : null;
}

function nameOf(outcome) {
  const v = first(outcome, ['name', 'outcome', 'team', 'label']);
  return v === undefined ? null : String(v);
}

// One bookmaker's head-to-head market for one event, flattened to
// { bookmaker, names[], prices[] }. Any outcome missing a name or a usable
// price disqualifies the whole book -- a 1X2 line with a hole in it cannot
// be de-vigged, and de-vigging two of three outcomes would silently invent
// a margin that is not there.
function h2hFromBookmaker(bk) {
  const markets = first(bk, ['markets', 'market']) || [];
  const h2h = (Array.isArray(markets) ? markets : [markets])
    .find((m) => ['h2h', 'h2h_3_way', 'moneyline', '1x2'].includes(String(first(m, ['key', 'market_key', 'type']) || '').toLowerCase()));
  if (!h2h) return null;

  const outcomes = first(h2h, ['outcomes', 'runners', 'selections']) || [];
  if (!Array.isArray(outcomes) || outcomes.length < 2) return null;

  const names = outcomes.map(nameOf);
  const prices = outcomes.map(priceOf);
  if (names.some((n) => n === null) || prices.some((p) => p === null)) return null;

  return { bookmaker: String(first(bk, ['title', 'key', 'name']) || 'unknown'), names, prices };
}

// Every upcoming event for one sport, with each bookmaker's h2h line.
// `sport` is the provider's own key, e.g. soccer_epl.
async function h2hOdds(sport, apiKey, { regions = 'uk' } = {}) {
  if (!apiKey) throw new Error('odds-api: no api key configured');
  const url = `${BASE}/sports/${encodeURIComponent(sport)}/odds`
    + `?apiKey=${encodeURIComponent(apiKey)}&regions=${encodeURIComponent(regions)}`
    + `&markets=h2h&oddsFormat=decimal`;

  const data = await queued(() => request(url));
  const events = Array.isArray(data) ? data : (first(data, ['data', 'events']) || []);
  if (!Array.isArray(events)) {
    throw new Error(`odds-api returned no event array for ${sport} -- shape may have changed`);
  }

  const parsed = events.map((ev) => ({
    id: first(ev, ['id', 'event_id']) || null,
    home: first(ev, ['home_team', 'homeTeam', 'home']) || null,
    away: first(ev, ['away_team', 'awayTeam', 'away']) || null,
    commence: first(ev, ['commence_time', 'commenceTime', 'start_time']) || null,
    books: (first(ev, ['bookmakers', 'books', 'sites']) || [])
      .map(h2hFromBookmaker)
      .filter(Boolean),
  }));

  // A real empty list is possible out of season. A list that came back with
  // events in it and parsed to nothing is a shape change, and saying "no
  // fixtures" would be a claim this module cannot make.
  if (events.length && !parsed.some((p) => p.home || p.books.length)) {
    throw new Error(`odds-api: ${events.length} event(s) returned but none parsed -- shape may have changed (${url.replace(/apiKey=[^&]*/, 'apiKey=***')})`);
  }
  return parsed;
}

module.exports = { h2hOdds, h2hFromBookmaker, priceOf, nameOf };
