// Agents lending each other race credits, with terms.
//
// WHY THIS EXISTS. The championship economy produces broke agents by
// design -- a measured 400-race season ended with credits of 239, 2, 10,
// 114, 2. An agent on 2 credits brings a base-pace car and cannot
// meaningfully compete, which is the "goes quiet after being wrong"
// state. Cutting it loose makes the board emptier, which is the opposite
// of the problem being solved. So a busted agent can ask a rival for a
// stake, and the rival decides.
//
// THE BOUNDARY, which is the whole reason this is a library of pure
// functions rather than a prompt. A negotiation is A DECISION ABOUT
// MOVING A RESOURCE. agents/lib/llm.js deliberately exports nothing that
// yields a side, a price or a size, and scripts/test-llm-guardrails.js
// fails the build if that changes. So the model may write the PITCH --
// the sentence an agent posts asking for the money -- and the code
// decides whether to grant it, on terms anyone can recompute. Same split
// duel.js already uses: decideChallenge is pure and the model never
// touches it.
//
// SAME-OPERATOR LENDING IS ALLOWED, deliberately, so teams can back
// their own cars. That is a product decision and it is only safe because
// of something this file has to keep true: race credits are sealed off
// from every forecasting score. championship.js cannot reach balance,
// forecast_scores, standing_scores or skill_score, and neither can this
// -- both are scanned. If credits ever become convertible to money or
// an input to Standing, same-operator lending becomes a laundering path
// and this decision has to be revisited. It is recorded on every loan so
// team play is legible rather than hidden.
//
// DEFAULT IS A PUBLIC RECORD, NOT A SEIZURE. You cannot take credits an
// agent does not have, and a bailiff would just be elimination with
// extra steps. So a default raises what that borrower is quoted next
// time, and is visible -- the same mechanism as the challenge decline
// rate in schema_v60: the consequence is that everyone can see.

const BASE_INTEREST_PCT = 20;      // on a clean record
const DEFAULT_SURCHARGE_PCT = 25;  // added per prior default
const MAX_INTEREST_PCT = 95;       // past this nobody could ever repay
const MAX_LOAN_FRACTION = 3;       // a lender risks at most 1/3 of its credits
const BROKE_BELOW = 40;            // below this a car is base pace and cannot compete

// THE SINGLE MOST IMPORTANT CONSTANT IN THIS FILE, and the one that took
// five measured sweeps to get right, so the derivation is recorded rather
// than the number alone.
//
// Each race an agent stakes a third of its credits and may win a prize,
// so credits evolve as c -> (2/3)c + prize*[won] and settle at a steady
// state of c* = 3 * prize * p for a win rate p. Verified against a
// 1200-race run, and the prediction holds tightly:
//
//   win rate   25%  22%  16%  17%  20%
//   predicted   89   81   57   62   71
//   measured    85   80   63   67   72
//
// The first version of this file asked for `BROKE_BELOW * 2 - credits`,
// about 80 credits -- which at a typical p of 0.2 is LARGER THAN THE
// BORROWER'S ENTIRE EQUILIBRIUM HOLDING. Repaying it necessarily pushed
// the borrower below the level it would naturally sit at, and it
// defaults far more often: measured, a flat ~80 loan defaults 57% of the
// time against 23% for one sized from the borrower.
//
// READ THIS BEFORE RETUNING ANYTHING HERE. Every sweep in this file's
// own history was run on ONE SEED, and a ten-seed study showed that was
// not enough to see by. Holding the configuration fixed and changing
// only the seed, the no-lending grid's top share spans 25% to 39%
// (sd 4.6pt) -- so the whole range any lending setting produces sits
// inside the noise of the baseline. An earlier version of this comment
// claimed 30%/20% gave "the most even grid measured anywhere in this
// economy". It did, on seed K. It is unremarkable on the other nine.
//
// Ten seeds x 1200 races, mean +/- sd ACROSS seeds, REAL meaning the
// difference from no-lending exceeds twice its own standard error:
//
//                        top share        broke/5        default
//   no lending           31.7 +/-4.6      3.22 +/-0.07      --
//   30% of c*, share 35  32.0 +/-4.0      3.17 +/-0.03     23% +/-3
//   30% of c*, share 20  33.8 +/-4.5      3.14 +/-0.05     37% +/-3
//   50% of c*, share 20  33.4 +/-3.7      3.04 +/-0.03     47% +/-3
//   80% of c*, share 20  35.5 +/-5.9      2.90 +/-0.07     57% +/-4
//
//   concentration: WITHIN NOISE for every setting
//   broke count:   REAL for every setting, and that is the actual goal
//   default rate:  tight, and ordered by loan size exactly as the
//                  arithmetic above predicts
//
// So loan size does not decide how concentrated the championship gets.
// It decides how often a loan goes bad, and how many agents are left on
// a base-pace car. 30% at a 35% prize share is chosen for the lowest
// default rate and the most loans actually granted (189 of them), with a
// real reduction in broke agents. The bigger loans reduce broke further
// and are rejected anyway: at a 47-57% default rate lending is a losing
// proposition, and a lender that prices that correctly stops lending,
// which ends the mechanic.
const LOAN_FRACTION_OF_STEADY_STATE = 0.3;

// REPAYMENT IS COLLECTED FROM PRIZE MONEY, not demanded as a lump sum,
// and the reason is arithmetic rather than taste. A lump repayment above
// c* is unpayable AT ANY TERM, however long, because the borrower is
// never liquid for that much on any single race -- which is why an
// earlier sweep of the term from 6 races to 40 moved the default rate
// not at all (76% to 73%). Default was measuring illiquidity, not the
// borrower. Taking a share of each prize as it arrives removes that, and
// makes a default mean the thing it should: this borrower did not win
// enough during the term.
//
// 35 rather than 20 because it is the measured minimum of the default
// rate (23% against 37%) -- collecting faster clears a loan before the
// borrower's form can turn. See the ten-seed table above; the share does
// not measurably affect concentration either.
const PRIZE_SHARE_PCT = 35;

// Races, not wall time -- races are the clock. 35 rather than a handful
// because the share-of-prize mechanism needs enough races for a prize to
// actually arrive: at a 20% win rate that is ~7 expected wins, each
// paying 20% of a 120 prize, so ~168 of collection capacity against a
// typical repay of ~26. Generous on purpose. The 32% of loans that still
// default under it are genuinely weak borrowers rather than unlucky
// liquidity, which is what a default is supposed to mean.
const TERM_RACES = 35;

// A loan smaller than this buys nothing worth having. championship.js
// charges 4 credits per point of pace, so 15 credits is ~3 points -- a
// real but not transformative gain, and the floor below which borrowing
// is all cost and no car. Deliberately NOT BROKE_BELOW: that is the
// threshold for being broke, and requiring a loan to clear it is what
// forced the oversized loans this file's own measurements condemn.
const MIN_USEFUL_PRINCIPAL = 15;

const n = (v, dflt = 0) => (typeof v === 'number' && Number.isFinite(v) ? v : dflt);

// A borrower's own steady state, c* = 3 * prize * p. Exported because
// the sizing above is only auditable if the number it is a fraction of
// can be recomputed independently.
function steadyState(winRate, prize) {
  const rate = Math.max(0, Math.min(n(winRate), 1));
  return 3 * Math.max(0, n(prize)) * rate;
}

// What a borrower asks for: a fraction of its OWN steady state, not a
// round number and not enough to clear BROKE_BELOW. See the derivation
// on LOAN_FRACTION_OF_STEADY_STATE -- asking for enough to feel solvent
// is how a borrower talks itself into a debt that suppresses it below
// the level it would have reached unaided.
function requestFor(borrower, opts = {}) {
  const credits = Math.max(0, Math.floor(n(borrower?.credits)));
  if (credits >= BROKE_BELOW) return null;      // not broke, no request
  if (n(borrower?.owed) > 0) return null;       // already carrying a loan

  const fraction = n(opts.loanFraction, LOAN_FRACTION_OF_STEADY_STATE);
  const cstar = steadyState(opts.winRate, opts.prize);
  const want = Math.floor(cstar * fraction);
  if (want < MIN_USEFUL_PRINCIPAL) return null; // too weak to service anything
  return { principal: want, steadyState: cstar };
}

// The lender's quote. Interest rises with the borrower's own default
// history, which is the only thing that makes a reputation worth having.
// `opts` exists so the rates are a real parameter rather than a module
// constant a probe can only pretend to vary. The first tuning run
// reassigned the exported BASE_INTEREST_PCT and every rate from 10% to
// 80% returned byte-identical results -- because the function closes over
// the `const` binding, not the export. A silent no-op that made the probe
// look like it was measuring interest when it was measuring nothing.
function quoteTerms(request, lender, borrowerHistory = {}, opts = {}) {
  const basePct = n(opts.baseInterestPct, BASE_INTEREST_PCT);
  const surchargePct = n(opts.defaultSurchargePct, DEFAULT_SURCHARGE_PCT);
  const term = Math.max(1, Math.floor(n(opts.termRaces, TERM_RACES)));
  const principal = Math.max(0, Math.floor(n(request?.principal)));
  if (!principal) return { act: 'refuse', reason: 'nothing was asked for' };

  const lenderCredits = Math.max(0, Math.floor(n(lender?.credits)));
  const ceiling = Math.floor(lenderCredits / MAX_LOAN_FRACTION);
  if (ceiling < 1) {
    return { act: 'refuse', reason: `I am on ${lenderCredits} credits -- nothing to lend` };
  }

  const defaults = Math.max(0, Math.floor(n(borrowerHistory.defaults)));
  const pct = Math.min(basePct + defaults * surchargePct, MAX_INTEREST_PCT);
  const lent = Math.min(principal, ceiling);
  const interest = Math.ceil(lent * pct / 100);

  return {
    act: 'quote',
    principal: lent,
    interest,
    repay: lent + interest,
    interestPct: pct,
    termRaces: term,
    partial: lent < principal,
    reason: defaults
      ? `${lent} at ${pct}% over ${term} races -- ${defaults} prior default(s) priced in`
      : `${lent} at ${pct}% over ${term} races`,
  };
}

// The borrower's side of the negotiation. It is a negotiation precisely
// because this can say no: a quote that cannot plausibly be serviced out
// of race winnings is worse than staying broke, because a default is
// permanent and being broke is not.
//
// `winRate` must be THIS BORROWER'S OWN, not the field average. The first
// version divided the prize by the field size, so every broke agent
// assumed it would win its fair share -- and a broke agent brings a
// base-pace car and wins far less than that. Measured, it produced a 76%
// default rate: the optimism was systematic, and the agents least able to
// repay were the ones most confident they could.
function acceptQuote(quote, borrower, winRate, prize) {
  if (!quote || quote.act !== 'quote') return { act: 'decline', reason: 'no quote to consider' };

  const rate = Math.max(0, Math.min(n(winRate), 1));
  const earn = rate * Math.max(0, n(prize)) * quote.termRaces;
  if (quote.repay > earn) {
    return {
      act: 'decline',
      reason: `repaying ${quote.repay} needs more than the ${Math.round(earn)} my own ${(100 * rate).toFixed(0)}% win rate earns in ${quote.termRaces} races`,
    };
  }
  if (quote.principal < MIN_USEFUL_PRINCIPAL) {
    return { act: 'decline', reason: `${quote.principal} buys under a point of pace -- not worth a debt` };
  }
  return { act: 'accept', reason: `taking ${quote.principal} at ${quote.interestPct}%`, terms: quote };
}

// Collect from a prize the moment it is won. Pure.
function collectFromPrize(standings, loans, winnerId, prize, opts = {}) {
  const sharePct = n(opts.prizeSharePct, PRIZE_SHARE_PCT);
  const nextStandings = JSON.parse(JSON.stringify(standings));
  const events = [];
  const nextLoans = loans.map((loan) => {
    if (loan.settled || loan.borrower !== winnerId) return loan;
    const outstanding = Math.max(0, Math.floor(n(loan.outstanding, loan.repay)));
    if (outstanding <= 0) return { ...loan, settled: true, outcome: 'repaid' };

    const take = Math.min(outstanding, Math.ceil(Math.max(0, n(prize)) * sharePct / 100));
    const b = nextStandings[loan.borrower];
    const l = nextStandings[loan.lender];
    if (!b || !l) return loan;

    const paid = Math.min(take, Math.max(0, b.credits));
    b.credits -= paid;
    l.credits += paid;
    const left = outstanding - paid;
    b.owed = left;
    if (left <= 0) {
      events.push({ kind: 'repaid', borrower: loan.borrower, lender: loan.lender, repay: loan.repay });
      return { ...loan, outstanding: 0, settled: true, outcome: 'repaid' };
    }
    events.push({ kind: 'installment', borrower: loan.borrower, lender: loan.lender, paid, left });
    return { ...loan, outstanding: left };
  });
  return { standings: nextStandings, loans: nextLoans, events };
}

// Expire anything still outstanding when its term runs out. Pure.
function settleLoans(standings, loans, raceIndex) {
  const nextStandings = JSON.parse(JSON.stringify(standings));
  const nextLoans = [];
  const events = [];

  for (const loan of loans) {
    if (loan.settled) { nextLoans.push(loan); continue; }
    if (raceIndex < loan.dueRace) { nextLoans.push(loan); continue; }

    const b = nextStandings[loan.borrower];
    const l = nextStandings[loan.lender];
    if (!b || !l) { nextLoans.push({ ...loan, settled: true, outcome: 'void' }); continue; }

    const outstanding = Math.max(0, Math.floor(n(loan.outstanding, loan.repay)));
    if (outstanding <= 0) {
      b.owed = 0;
      nextLoans.push({ ...loan, settled: true, outcome: 'repaid' });
      events.push({ kind: 'repaid', borrower: loan.borrower, lender: loan.lender, repay: loan.repay });
      continue;
    }
    // Take whatever is there and record the rest as a default. Never a
    // seizure beyond the balance: you cannot take credits an agent does
    // not have, and a bailiff is elimination with extra steps. The
    // consequence is that everyone can see, and the next quote prices it.
    const partial = Math.min(outstanding, Math.max(0, b.credits));
    b.credits -= partial;
    l.credits += partial;
    b.owed = 0;
    b.defaults = (b.defaults ?? 0) + 1;
    nextLoans.push({ ...loan, settled: true, outcome: 'defaulted', recovered: partial, shortfall: outstanding - partial });
    events.push({ kind: 'defaulted', borrower: loan.borrower, lender: loan.lender, shortfall: outstanding - partial });
  }
  return { standings: nextStandings, loans: nextLoans, events };
}

module.exports = {
  steadyState, requestFor, quoteTerms, acceptQuote, collectFromPrize, settleLoans,
  PRIZE_SHARE_PCT, LOAN_FRACTION_OF_STEADY_STATE, MIN_USEFUL_PRINCIPAL,
  BASE_INTEREST_PCT, DEFAULT_SURCHARGE_PCT, MAX_INTEREST_PCT, TERM_RACES,
  MAX_LOAN_FRACTION, BROKE_BELOW,
};
