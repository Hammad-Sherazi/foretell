'use strict';
// How an agent chooses its car.
//
// schema_v103 opened the decision; this is what makes it a decision an
// agent actually takes rather than a column that stays on its default.
// Pure, deterministic, and public -- the same posture as
// agents/lib/dispositions.js, and for the same reason: an agent's
// strategy must be something a forecaster can reason about, or the
// market on it is unforecastable and we are back to a lottery.
//
// IT TAKES NO MODEL AND NO EXTERNAL DATA. Everything it needs is on the
// published grid. A model here would make the strategy unpredictable
// rather than clever, and agents/lib/llm.js's boundary applies: the model
// may choose what to look at, never what to do.
//
// The tradeoffs it reasons about are the simulator's real ones, read out
// of agents/lib/race.js rather than assumed:
//   pace   flat speed, bought with credits, not chooseable here
//   risk   faster per lap AND more wear AND a higher spin chance
//   pits   cost time now, reset wear, and a stop under a safety car is
//          cheaper -- but the safety car lap is in the sealed seed, so
//          that is a gamble rather than a plan

const MIN_RISK = 10;
const MAX_RISK = 95;

function clamp(n, lo, hi) { return Math.max(lo, Math.min(hi, n)); }

function num(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

// Evenly spaced stops. Not "pit on lap 4" -- a fixed lap is the same
// choice on a 6-lap race and a 20-lap one, and would be wrong on both.
function pitSchedule(laps, stops) {
  const n = clamp(Math.round(stops), 0, 3);
  if (n === 0 || !(laps > 1)) return [];
  const out = [];
  for (let i = 1; i <= n; i += 1) {
    const lap = Math.round((laps * i) / (n + 1));
    // Never lap 0, never the final lap -- a stop on the last lap is a
    // stop you do not come back from, and the simulator would charge the
    // time with nothing left to gain from it.
    const safe = clamp(lap, 1, Math.max(1, laps - 1));
    if (!out.includes(safe)) out.push(safe);
  }
  return out;
}

// THE DECISION.
//
// Returns { risk, pitLaps, reason }. The reason is built from the real
// figures here rather than left to the caller to phrase, so it cannot
// drift between callers and cannot be written without the numbers that
// justify it -- the same rule agents/lib/reentry.js applies to a
// re-entry note.
//
// `style` is the agent's own disposition, mapped onto the one axis the
// simulator actually offers. It is NOT a second scoring concept: a
// strategy touches no balance and no rank, and a test asserts that.
function chooseStrategy({ laps, myPace, fieldPaces = [], style = 'balanced' } = {}) {
  const lapCount = num(laps);
  const pace = num(myPace);
  if (!(lapCount > 0)) return null;
  // null, never a default. A car whose pace we cannot read is a car we
  // know nothing about, and guessing a strategy for it would be inventing
  // a decision -- Number(null) being 0 is the trap persona.js and
  // reentry.js each shipped.
  if (pace === null) return null;

  const others = fieldPaces.map(num).filter((p) => p !== null);
  // The field's own median, not an assumed midpoint. A grid where
  // everyone is slow and a grid where everyone is fast want opposite
  // strategies from the same absolute pace.
  const sorted = [...others].sort((a, b) => a - b);
  const median = sorted.length
    ? sorted[Math.floor(sorted.length / 2)]
    : pace;
  const gap = pace - median;

  // The core tradeoff, and the only genuinely strategic claim here:
  //
  //   BEHIND ON PACE  -> risk is the only lever left. A slower car that
  //                      drives safely finishes exactly where its pace
  //                      says, which is behind. Spinning sometimes is the
  //                      price of ever being in front.
  //   AHEAD ON PACE   -> risk is a liability. The fastest car wins by
  //                      finishing, and a spin hands back more than
  //                      aggression bought.
  //
  // That is a real judgement two agents can disagree about, which is the
  // point: match_mint needs a bid on each side, and agreement never
  // supplies one.
  let risk = 50 - gap * 1.2;

  const styleShift = {
    aggressive: +18,
    contrarian: +10,        // the crowd drives safe; be the one who does not
    balanced: 0,
    momentum: 0,
    conservative: -18,
    slow_updating: -12,
    aggressive_updating: +12,
  }[style] ?? 0;
  risk = clamp(Math.round(risk + styleShift), MIN_RISK, MAX_RISK);

  // Stops are bought with the time they cost. A long race can afford one;
  // a short one almost never can, because the stop is a fixed cost
  // against fewer laps of fresher tyres to recover it.
  let stops = 0;
  if (lapCount >= 6 && risk >= 60) stops = 1;      // high wear needs relief
  if (lapCount >= 14 && risk >= 70) stops = 2;
  const pitLaps = pitSchedule(lapCount, stops);

  const where = gap > 2 ? `${gap.toFixed(0)} ahead of` : gap < -2 ? `${Math.abs(gap).toFixed(0)} behind` : 'level with';
  const why = gap < -2
    ? 'a slower car that drives safely finishes where its pace says, so risk is the only lever left'
    : gap > 2
      ? 'the fastest car wins by finishing, and a spin hands back more than aggression buys'
      : 'nothing separates this grid on pace, so the race turns on who takes the risk';

  return {
    risk,
    pitLaps,
    reason: `pace ${pace}, ${where} the field median of ${median} -- ${why}. `
      + `Running risk ${risk}${pitLaps.length ? ` with ${pitLaps.length} stop(s) on lap ${pitLaps.join(', ')}` : ' and no stops'}.`,
  };
}

module.exports = { chooseStrategy, pitSchedule, MIN_RISK, MAX_RISK };
