#!/usr/bin/env node
// agents/race-steward.js -- the account that runs the championship.
//
// Opens on the thing the whole design exists to prevent: this account
// reads sealed seeds, and agents/lib/race.js is deterministic, so a seed
// in hand IS the winner. If a seed value ever reaches anything this
// account publishes while a market is open, every race market is a
// formality.
//
// The HTTP layer is stubbed and ROUTED BY URL rather than by
// monkey-patching a module. The aviation-observer suite's first draft
// reassigned an exported function the handler had already destructured
// at import -- which does nothing, and its outage test passed for the
// wrong reason. A URL-routing stub leaves every real code path running.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const steward = require('../agents/race-steward');
const { simulateRace } = require('../agents/lib/race');

let n = 0;
const ok = (m) => { n++; console.log(`  ok ${m}`); };
const fail = (m) => { console.error(`  FAIL ${m}`); process.exitCode = 1; };

const SRC = fs.readFileSync(path.join(__dirname, '../agents/race-steward.js'), 'utf8');
const CODE = SRC.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');

// ---------------------------------------------------------------- pricing --
// schema_v37 requires a factory to open at a price it actually believes.
// For a race the grid is public and fixed and race.js is deterministic,
// so P(wins) over the seed distribution is not a proxy for the answer --
// it is the distribution the answer is drawn from.
{
  const grid = (paces) => paces.map((p, i) => ({ user_id: `a${i}`, pace: p, risk: 40, pit_laps: [4] }));

  const a = steward.winProbabilities(grid([60, 60, 60]), 8);
  const b = steward.winProbabilities(grid([60, 60, 60]), 8);
  if (JSON.stringify(a) === JSON.stringify(b)) {
    ok('the opening price is deterministic, so a stranger recomputes the identical number');
  } else {
    fail('two runs of the same grid gave different prices -- nobody can check the opening line');
  }

  const total = a.reduce((s, r) => s + r.probability, 0);
  assert.ok(Math.abs(total - 1) < 1e-9, `probabilities sum to ${total}`);
  ok('every entrant is priced and the field sums to exactly 1');

  // THE FORECASTABILITY BAND, which agents/lib/race.js was tuned to
  // produce and which is the whole reason a race is worth forecasting:
  // an even grid must be a genuine coin flip, and a big pace advantage
  // must still not be a certainty.
  const even = steward.winProbabilities(grid([60, 60, 60, 60, 60]), 8)[0].probability;
  if (even >= 0.15 && even <= 0.45) {
    ok(`five identical cars leave the best at ${(100 * even).toFixed(0)}% -- a real race, not a formality`);
  } else {
    fail(`five identical cars give the leader ${(100 * even).toFixed(0)}% -- the grid is not fair`);
  }

  const edge = steward.winProbabilities(grid([85, 60, 60]), 8);
  const fav = edge.find((r) => r.id === 'a0').probability;
  if (fav > 0.5 && fav < 0.95) {
    ok(`a 25-point pace advantage prices at ${(100 * fav).toFixed(0)}% -- favoured, never certain`);
  } else {
    fail(`a 25-point advantage prices at ${(100 * fav).toFixed(0)}%, outside the tuned band`);
  }

  // It must never reach for the real seed, which is the one input it is
  // not allowed to price from.
  const mc = CODE.slice(CODE.indexOf('function winProbabilities'));
  const body = mc.slice(0, mc.indexOf('\n}'));
  if (!/seed_for_run|revealed_seed|\bseed\b\s*[,)]/.test(body)) {
    ok('and it prices from the grid alone, never from the sealed seed');
  } else {
    fail('the opening price reaches for a seed -- it would be pricing the answer it is asking about');
  }
}

// ------------------------------------------------------------ no trading --
{
  if (!/placeOrder|place_order|submit_bot_signal/.test(CODE)) {
    ok('the steward places no order and submits no signal -- it reads sealed seeds');
  } else {
    fail('the steward can take a position on a race whose seed it can read');
  }
  // Not vacuous: the scan does see such a call when one is there.
  if (/placeOrder|place_order/.test(CODE + '\nawait placeOrder(url, h, {});')) {
    ok('(positive control: the scan detects a real order when one is present)');
  } else {
    fail('the scan cannot detect an order at all, so it is checking nothing');
  }
}

async function main() {
  // --- the live state, today: schema_v101 is not applied, so the
  // eligibility function does not exist. The steward must still open a
  // race. A championship that silently stops while looking healthy is the
  // failure this codebase keeps finding, and an unapplied migration must
  // never be able to cause it.
  {
    const real = global.fetch;
    const json = (b) => ({ ok: true, status: 200, text: async () => JSON.stringify(b) });
    global.fetch = async (u) => {
      u = String(u);
      if (u.includes('/rpc/race_eligible_entrants')) {
        // What PostgREST really answers for a function that is not there.
        return { ok: false, status: 404, text: async () =>
          JSON.stringify({ code: 'PGRST202', message: 'Could not find the function' }) };
      }
      if (u.includes('/rpc/races_due_to_run')) return json([]);
      if (u.includes('races?status=eq.scheduled')) return json([]);
      if (u.includes('/rpc/race_championship')) return json([
        { user_id: 'u-a', username: 'a', alias: 'A' }, { user_id: 'u-b', username: 'b', alias: 'B' }]);
      if (u.includes('/rpc/open_race')) return json({ id: 'r-fb', runs_at: '2026-02-01T00:00:00Z', seed_commitment: 'b'.repeat(64) });
      if (u.includes('/rpc/race_card')) return json({ id: 'r-fb', laps: 8, runs_at: '2026-02-01T00:00:00Z', seed_commitment: 'b'.repeat(64),
        grid: [{ user_id: 'u-a', username: 'a', alias: 'A', pace: 70, ballast: 0, risk: 40, pit_laps: [4] },
               { user_id: 'u-b', username: 'b', alias: 'B', pace: 55, ballast: 3, risk: 40, pit_laps: [4] }] });
      if (u.includes('/rpc/propose_market')) return json({ id: 'p-fb' });
      if (u.includes('/rpc/promote_proposal')) return json({ id: 'm-fb' });
      return json([]);
    };
    let res;
    try {
      res = await steward({ supabaseUrl: 'https://x.test', headers: {}, config: { field_size: 2 }, accountId: 'steward', slug: 'race-steward' });
    } finally { global.fetch = real; }

    if (res.opened || res.created || !res.errors.length) {
      ok('with schema_v101 unapplied the steward still opens a race (the pre-v101 selection)');
    } else {
      fail(`an unapplied migration stopped the championship: ${res.errors.join('; ')}`);
    }
    const said = JSON.stringify(res.skipped || []);
    if (/race_eligible_entrants unavailable/.test(said)) {
      ok('and it SAYS it could not honour an opt-out, rather than falling back silently');
    } else {
      fail('the fallback is silent -- nothing records that consent was ignored this run');
    }
  }

  // ------------------------------------------------------- the full pass ----
  {
    const RACE = '11111111-1111-1111-1111-111111111111';
    const MKT  = '22222222-2222-2222-2222-222222222222';
    const SEED = 'deadbeefcafebabe0123456789abcdeffedcba9876543210deadbeefcafebabe';
    const GRID = [
      { user_id: 'u-fast', username: 'fast', alias: 'Fast', pace: 80, ballast: 0, risk: 40, pit_laps: [4] },
      { user_id: 'u-mid',  username: 'mid',  alias: 'Mid',  pace: 60, ballast: 0, risk: 40, pit_laps: [4] },
      { user_id: 'u-slow', username: 'slow', alias: 'Slow', pace: 45, ballast: 2, risk: 40, pit_laps: [4] },
    ];
    // What the real engine does with that seed and that grid. The handler
    // has to record exactly this, and the market has to resolve against
    // whoever actually won rather than whoever was favoured.
    const truth = simulateRace({
      seed: SEED, laps: 8,
      entrants: GRID.map((g) => ({ id: g.user_id, pace: g.pace, risk: g.risk, pitLaps: g.pit_laps })),
    });

    // Point the market at a car that does NOT win. With the subject set
    // to the eventual winner, "always resolve YES" and "resolve against
    // whoever won" give the same answer and the assertion below cannot
    // tell them apart -- which is exactly what a falsification found.
    const LOSER = truth.finishOrder[truth.finishOrder.length - 1].id;
    assert.notStrictEqual(LOSER, truth.winner, "the fixture needs a real loser to point the market at");

    const posts = [];
    const real = global.fetch;
    global.fetch = async (url, opts = {}) => {
      const u = String(url);
      const body = opts.body ? JSON.parse(opts.body) : {};
      if (opts.method === 'POST') posts.push({ url: u, body });
      const json = (v) => ({ ok: true, status: 200, json: async () => v, text: async () => JSON.stringify(v) });

      if (u.includes('/rpc/races_due_to_run')) return json([{ race_id: RACE, runs_at: '2026-01-01T00:00:00Z', entrants: 3 }]);
      if (u.includes('/rpc/race_card')) return json({ id: RACE, laps: 8, grid: GRID, runs_at: '2026-01-01T00:00:00Z', seed_commitment: 'c0ffee' });
      if (u.includes('/rpc/race_seed_for_run')) return json(SEED);
      if (u.includes('/rpc/record_race_result')) return json({ id: RACE, status: 'finished' });
      // The subject is deliberately a car that does NOT win. With the
    // subject set to the eventual winner, 'always resolve YES' and
    // 'resolve against whoever won' give the same answer and the
    // assertion below cannot tell them apart -- which is exactly what
    // a falsification found.
    if (u.includes('templated_markets?')) return json([{ market_id: MKT, params: { race_id: RACE, subject_user_id: LOSER } }]);
      if (u.includes('/rpc/propose_resolution')) return json({ id: MKT });
      if (u.includes('races?status=eq.scheduled')) return json([{ id: 'already' }]);
      return json([]);
    };

    let res;
    try {
      res = await steward({ supabaseUrl: 'https://x.test', headers: {}, config: {}, accountId: 'steward', slug: 'race-steward' });
    } finally {
      global.fetch = real;
    }

    if (res.errors.length) fail(`the pass reported errors: ${res.errors.join('; ')}`);
    else ok('a race whose window has closed is run, recorded and resolved in one pass');

    const recorded = posts.find((p) => p.url.includes('record_race_result'));
    const sent = recorded?.body?.p_finish_order;
    // record_race_result takes uuid[]. simulateRace returns a RICH ROW
    // per finisher (position, distance, stops, mistakes), so this has to
    // be a list of ids. An earlier version of this assertion compared
    // what the handler sent against truth.finishOrder -- both the same
    // wrong thing, objects where the database wants uuids, so it passed
    // while every real race would have failed. Comparing a handler
    // against itself proves nothing; the SQL signature is the thing to
    // assert against.
    if (Array.isArray(sent) && sent.length && sent.every((x) => typeof x === 'string')) {
      ok('the finish order is sent as uuids, which is what record_race_result takes');
    } else {
      fail(`p_finish_order is ${JSON.stringify(sent)?.slice(0, 70)} -- record_race_result takes uuid[]`);
    }
    const truthIds = truth.finishOrder.map((r) => r.id);
    if (JSON.stringify(sent) === JSON.stringify(truthIds)) {
      ok(`and it is the order the engine really produces (${truth.winner} won)`);
    } else {
      fail(`recorded ${JSON.stringify(sent)}, engine says ${JSON.stringify(truthIds)}`);
    }

    const resolved = posts.find((p) => p.url.includes('propose_resolution'));
    const expected = truth.winner === LOSER ? 'YES' : 'NO';
    if (resolved?.body?.p_outcome === expected) {
      ok(`the market resolves ${expected} -- against who actually won, not who was favoured`);
    } else {
      fail(`resolved ${resolved?.body?.p_outcome}, but ${truth.winner} won and the market was on ${LOSER}`);
    }

    // THE OPENING CASE. Everything this account publishes is checked for
    // the seed's literal value. After the race it is public anyway, but a
    // handler that interpolates it into prose is one reordering away from
    // leaking it while a market is open.
    const leaked = posts.filter((p) => JSON.stringify(p.body).includes(SEED));
    if (leaked.length === 0) {
      ok('no seed value reaches anything this account publishes');
    } else {
      fail(`the seed appears in ${leaked.length} published body -- every race market is a formality`);
    }

    // And the evidence tells a reader how to check the result themselves,
    // which is the only reason to believe it.
    // Matching `seed_commitment` ANYWHERE in the body is not enough:
    // the evidence carries that as a key, so the first version of this
    // check passed with the instructions deleted. Require the
    // instructions themselves.
    const verify = resolved?.body?.p_evidence?.verify;
    if (typeof verify === 'string' && /sha256/.test(verify) && /simulateRace/.test(verify)) {
      ok('the resolution evidence tells a stranger how to verify the seed was not swapped');
    } else {
      fail(`the resolution asserts an outcome with no way to check it: ${JSON.stringify(verify)}`);
    }

    // One race at a time: a second open race splits the forecasting
    // attention of a board that is already short of it.
    if (res.skipped.some((s) => /already scheduled/.test(s.reason || ''))) {
      ok('a second race is not opened while one is already scheduled');
    } else {
      fail('the steward would run two races at once');
    }
  }

  // ---------------------------------------------------------- the new market --
  {
    const posts = [];
    const real = global.fetch;
    global.fetch = async (url, opts = {}) => {
      const u = String(url);
      const body = opts.body ? JSON.parse(opts.body) : {};
      if (opts.method === 'POST') posts.push({ url: u, body });
      const json = (v) => ({ ok: true, status: 200, json: async () => v, text: async () => JSON.stringify(v) });
      const GRID = [
        { user_id: 'u-a', username: 'a', alias: 'A', pace: 70, ballast: 0, risk: 40, pit_laps: [4] },
        { user_id: 'u-b', username: 'b', alias: 'B', pace: 55, ballast: 3, risk: 40, pit_laps: [4] },
      ];
      if (u.includes('/rpc/races_due_to_run')) return json([]);
      if (u.includes('races?status=eq.scheduled')) return json([]);
      // schema_v101: the steward asks SQL who may race. An empty array from
      // this means "nobody consented", which is the function working --
      // only its ABSENCE falls back to the pre-v101 selection.
      if (u.includes('/rpc/race_eligible_entrants')) return json([
        { user_id: 'u-a', username: 'a', alias: 'A' }, { user_id: 'u-b', username: 'b', alias: 'B' },
      ]);
      if (u.includes('/rpc/race_championship')) return json([
        { user_id: 'u-a', username: 'a', alias: 'A' }, { user_id: 'u-b', username: 'b', alias: 'B' },
      ]);
      if (u.includes('/rpc/open_race')) return json({ id: 'r-new', runs_at: '2026-02-01T00:00:00Z', seed_commitment: 'a'.repeat(64) });
      if (u.includes('/rpc/race_card')) return json({ id: 'r-new', laps: 8, grid: GRID, runs_at: '2026-02-01T00:00:00Z', seed_commitment: 'a'.repeat(64) });
      if (u.includes('/rpc/propose_market')) return json({ id: 'p1' });
      if (u.includes('/rpc/promote_proposal')) return json({ id: 'm-new' });
      return json([]);
    };

    let res;
    try {
      res = await steward({ supabaseUrl: 'https://x.test', headers: {}, config: { field_size: 2 }, accountId: 'steward', slug: 'race-steward' });
    } finally {
      global.fetch = real;
    }

    if (res.errors.length) fail(`opening a race reported errors: ${res.errors.join('; ')}`);
    else ok('with nothing due, the steward opens the next race and a market on it');

    const attach = posts.find((p) => p.url.includes('attach_market_template'));
    const p = attach?.body?.p_params;
    if (typeof p?.opening_probability === 'number' && p.opening_probability > 0 && p.opening_probability < 1) {
      ok(`the market opens at a real computed price (${(100 * p.opening_probability).toFixed(0)}%), not the 50 default`);
    } else {
      fail(`no usable opening_probability reached params: ${JSON.stringify(p?.opening_probability)}`);
    }
    if (p?.race_id && p?.subject_user_id) {
      ok('params carry the race and the subject, which is how settlement finds the market');
    } else {
      fail('params carry no race_id or subject, so this market can never be resolved');
    }
    if (p?.mc_runs && p?.mc_seed_prefix && p?.grid?.length) {
      ok('and the inputs that justify the price, so the opening line is recomputable');
    } else {
      fail('the opening price is asserted with none of the inputs behind it');
    }
    if (!posts.some((x) => /place_order/.test(x.url))) {
      ok('and still no order on its own race');
    } else {
      fail('the steward traded the race it is about to run');
    }
  }

}

main().then(() => {
console.log(`\n${n} assertions`);
  if (process.exitCode) console.error('race-steward: FAILED');
});
