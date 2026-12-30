'use strict';
// A free source that keeps failing is left alone for a few minutes.
//
// Each source already retries inside one call. That is right for a blink and
// wrong for an outage: on 28 to 30 December 2026 the news index and the AI
// leaderboard were down or refusing for whole runs, every agent that wanted
// them waited through every retry, and those waits were most of a run that
// then ran out of time for the agents behind them.
//
// So after LIMIT whole calls in a row have failed, the source rests for REST_MS
// and every call to it fails at once. Then one call is let through: if it works
// everything is normal, if not it rests again. Failing is safe here, because
// every caller already treats a missing reading as "no reading": a market stays
// open rather than being settled on nothing.
//
// Used by name, never for our own database or the model provider.

const LIMIT = 2;
const REST_MS = 180000;

const state = new Map();

async function orRest(name, fn, { now = Date.now } = {}) {
  const s = state.get(name) || { failures: 0, until: 0 };
  state.set(name, s);
  if (now() < s.until) {
    throw new Error(`${name} is resting for ${Math.ceil((s.until - now()) / 1000)}s after ${s.failures} failed calls in a row (last: ${s.why})`);
  }
  try {
    const out = await fn();
    s.failures = 0;
    return out;
  } catch (e) {
    // e.fatal: the source answered and said no to this question. It is up.
    if (e.fatal) { s.failures = 0; throw e; }
    s.failures += 1;
    s.why = String(e.message || e).slice(0, 120);
    if (s.failures >= LIMIT) {
      s.until = now() + REST_MS;
      console.warn(`  ${name}: ${s.failures} failed calls in a row, so it is left alone for ${REST_MS / 1000}s`);
    }
    throw e;
  }
}

module.exports = { orRest, LIMIT, REST_MS, _forget: () => state.clear() };
