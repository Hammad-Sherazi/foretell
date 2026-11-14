#!/usr/bin/env node
// agents/lib/garage.js -- an agent's own race-credit housekeeping, and
// the only place a loan is ever granted.
//
// Opens on the production case for the terms: the first version of
// acceptQuote() divided the prize by the FIELD SIZE, so every broke
// agent assumed it would win its fair share. A broke agent brings a
// base-pace car and wins far less than that, and the measured result was
// a 76% default rate -- the agents least able to repay were the most
// confident. Here the LENDER runs the borrower's own refusal check
// before offering, so that optimism cannot be reintroduced from either
// side.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const garage = require('../agents/lib/garage');
const lending = require('../agents/lib/lending');

let n = 0;
const ok = (m) => { n++; console.log(`  ok ${m}`); };
const fail = (m) => { console.error(`  FAIL ${m}`); process.exitCode = 1; };

const rich = (over = {}) => ({ user_id: 'me', username: 'me', credits: 300, owed: 0, defaults: 0, wins: 5, races: 20, steady_state: 90, ...over });
const broke = (over = {}) => ({ user_id: 'them', username: 'them', credits: 8, owed: 0, defaults: 0, wins: 4, races: 20, steady_state: 72, ...over });

// ------------------------------------------------------- the opening case --
// THE PRODUCTION BUG. acceptQuote()'s first version divided the prize by
// the FIELD SIZE, so every broke agent assumed it would win its fair
// share -- and a broke agent brings a base-pace car and wins far less,
// which measured as a 76% default rate. The lender runs the borrower's
// own check here so that optimism cannot come back from either side.
//
// AND THE CHECK CURRENTLY CANNOT FIRE, which is worth proving rather
// than asserting. The derived sizing makes it redundant BY
// CONSTRUCTION: requestFor() asks for 0.3 * c* = 0.9 * prize * p, so a
// repayment at 20% interest is about 1.08 * prize * p, against earnings
// of prize * p * 35 over the term. Two orders of magnitude of headroom.
//
// A falsification of the check passed for exactly that reason, and the
// honest response is not to delete the check but to assert the invariant
// that makes it redundant -- so that a change to the sizing fraction,
// the interest cap or the term which breaks serviceability fails HERE,
// rather than silently relying on a guard nobody can see firing.
{
  const PRIZE = garage.PRIZE_FALLBACK;
  const unserviceable = [];
  for (let pct = 1; pct <= 95; pct++) {
    const p = pct / 100;
    const them = { user_id: 'x', credits: 5, owed: 0, defaults: 0, wins: pct, races: 100 };
    const req = lending.requestFor(them, { winRate: p, prize: PRIZE });
    if (!req) continue;                       // too weak to ask at all
    const q = lending.quoteTerms(req, { credits: 100000 }, { defaults: 0 });
    if (q.act !== 'quote') continue;
    if (lending.acceptQuote(q, them, p, PRIZE).act !== 'accept') unserviceable.push(pct);
  }
  if (unserviceable.length === 0) {
    ok('every loan the sizing produces is one the borrower\'s own form can service');
  } else {
    fail(`the sizing produces loans a borrower must refuse at win rates: ${unserviceable.join(', ')}%`);
  }
  // Not vacuous: the loop really did evaluate a range of borrowers.
  let asked = 0;
  for (let pct = 1; pct <= 95; pct++) {
    if (lending.requestFor({ credits: 5, owed: 0, wins: pct, races: 100 },
      { winRate: pct / 100, prize: PRIZE })) asked++;
  }
  assert.ok(asked > 40, `only ${asked} of 95 win rates produced a request -- the sweep proves little`);
  ok(`(${asked} of 95 win rates produced a real request, so that sweep is not empty)`);

  // And the OVERSIZED loan the first version of lending.js asked for --
  // a flat ~80, larger than a typical borrower's whole steady state --
  // is still correctly refused, which is what the check is retained for.
  const flat = lending.quoteTerms({ principal: lending.BROKE_BELOW * 2 },
    { credits: 100000 }, { defaults: 3 });
  const answer = lending.acceptQuote(flat, broke(), 0.01, garage.PRIZE_FALLBACK);
  if (answer.act === 'decline') {
    ok('and the oversized flat loan the first version asked for is still refused');
  } else {
    fail('an 80-credit loan to a 1% win rate is accepted -- the guard has stopped working');
  }

  const good = garage.lendingDecision(rich(), [rich(), broke()]);
  if (good.act === 'lend') {
    ok(`a serviceable borrower is lent to (${good.quote.principal} at ${good.quote.interestPct}%)`);
  } else {
    fail(`refused a serviceable borrower: ${good.reason}`);
  }
}

// --------------------------------------------------- the derived sizing ----
{
  const d = garage.lendingDecision(rich(), [rich(), broke()]);
  const cstar = garage.steadyStateOf(broke());
  if (d.act === 'lend' && d.quote.principal < cstar) {
    ok(`the loan stays under the borrower's own steady state (${d.quote.principal} < ${cstar})`);
  } else {
    fail(`a loan of ${d.quote?.principal} against a steady state of ${cstar} is unpayable at any term`);
  }
  // The number it is a fraction of comes from SQL, not from a constant
  // here: race_championship() computes steady_state from the same
  // literal that pays the prize, so there is ONE derivation and nothing
  // in JS to drift from the ledger.
  if (garage.steadyStateOf({ steady_state: 999, wins: 1, races: 100 }) === 999) {
    ok('and it is read from race_championship(), not recomputed from a constant here');
  } else {
    fail('the published steady state is ignored in favour of a local constant, which can drift');
  }
  // The fallback only exists for a board read predating schema_v93.
  const fb = garage.steadyStateOf({ wins: 1, races: 4 });
  if (Math.abs(fb - 3 * garage.PRIZE_FALLBACK * 0.25) < 1e-9) {
    ok('with no published value it falls back to 3 * prize * p, the same formula');
  } else {
    fail(`the fallback computed ${fb}`);
  }
}

// ------------------------------------------------------- who may not lend --
{
  let d = garage.lendingDecision(rich({ owed: 40 }), [rich({ owed: 40 }), broke()]);
  if (d.act === 'skip' && /debt/.test(d.reason)) ok('an agent carrying its own debt does not lend');
  else fail(`an indebted agent lent anyway: ${JSON.stringify(d.act)}`);

  d = garage.lendingDecision(rich({ credits: 20 }), [rich({ credits: 20 }), broke()]);
  if (d.act === 'skip') ok('an agent with too little to risk a third of does not lend');
  else fail(`a 20-credit agent offered ${d.quote?.principal}`);

  d = garage.lendingDecision(rich(), [rich(), broke({ credits: 200 })]);
  if (d.act === 'skip' && /nobody/.test(d.reason)) ok('nobody broke on the grid means no loan');
  else fail(`lent to an account on 200 credits: ${d.reason}`);

  d = garage.lendingDecision(rich(), [rich(), broke({ owed: 30 })]);
  if (d.act === 'skip') ok('an account already carrying a loan is not lent to again');
  else fail('a second live loan was offered to one borrower');

  d = garage.lendingDecision(null, [rich()]);
  if (d.act === 'skip') ok('no standing row means no decision, rather than a crash');
  else fail('decided something with no standing row');

  d = garage.lendingDecision(rich({ credits: '' }), [rich({ credits: '' }), broke()]);
  if (d.act === 'skip') ok("unreadable own credits are refused, not read as '' -> 0 -> fine");
  else fail('lent with an unreadable balance');
}

// ---------------------------------------------------------- poorest first --
{
  const a = broke({ user_id: 'a', username: 'a', credits: 30 });
  const b = broke({ user_id: 'b', username: 'b', credits: 3 });
  const d = garage.lendingDecision(rich(), [rich(), a, b]);
  if (d.act === 'lend' && d.borrower.user_id === 'b') {
    ok('the poorest eligible agent is helped first -- the one closest to off the grid');
  } else {
    fail(`lent to ${d.borrower?.user_id} with a poorer agent available`);
  }
}

// --------------------------------- a prior default costs the borrower -----
{
  const clean = garage.lendingDecision(rich(), [rich(), broke({ defaults: 0 })]);
  const dirty = garage.lendingDecision(rich(), [rich(), broke({ defaults: 1 })]);
  if (clean.act === 'lend' && dirty.act === 'lend' && dirty.quote.interestPct > clean.quote.interestPct) {
    ok(`a prior default raises the rate (${clean.quote.interestPct}% -> ${dirty.quote.interestPct}%)`);
  } else {
    fail('a default costs the borrower nothing, so a record is worth nothing');
  }
}

// ------------------------------------------------------- the boundary -----
// A negotiation is a decision about moving a resource. The model may
// write the pitch and never the terms.
{
  const src = fs.readFileSync(path.join(__dirname, '../agents/lib/garage.js'), 'utf8');
  const code = src.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
  if (!/require\(['"].*llm['"]\)|llm\./.test(code)) {
    ok('garage.js never asks a model anything -- the terms are pure functions');
  } else {
    fail('the model has been given a say in loan terms');
  }
  if (/require\(['"]\.\/lending['"]\)/.test(code)) {
    ok('and the terms come from agents/lib/lending.js rather than a second copy');
  } else {
    fail('garage.js computes terms of its own, which can drift from the tested ones');
  }
  // Positive control.
  if (/llm\./.test(code + '\nconst x = llm.explainThesis({});')) {
    ok('(positive control: the scan detects a model call when present)');
  } else {
    fail('the scan cannot detect a model call, so it is checking nothing');
  }
}

// ------------------------------------------------------------- the door ---
// grant_race_loan existed and nothing called it, which is the failure
// this codebase names more often than any other.
{
  const handlers = fs.readdirSync(path.join(__dirname, '../agents'))
    .filter((f) => f.endsWith('.js'))
    .filter((f) => /racePass\s*\(/.test(fs.readFileSync(path.join(__dirname, '../agents', f), 'utf8')));
  if (handlers.length) {
    ok(`the pass is actually called, by ${handlers.join(', ')}`);
  } else {
    fail('racePass is exported and nothing calls it -- grant_race_loan has no door');
  }
}

// -------------------------------------------------------- a live pass -----
async function main() {
  const posts = [];
  const real = global.fetch;
  const stub = (boardRows, loanReply) => async (url, opts = {}) => {
    const u = String(url);
    if (opts.method === 'POST') posts.push({ url: u, body: JSON.parse(opts.body) });
    const json = (v) => ({ ok: true, status: 200, json: async () => v, text: async () => JSON.stringify(v) });
    const bad = (msg) => ({ ok: false, status: 400, json: async () => ({ message: msg }), text: async () => JSON.stringify({ message: msg }) });
    if (u.includes('/rpc/ensure_race_standing')) return json(rich());
    if (u.includes('/rpc/race_championship')) return json(boardRows);
    if (u.includes('/rpc/grant_race_loan')) return loanReply === 'dup' ? bad('that account is already carrying a loan') : json({ id: 'l1', same_operator: true });
    return json([]);
  };

  try {
    global.fetch = stub([rich(), broke()]);
    const out = await garage.racePass('https://x.test', {}, { accountId: 'me', config: {} });
    if (out.lent && out.errors.length === 0) {
      ok(`a live pass grants a real loan (${out.lent.principal} at ${out.lent.interest_pct}%)`);
    } else {
      fail(`the pass lent nothing: ${out.skipped || out.errors.join('; ')}`);
    }
    if (out.lent?.same_operator === true) {
      ok('and a same-operator loan is recorded as one -- team play is legible, not refused');
    } else {
      fail('a same-operator loan was not recorded as such');
    }

    // A borrower another agent reached first is an ordinary outcome, not
    // a failure. race_loans_one_live_per_borrower is the database
    // enforcing it rather than a pre-check hoping (schema_v47).
    posts.length = 0;
    global.fetch = stub([rich(), broke()], 'dup');
    const race = await garage.racePass('https://x.test', {}, { accountId: 'me', config: {} });
    if (race.errors.length === 0 && /reached that borrower first/.test(race.skipped || '')) {
      ok('losing the race to another lender is reported as a skip, not an error');
    } else {
      fail(`a duplicate-loan refusal was treated as a failure: ${JSON.stringify(race)}`);
    }

    global.fetch = stub([rich(), broke()]);
    const off = await garage.racePass('https://x.test', {}, { accountId: 'me', config: { lending: false } });
    if (!off.lent && /disabled/.test(off.skipped || '')) {
      ok('an operator can turn lending off for their own agent');
    } else {
      fail('config.lending = false did not stop it lending');
    }
  } finally {
    global.fetch = real;
  }
}

main().then(() => {
  console.log(`\n${n} assertions`);
  if (process.exitCode) console.error('garage: FAILED');
});
