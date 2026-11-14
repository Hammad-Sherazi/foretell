// agents/lib/http.js
//
// One retrying fetch, for calls whose failure mode is "the network or the
// database blinked" rather than "we asked for the wrong thing".
//
// Written in response to real workflow failures. On 13 September:
//
//   failed to load agent_registry: {"message":"Gateway Timeout"}
//   crypto-signal-agent  error: sign-in failed: {"message":"Gateway Timeout"}
//
// In the first, the orchestrator could not read one table and the run
// ended having executed nothing. In the second, eleven of twelve agents
// did their work correctly and the run was still marked failed, because
// one sign-in caught a 504. Neither was a bug in what we asked for; both
// were a moment of Supabase being slow, with no second attempt. Roughly
// one run in fourteen was dying this way.
//
// A red run that means "a database was briefly slow" is worse than no
// signal, because it teaches everyone to ignore red runs -- and the next
// red run will be a real one.
//
// What is and is not retried matters. 408/425/429 and the 5xx family are
// the server saying "not now": trying again is the correct response.
// 400/401/403/404 are the server saying "not this": trying again returns
// the same answer more slowly, and retrying a rejected password four
// times is how an account gets rate-limited for real.

const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);

// A WALL-CLOCK TIMEOUT, which this module went without for two months.
//
// Both incidents in the header above were a RESPONSE -- a 504, then a
// 500 -- so the retry loop saw them and the caller eventually got an
// error. A socket that accepts the connection and then never answers is
// a third case neither covers, and it is strictly worse than either,
// because `await fetch(...)` with no signal waits forever: the retry
// never gets a turn, nothing is logged, and the orchestrator simply
// stops. On 14 November a run sat at 26 minutes against a healthy
// baseline of six, producing nothing, and did not respond promptly to a
// cancel -- which is what a process blocked on a dead socket looks like.
//
// 20s matches what agents/lib/gdelt.js, openmeteo.js and faa.js each
// chose independently for the same reason. Those three are the clients
// written AFTER this module, and every one of them added its own
// timeout rather than inheriting one -- the divergence this file exists
// to prevent.
const DEFAULTS = { attempts: 4, baseDelayMs: 500, maxDelayMs: 8000, timeoutMs: 20000 };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Exponential with jitter. Without jitter, every agent that fails at the
// same instant retries at the same instant, which gives a struggling
// database a synchronised second wave instead of a gentler one.
function delayFor(attempt, { baseDelayMs, maxDelayMs }) {
  const exp = Math.min(maxDelayMs, baseDelayMs * Math.pow(2, attempt - 1));
  return Math.round(exp * (0.5 + Math.random() * 0.5));
}

// One fetch with a deadline. Separate from fetchWithRetry on purpose,
// and exported, because a timeout and a retry are different decisions:
// retrying a GET that stalled is free, and retrying a POST that stalled
// can write the row twice. A caller that mutates wants this one.
//
// The abort's own message is "This operation was aborted", which names
// neither the deadline nor the URL -- so it is replaced, the same
// correction openmeteo.js had to make when `fetch failed` named nothing
// until it learned to read `cause`. The thrown error carries
// `timedOut` so fetchWithRetry can treat it as "not now" without
// matching on message text.
async function fetchWithTimeout(url, options = {}, opts = {}) {
  const timeoutMs = opts.timeoutMs == null ? DEFAULTS.timeoutMs : opts.timeoutMs;
  const label = opts.label || 'request';
  if (!(timeoutMs > 0)) return fetch(url, options);

  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: ctl.signal });
  } catch (e) {
    if (e && e.name === 'AbortError') {
      const err = new Error(`${label}: no response after ${timeoutMs}ms -- ${url}`);
      err.timedOut = true;
      throw err;
    }
    throw e;
  } finally {
    // Always cleared: an uncleared timer keeps the event loop alive, so
    // a run that finished its work would sit there not exiting -- the
    // same silence this timeout exists to end, arriving by a new route.
    clearTimeout(timer);
  }
}

// Returns the Response. Retries only the statuses above and thrown
// network errors; anything else comes straight back so the caller can
// read the real error body.
async function fetchWithRetry(url, options = {}, opts = {}) {
  const cfg = { ...DEFAULTS, ...opts };
  const label = cfg.label || 'request';
  let lastErr = null;

  for (let attempt = 1; attempt <= cfg.attempts; attempt++) {
    let res;
    try {
      res = await fetchWithTimeout(url, options, { timeoutMs: cfg.timeoutMs, label });
    } catch (e) {
      lastErr = e;
      if (attempt === cfg.attempts) break;
      const wait = delayFor(attempt, cfg);
      console.warn(`  ${label}: ${e.message} -- retrying in ${wait}ms (${attempt}/${cfg.attempts - 1})`);
      await sleep(wait);
      continue;
    }

    if (!RETRYABLE_STATUS.has(res.status)) return res;
    if (attempt === cfg.attempts) return res;     // caller sees the real status

    const wait = delayFor(attempt, cfg);
    console.warn(`  ${label}: HTTP ${res.status} -- retrying in ${wait}ms (${attempt}/${cfg.attempts - 1})`);
    await sleep(wait);
  }

  throw lastErr || new Error(`${label}: exhausted ${cfg.attempts} attempts`);
}

// fetchWithRetry's last line hands the real status back to the caller on
// purpose ("caller sees the real status"). On 15 October nobody read it.
// Supabase answered the orchestrator's first call -- loading
// agent_registry -- with HTTP 500 and the plain-text body "Internal
// Server Error", four times across eleven seconds, and the caller ran
// `await res.json()` on it. The run died with:
//
//   failed to load agent_registry: Unexpected token 'I', "Internal s"... is not valid JSON
//
// Every word of that is true and none of it is the fact. The fact is
// HTTP 500, which this module had deliberately preserved. Two files each
// individually correct, wrong only in relation to each other -- this
// codebase's signature defect, and the same class as `fetch failed`
// naming nothing until agents/lib/openmeteo.js learned to read
// `cause`.
//
// It also made the diagnosis depend on luck. September's version of the
// same incident read `{"message":"Gateway Timeout"}`, which at least
// named the problem -- only because that upstream error happened to be
// JSON. A rotated key (401), a paused project (503) and a real 500 would
// all have surfaced as "Unexpected token".
//
// So the promise and the way to consume it now live in one file, as a
// function rather than as a convention every caller has to remember.
// Reads the body once: a second read after a failed parse gets nothing,
// because the stream is already consumed.
async function jsonOrThrow(res, label = 'request') {
  const body = await res.text().catch(() => '');
  const snippet = body.slice(0, 200).replace(/\s+/g, ' ').trim();

  if (!res.ok) {
    throw new Error(`${label}: HTTP ${res.status}${snippet ? ` -- ${snippet}` : ''}`);
  }
  try {
    return JSON.parse(body);
  } catch {
    // A genuinely different fact from the one above, and worth saying
    // separately: the request succeeded and the body is not JSON.
    throw new Error(`${label}: HTTP ${res.status} but the body is not JSON -- ${snippet}`);
  }
}

module.exports = { fetchWithRetry, fetchWithTimeout, jsonOrThrow, RETRYABLE_STATUS, delayFor, DEFAULTS };
