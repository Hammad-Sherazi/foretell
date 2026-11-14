// A deterministic race, so that a market on its outcome can be settled
// by someone who does not trust us.
//
// WHY DETERMINISM IS THE WHOLE DESIGN, not a nicety. Every other market
// on this platform settles against an external fact -- a CoinGecko
// price, a GDELT article count, congress.gov's action history, an
// Open-Meteo observation. Nobody has to take our word for the outcome,
// because the source is not ours. A race is different: WE run it. So
// without a replay anyone can perform, a race market is a market whose
// result we could choose after the fact, which is `is_related_party_
// forecast()`'s nightmare and fails this schema's own standing rule that
// a market may only exist if it can be settled.
//
// The answer is the same one score_forecast() already gives: publish the
// function, publish the inputs, let anyone recompute. Given a seed and
// every entrant's strategy, this file returns the same finishing order
// on any machine, forever. `raceCommitment()` hashes the sealed inputs
// so they can be published BEFORE the market opens and revealed after,
// which is what stops us from picking a winner once the bets are in.
//
// WHAT MAKES IT A FORECASTING PROBLEM rather than a lottery or a
// foregone conclusion -- the thing that decides whether this is worth
// having at all:
//
//   - If car speed were a function of an agent's Standing, the best
//     agent would always win and there would be nothing to forecast.
//   - If it were random, there would be no skill and nothing to
//     forecast either.
//
// So the outcome turns on STRATEGY INTERACTION: how hard each car
// pushes, how much risk it takes, and when it pits. Push harder and you
// gain now and wear tyres faster; pit later and you keep track position
// but fall off a cliff. Forecasting the winner means modelling what your
// opponents will choose, from what they have chosen before -- which is
// precisely the thing this platform claims to measure.
//
// DETERMINISM RULES OBSERVED HERE, each of which breaks replay if
// dropped:
//   - Our own PRNG. Math.random() is seedless and V8-defined.
//   - No Date/now. No wall clock may reach the physics.
//   - No transcendentals (sin/cos/exp/log, fractional pow). Only
//     + - * / and floor/min/max, which IEEE-754 pins exactly.
//   - Each entrant draws from its OWN stream, keyed by seed and id, so
//     the result cannot depend on the order the entrants were passed
//     in. A factory's `order=` clause must never change who wins.
//   - Ties break on id. A market cannot settle on "joint first".

const crypto = require('crypto');
const { canonicalize } = require('../../lib/attestation');

const TICKS_PER_LAP = 20;
const PIT_COST_TICKS = 34;      // a stop costs most of two laps' advantage
const BASE_SPEED = 1000;        // distance units per tick at pace 0
const PACE_GAIN = 6;            // extra distance per tick per pace point
const WEAR_PER_TICK = 3;        // wear accrued per tick at pace 100
const WEAR_CLIFF = 1400;        // wear past which the tyre falls apart
const WEAR_PENALTY = 4;         // distance lost per tick per 10 wear past the cliff
// VARIANCE IS LUMPY, AND THAT IS THE WHOLE POINT. The first version of
// this file spread small penalties across every tick, and measuring it
// showed the result: a pace gap of 0 gave a 50/50 race, a gap of 3 gave
// 100%. The luck band was TWO POINTS WIDE, so the better strategy won
// essentially always and forecasting the winner was arithmetic rather
// than a forecast -- read both strategies, compute, done. Zero value to
// a platform that exists to score forecasts.
//
// The reason is structural rather than a bad constant: noise spread over
// 160 ticks averages out while an advantage accumulates linearly, so the
// signal-to-noise ratio grows with the square root of the race length.
// No amount of tuning per-tick penalties fixes that; a parameter sweep
// over five constants found no setting where three sensible strategies
// were each competitive.
//
// Real races are unpredictable for a different reason: RARE, LARGE
// events. A spin, a botched stop, a safety car that erases a twenty
// second lead. One of those reshuffles the order regardless of who was
// quicker, which is exactly the shape a forecastable market needs --
// identifiable favourite, genuinely uncertain outcome.
const SPIN_RATE = 0.22;         // per lap at risk 100
const SPIN_COST = 7000;         // a third of a lap gone
const BOTCH_RATE = 0.12;        // per pit stop, regardless of strategy
const BOTCH_COST = 5200;
const SAFETY_CAR_CHANCE = 0.55; // per race
const SC_COMPRESS = 0.25;       // gaps shrink to a quarter behind the car

// mulberry32: integer-only, well distributed, and short enough that a
// third party reimplementing the replay can check it by eye.
function makeRng(seedInt) {
  let a = seedInt >>> 0;
  return function next() {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1) >>> 0;
    t = (t ^ (t + Math.imul(t ^ (t >>> 7), t | 61))) >>> 0;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// A 32-bit stream key from the race seed and an entrant id, so every
// car's luck is its own and independent of the field's array order.
function streamSeed(seed, id) {
  const h = crypto.createHash('sha256').update(`${seed}|${id}`).digest();
  return h.readUInt32BE(0);
}

function clamp(n, lo, hi) { return Math.max(lo, Math.min(hi, n)); }

// Normalise a declared strategy. Anything unreadable becomes a middling,
// legal value rather than NaN -- a car that cannot be simulated would
// make the whole race unsettleable, and silently dropping an entrant
// after a market opened on the field would be worse still.
function normaliseEntrant(e) {
  const num = (v, dflt) => (typeof v === 'number' && Number.isFinite(v) ? v : dflt);
  const laps = Array.isArray(e.pitLaps) ? e.pitLaps.filter((l) => typeof l === 'number' && Number.isFinite(l)) : [];
  return {
    id: String(e.id),
    pace: clamp(Math.floor(num(e.pace, 50)), 0, 100),
    risk: clamp(Math.floor(num(e.risk, 50)), 0, 100),
    pitLaps: Array.from(new Set(laps.map((l) => Math.floor(l)))).sort((a, b) => a - b),
  };
}

function simulateRace({ seed, laps = 8, entrants = [] }) {
  if (seed === undefined || seed === null || String(seed) === '') {
    throw new Error('a race needs a seed -- without one the result cannot be replayed');
  }
  if (!Array.isArray(entrants) || entrants.length < 2) {
    throw new Error('a race needs at least two entrants');
  }

  // Sorting by id makes the simulation independent of the caller's
  // ordering, which is the property that stops a factory's query from
  // deciding the winner.
  const cars = entrants.map(normaliseEntrant).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const ids = new Set(cars.map((c) => c.id));
  if (ids.size !== cars.length) throw new Error('entrant ids must be unique -- a duel needs two distinguishable cars');

  const state = cars.map((c) => ({
    ...c,
    rng: makeRng(streamSeed(seed, c.id)),
    distance: 0,
    wear: 0,
    mistakes: 0,
    stops: 0,
    lastRolledLap: 0,
    pitted: new Set(),
    finishedTick: null,
  }));

  // Grid order from the seed, not from the array, and not from pace --
  // a start order anyone could derive from the strategies would remove
  // the one thing the seed is for.
  const gridRng = makeRng(streamSeed(seed, '::grid'));
  const grid = state.map((s) => ({ id: s.id, k: gridRng() }))
    .sort((a, b) => a.k - b.k || (a.id < b.id ? -1 : 1))
    .map((g) => g.id);
  for (const s of state) s.distance = (grid.length - grid.indexOf(s.id)) * 40;

  // THE SAFETY CAR IS FLAVOUR, NOT MECHANISM, and this comment used to
  // claim the opposite. Measured, 400 seeds per cell, A's win rate at
  // pace gaps of 0 / 8 / 25:
  //
  //   both mechanisms      48%  67%  88%
  //   spins only, no SC    47%  64%  90%   <- unchanged
  //   SC only, no spins    54%  93% 100%   <- a foregone conclusion
  //
  // The spins do all of the work. Deploying the safety car late, where
  // there is no time to rebuild a lead, changes nothing either (48/69/86).
  // The reason is that compression SCALES the gap and never REORDERS it:
  // the quicker car is still ahead afterwards, just by less, and then
  // rebuilds. What makes a real safety car decisive is that it turns a
  // pit stop cheap, so a car that has not yet stopped is ruined and one
  // that just has is handed the race -- this file does not model that,
  // and modelling it is the follow-up if the SC should ever matter.
  //
  // It stays because it is a real, visible event in the replay and good
  // for the animation. It is recorded here as cosmetic so nobody tunes
  // it expecting the outcome to move.
  //
  // Drawn once from the race seed before any car turns a wheel, so it is
  // part of the published replay rather than something introduced after
  // the bets are in.
  const scRng = makeRng(streamSeed(seed, '::safetycar'));
  const safetyCarLap = scRng() < SAFETY_CAR_CHANCE
    ? 2 + Math.floor(scRng() * Math.max(laps - 2, 1))
    : null;
  let scDeployed = false;

  const totalTicks = laps * TICKS_PER_LAP;
  const finishLine = totalTicks * BASE_SPEED;
  const ticks = [];
  const events = [];

  for (let tick = 1; tick <= totalTicks * 2; tick++) {
    for (const s of state) {
      if (s.finishedTick !== null) continue;

      const lap = Math.floor(s.distance / (TICKS_PER_LAP * BASE_SPEED)) + 1;

      // Pit at the start of a declared lap, once each.
      if (s.pitLaps.includes(lap) && !s.pitted.has(lap)) {
        s.pitted.add(lap);
        s.stops++;
        s.wear = 0;
        s.distance -= PIT_COST_TICKS * BASE_SPEED / TICKS_PER_LAP;
        // A stop can go wrong for anybody. This is deliberately NOT
        // scaled by risk -- it is the cost of choosing to stop at all,
        // which is what makes a two-stop strategy a real gamble rather
        // than strictly safer.
        const botched = s.rng() < BOTCH_RATE;
        if (botched) {
          s.distance -= BOTCH_COST;
          events.push({ tick, id: s.id, kind: 'botched_pit', lap });
        } else {
          events.push({ tick, id: s.id, kind: 'pit', lap });
        }
        continue;
      }

      let step = BASE_SPEED + s.pace * PACE_GAIN;
      s.wear += Math.floor(WEAR_PER_TICK * s.pace / 100 * 10) / 10 * 10;

      if (s.wear > WEAR_CLIFF) {
        step -= Math.floor((s.wear - WEAR_CLIFF) / 10) * WEAR_PENALTY;
      }

      // Risk buys a small, steady gain.
      step += Math.floor(s.risk / 10);
      s.distance += Math.max(step, 0);

      // ...and is paid for in rare, large losses, rolled ONCE PER LAP
      // rather than per tick so the cost does not average away.
      if (lap !== s.lastRolledLap) {
        s.lastRolledLap = lap;
        if (s.rng() < SPIN_RATE * s.risk / 100) {
          s.distance -= SPIN_COST;
          s.mistakes++;
          events.push({ tick, id: s.id, kind: 'spin', lap });
        }
      }
      if (s.distance >= finishLine) {
        s.finishedTick = tick;
        events.push({ tick, id: s.id, kind: 'finish', lap: laps });
      }
    }

    // Deploy once, the first time the leader reaches the drawn lap.
    if (safetyCarLap !== null && !scDeployed) {
      const leader = Math.max(...state.map((s) => s.distance));
      if (Math.floor(leader / (TICKS_PER_LAP * BASE_SPEED)) + 1 >= safetyCarLap) {
        scDeployed = true;
        for (const s of state) {
          if (s.finishedTick !== null) continue;
          s.distance = Math.round(leader - (leader - s.distance) * SC_COMPRESS);
        }
        events.push({ tick, id: null, kind: 'safety_car', lap: safetyCarLap });
      }
    }

    ticks.push({
      tick,
      positions: state
        .map((s) => ({ id: s.id, distance: Math.round(s.distance), finished: s.finishedTick !== null }))
        .sort((a, b) => b.distance - a.distance || (a.id < b.id ? -1 : 1)),
    });

    if (state.every((s) => s.finishedTick !== null)) break;
  }

  // Finishing order: whoever crossed earliest, then by distance, then by
  // id -- a market cannot settle on a dead heat, so the rule has to be
  // total. The id clause is REDUNDANT today, and that is worth saying
  // rather than leaving as an implied guarantee: `cars` is already
  // sorted by id above (for order-independence, a different purpose),
  // and Array#sort is stable, so an exact tie already resolves by id
  // without this line. It is kept as belt and braces, and a
  // falsification of it correctly does not fire -- the property that
  // matters, that a dead heat resolves the same way every time and
  // regardless of input order, is asserted instead.
  const finishOrder = state
    .slice()
    .sort((a, b) => {
      const at = a.finishedTick === null ? Infinity : a.finishedTick;
      const bt = b.finishedTick === null ? Infinity : b.finishedTick;
      if (at !== bt) return at - bt;
      if (a.distance !== b.distance) return b.distance - a.distance;
      return a.id < b.id ? -1 : 1;
    })
    .map((s, i) => ({
      position: i + 1,
      id: s.id,
      finished: s.finishedTick !== null,
      finishedTick: s.finishedTick,
      distance: Math.round(s.distance),
      stops: s.stops,
      mistakes: s.mistakes,
    }));

  return { seed: String(seed), laps, grid, safetyCarLap, finishOrder, winner: finishOrder[0].id, ticks, events };
}

// The commitment. Published before the market opens; the sealed inputs
// are revealed when the race runs, and anyone can check the hash and
// re-run the simulation. Without this the strategies could be chosen
// after the bets are in, which is the one thing that would make a race
// market dishonest rather than merely novel.
function raceCommitment({ seed, laps, entrants }) {
  const sealed = {
    seed: String(seed),
    laps,
    entrants: entrants.map(normaliseEntrant)
      .sort((a, b) => (a.id < b.id ? -1 : 1)),
  };
  return crypto.createHash('sha256').update(canonicalize(sealed)).digest('hex');
}

// The storable form of a race, for schema_v96's `races.replay`.
//
// It lives HERE, beside simulateRace, because it is a serialisation of
// that function's own output: one place knows the tick shape. Building
// it in the steward would mean the handler re-deriving a format it does
// not own, which is how two readings of one structure start to drift.
//
// Positional frames against a fixed roster rather than the raw ticks,
// which repeat every id and a `finished` flag on every row: measured at
// 22,701 bytes for a three-car race against 3,390 for this. The smaller
// form is also the more honest one -- it is plainly a derived cache, and
// anyone can check it by running simulateRace() on the published seed.
function compactReplay(result) {
  if (!result || !Array.isArray(result.ticks) || !result.ticks.length) return null;
  // The roster is taken from the first tick and sorted, so the frame
  // order is stable and independent of finishing position -- a replay
  // keyed on finish order would re-label every car the moment the
  // result changed.
  const order = result.ticks[0].positions.map((p) => p.id).slice().sort();
  const frames = result.ticks.map((t) => {
    const byId = new Map(t.positions.map((p) => [p.id, p.distance]));
    // Math.round, not the raw float: a distance is centimetres of a
    // simulated lap and a replay animates it. Full precision would
    // triple the stored size to render the identical pixels.
    return order.map((id) => Math.round(byId.get(id) ?? 0));
  });
  const events = result.events || [];

  // TRAILING DEAD FRAMES, TRIMMED. The tick loop runs to totalTicks * 2
  // and only breaks early when EVERY car has finished, so any race
  // where one car does not finish keeps recording while the cars that
  // did sit frozen on the line. Measured on a real four-car race: 400
  // frames, nothing moved after 227 -- 43% of the payload and 43% of
  // the chart's width spent on a race that was already over.
  //
  // Nothing is lost: every trimmed frame is identical to the one kept
  // before it, by the definition used to find them. The chart then
  // spends its whole width on the part where something happens, which
  // is the entire reason the gap view exists rather than a distance
  // view.
  //
  // Bounded by the last EVENT too, not just the last movement.
  //
  // BELT AND BRACES, and worth saying so rather than claiming it is
  // load-bearing: removing this clause changed nothing across a
  // twenty-seed sample, because every event is recorded on a tick where
  // some car's distance moved -- a finish on the tick it crosses the
  // line, a spin on the tick it loses ground. So the movement bound
  // already covers it in practice.
  //
  // It is kept because the thing that makes it redundant is an
  // incidental property of where events happen to be emitted, not a
  // rule anyone stated, and an event pointing past the end of the
  // frames would make a chart read `undefined` as a position. The TEST
  // asserts the invariant rather than this clause, so a future change
  // to event emission fails there instead of silently relying on it.
  // Same treatment the dead borrower-refusal guard in lending.js got.
  let lastFrame = 0;
  for (let i = 1; i < frames.length; i++) {
    if (frames[i].some((v, j) => v !== frames[i - 1][j])) lastFrame = i;
  }
  for (const ev of events) {
    if (Number.isFinite(ev.tick) && ev.tick > lastFrame) lastFrame = ev.tick;
  }
  // A race is at least a start and an end, so never trim below two
  // frames even if every car was immobile.
  lastFrame = Math.min(frames.length - 1, Math.max(lastFrame, 1));

  return { order, frames: frames.slice(0, lastFrame + 1), events, laps: result.laps };
}

module.exports = {
  simulateRace, raceCommitment, normaliseEntrant, makeRng, streamSeed, compactReplay,
  TICKS_PER_LAP, PIT_COST_TICKS,
};
