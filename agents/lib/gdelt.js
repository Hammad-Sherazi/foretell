// agents/lib/gdelt.js
//
// GDELT's DOC 2.0 API -- free, no key, indexes worldwide online news in
// near-real-time. https://blog.gdeltproject.org/gdelt-doc-2-0-api-debuts/
//
// articleCount() answers "how many articles matched this query in the
// last N hours" -- a real, checkable count, same shape as
// platform-volume.js's trade count, just sourced from the news instead
// of the platform's own database.
//
// articleList() is the same request keeping the articles instead of
// counting them; see below for why it is a separate export.
//
// ---------------------------------------------------------------------
// Pacing and retries, and why one throttle was not enough
//
// GDELT hard-limits to one request per 5 seconds PER SOURCE IP, and
// every call here waits out the remainder of that window module-wide so
// no caller has to remember to. That is necessary and not sufficient:
// the limit is per IP, and GitHub Actions runners share Azure egress
// pools, so a neighbour's traffic can exhaust the window before this
// run's first request. Our own pacing cannot fix someone else's.
//
// The 15 September 09:11 run is what that looks like. The ecosystem
// scout checked 11 entities and 9 of them failed -- six on a 429 and
// three on a bare `fetch failed` -- while news-signal and news-factory
// lost calls in the same minutes, all of it from a compliant 5s cadence.
// The old code's answer was a single immediate retry after one more
// throttle: one extra try, 5 seconds later, into a window that was
// already contended. It bought almost nothing.
//
// So: every attempt goes through the throttle (a retry is a request too
// and must not jump the 5s queue), retries back off exponentially with
// jitter well past the 5s window, network errors are retried like the
// statuses that mean "not now", and every request carries a timeout so
// a stalled socket fails loudly instead of hanging a job that has no
// deadline of its own. The wait between attempts and the throttle
// overlap rather than add, because the throttle measures from the last
// request's start.
//
// A non-retryable status (anything outside 408/425/429/5xx) still
// throws on the first attempt: those mean "not this", and asking again
// returns the same answer more slowly. Same rule as agents/lib/http.js,
// implemented here rather than imported because the pacing is this
// module's own and fetchWithRetry has nowhere to hang it.

const { itemId } = require('./safeguards');
const { orRest } = require('./source-rest');

// Tunable so the tests can drive the retry path without sleeping
// through a real 5-second window. Production never touches these.
const TIMING = {
  minIntervalMs: 5000,       // GDELT's documented per-IP limit
  attempts: 3,
  baseDelayMs: 5000,         // first backoff clears the whole window
  maxDelayMs: 20000,
  requestTimeoutMs: 20000,
};

const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);

let lastCallAt = 0;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function throttle() {
  const wait = lastCallAt + TIMING.minIntervalMs - Date.now();
  if (wait > 0) await sleep(wait);
  lastCallAt = Date.now();
}

// Jittered exponential, same shape and same reasoning as
// agents/lib/http.js: without jitter every caller that fails at the same
// instant retries at the same instant.
function backoffFor(attempt) {
  const exp = Math.min(TIMING.maxDelayMs, TIMING.baseDelayMs * Math.pow(2, attempt - 1));
  return Math.round(exp * (0.5 + Math.random() * 0.5));
}

// GDELT answers a 429 with several hundred words of advice about ngram
// datasets and newsletter briefings. Stored verbatim in an agent's
// last_result it buries every other error in the run, which is exactly
// what it did to the scout's first one.
function briefly(text) {
  const flat = String(text || '').replace(/\s+/g, ' ').trim();
  return flat.length > 160 ? `${flat.slice(0, 157)}...` : flat;
}

// Returns the response body as text. Throws with a short message. Two whole
// failures in a row rest it for everyone (source-rest.js).
const gdeltRequest = (url) => orRest('GDELT', () => askGdelt(url));

async function askGdelt(url) {
  let lastErr = null;

  for (let attempt = 1; attempt <= TIMING.attempts; attempt++) {
    // Before EVERY attempt, not just the first: a retry is a request.
    await throttle();

    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(TIMING.requestTimeoutMs) });
      if (r.ok) return await r.text();

      const body = briefly(await r.text().catch(() => ''));
      const err = new Error(`GDELT ${r.status}${body ? `: ${body}` : ''}`);
      // "not this" rather than "not now": asking again returns the same
      // answer more slowly. Flagged rather than thrown past the catch,
      // because the catch below is what turns fetch's failures into
      // retries and it must not swallow this one.
      if (!RETRYABLE_STATUS.has(r.status)) { err.fatal = true; }
      throw err;
    } catch (e) {
      if (e.fatal) throw e;
      // AbortSignal.timeout rejects with a TimeoutError; undici surfaces
      // a dropped connection as the bare "fetch failed" seen in the
      // logs. Both are worth another go.
      lastErr = e.name === 'TimeoutError'
        ? new Error(`GDELT timed out after ${TIMING.requestTimeoutMs}ms`)
        : e;
    }

    if (attempt < TIMING.attempts) await sleep(backoffFor(attempt));
  }

  throw lastErr || new Error('GDELT: exhausted every attempt');
}

function docUrl(query, timespanHours, maxRecords) {
  return `https://api.gdeltproject.org/api/v2/doc/doc?query=${encodeURIComponent(query)}` +
    `&mode=artlist&maxrecords=${Math.min(250, Math.max(1, maxRecords))}&format=json` +
    `&sort=datedesc&timespan=${Math.max(1, Math.round(timespanHours))}h`;
}

async function articleCount(query, timespanHours) {
  const text = await gdeltRequest(docUrl(query, timespanHours, 250));
  if (!text.trim()) return 0;  // GDELT returns an empty body for zero matches, not valid JSON
  const data = JSON.parse(text);
  return Array.isArray(data.articles) ? data.articles.length : 0;
}

// The same request, keeping the articles instead of counting them.
//
// articleCount above already asks for `mode=artlist` and receives title,
// url, domain and seendate for every match -- then returns `.length` and
// discards all of it. For markets a count is the whole answer. For the
// ecosystem scout it is nearly useless: "9 articles mentioned Kalshi" is
// not something anyone can act on, while the nine headlines are.
//
// Deliberately a separate export rather than a flag on articleCount:
// news-factory and news-signal resolve real markets off that function
// and should not acquire a new return shape because a different agent
// wanted more detail.
async function articleList(query, timespanHours, maxRecords = 25) {
  const text = await gdeltRequest(docUrl(query, timespanHours, maxRecords));
  if (!text.trim()) return [];   // empty body means zero matches, not an error
  const data = JSON.parse(text);
  if (!Array.isArray(data.articles)) return [];
  const articles = data.articles.map((a) => ({
    title: typeof a.title === 'string' ? a.title.trim() : '',
    url: typeof a.url === 'string' ? a.url : '',
    domain: typeof a.domain === 'string' ? a.domain : '',
    // GDELT's seendate is YYYYMMDDTHHMMSSZ, which Date.parse does not
    // accept. Normalised here so callers get something they can store.
    seenAt: parseSeenDate(a.seendate),
    language: typeof a.language === 'string' ? a.language : '',
  })).filter((a) => a.title && /^https?:\/\//i.test(a.url));
  for (const a of articles) a.id = itemId(a);   // one story, one ID, whoever carries it
  return articles;
}

function parseSeenDate(raw) {
  if (typeof raw !== 'string') return null;
  const m = raw.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z?$/);
  if (!m) {
    const d = Date.parse(raw);
    return Number.isNaN(d) ? null : new Date(d).toISOString();
  }
  const [, y, mo, d, h, mi, sec] = m;
  const iso = `${y}-${mo}-${d}T${h}:${mi}:${sec}Z`;
  const parsed = Date.parse(iso);
  return Number.isNaN(parsed) ? null : new Date(parsed).toISOString();
}

// How many articles GDELT recorded inside a fixed window, [start, end).
//
// This is what SETTLES a news market. articleCount() counts back from now, so
// a market settled two hours late was measured over the wrong hours: two it
// never asked about, and its first two missing.
//
// The dates are checked again here, on what came back. If GDELT ever ignored
// the window the count would still look like a count.
const MAX_ARTICLES = 250;   // the most GDELT returns for one request

async function articleCountBetween(query, start, end) {
  const from = Date.parse(start); const to = Date.parse(end);
  if (!(from < to)) throw new Error(`GDELT: no such window, ${start} to ${end}`);
  if (to > Date.now()) throw new Error(`GDELT: the window to ${end} has not closed`);
  const at = (ms) => new Date(ms).toISOString().replace(/\D/g, '').slice(0, 14);
  const text = await gdeltRequest(
    `https://api.gdeltproject.org/api/v2/doc/doc?query=${encodeURIComponent(query)}`
    + `&mode=artlist&maxrecords=${MAX_ARTICLES}&format=json&sort=datedesc`
    + `&startdatetime=${at(from)}&enddatetime=${at(to)}`);
  if (!text.trim()) return 0;
  const data = JSON.parse(text);
  const articles = Array.isArray(data.articles) ? data.articles : [];
  const inside = articles.filter((a) => {
    const seen = Date.parse(parseSeenDate(a.seendate) || '');
    return seen >= from && seen < to;
  });
  // Articles came back and none belong: the window was not honoured, and zero
  // would settle a market on nothing.
  if (articles.length && !inside.length) throw new Error('GDELT returned articles from outside the window asked for');
  return inside.length;
}

// How long a window this specific market was written against.
//
// A news market's question promises a window -- "in the next 12 hours"
// -- and resolution has to measure that same window or the answer is to
// a different question than the one asked. news-factory.js originally
// stored params as { query, threshold } and measured with whatever
// config.window_hours said at RESOLUTION time, so changing that setting
// while markets were open silently re-scoped every one of them: a
// 12h market flipped to a 24h measurement counts roughly twice the
// articles and resolves YES where the truth was NO.
//
// Same shape as the threshold-direction bug (agents/lib/threshold.js):
// a load-bearing fact written into prose and not into data.
//
// params.window_hours is what every market created from now on stores.
// The question text is the migration path for markets created before
// that field existed -- the questions come from one fixed template, so
// the number is reliable here in a way parsing free text never would be.
function windowHoursFor(params, question, fallbackHours) {
  const stored = Number(params?.window_hours);
  if (Number.isFinite(stored) && stored > 0) return stored;
  const m = typeof question === 'string' && question.match(/next\s+(\d+)\s+hours?/i);
  if (m) {
    const parsed = Number(m[1]);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return fallbackHours;
}

module.exports = { articleCount, articleCountBetween, articleList, MAX_ARTICLES, parseSeenDate, windowHoursFor, TIMING, RETRYABLE_STATUS };
