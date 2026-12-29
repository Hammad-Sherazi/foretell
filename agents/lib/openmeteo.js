// agents/lib/openmeteo.js
//
// Open-Meteo client. Free, no API key, no registration -- the same
// "start with the keyless source" reasoning crypto and news got.
//
// ---------------------------------------------------------------------
// API-CONFIDENCE NOTE, stated per the checklist in AGENTS.md's bridge
// section, because this matters more than it looks:
//
// **CONFIDENCE, UPDATED: this file HAS now made real requests, and the
// parser held.** It shipped saying it never had, which was true when
// written and stopped being true the day the weather category went live:
// a real multi-model request came back, pickSeries()' suffix tolerance,
// the UTC day convention and the threshold derivation all worked on the
// first attempt against the real API.
//
// Left stale, that note would have told the next reader to distrust a
// parser that has been proven -- which is the same defect as a note
// claiming something is verified when it is not, pointing the other way.
//
// What is STILL unverified is observedMaxTemp(): creation and resolution
// share one code path and one timezone convention, so the forecast side
// working is real evidence for the settlement side, but the branch that
// decides whether a market settles on a guess has not run.
//
// That is a genuinely lower confidence level than agents/lib/coingecko.js
// (verified live, repeatedly) and about the same as the first version of
// agents/lib/moltbook.js -- which turned out to be right about the
// endpoint and wrong about the response shape. So the parsing here is
// deliberately shape-tolerant (see pickSeries) and every failure throws
// with the URL in the message rather than returning an empty result that
// a caller would read as "no data today".
//
// The first live run is the test. If it throws, the thing to fix is the
// parser, not the concept.
//
// **UPDATE, first live run, 2026-09-26: the parsing was right.**
// `weather-factory-agent` built a real market from live multi-model data
// ("Will the maximum temperature in London on 2026-09-27 be above
// 22.5C?") with an empty `errors` array, and `weatherbot` signalled on
// it in the same run. Endpoint, parameters and the multi-model response
// shape all held. What the run DID find is below.
//
// ---------------------------------------------------------------------
// Why several models rather than one
//
// Asking for `models=a,b,c` returns the same variable from several
// independent forecast systems in one request. Their disagreement is a
// real, published measure of how uncertain tomorrow is -- which is the
// whole reason weather is worth a category here. See agents/lib/weather.js.

const FORECAST_URL = 'https://api.open-meteo.com/v1/forecast';

// Three independent systems from three agencies. Picked for independence
// rather than count: two configurations of the same model would agree
// with each other for reasons that have nothing to do with the weather,
// and would understate the spread.
const DEFAULT_MODELS = ['ecmwf_ifs04', 'gfs_seamless', 'icon_seamless'];

const MIN_GAP_MS = 1100;   // polite spacing; the free tier is generous
const TIMEOUT_MS = 15000;

// ---------------------------------------------------------------------
// WHAT THE FIRST LIVE RUN FOUND, and it was not the parser.
//
// Three calls, one process, thirteen seconds apart:
//
//   06:32:25  weather-factory  ok -- created a real market
//   06:32:38  weather-signal   errors: ["... fetch failed"]
//   06:32:39  weatherbot       ok -- checked 1, signaled 1
//
// The call one second AFTER the failure succeeded, against the same
// host, so this was not an outage, not the throttle, and not a rate
// limit: one connection died. `fetch failed` is what undici raises for a
// network-level failure (reset, DNS, connect timeout), and the real
// reason is on the error's `cause` -- which this file was throwing away.
//
// That is the divergence, and it is this codebase's usual shape: two
// sibling clients, one hardened and one not. agents/lib/gdelt.js was
// rewritten around exactly this failure (three attempts, jittered
// backoff, network errors retried alongside the statuses that mean "not
// now") after the ecosystem scout lost nine of eleven entities. This
// file took gdelt's THROTTLE and not its RETRY, so the first transient
// reset cost a whole agent's run.
//
// Pacing is this source's own rather than imported, the same reason
// gdelt.js gives for not importing anyone else's: GDELT's 5s base delay
// exists to clear its own 1-request-per-5s window, and Open-Meteo has no
// such window -- MIN_GAP_MS is 1.1s here, so a proportionate base is
// ~1.5s rather than 5.
// ---------------------------------------------------------------------
const TIMING = {
  attempts: 3,
  baseDelayMs: 1500,
  maxDelayMs: 8000,
  jitterMs: 400,
};

// 4xx that mean "ask again later" rather than "you asked wrongly". A 400
// from Open-Meteo is a malformed request and retrying it three times just
// takes three times as long to report the same thing.
const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);

let lastRequestAt = 0;
let chain = Promise.resolve();

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function backoffFor(attempt) {
  const exp = Math.min(TIMING.maxDelayMs, TIMING.baseDelayMs * Math.pow(2, attempt - 1));
  return exp + Math.floor(Math.random() * TIMING.jitterMs);
}

// `fetch failed` on its own names nothing. undici puts the real reason on
// `cause` (ECONNRESET, ENOTFOUND, UND_ERR_CONNECT_TIMEOUT...), so an
// error that reaches an agent's last_result should carry it -- otherwise
// the next occurrence is as uninformative as this one was.
function describe(e) {
  const base = e?.message || String(e);
  const cause = e?.cause?.code || e?.cause?.message;
  return cause ? `${base} (${cause})` : base;
}

// Serialised and spaced, the same shape gdelt.js uses. Open-Meteo's
// limits are far looser than GDELT's, so the spacing is courtesy rather
// than necessity -- but a factory and a signal agent running in the same
// process should not race each other either way, and every attempt goes
// through it because a retry is a request too.
async function request(url) {
  const run = chain.then(async () => {
    let lastErr = null;

    for (let attempt = 1; attempt <= TIMING.attempts; attempt++) {
      const wait = MIN_GAP_MS - (Date.now() - lastRequestAt);
      if (wait > 0) await sleep(wait);
      lastRequestAt = Date.now();

      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
        const body = await res.text();
        if (!res.ok) {
          const err = new Error(`open-meteo ${res.status} for ${url}: ${body.slice(0, 200)}`);
          // Flagged rather than thrown past the loop: the catch below is
          // what turns a network failure into a retry, and a 400 must not
          // take that path.
          if (!RETRYABLE_STATUS.has(res.status)) err.fatal = true;
          throw err;
        }
        try {
          return JSON.parse(body);
        } catch {
          const err = new Error(`open-meteo returned non-JSON for ${url}: ${body.slice(0, 200)}`);
          err.fatal = true;   // a malformed body will be malformed again
          throw err;
        }
      } catch (e) {
        if (e?.fatal) throw e;
        lastErr = new Error(`open-meteo ${describe(e)} for ${url}`);
        if (attempt < TIMING.attempts) await sleep(backoffFor(attempt));
      }
    }

    throw lastErr || new Error(`open-meteo: exhausted every attempt for ${url}`);
  });
  chain = run.then(() => undefined, () => undefined);
  return run;
}

// Open-Meteo suffixes each model's series when several are requested
// (`temperature_2m_max_ecmwf_ifs04`) and leaves it bare when one is.
// Rather than depend on which, take every key that starts with the
// variable name -- so a single-model response, a multi-model response,
// and a suffix spelling we guessed wrong all still yield their series.
function pickSeries(daily, variable) {
  if (!daily || typeof daily !== 'object') return [];
  return Object.keys(daily)
    .filter((k) => k === variable || k.startsWith(`${variable}_`))
    .map((k) => ({ key: k, values: daily[k] }))
    .filter((s) => Array.isArray(s.values));
}

function indexOfDate(daily, isoDate) {
  const times = Array.isArray(daily?.time) ? daily.time : [];
  return times.indexOf(isoDate);
}

// Every model's forecast maximum for one specific day, as a bare array
// of numbers ready for consensusFrom(). Throws rather than returning []
// when the day is not in the response -- an empty array would read as
// "the models all declined to forecast", which is never what happened.
async function modelMaxTemps(latitude, longitude, isoDate, models = DEFAULT_MODELS) {
  const url = `${FORECAST_URL}?latitude=${latitude}&longitude=${longitude}`
    + `&daily=temperature_2m_max&timezone=UTC&forecast_days=7`
    + `&models=${encodeURIComponent(models.join(','))}`;

  const data = await request(url);
  const idx = indexOfDate(data?.daily, isoDate);
  if (idx < 0) {
    throw new Error(`open-meteo has no forecast for ${isoDate} at ${latitude},${longitude}`);
  }

  const series = pickSeries(data?.daily, 'temperature_2m_max');
  if (series.length === 0) {
    throw new Error(`open-meteo returned no temperature_2m_max series for ${url}`);
  }
  return series
    .map((s) => s.values[idx])
    .filter((v) => v !== null && v !== undefined && Number.isFinite(Number(v)))
    .map(Number);
}

// What actually happened. `past_days` asks the same endpoint for
// observed days, so resolution and creation share one code path and one
// timezone convention -- a market created against UTC days must not be
// settled against local ones.
//
// Returns null rather than throwing when the day is present but the
// value is not yet filled in: an observation that has not landed is a
// "come back later", not a failure, and the caller should leave the
// market open rather than resolve it on a guess.
//
// It asks as far back as the day it wants, up to the 92 days the endpoint
// keeps. A fixed week left two London markets open for good when the agents
// were stopped from 14 to 22 December.
async function observedMaxTemp(latitude, longitude, isoDate) {
  const age = Math.ceil((Date.now() - Date.parse(`${isoDate}T00:00:00Z`)) / 864e5) || 0;
  const back = Math.min(92, Math.max(7, age));
  const url = `${FORECAST_URL}?latitude=${latitude}&longitude=${longitude}`
    + `&daily=temperature_2m_max&timezone=UTC&past_days=${back}&forecast_days=1`;

  const data = await request(url);
  const idx = indexOfDate(data?.daily, isoDate);
  if (idx < 0) return null;

  const series = pickSeries(data?.daily, 'temperature_2m_max');
  if (series.length === 0) return null;
  const v = series[0].values[idx];
  return v === null || v === undefined || !Number.isFinite(Number(v)) ? null : Number(v);
}

module.exports = {
  TIMING,
  RETRYABLE_STATUS,
  modelMaxTemps, observedMaxTemp, pickSeries, indexOfDate,
  DEFAULT_MODELS, FORECAST_URL,
};
