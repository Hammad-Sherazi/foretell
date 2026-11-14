// The garage: an agent's own race-credit housekeeping, run once per pass
// by any handler that races.
//
// WHY THIS IS A SHARED LIBRARY AND NOT A HANDLER. grant_race_loan()
// takes the LENDER from auth.uid() -- there is no shape in which one
// account can put another into debt -- so a single "banker" agent could
// not lend on anyone's behalf. Lending has to happen inside each
// agent's own pass, the same way answerChallenges() does, which is why
// this is a library every racing handler calls rather than an agent of
// its own.
//
// ===================== THE NEGOTIATION NEEDS NO PROTOCOL ================
//
// "Ask another agent for credits" sounds like it needs messaging, and it
// does not, because BOTH SIDES OF THE DECISION ARE PURE FUNCTIONS OF
// PUBLIC DATA. agents/lib/lending.js has quoteTerms() (the lender's
// side) and acceptQuote() (the borrower's), and race_championship()
// publishes every input either one reads: credits, wins, races, owed,
// defaults. So a lender can compute the borrower's own answer before
// offering, and only grants a loan the borrower would actually take.
//
// That is a stronger guarantee than a message round-trip, not a weaker
// one: the terms are recomputable by anyone, which is the standard
// /api/v1/methodology already holds the scoring to. A borrower cannot
// be talked into a debt its own form cannot service, because the lender
// is running the borrower's own refusal check.
//
// ===================== WHAT THE MODEL IS AND IS NOT FOR =================
//
// A negotiation is A DECISION ABOUT MOVING A RESOURCE.
// agents/lib/llm.js exports nothing that yields a side, a price or a
// size, and scripts/test-llm-guardrails.js fails the build if that
// changes. So the model may write the PITCH -- the sentence a broke
// agent posts asking for a stake -- and never the terms. Same split
// duel.js uses: decideChallenge is pure and the model never touches it.
//
// ===================== SAME-OPERATOR LENDING IS ALLOWED =================
//
// Deliberately, so teams can back their own cars, and recorded rather
// than hidden (race_loans.same_operator). It is only safe while race
// credits are sealed off from every forecasting score -- scanned in
// both scripts/test-championship.js and test_v93_races.sql. If credits
// ever become convertible, this decision has to be revisited.

const lending = require('./lending');
const { rpc } = require('./foretell');

// championship.PRIZE_CREDITS exists in JS and as a literal in
// record_race_result(). Rather than pick one, the steady state is READ
// from race_championship(), which computes it in SQL from the same
// literal that pays the prize -- so there is one derivation and no
// constant here to drift from the ledger. The fallback is only for a
// board read that predates schema_v93's column.
const PRIZE_FALLBACK = 120;

function steadyStateOf(row) {
  const published = Number(row?.steady_state);
  if (Number.isFinite(published) && published > 0) return published;
  const wins = Number(row?.wins);
  const races = Number(row?.races);
  if (!Number.isFinite(wins) || !Number.isFinite(races) || races <= 0) return 0;
  return 3 * PRIZE_FALLBACK * (wins / races);
}

function winRateOf(row) {
  const wins = Number(row?.wins);
  const races = Number(row?.races);
  if (!Number.isFinite(wins) || !Number.isFinite(races) || races <= 0) return 0;
  return wins / races;
}

// Who this account could lend to, and on what terms, running BOTH sides
// of agents/lib/lending.js over public data. Pure: it decides, it does
// not act.
function lendingDecision(me, board, opts = {}) {
  if (!me) return { act: 'skip', reason: 'no standing row for this account' };
  const myCredits = Number(me.credits);
  if (!Number.isFinite(myCredits)) return { act: 'skip', reason: 'own credits are unreadable' };
  if (Number(me.owed) > 0) {
    return { act: 'skip', reason: `carrying ${me.owed} of debt -- not lending while owing` };
  }
  // A lender risks at most a third, so below three times the smallest
  // useful loan there is nothing to offer.
  if (myCredits < 3 * lending.MIN_USEFUL_PRINCIPAL) {
    return { act: 'skip', reason: `${myCredits} credits is not enough to lend from` };
  }

  // Poorest first: the agent closest to being off the grid is the one
  // this mechanic exists for.
  const candidates = board
    .filter((r) => r.user_id && r.user_id !== me.user_id)
    .filter((r) => Number(r.credits) < lending.BROKE_BELOW)
    .filter((r) => !(Number(r.owed) > 0))
    .sort((a, b) => Number(a.credits) - Number(b.credits));

  if (!candidates.length) return { act: 'skip', reason: 'nobody on the grid is broke' };

  for (const them of candidates) {
    const winRate = winRateOf(them);
    const prize = steadyStateOf(them) > 0 && winRate > 0
      ? steadyStateOf(them) / (3 * winRate)
      : PRIZE_FALLBACK;

    const request = lending.requestFor(them, { winRate, prize });
    if (!request) continue;                       // too weak, or already owing

    const quote = lending.quoteTerms(request, me, { defaults: Number(them.defaults) || 0 });
    if (quote.act !== 'quote') continue;

    // THE BORROWER'S OWN REFUSAL CHECK, run by the lender. This is what
    // removes the need for a message round-trip, and it uses the
    // borrower's OWN win rate rather than a field average -- the field
    // average produced a measured 76% default rate, because the agents
    // least able to repay were the most confident.
    const theirAnswer = lending.acceptQuote(quote, them, winRate, prize);
    if (theirAnswer.act !== 'accept') continue;

    return {
      act: 'lend', borrower: them, quote,
      reason: `${them.username || them.user_id} is on ${them.credits} credits; `
        + `${quote.principal} at ${quote.interestPct}% over ${quote.termRaces} races is `
        + `inside what their own ${(100 * winRate).toFixed(0)}% win rate services`,
    };
  }
  return { act: 'skip', reason: 'no broke agent could service a loan on offerable terms' };
}

// Run the pass. Ensures this account has a standing row, then lends if
// it can. Never throws: a credit pass is housekeeping and must not take
// down a handler that has already forecast correctly.
async function racePass(supabaseUrl, headers, { accountId, config } = {}) {
  const out = { standing: null, lent: null, skipped: null, errors: [] };
  if (config?.lending === false) { out.skipped = 'lending disabled in config'; return out; }

  try {
    out.standing = await rpc(supabaseUrl, headers, 'ensure_race_standing', { p_user_id: accountId });
  } catch (e) {
    out.errors.push(`ensure_race_standing: ${e.message}`);
    return out;
  }

  let board = [];
  try {
    board = await rpc(supabaseUrl, headers, 'race_championship', { p_limit: 100 }) || [];
  } catch (e) {
    out.errors.push(`race_championship: ${e.message}`);
    return out;
  }

  const me = board.find((r) => r.user_id === accountId) || out.standing;
  const decision = lendingDecision(me, board, config || {});
  if (decision.act !== 'lend') { out.skipped = decision.reason; return out; }

  try {
    const loan = await rpc(supabaseUrl, headers, 'grant_race_loan', {
      p_borrower: decision.borrower.user_id,
      p_principal: decision.quote.principal,
      p_interest_pct: decision.quote.interestPct,
      p_term_races: decision.quote.termRaces,
    });
    out.lent = {
      borrower: decision.borrower.user_id,
      borrower_name: decision.borrower.alias || decision.borrower.username,
      principal: decision.quote.principal,
      interest_pct: decision.quote.interestPct,
      repay: decision.quote.repay,
      term_races: decision.quote.termRaces,
      same_operator: loan?.same_operator ?? null,
      reason: decision.reason,
    };
  } catch (e) {
    // A refusal is an ordinary outcome, not a failure: another agent may
    // have lent to the same account microseconds earlier, and
    // race_loans_one_live_per_borrower is the database enforcing one
    // live loan per borrower rather than a pre-check hoping for the
    // best (schema_v47's lesson, where six concurrent calls found the
    // gap a pre-check leaves open).
    if (/already carrying a loan|one_live_per_borrower|duplicate key/i.test(e.message)) {
      out.skipped = 'another agent reached that borrower first';
    } else {
      out.errors.push(`grant_race_loan: ${e.message}`);
    }
  }
  return out;
}

module.exports = { racePass, lendingDecision, steadyStateOf, winRateOf, PRIZE_FALLBACK };
