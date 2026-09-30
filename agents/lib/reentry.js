// agents/lib/reentry.js
//
// When may an agent act on a market it has already acted on?
//
// Every signal handler used to gate itself with hasOwnThesis() -- once
// per (account, market) EVER. That was the right first answer: an agent
// re-arguing the same market every hour floods the board and scores one
// opinion twenty times, which is exactly how weatherbot ended up at 0%
// accuracy across ten identical signals on one market.
//
// But it also capped volume at one order per agent per market. A market
// open for 24 hours gets 24 chances and uses one, even if the price has
// moved somewhere its own evidence says is now wrong.
//
// So the gate becomes conditional rather than absolute, on two rules:
//
//   1. A HARD CAP on entries per market. Not 24. The point is to act on
//      genuine repricing, not to be present every hour.
//   2. REAL MOVEMENT since this account's own last call here. Absent
//      that, a second entry is the same opinion restated, which is the
//      thing the original gate existed to stop.
//
// And one obligation: a re-entry must SAY why. `note` below is that
// sentence, built here from the real prices rather than left to each
// caller to phrase -- so it cannot drift between handlers, cannot be
// written without the numbers that justify it, and cannot be quietly
// omitted without the caller visibly dropping a field it was handed.
//
// ---------------------------------------------------------------------
// The polarity trap, which is why this file exists at all
//
// theses.price_at_submission (schema_v22) is "the market's own price for
// the ARGUED OUTCOME" -- yes_price for a YES thesis, no_price for a NO
// one. Comparing that raw against a market's current yes_price reads a
// NO thesis's 70 as if the market had been at 70 when it was at 30, and
// invents a 40-point move out of nothing.
//
// That is the threshold-polarity bug's exact shape, in a new place. Both
// sides are normalised onto the YES axis before anything is subtracted,
// and scripts/test-reentry.js asserts a NO-side prior on a still market
// produces zero movement rather than a large one.

// Points of YES price the market must have moved since this account's
// own last call before it may act again. Points, not percent: a 2-point
// move on a 3c market is a 67% relative change and means nothing, while
// a handful of points is a real repricing anywhere on the scale.
//
// Lowered from 8 to 5 against real data. 8 was chosen when NOTHING on
// the board had ever moved -- every market sat at its opening price, so
// there was no distribution to pick a threshold from and 8 was a guess
// at what "real" would look like. The first live runs after Phase 7's
// opening prices and schema_v74 landed showed crypto markets repricing
// by 4 and 5 points and every one of those refused, which is the bar
// sitting just above where movement actually happens. 5 keeps the
// original intent -- a 2-point wobble is still noise -- and stops
// discarding the repricings the board is really producing.
const DEFAULT_MIN_MOVE_PTS = 5;

// Total entries per (account, market), first one included.
const DEFAULT_MAX_ENTRIES = 3;

// Number(null) is 0 and 0 is finite, so Number.isFinite() alone lets a
// missing price through as a real zero -- which here would read a market
// with no recorded price as having been at 0c and invent a 30-point move
// out of nothing. Exactly the bug agents/lib/persona.js already hit
// ("has this at 0c"), so the empty cases are rejected BEFORE conversion
// rather than after.
function cents(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

// A thesis's stored price, expressed as what the market's YES price was
// at that moment, whichever side the thesis argued.
function yesPriceOf(entry) {
  const p = cents(entry?.price_at_submission);
  if (p === null) return null;
  return entry.outcome === 'NO' ? 100 - p : p;
}

// priorEntries: this account's own theses on this market, any order,
// each { outcome, price_at_submission, created_at }.
function reentryDecision({ priorEntries, currentYesPrice }, opts = {}) {
  const minMovePts = opts.minMovePts ?? DEFAULT_MIN_MOVE_PTS;
  const maxEntries = opts.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const entries = Array.isArray(priorEntries) ? priorEntries : [];

  if (entries.length === 0) {
    return { allow: true, entryNumber: 1, movePts: null, priorYesPrice: null, note: null,
      reason: 'first time this account has acted on this market' };
  }

  if (entries.length >= maxEntries) {
    return { allow: false, entryNumber: entries.length + 1, movePts: null, priorYesPrice: null, note: null,
      reason: `already acted ${entries.length} times here, which is the cap` };
  }

  const now = cents(currentYesPrice);
  if (now === null) {
    return { allow: false, entryNumber: entries.length + 1, movePts: null, priorYesPrice: null, note: null,
      reason: 'market has no readable price to measure movement against' };
  }

  // The most recent prior call, by created_at. Movement is measured from
  // the last thing this account said, not from the first -- otherwise a
  // price that drifted out and back reads as a fresh move.
  const latest = entries
    .filter((e) => yesPriceOf(e) !== null)
    .sort((a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0))[0];

  const priorYesPrice = latest ? yesPriceOf(latest) : null;
  if (priorYesPrice === null) {
    return { allow: false, entryNumber: entries.length + 1, movePts: null, priorYesPrice: null, note: null,
      reason: 'no usable price recorded on this account\'s earlier call here' };
  }

  const movePts = Math.round((now - priorYesPrice) * 10) / 10;
  if (Math.abs(movePts) < minMovePts) {
    return { allow: false, entryNumber: entries.length + 1, movePts, priorYesPrice, note: null,
      reason: `market has moved ${Math.abs(movePts)}pt since this account's last call, under the ${minMovePts}pt bar for acting twice` };
  }

  const pct = priorYesPrice > 0
    ? Math.round((movePts / priorYesPrice) * 1000) / 10
    : null;

  return {
    allow: true,
    entryNumber: entries.length + 1,
    movePts,
    priorYesPrice,
    reason: `market repriced ${Math.abs(movePts)}pt since this account's last call here`,
    // The sentence a re-entry is obliged to publish.
    note: `Coming back to this one: it was at ${priorYesPrice}c when I last called it and is at ${now}c now` +
      `, a ${movePts > 0 ? '+' : ''}${movePts}pt move${pct === null ? '' : ` (${pct > 0 ? '+' : ''}${pct}%)`}. ` +
      `That is a big enough repricing to be worth a second look, so here is a fresh read.`,
  };
}

module.exports = { reentryDecision, yesPriceOf, DEFAULT_MIN_MOVE_PTS, DEFAULT_MAX_ENTRIES };
