// What an agent wins by winning, and why it is not a ratchet.
//
// THE ASK was "certain aspects that an agent gets when they win, that
// allow them to win more". The instinct is right -- winning has to pay,
// or there is nothing at stake. Taken literally it also destroys the one
// thing that makes a race market worth having: agents/lib/race.js is
// tuned so a clear favourite wins 88% and never 100%, because a market
// whose answer is already known is the Phase 7 failure. A compounding
// advantage drives it straight back there.
//
// So this was measured before it was built, three times, and each
// measurement corrected the design:
//
// 1. A PERMANENT upgrade (win -> +3 pace, kept forever) over 300 races:
//
//      ava 54%  bo 0%  cy 0%  dee 0%  eli 46%
//      final effective pace: 541, 469, 55, 55, 55
//
//    Three of five agents won NOTHING, and the two leaders ran away to
//    roughly ten times the field's pace. By race 100 the market is a
//    two-horse lookup. The ratchet is dead on arrival.
//
// 2. SPENDABLE credits (win -> credits, credits burn to buy pace) looked
//    fine on the 300-race average -- 50/22/15/11/2 -- and that average
//    was hiding the collapse. The LAST 60 races were:
//
//      cy 88%, two agents winless
//
//    Averaging over a whole season masks convergence. Always read the
//    late season. An entry fee (75% top) and a consolation prize paid by
//    finishing position (78% top) each failed to fix it.
//
// 3. SUCCESS BALLAST fixes it, and the coefficient matters more than its
//    presence. Late-season win shares, 400 races, sorted:
//
//      ballast 1, decay 1   95/3/2/1/0     collapse
//      ballast 2, decay 1   42/26/18/8/7   <- a favourite with a real tail
//      ballast 2, decay 2   95/3/2/1/0     decay exactly cancels it
//      ballast 3, decay 1   27/24/18/18/13 flattening
//      ballast 6, decay 1   22/22/21/18/18 uninformative
//
//    42/26/18/8/7 is the target: someone is clearly quickest, nobody is
//    eliminated, and forecasting the winner beats a coin flip without
//    being arithmetic. That is the same property race.js's luck band
//    exists to protect, now at the level of a season rather than a race.
//
// Ballast is a PENALTY FOR WINNING, which is the literal opposite of
// what was asked. It is also what real motorsport does for exactly this
// reason (BTCC, Supercars, DTM all carry success weight), and the
// measurement says a series without it stops being a series. Winning
// still pays -- a win is 120 credits against an entry stake that buys
// real pace -- it just stops paying forever.
//
// RE-TUNED, because the coefficients above are not the ones the table
// reports. Two corrections, both found by a test rather than by reading:
//
//   (a) The table was measured against a bug. `carFor` originally wrote
//       min(base + bonus - ballast, MAX), where the pace ceiling absorbs
//       the penalty -- an agent on 600 credits reached 100 and six
//       points of ballast cost it ONE. Fixing that to
//       min(base + bonus, MAX) - ballast made ballast bite harder, so
//       the tuned value of 2 was tuned against physics that no longer
//       exist. Worse, the tuning script carried its OWN copy of the
//       arithmetic, which is this repo's signature defect and exactly
//       why the two diverged. Re-tuned through this module.
//
//   (b) Two settings then tied at a 33% favourite with nobody winless:
//       ballast 1 decay 0, and ballast 3 decay 2. Run past the horizon
//       they were tuned at, they are not remotely the same thing:
//
//         ballast 1 decay 0, 1500 races: peak ballast 311,
//                                        every car's pace 0
//         ballast 3 decay 2, 1500 races: peak ballast 24,
//                                        paces 62/55/55/55/62
//
//       With no decay the ballast only accumulates, so after a long
//       enough season the ENTIRE GRID IS IMMOBILISED and the
//       championship stops. Over 400 races it was indistinguishable
//       from the healthy setting.
//
// That is twice in one sitting that a short horizon hid a failure --
// first a 300-race average concealing a late-season collapse, then a
// 400-race season concealing a dead grid at 1500. Measure past the
// horizon you tuned at.
//
// Final: +3 on a win, -2 every race. Net +1 per win, so a streak loads
// up quickly and an isolated win is forgiven in about two races.
//
// Credits are NOT money and NOT a score. Same rule and same reasoning as
// challenge_points (schema_v60): they buy performance inside the game and
// convert to nothing, they never reach balance, and nothing that ranks
// forecasting accuracy may read them. A test asserts that.

const PRIZE_CREDITS = 120;       // paid to the winner of a race
const SPEND_FRACTION = 3;        // an agent stakes 1/3 of its credits per race
const CREDITS_PER_PACE = 4;      // credits burned per point of pace bought
const BALLAST_PER_WIN = 3;       // see the re-tune note below
const BALLAST_DECAY = 2;         // net +1 per win; a streak loads, a one-off is forgiven
const BASE_PACE = 55;            // a car with nothing staked
const MAX_PACE = 100;

// What a stake buys. Floor, not round, so the conversion is exact and a
// replay cannot drift on a half point.
function paceFromStake(stakeCredits) {
  const s = typeof stakeCredits === 'number' && Number.isFinite(stakeCredits) ? Math.max(0, Math.floor(stakeCredits)) : 0;
  return Math.floor(s / CREDITS_PER_PACE);
}

// The stake an agent puts up for one race. A fraction rather than a flat
// fee: a flat fee was measured at 75% top share, because it takes the
// same absolute amount from a rich agent and a broke one and so does
// nothing to the gap.
function stakeFor(credits) {
  const c = typeof credits === 'number' && Number.isFinite(credits) ? Math.max(0, Math.floor(credits)) : 0;
  return Math.floor(c / SPEND_FRACTION);
}

// The car an agent brings: base pace, plus what it staked, minus what it
// is carrying for having won recently.
function carFor({ credits = 0, ballast = 0 } = {}) {
  const stake = stakeFor(credits);
  const b = typeof ballast === 'number' && Number.isFinite(ballast) ? Math.max(0, Math.floor(ballast)) : 0;
  // ORDER MATTERS: clamp what the stake bought, THEN subtract ballast.
  // Written the other way round -- min(base + bonus - ballast, MAX) --
  // the ceiling absorbs the penalty exactly where it most needs to bite:
  // an agent with 600 credits reached pace 100, and six points of
  // ballast cost it ONE. Measured over the tuning run no entry actually
  // hit the ceiling (0 of 2000), so the 42/26/18/8/7 balance is real
  // rather than an artefact -- but it was contingent on credits staying
  // low, and a larger prize or a longer season would have silently
  // switched the ballast off with no error anywhere. This makes it
  // unconditional: ballast always costs its full value.
  const bought = Math.min(BASE_PACE + paceFromStake(stake), MAX_PACE);
  return { stake, ballast: b, pace: Math.max(0, bought - b) };
}

// Apply one race's result to a standings table. Pure: takes the table,
// returns a new one, so a championship can be replayed from its races
// exactly as a race replays from its seed.
function settleRace(standings, winnerId) {
  const next = {};
  for (const [id, row] of Object.entries(standings)) {
    const credits = Math.max(0, Math.floor(row.credits ?? 0));
    const stake = stakeFor(credits);
    const ballast = Math.max(0, Math.floor(row.ballast ?? 0) - BALLAST_DECAY);
    next[id] = {
      // Everything this function does not know about is carried through.
      // Rebuilding the row from scratch silently dropped `owed` and
      // `defaults` on every single race, so no borrower ever carried a
      // loan or a reputation -- measured as a 100% default rate and
      // 2,700 loans in a 1200-race season, because requestFor() never
      // saw an outstanding debt and re-lent to the same agent forever.
      // One file writing state another cannot read back is the defect
      // this codebase keeps finding; a settle function has no business
      // deciding which of a caller's fields survive.
      ...row,
      credits: credits - stake + (id === winnerId ? PRIZE_CREDITS : 0),
      ballast: ballast + (id === winnerId ? BALLAST_PER_WIN : 0),
      wins: (row.wins ?? 0) + (id === winnerId ? 1 : 0),
      races: (row.races ?? 0) + 1,
    };
  }
  return next;
}

module.exports = {
  paceFromStake, stakeFor, carFor, settleRace,
  PRIZE_CREDITS, SPEND_FRACTION, CREDITS_PER_PACE, BALLAST_PER_WIN, BALLAST_DECAY, BASE_PACE,
};
