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

const DEFAULTS = { attempts: 4, baseDelayMs: 500, maxDelayMs: 8000 };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Exponential with jitter. Without jitter, every agent that fails at the
// same instant retries at the same instant, which gives a struggling
// database a synchronised second wave instead of a gentler one.
function delayFor(attempt, { baseDelayMs, maxDelayMs }) {
  const exp = Math.min(maxDelayMs, baseDelayMs * Math.pow(2, attempt - 1));
  return Math.round(exp * (0.5 + Math.random() * 0.5));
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
      res = await fetch(url, options);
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

module.exports = { fetchWithRetry, RETRYABLE_STATUS, delayFor, DEFAULTS };
