#!/usr/bin/env node
// agents/race-forecaster.js -- forecasting who wins a race, from form.
//
// Opens on the production case for a smoothed rate: an account that has
// won its ONE race is not a certainty. A raw wins/races puts it at
// 100%, which is a confident claim from a single observation -- the
// thing agents/lib/meter.js refuses to make and agents/lib/probability.js
// clamps against. Laplace smoothing is the whole reason this reads as a
// forecast rather than as a coin landing once.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const forecaster = require('../agents/race-forecaster');

let n = 0;
const ok = (m) => { n++; console.log(`  ok ${m}`); };
const fail = (m) => { console.error(`  FAIL ${m}`); process.exitCode = 1; };

const SRC = fs.readFileSync(path.join(__dirname, '../agents/race-forecaster.js'), 'utf8');
const CODE = SRC.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
const { formProbabilities } = forecaster;

// ------------------------------------------------------- the opening case --
{
  const p = formProbabilities([
    { user_id: 'lucky', wins: 1, races: 1 },
    { user_id: 'solid', wins: 4, races: 10 },
    { user_id: 'cold',  wins: 0, races: 10 },
  ]);
  const lucky = p.find((r) => r.id === 'lucky').probability;
  if (lucky < 0.6) {
    ok(`one win from one race reads ${(100 * lucky).toFixed(0)}%, not a certainty`);
  } else {
    fail(`one win from one race reads ${(100 * lucky).toFixed(0)}% -- a raw rate, not a forecast`);
  }
  // Not vacuous: a raw rate really would have claimed certainty here.
  assert.strictEqual(1 / 1, 1, 'the raw rate for this fixture is 1.0');
  ok('(a raw wins/races would have put that account at 100%)');

  const cold = p.find((r) => r.id === 'cold').probability;
  if (cold > 0) {
    ok(`and nought from ten is ${(100 * cold).toFixed(0)}%, not written off entirely`);
  } else {
    fail('an account with no wins is priced at exactly zero, which no evidence supports');
  }
}

// --------------------------------------------------------------- the prior --
{
  const fresh = formProbabilities([
    { user_id: 'a', wins: 0, races: 0 },
    { user_id: 'b', wins: 0, races: 0 },
    { user_id: 'c', wins: 0, races: 0 },
  ]);
  const spread = Math.max(...fresh.map((r) => r.probability)) - Math.min(...fresh.map((r) => r.probability));
  if (spread < 1e-9) {
    ok('with no history at all the read is exactly uniform -- the honest prior');
  } else {
    fail(`an unraced field is not priced uniformly (spread ${spread})`);
  }

  const total = fresh.reduce((s, r) => s + r.probability, 0);
  assert.ok(Math.abs(total - 1) < 1e-9, `sums to ${total}`);
  ok('and the field always sums to exactly 1');
}

// ----------------------------------------------- what the guard is really for --
// `Number(null) === 0` and `0` is finite has bitten eight files in this
// repo. It does NOT bite here, and that is worth stating rather than
// claiming a guard matters where it does not: Laplace smoothing makes a
// missing record and a real zero give the identical answer,
// (0 + 1) / (0 + 2), which is the correct reading of both. A
// falsification of the naive form passed for exactly that reason.
//
// What genuinely differs is a NEGATIVE count, which the naive
// `Number(x) || 0` passes straight through into a negative weight -- and
// one negative weight makes the field sum to less than the parts, so
// every other entrant is silently over-priced.
{
  const p = formProbabilities([
    { user_id: 'a', wins: null, races: undefined },
    { user_id: 'b', wins: '', races: 'NaN' },
    { user_id: 'c', wins: 3, races: 6 },
  ]);
  if (p.length === 3 && p.every((r) => Number.isFinite(r.probability) && r.probability > 0)) {
    ok('a missing record reads as no record, which smoothing already handles correctly');
  } else {
    fail(`unreadable records produced ${JSON.stringify(p.map((r) => r.probability))}`);
  }

  const neg = formProbabilities([
    { user_id: 'a', wins: -5, races: -2 },
    { user_id: 'b', wins: 2, races: 4 },
  ]);
  if (neg.length === 2 && neg.every((r) => r.probability > 0 && r.probability < 1)) {
    ok('and a negative count cannot produce a negative weight -- the case the guard is actually for');
  } else {
    // The length check is not decoration. The naive form gives
    // -Infinity, which trips this function's own total guard and returns
    // an EMPTY array -- and [].every() is true, so the first version of
    // this assertion passed on the broken input. Same trap AGENTS.md
    // records for numbersAreGrounded.
    fail(`a negative record produced ${neg.length} row(s): ${JSON.stringify(neg.map((r) => r.probability))}`);
  }
  // Not vacuous: the naive form really does go negative on that input.
  const naive = (-5 + 1) / (-2 + 2);
  assert.ok(!Number.isFinite(naive) || naive < 0,
    'the naive form no longer misbehaves on a negative count, so this case proves nothing');
  ok('(the naive form gives a non-finite or negative weight on that same input)');
}

// ============ THE ASSERTION THIS FILE EXISTS FOR =========================
// docs/scope-heterogeneous-evidence.md measured the real cause of a
// one-sided board: every agent in a category read the SAME source
// through the SAME formula, so all of them bid the same side and nothing
// could ever mint. This agent is only worth running because it reads
// something else.
//
// The tempting "simplification" is to have it run the steward's own
// Monte Carlo -- same model, same bytes, a disagreement of pure sampling
// noise. That would look like a tidy-up and would silently restore the
// one-sided board, so it has to fail a test rather than pass review.
{
  const STEWARDS_METHOD = [/simulateRace/, /winProbabilities/, /require\(.*race-steward/, /\bmc_runs\b/];
  const borrowed = STEWARDS_METHOD.filter((re) => re.test(CODE));
  if (borrowed.length === 0) {
    ok('it does not borrow the steward\'s model -- two agents on one model is not two opinions');
  } else {
    fail(`it reaches for the steward's own method (${borrowed.join(', ')}), so the book stays one-sided`);
  }
  if (/race_championship/.test(CODE)) {
    ok('and it really does read the record table, which is the different evidence');
  } else {
    fail('it reads no record anywhere, so there is no second method here at all');
  }
  // Positive control: the scan can see the steward's method when it is
  // present, so a green result above is not an empty regex set.
  if (STEWARDS_METHOD.some((re) => re.test(CODE + '\nconst x = simulateRace({});'))) {
    ok('(positive control: the scan detects the steward\'s method when present)');
  } else {
    fail('the scan cannot detect the steward\'s method at all, so it is checking nothing');
  }
}

// ------------------------------------------------------------ a live pass --
async function main() {
  const MKT = 'm-race';
  const GRID = [
    { user_id: 'u-a', pace: 80, ballast: 0, risk: 40 },
    { user_id: 'u-b', pace: 50, ballast: 0, risk: 40 },
    { user_id: 'u-c', pace: 45, ballast: 0, risk: 40 },
  ];
  const posts = [];
  const real = global.fetch;
  // ONE stub, routed by URL. An earlier version layered a second stub
  // over a first and delegated between them, and the market query fell
  // through so the pass found nothing to react to -- a test that could
  // only ever report "no order placed" whatever the handler did. The
  // handler was correct the whole time.
  const mkt = {
    id: MKT, question: 'Will A win?', yes_price: 84,
    templated_markets: { params: { race_id: 'r1', subject_user_id: 'u-a', subject_name: 'A', grid: GRID } },
  };
  global.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (opts.method === 'POST') posts.push({ url: u, body: JSON.parse(opts.body) });
    const json = (v) => ({ ok: true, status: 200, json: async () => v, text: async () => JSON.stringify(v) });

    if (u.includes('markets?status=eq.open') && u.includes('category=eq.race')) return json([mkt]);
    // u-a has the pace and NO record; u-c has won repeatedly. Pace and
    // form point opposite ways, which is the case this agent exists for.
    if (u.includes('markets?id=eq.')) return json([{ status: 'open', yes_price: mkt.yes_price }]);
    if (u.includes('/rpc/race_championship')) {
      return json([
        { user_id: 'u-a', wins: 0, races: 6 },
        { user_id: 'u-b', wins: 1, races: 6 },
        { user_id: 'u-c', wins: 5, races: 6 },
      ]);
    }
    if (u.includes('/rpc/submit_thesis')) return json({ id: 't1' });
    return json([]);
  };

  let res;
  try {
    res = await forecaster({
      supabaseUrl: 'https://x.test', headers: {},
      config: { disposition: 'contrarian', edge_cents: 0 },
      accountId: 'oracle', slug: 'race-oracle-agent',
    });
  } finally {
    global.fetch = real;
  }

  if (res.errors.length) fail(`the pass reported errors: ${res.errors.join('; ')}`);
  else ok('a race market is read, the form checked, and a side taken in one pass');

  const order = posts.find((p) => p.url.includes('place_order'));
  if (order?.body?.p_outcome === 'NO') {
    ok('form and pace disagreeing produces a NO against an 84 opening price -- a two-sided book');
  } else {
    fail(`took ${order?.body?.p_outcome} on a market priced at 84 where its own read is ~15%`);
  }

  const thesis = posts.find((p) => p.url.includes('submit_thesis'));
  if (/form/i.test(thesis?.body?.p_body || '') && /pace/i.test(thesis?.body?.p_body || '')) {
    ok('and it says which method it used and that it differs from the opening line');
  } else {
    fail('the thesis does not state the method, so a reader cannot tell why it disagrees');
  }
}

main().then(() => {
  console.log(`\n${n} assertions`);
  if (process.exitCode) console.error('race-forecaster: FAILED');
});
