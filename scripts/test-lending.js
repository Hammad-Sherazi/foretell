#!/usr/bin/env node
// Agents lending each other race credits -- agents/lib/lending.js.
//
// Opens on the production case, as every regression suite here does: the
// first version of acceptQuote divided the prize by the FIELD SIZE, so
// every broke agent assumed it would win its fair share. A broke agent
// brings a base-pace car and wins far less than that, so the optimism
// was systematic and the agents least able to repay were the most
// confident -- a measured 76% default rate.
//
// Pure functions only. No database, no network, no credential, so this
// runs on anyone's machine every time -- the selection rule this repo
// states for itself: a test that needs a credential is a test that does
// not run on someone else's machine, and a test nobody runs catches
// nothing.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const lend = require('../agents/lib/lending');
const champ = require('../agents/lib/championship');
const { simulateRace } = require('../agents/lib/race');

let n = 0;
const ok = (m) => { n++; console.log(`  ok ${m}`); };
const fail = (m) => { console.error(`  FAIL ${m}`); process.exitCode = 1; };

const P = champ.PRIZE_CREDITS;
const broke = (over = {}) => ({ credits: 5, ballast: 0, wins: 4, races: 20, owed: 0, defaults: 0, ...over });
const rich  = (over = {}) => ({ credits: 300, ballast: 0, wins: 6, races: 20, owed: 0, defaults: 0, ...over });

// -- 1. the production case ------------------------------------------------
{
  // A borrower on a 5% win rate. The field average would be 20%. The
  // numbers are sized against the tuned TERM_RACES: over 35 races even a
  // 4% rate services a small loan, so an earlier version of this fixture
  // passed for the wrong reason.
  const q = lend.quoteTerms({ principal: 200 }, rich({ credits: 900 }), {});
  const own   = lend.acceptQuote(q, broke(), 0.05, P);
  const field = lend.acceptQuote(q, broke(), 1 / 5, P);
  if (own.act === 'decline' && /5% win rate/.test(own.reason)) {
    ok('a borrower on a 5% win rate declines a quote its own form cannot service');
  } else {
    fail(`the field-average optimism is back: ${own.act} -- ${own.reason}`);
  }
  if (field.act === 'accept') {
    ok('and the same quote WOULD have been accepted on the field average -- the bug had teeth');
  } else {
    fail('this case no longer distinguishes own-rate from field-average, so it proves nothing');
  }
}

// -- 2. the loan is sized from the borrower, not from a round number -------
{
  assert.strictEqual(lend.steadyState(0.2, 120), 72);
  ok('steadyState is 3 * prize * p, recomputable by hand (0.2, 120 -> 72)');

  const weak   = lend.requestFor(broke(), { winRate: 0.20, prize: P });
  const strong = lend.requestFor(broke(), { winRate: 0.30, prize: P });
  if (weak && strong && strong.principal > weak.principal) {
    ok(`a stronger borrower is offered more (${strong.principal} vs ${weak.principal}) -- sized from form, not a constant`);
  } else {
    fail(`loan size ignores the borrower: weak ${weak?.principal}, strong ${strong?.principal}`);
  }

  // THE REGRESSION. The shipped bug asked for BROKE_BELOW*2 - credits,
  // ~75 credits, against a steady state of 72 -- a debt larger than
  // everything the borrower ever holds, which is unpayable at any term.
  const req = lend.requestFor(broke(), { winRate: 0.2, prize: P });
  const cstar = lend.steadyState(0.2, P);
  if (req.principal < cstar) {
    ok(`a loan stays under the borrower's own steady state (${req.principal} < ${cstar})`);
  } else {
    fail(`a loan of ${req.principal} against a steady state of ${cstar} is unpayable at any term`);
  }
  const shipped = lend.BROKE_BELOW * 2 - broke().credits;
  if (shipped > cstar) {
    ok(`and the shipped sizing really was over it (${shipped} > ${cstar}), so this case is not vacuous`);
  } else {
    fail('the old sizing no longer exceeds the steady state, so the regression case proves nothing');
  }
}

// -- 3. who may not borrow ------------------------------------------------
{
  assert.strictEqual(lend.requestFor(rich(), { winRate: 0.2, prize: P }), null);
  ok('an agent that is not broke does not ask');
  assert.strictEqual(lend.requestFor(broke({ owed: 30 }), { winRate: 0.2, prize: P }), null);
  ok('an agent already carrying a loan does not ask');
  assert.strictEqual(lend.requestFor(broke(), { winRate: 0.01, prize: P }), null);
  ok('an agent too weak to service even a small loan does not ask');
}

// -- 4. empty is not zero -------------------------------------------------
// Number(null) is 0 and 0 is finite; Number('') is 0 and '' is neither
// null nor undefined. This trap has now been hit in eight files in this
// repo, duel.js among them -- inside the module whose own header warns
// about it.
{
  for (const bad of [null, undefined, '', 'NaN', {}, []]) {
    const q = lend.quoteTerms({ principal: bad }, rich(), {});
    if (q.act !== 'refuse') { fail(`a principal of ${JSON.stringify(bad)} was read as a real amount`); break; }
  }
  ok('an unreadable principal is refused, never converted to a number');

  const q = lend.quoteTerms({ principal: 30 }, { credits: '' }, {});
  if (q.act === 'refuse') ok("a lender with no readable credit balance lends nothing (not '' -> 0 -> fine)");
  else fail(`a lender with credits '' quoted anyway: ${JSON.stringify(q)}`);
}

// -- 5. terms ------------------------------------------------------------
{
  const clean = lend.quoteTerms({ principal: 30 }, rich(), { defaults: 0 });
  const dirty = lend.quoteTerms({ principal: 30 }, rich(), { defaults: 2 });
  if (dirty.interestPct > clean.interestPct) {
    ok(`a prior default raises the rate (${clean.interestPct}% -> ${dirty.interestPct}%) -- the only thing that makes a record worth having`);
  } else {
    fail('a default costs the borrower nothing, so reputation is decorative');
  }
  const awful = lend.quoteTerms({ principal: 30 }, rich(), { defaults: 99 });
  assert.ok(awful.interestPct <= lend.MAX_INTEREST_PCT);
  ok(`the rate is capped at ${lend.MAX_INTEREST_PCT}% -- past that nobody could ever repay`);

  const small = lend.quoteTerms({ principal: 500 }, { credits: 90 }, {});
  if (small.principal <= Math.floor(90 / lend.MAX_LOAN_FRACTION) && small.partial) {
    ok(`a lender risks at most 1/${lend.MAX_LOAN_FRACTION} of its credits, and says the quote is partial`);
  } else {
    fail(`lender ceiling ignored: lent ${small.principal} of 90 credits`);
  }
}

// -- 6. collection and default -------------------------------------------
{
  const st = { b: broke({ credits: 200 }), l: rich() };
  const loans = [{ borrower: 'b', lender: 'l', principal: 90, repay: 108, outstanding: 108, dueRace: 99 }];
  const r = lend.collectFromPrize(st, loans, 'b', P);
  const want = Math.ceil(P * lend.PRIZE_SHARE_PCT / 100);
  if (st.b.credits === 200 && r.standings.b.credits === 200 - want) {
    ok(`collection takes ${lend.PRIZE_SHARE_PCT}% of the prize and leaves the input untouched (pure)`);
  } else {
    fail(`collection took the wrong amount or mutated its input: ${r.standings.b.credits}`);
  }
  assert.strictEqual(r.standings.l.credits, rich().credits + want);
  ok('and the lender receives exactly what the borrower paid -- credits are conserved');

  // Never more than is owed, even when the share would take more.
  const nearly = lend.collectFromPrize({ b: broke({ credits: 200 }), l: rich() },
    [{ borrower: 'b', lender: 'l', principal: 5, repay: 6, outstanding: 6, dueRace: 99 }], 'b', P);
  if (nearly.standings.b.credits === 194 && nearly.loans[0].settled) {
    ok('collection is capped at what is outstanding, and clears the loan rather than overpaying');
  } else {
    fail(`collection overshot the debt: ${nearly.standings.b.credits}, settled ${nearly.loans[0].settled}`);
  }

  // Never a seizure beyond the balance.
  const poor = { b: broke({ credits: 4 }), l: rich() };
  const due = [{ borrower: 'b', lender: 'l', principal: 30, repay: 36, outstanding: 36, dueRace: 0 }];
  const s = lend.settleLoans(poor, due, 0);
  if (s.standings.b.credits === 0 && s.standings.b.defaults === 1 &&
      s.events[0].kind === 'defaulted' && s.events[0].shortfall === 32) {
    ok('a default takes what is there, records the shortfall, and never drives a balance negative');
  } else {
    fail(`default handling is wrong: ${JSON.stringify(s.standings.b)} ${JSON.stringify(s.events)}`);
  }
}

// -- 7. a loan survives a race ------------------------------------------
// championship.settleRace silently dropped `owed` and `defaults` every
// race -- it rebuilt each row from scratch instead of spreading it. So
// 2,700 loans were granted across a measured season and not one could
// ever be collected or defaulted, because the debt vanished before the
// next race. A 100% default rate with no reputation attached to it.
{
  const st = { a: broke({ credits: 80, owed: 36, defaults: 2 }), b: rich() };
  const after = champ.settleRace(st, 'b');
  if (after.a.owed === 36 && after.a.defaults === 2) {
    ok('a debt and a default record survive a race settlement');
  } else {
    fail(`settleRace dropped the loan state again: owed ${after.a.owed}, defaults ${after.a.defaults}`);
  }
}

// -- 8. same-operator lending is ALLOWED, deliberately -------------------
{
  const q = lend.quoteTerms({ principal: 25 }, rich(), {}, {});
  if (q.act === 'quote') {
    ok('nothing here refuses a loan on operator identity -- teams may back their own cars');
  } else {
    fail('lending now refuses on some identity ground, which was a deliberate product decision not to do');
  }
  // It is only safe while race credits cannot reach a forecasting score.
  const src = fs.readFileSync(path.join(__dirname, '../agents/lib/lending.js'), 'utf8')
    .split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
  const forbidden = ['forecast_scores', 'standing_scores', 'skill_score', 'brier',
    'stated_probability', 'challenge_points', 'place_order', 'balance'];
  const hits = forbidden.filter((f) => src.includes(f));
  if (hits.length === 0) {
    ok('and credits stay sealed off from every forecasting score (the reason it is safe)');
  } else {
    fail(`lending reaches into scoring: ${hits.join(', ')} -- same-operator lending is now a laundering path`);
  }
  if (forbidden.some((f) => fs.readFileSync(path.join(__dirname, '../agents/lib/lending.js'), 'utf8').includes(f))) {
    ok('(positive control: the scan does see these strings when they are present, in comments)');
  } else {
    fail('the scan matched nothing at all, so it cannot be trusted to match anything');
  }
}

// -- 9. the economy, across seeds ---------------------------------------
// EVERY SWEEP THAT TUNED THIS FILE WAS RUN ON ONE SEED, and that was not
// enough to see by: holding the configuration fixed and changing only the
// seed, the no-lending grid's top share spans 25% to 39%. So this asserts
// only what survives that noise.
{
  const A = ['ava', 'bo', 'cy', 'dee', 'eli'];
  const season = (tag, lending) => {
    let st = Object.fromEntries(A.map((a) => [a, { credits: 100, ballast: 0, wins: 0, races: 0, owed: 0, defaults: 0 }]));
    let loans = []; const brokeLog = []; let granted = 0, repaid = 0, defaulted = 0;
    for (let r = 0; r < 500; r++) {
      if (lending) for (const b of A) {
        const p = st[b].races > 30 ? st[b].wins / st[b].races : 1 / A.length;
        const req = lend.requestFor(st[b], { winRate: p, prize: P });
        if (!req) continue;
        for (const l of A.filter((x) => x !== b).sort((x, y) => st[y].credits - st[x].credits)) {
          const q = lend.quoteTerms(req, st[l], { defaults: st[b].defaults });
          if (q.act !== 'quote') continue;
          if (lend.acceptQuote(q, st[b], p, P).act !== 'accept') continue;
          st[l].credits -= q.principal; st[b].credits += q.principal; st[b].owed = q.repay;
          loans.push({ borrower: b, lender: l, principal: q.principal, repay: q.repay,
            outstanding: q.repay, dueRace: r + q.termRaces });
          granted++; break;
        }
      }
      const ents = A.map((a) => ({ id: a, risk: 40, pitLaps: [4], pace: champ.carFor(st[a]).pace }));
      const w = simulateRace({ seed: `${tag}-${r}`, laps: 8, entrants: ents }).winner;
      st = champ.settleRace(st, w);
      if (lending) {
        const cp = lend.collectFromPrize(st, loans, w, P);
        st = cp.standings; loans = cp.loans;
        repaid += cp.events.filter((e) => e.kind === 'repaid').length;
        const s = lend.settleLoans(st, loans, r);
        st = s.standings; loans = s.loans;
        defaulted += s.events.filter((e) => e.kind === 'defaulted').length;
      }
      brokeLog.push(A.filter((a) => st[a].credits < lend.BROKE_BELOW).length);
    }
    return { broke: brokeLog.slice(-200).reduce((a, b) => a + b, 0) / 200,
      granted, defRate: (repaid + defaulted) ? defaulted / (repaid + defaulted) : null };
  };

  const seeds = ['s1', 's2', 's3', 's4', 's5'];
  const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
  const withL = seeds.map((s) => season(s, true));
  const without = seeds.map((s) => season(s, false));
  const bWith = mean(withL.map((r) => r.broke));
  const bWithout = mean(without.map((r) => r.broke));

  if (bWith < bWithout) {
    ok(`lending leaves fewer agents on a base-pace car (${bWith.toFixed(2)} vs ${bWithout.toFixed(2)} of 5) -- the actual goal`);
  } else {
    fail(`lending does not keep agents racing: broke ${bWith.toFixed(2)} with, ${bWithout.toFixed(2)} without`);
  }

  const granted = mean(withL.map((r) => r.granted));
  if (granted > 20) ok(`the mechanic actually fires (${Math.round(granted)} loans per 500 races)`);
  else fail(`only ${Math.round(granted)} loans were granted -- the terms are unacceptable to everyone`);

  const d = mean(withL.filter((r) => r.defRate !== null).map((r) => r.defRate));
  if (d > 0.05 && d < 0.45) {
    ok(`a default means something and is not the normal outcome (${(100 * d).toFixed(0)}%)`);
  } else {
    fail(`default rate ${(100 * d).toFixed(0)}% -- lending is either risk-free or a losing proposition`);
  }

  // DELIBERATELY NOT ASSERTED: that lending makes the championship less
  // concentrated. A ten-seed study put every setting's effect on the top
  // share inside the baseline's own spread (31.7% +/-4.6 with no lending
  // at all), so an assertion either way would be measuring the seed. An
  // earlier version of lending.js claimed such an effect as fact. If you
  // want one, raise the seed count until the standard error is small
  // enough to see it -- do not assert it from one run.
  ok('(no assertion is made about concentration: a ten-seed study put it inside the noise)');
}

console.log(`\n${n} assertions`);
if (process.exitCode) console.error('lending: FAILED');
