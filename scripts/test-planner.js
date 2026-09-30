// scripts/test-planner.js
//
// The planner puts a language model at the centre of what this platform
// pays attention to. That is a real and deliberate design change, and it is
// one step away from a much worse one: a model that decides trades. So most
// of this suite is about the boundary, and it reads real source files rather
// than trusting a comment that says the boundary is respected.
//
//   node scripts/test-planner.js
//
// No network, no database, no credentials -- every assertion here is a fact
// about files on disk or about a pure function, which is the selection rule
// this repo's whole offline suite follows.

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

// Comments discuss forbidden things by name on purpose -- the whole point is
// that no CODE reaches them -- so every scan here strips them first. A check
// satisfied by its own prose is the vacuous pass this repo keeps catching.
function code(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .split('\n')
    .map((l) => l.replace(/\/\/.*$/, ''))
    .join('\n');
}

let passed = 0;
const tests = [];
function test(name, fn) { tests.push([name, fn]); }

// ---------------------------------------------------------------------
console.log('\nthe boundary: the planner chooses what to look at, never what to do');

test('the planner never reaches a decision, an order or a size', () => {
  const src = code(read('agents/planner.js'));
  // dispositions.js is the only thing allowed to decide. If the planner
  // ever requires it, the model is one refactor from choosing sides.
  for (const forbidden of [
    'dispositions', 'placeOrder', 'place_order', 'submitThesis', 'submit_thesis',
    'submit_bot_signal', 'submitBotSignal', 'createChallenge', 'probabilityToCents',
    'strengthToOrder', 'leanFromMarket',
  ]) {
    assert.ok(!src.includes(forbidden),
      `agents/planner.js references ${forbidden} -- the planner must not be able to trade or price`);
  }
});

test('the planner asks the model only bounded questions', () => {
  const src = code(read('agents/planner.js'));
  // The four non-decisional entry points, named individually. Anything else
  // means a new KIND of question is being asked of the model and somebody
  // should argue for it here rather than discover it later.
  //
  // explainThesis is on the list because the planner writes the day's
  // overview (schema_v77) — prose over figures SQL already computed,
  // including the direction words, which is the one arrangement a 0.5B model
  // can be trusted with. It yields a sentence, never a side. The list is not
  // "whatever llm.js exports": that file's own guardrail suite checks the
  // export names, and this one checks which of them the planner reaches for.
  const used = [...src.matchAll(/llm\.([a-zA-Z]+)\(/g)].map((m) => m[1]);
  assert.ok(used.length >= 2, `only found ${used.length} model calls -- the scan is probably not matching`);
  for (const fn of used) {
    assert.ok(['selectFrom', 'classify', 'extractField', 'explainThesis', 'available'].includes(fn),
      `planner.js calls llm.${fn}(), which is not one of the bounded entry points`);
  }
});

test('a directive has nowhere to put a side, a price or a size', () => {
  // The schema half of the same guarantee. A column named `side` would make
  // every comment in planner.js decoration.
  // Strip SQL line comments first. The definition discusses "a side" by
  // name on purpose -- to say there is no column for one -- and a check
  // satisfied or broken by its own prose is testing prose.
  const sql = read('supabase/schema_v76_agent_directives.sql')
    .split('\n').map((l) => l.replace(/--.*$/, '')).join('\n');
  const table = sql.slice(sql.indexOf('create table if not exists public.agent_directives'),
    sql.indexOf('create index if not exists agent_directives_open_idx'));
  assert.ok(table.length > 200, 'could not locate the agent_directives definition');
  assert.ok(table.includes('subject text'), 'the slice does not look like the table definition');
  for (const word of ['side', 'qty', 'quantity', 'stake', ' price']) {
    assert.ok(!table.includes(word),
      `agent_directives declares something matching "${word}" -- a directive must not be able to express a trade`);
  }
});

// ---------------------------------------------------------------------
console.log('\nselectFrom cannot return something that was never offered');

test('every pick is one of the items handed over', async () => {
  // This is the property that lets a model choose at all. classify() has it
  // for one answer; selectFrom generalises it to a subset, which is why it
  // sits on the safe side of llm.js's boundary.
  const llm = require('../agents/lib/llm');
  const items = ['alpha', 'bravo', 'charlie', 'delta'];

  // Out-of-range, duplicated, non-numeric and fabricated indices, all in
  // one answer. A real 0.5B model produces exactly this kind of output.
  const stub = { picks: [2, 2, 99, -1, 'x', 4] };
  const original = global.fetch;
  global.fetch = async () => ({
    ok: true, status: 200,
    json: async () => ({ choices: [{ message: { content: JSON.stringify(stub) } }], usage: {} }),
  });
  process.env.OLLAMA_URL = 'http://127.0.0.1:1';
  try {
    const got = await llm.selectFrom({ prompt: 'p', items, max: 3 });
    for (const g of got) {
      assert.ok(items.includes(g), `selectFrom returned "${g}", which was never offered`);
    }
    assert.deepStrictEqual(got, ['bravo', 'delta'],
      'the valid indices should survive and the invalid ones be dropped');
  } finally {
    global.fetch = original;
    delete process.env.OLLAMA_URL;
    llm.drain();
  }
});

test('declining is a real answer', async () => {
  // A planner that could not say "none of these" would manufacture work on
  // a quiet day, which is the one thing it must not do.
  const llm = require('../agents/lib/llm');
  const original = global.fetch;
  global.fetch = async () => ({
    ok: true, status: 200,
    json: async () => ({ choices: [{ message: { content: '{"picks": []}' } }], usage: {} }),
  });
  process.env.OLLAMA_URL = 'http://127.0.0.1:1';
  try {
    const got = await llm.selectFrom({ prompt: 'p', items: ['a', 'b'], max: 2, fallback: ['a'] });
    assert.deepStrictEqual(got, [], 'an empty pick list must mean "none", not "fall back"');
  } finally {
    global.fetch = original; delete process.env.OLLAMA_URL; llm.drain();
  }
});

test('garbage returns the fallback rather than nothing', async () => {
  const llm = require('../agents/lib/llm');
  const original = global.fetch;
  global.fetch = async () => ({
    ok: true, status: 200,
    json: async () => ({ choices: [{ message: { content: 'I think alpha and bravo!' } }], usage: {} }),
  });
  process.env.OLLAMA_URL = 'http://127.0.0.1:1';
  try {
    const got = await llm.selectFrom({ prompt: 'p', items: ['a', 'b'], max: 2, fallback: ['a'] });
    assert.deepStrictEqual(got, ['a'], 'unparseable output must fall back');
  } finally {
    global.fetch = original; delete process.env.OLLAMA_URL; llm.drain();
  }
});

// ---------------------------------------------------------------------
console.log('\nlockstep: the planner and the schema must agree on templates');

test('every template the planner can file is one the constraint allows', () => {
  // A template the database refuses raises at file time, and the only
  // symptom would be a line in an agent's last_result. The threshold-
  // polarity shape: two files each individually correct.
  const { TEMPLATE_FOR } = require('../agents/planner.js');
  const sql = read('supabase/schema_v76_agent_directives.sql');
  const m = sql.match(/template text check \(template in \(([\s\S]*?)\)\s*\)/);
  assert.ok(m, 'could not find the template CHECK constraint');
  const allowed = new Set([...m[1].matchAll(/'([a-z_]+)'/g)].map((x) => x[1]));
  assert.ok(allowed.size >= 4, `only parsed ${allowed.size} templates -- the scan is probably not matching`);
  for (const [category, template] of Object.entries(TEMPLATE_FOR)) {
    assert.ok(allowed.has(template),
      `planner maps ${category} to "${template}", which schema_v76 refuses`);
  }
});

test('the planner and the factory agree on which coins exist', () => {
  // The list was three coins in crypto-factory.js and ten in planner.js. A
  // directive naming a coin the factory has never heard of would have had
  // to invent a ticker for the question text -- and the question text is
  // load-bearing at resolution, which is the threshold-polarity bug's
  // territory rather than a cosmetic slip.
  const { COIN_IDS } = require('../agents/lib/coins.js');
  assert.ok(COIN_IDS.length >= 5, 'the shared coin list is suspiciously short');

  for (const f of ['agents/planner.js', 'agents/crypto-factory.js']) {
    const src = code(read(f));
    const inline = [...src.matchAll(/\{\s*id:\s*'([a-z0-9-]+)',\s*symbol:/g)].map((m) => m[1]);
    assert.deepStrictEqual(inline, [], `${f} carries its own coin list: ${inline.join(', ')}`);
    // A bare array of ids is the same drift wearing different clothes, so
    // both files have to REFERENCE the shared module rather than restate it.
    assert.ok(/require\('\.\/lib\/coins'\)/.test(src),
      `${f} does not use the shared coin list`);
    const bare = [...src.matchAll(/'(bitcoin|ethereum|solana|cardano|dogecoin|chainlink|litecoin|ripple|polkadot)'/g)];
    assert.deepStrictEqual(bare.map((m) => m[1]), [],
      `${f} names coin ids directly instead of taking them from lib/coins.js`);
  }
  // And an unknown id is refused rather than guessed at. `avalanche-2` is
  // AVAX and `ripple` is XRP, so uppercasing the id is not a fallback.
  const { coinById } = require('../agents/lib/coins.js');
  assert.strictEqual(coinById('not-a-coin'), null);
  assert.strictEqual(coinById('avalanche-2').symbol, 'AVAX');
});

test('the review bar matches the bar the handlers actually enforce', () => {
  // A planner filing review directives on a 3-point move, against
  // reentry.js refusing anything under 5, would queue work every handler
  // then declines -- the flag-that-fires-on-correct-behaviour failure, in
  // queue form. They have to be the same number.
  const planner = read('agents/planner.js');
  const m = planner.match(/review_move_pts \?\? (\d+)/);
  assert.ok(m, 'could not find the planner review threshold');
  const reentry = read('agents/lib/reentry.js');
  const r = reentry.match(/DEFAULT_MIN_MOVE_PTS = (\d+)/);
  assert.ok(r, 'could not find reentry.js DEFAULT_MIN_MOVE_PTS');
  assert.strictEqual(m[1], r[1],
    `planner files reviews at ${m[1]}pt but reentry.js refuses under ${r[1]}pt`);
});

// ---------------------------------------------------------------------
console.log('\nthe queue has doors on both ends');

test('every directive RPC is called by something', () => {
  // This repo's most repeated failure is a capability with no door:
  // standingScores() with no tab, the meter engine with no page, v59 and
  // v60 shipping RPCs nothing called. Named individually so a miss says
  // which one.
  const agentSrc = ['agents/planner.js', 'agents/lib/foretell.js']
    .map((f) => read(f)).join('\n');
  const appSrc = read('public/app.js');
  const callers = {
    file_directive: agentSrc,
    claim_directive: agentSrc,
    complete_directive: agentSrc,
    recent_directives: agentSrc + appSrc,
  };
  for (const [fn, src] of Object.entries(callers)) {
    assert.ok(src.includes(fn), `${fn} is defined by schema_v76 and called by nothing`);
  }
});

test('every handler that claims a directive also closes it out', () => {
  // A claim nobody completes is how a directive silently disappears, and
  // directive_throughput() is built to count exactly that. So claiming
  // without completing is not allowed to compile past this check.
  const handlers = fs.readdirSync(path.join(ROOT, 'agents'))
    .filter((f) => f.endsWith('.js'))
    .filter((f) => {
      const src = code(read(`agents/${f}`));
      return src.includes('claimDirective') || src.includes('marketsToReview');
    });
  assert.ok(handlers.length >= 6,
    `only ${handlers.length} handlers claim directives -- the scan is probably not matching`);
  for (const f of handlers) {
    assert.ok(code(read(`agents/${f}`)).includes('completeDirective'),
      `agents/${f} claims a directive and never completes it`);
  }
});

test('the planner is exempt from the forecast-stall flag', () => {
  // schema_v69's rule: an agent with no lane cannot be judged on one. The
  // planner makes no forecasts by construction, so without this it reads
  // "stalled" forever and -- being agent-operated -- would be named on the
  // public Standing board as failing, for doing its job.
  // test-handler-lanes.js checks the list against agents/*.js generally;
  // this pins the planner by name, because it is the newest way to get it
  // wrong.
  const sqlFiles = fs.readdirSync(path.join(ROOT, 'supabase'))
    .filter((f) => /^schema_v\d+.*\.sql$/.test(f))
    .sort((a, b) => Number(a.match(/v(\d+)/)[1]) - Number(b.match(/v(\d+)/)[1]));
  let latest = null;
  for (const f of sqlFiles) {
    const src = read(`supabase/${f}`);
    const m = src.match(/function public\.non_forecasting_handlers\(\)[\s\S]*?select array\[([\s\S]*?)\]/);
    if (m) latest = m[1];
  }
  assert.ok(latest, 'no definition of non_forecasting_handlers() found');
  assert.ok(latest.includes("'planner'"),
    'the planner is not in non_forecasting_handlers(), so it will be flagged stalled forever');
});

// ---------------------------------------------------------------------
console.log('\nthe voice is one implementation, not twelve');

test('no handler builds its own persona prompt', () => {
  // crypto-factory and weather-factory each carried ~25 lines of prompt
  // construction. Copying that into twelve more files is how the flat
  // `price: 55` ended up in six places and `skipped: null` in one of
  // nineteen: a pattern copied, then diverging.
  // The rule is ABSOLUTE rather than pattern-matched: no handler that
  // submits a thesis may call llm.explainThesis itself. The first version of
  // this check looked for the exact phrase "forecasting agent on the" and
  // weather-factory's own copy -- which said "You are a forecasting agent."
  // -- walked straight through it. A scan that only catches one wording of a
  // duplicate is not catching duplicates.
  //
  // arena-digest and performance-reporter are deliberately not covered: they
  // publish a digest and a report, not a market thesis, and neither has a
  // persona or a market to attach one to. They submit no thesis, so the
  // filter below excludes them by fact rather than by exemption.
  const offenders = fs.readdirSync(path.join(ROOT, 'agents'))
    .filter((f) => f.endsWith('.js'))
    .filter((f) => {
      const src = code(read(`agents/${f}`));
      return /submitThesis\(/.test(src) && /llm\.explainThesis\(/.test(src);
    });
  assert.deepStrictEqual(offenders, [],
    `these build their own thesis prompt instead of using lib/voice.js: ${offenders.join(', ')}`);
});

test('the model never writes a whole thesis', async () => {
  // The rule that makes the prose safe: the deterministic derivation is
  // always published, and the model's sentence goes in front of it. A
  // caller with no baseline body would make the prose the whole artifact.
  const voice = require('../agents/lib/voice.js');
  await assert.rejects(
    () => voice.thesisBody({ slug: 'x', situation: 's', facts: [], baselineBody: '' }),
    /never writes the whole thesis/,
  );
});

test('with no model configured the deterministic body ships unchanged', async () => {
  const voice = require('../agents/lib/voice.js');
  const saved = process.env.OLLAMA_URL;
  delete process.env.OLLAMA_URL;
  try {
    const body = await voice.thesisBody({
      slug: 'crypto-signal-agent', situation: 'spot is 100', facts: ['100'],
      baselineBody: 'Spot is 100.',
    });
    assert.strictEqual(body, 'Spot is 100.',
      'an unconfigured model must be invisible, not fatal and not lossy');
  } finally {
    if (saved !== undefined) process.env.OLLAMA_URL = saved;
  }
});

test('every handler that publishes a thesis has a voice', () => {
  // The gap this closed: the model was called by 2 of 19 handlers, so
  // seventeen agents published identical-sounding prose while a droplet sat
  // idle 24 hours a day.
  const silent = fs.readdirSync(path.join(ROOT, 'agents'))
    .filter((f) => f.endsWith('.js'))
    .filter((f) => {
      const src = code(read(`agents/${f}`));
      return /submitThesis\(/.test(src) && !/lib\/voice|llm\.explainThesis/.test(src);
    });
  assert.deepStrictEqual(silent, [],
    `publish a thesis with no voice: ${silent.join(', ')}`);
});

// ---------------------------------------------------------------------

// ---------------------------------------------------------------------
// THE CRYPTO LANE, AGAINST A REAL-SHAPED RESPONSE.
//
// This opens with the exact production defect. agents/lib/coingecko.js
// returns { price, change24hPct }; agents/lib/alphavantage.js returns
// { price, changePct }. The planner read the SECOND name off the FIRST
// client, so Number(undefined) -> NaN, the finite filter dropped every
// coin, and the lane returned [] on a perfectly good response -- silently,
// reported as "nothing on the wires this run", indistinguishable from a
// genuinely quiet market. Two files each individually correct, wrong only
// in relation to each other.
//
// So the test drives BOTH real files: a stubbed fetch returns a real-shaped
// CoinGecko body, the real pricesWithChange() parses it, and the real
// cryptoCandidates() consumes that. Neither side's field name is asserted
// directly -- if they ever disagree again, this fails.
//
// Stubbing fetch here is not schema_v53's mistake. That suite stubbed fetch
// to make a claim about what a REMOTE system (RLS) would accept. This makes
// a claim about our own parsing of a body whose shape is already pinned by
// scripts/test-home-ticker.js, and the loop under test is local code.
async function runCryptoLane() {
  const planner = require(path.join(ROOT, 'agents/planner.js'));
  const coins = ['bitcoin', 'ethereum', 'solana'];

  // The real /simple/price shape, with include_24hr_change=true.
  const body = {
    bitcoin:  { usd: 76000, usd_24h_change: -1.82 },
    ethereum: { usd: 2300,  usd_24h_change: 4.55 },
    solana:   { usd: 101,   usd_24h_change: 0.31 },
  };

  const realFetch = global.fetch;
  global.fetch = async () => ({
    ok: true, status: 200,
    json: async () => body,
    text: async () => JSON.stringify(body),
  });

  const errors = [];
  const noted = [];
  try {
    const out = await planner.cryptoCandidates({
      coins, maxCandidates: 2, known: new Set(), errors,
      note: async (row) => { noted.push(row); return { id: 'x' }; },
    });
    return { out, errors, noted };
  } finally {
    global.fetch = realFetch;
  }
}

test('a real CoinGecko response produces real crypto candidates', async () => {
  const { out, errors } = await runCryptoLane();

  // The production failure, stated as the assertion: this came back empty.
  assert.ok(out.length > 0,
    `the crypto lane returned no candidates from three usable quotes `
    + `-- the field name is out of step with agents/lib/coingecko.js. errors: ${JSON.stringify(errors)}`);

  // Ordered by the size of the real move, so ETH's 4.55% outranks BTC's 1.82%.
  assert.strictEqual(out[0].subject, 'ethereum',
    `expected the largest real mover first, got ${out[0].subject}`);

  // And the figure reached the evidence, rather than a NaN or an absence.
  assert.ok(Math.abs(out[0].evidence.change_24h_pct - 4.55) < 1e-9,
    `the 24h change did not survive into the evidence: ${JSON.stringify(out[0].evidence)}`);

  assert.deepStrictEqual(errors, [],
    `a clean response should produce no errors, got ${JSON.stringify(errors)}`);
});

test('every mover is logged, including the ones passed over', async () => {
  const { noted } = await runCryptoLane();

  // All three, not just the two shortlisted -- the gap between considered
  // and taken is the number schema_v77's page exists to show.
  assert.strictEqual(noted.length, 3,
    `expected all three movers logged, got ${noted.length}`);
  assert.strictEqual(noted.filter((n) => n.selected).length, 2,
    'expected exactly the two shortlisted movers marked selected');

  // A reading has to identify its own input: schema_v77 dedupes on
  // (day, category, kind, reading), so three generic sentences would
  // collapse into one row and the log would claim we looked at one thing.
  const readings = new Set(noted.map((n) => n.reading));
  assert.strictEqual(readings.size, 3,
    'three movers produced fewer than three distinct readings -- they would collapse to one intake row');

  // The real figure is in the reading, so the page is checkable against it.
  assert.ok(noted.some((n) => /4\.[56]/.test(n.reading)),
    `no reading carried the real 24h figure: ${JSON.stringify(noted.map((n) => n.reading))}`);
});

test('a lane that yields nothing says so instead of going quiet', async () => {
  const planner = require(path.join(ROOT, 'agents/planner.js'));

  // Quotes arrive and none is usable. That is not a quiet market, it is a
  // broken read, and reporting the two identically is exactly what let the
  // defect above survive unnoticed on every run.
  const body = { bitcoin: { eur: 71000 } };   // no usd price at all
  const realFetch = global.fetch;
  global.fetch = async () => ({
    ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body),
  });

  const errors = [];
  try {
    const out = await planner.cryptoCandidates({
      coins: ['bitcoin'], maxCandidates: 2, known: new Set(), errors,
      note: async () => ({ id: 'x' }),
    });
    assert.strictEqual(out.length, 0, 'an unusable quote should produce no candidate');
    assert.ok(errors.length > 0,
      'the lane returned [] and reported nothing -- the run would read "nothing on the wires"');
    assert.ok(/coingecko/i.test(errors[0]),
      `the error should name the source it came from, got ${JSON.stringify(errors)}`);
  } finally {
    global.fetch = realFetch;
  }
});


// ---------------------------------------------------------------------
// A REVIEWABLE CATEGORY MUST BE ONE SOME HANDLER ACTUALLY READS.
//
// The review list is not the create list. `finance` is off DEFAULT_CATEGORIES
// because its subject choice is bound to Alpha Vantage's 25-a-day budget, and
// reviewing a finance market that already exists costs none of it -- so
// reusing the create list meant finance markets could never be pointed at.
//
// The opposite error is just as easy: filing for a category no handler
// claims, which is the queue-with-no-drain failure this repo keeps
// returning to. Weather was exactly that until this pass -- weather-signal.js
// was written after the directive work and queried markets directly.
test('every reviewable category is one a signal handler really reads', () => {
  const planner = require(path.join(ROOT, 'agents/planner.js'));
  const declared = planner.REVIEW_CATEGORIES;
  assert.ok(Array.isArray(declared) && declared.length,
    'REVIEW_CATEGORIES is missing or empty');

  // Read the categories the handlers themselves query. Scoped to inside a
  // marketsToReview(...) call on purpose: a factory passes `category:` to
  // createTemplatedMarket to TAG the market it opens, which says nothing
  // about which lane it reads.
  const claimed = new Set();
  const files = fs.readdirSync(path.join(ROOT, 'agents'))
    .filter((f) => f.endsWith('.js'));
  for (const f of files) {
    const src = code(read(path.join('agents', f)));
    const calls = src.match(/marketsToReview\s*\([\s\S]{0,400}?\)/g) || [];
    for (const c of calls) {
      const m = c.match(/category:\s*'([a-z_]+)'/);
      if (m) claimed.add(m[1]);
    }
  }

  // Refuse to pass on an empty scan: a check that matched nothing is the
  // vacuous pass this repo keeps catching.
  assert.ok(claimed.size >= 5,
    `the scan found only ${claimed.size} handler categories -- it has stopped seeing them`);

  for (const c of declared) {
    assert.ok(claimed.has(c),
      `the planner can file a review directive for "${c}", but no handler queries that `
      + `category through marketsToReview -- it would be filed for nobody to claim. `
      + `Handlers read: ${[...claimed].sort().join(', ')}`);
  }
});

// ---------------------------------------------------------------------
// THE UNTRADED TRIGGER, WHICH COULD NOT FIRE.
//
// Every factory in this repo places one order on the market it has just
// created, and market_participants() (v71) counts a live buy order -- so
// `participants` is never 0 for a factory-created market and the planner's
// cheapest signal was dead for the entire board. schema_v79 adds
// `outside_creator`; this asserts the planner reads THAT, and that the
// migration really provides it.
test('the untraded trigger asks whether anyone but the house has spoken', () => {
  const src = code(read('agents/planner.js'));

  assert.ok(/outside_creator/.test(src),
    'the review lane does not mention outside_creator -- it is back to counting '
    + 'the creator’s own seeding order as a forecaster, and can never fire');

  // And it must not go back to reading `participants` as the trigger. The
  // fallback for a pre-v79 deployment is allowed to name it; the reason
  // string and the comparison must not be driven by it.
  assert.ok(!/const participants = \w*\.get\(m\.id\).*participants/.test(src),
    'the trigger is reading `participants` again rather than `outside_creator`');

  // The column has to exist on the function the planner calls.
  const v79 = read('supabase/schema_v79_untested_prices.sql');
  assert.ok(/outside_creator\s+int/.test(v79),
    'schema_v79 does not declare outside_creator in the returns table');

  // A DROP discards grants and hands the recreation EXECUTE TO PUBLIC
  // (schema_v58). This one drops, so it has to say both halves.
  assert.ok(/drop function if exists public\.market_participants\(\)/.test(v79),
    'a returns-table column addition cannot be create-or-replaced (v16/v24/v55) '
    + '-- schema_v79 is missing its DROP');
  assert.ok(/revoke all on function public\.market_participants\(\) from public/.test(v79),
    'schema_v79 drops the function and never revokes PUBLIC -- the fail-open '
    + 'grant trap schema_v58 had to clean up after v55');
  assert.ok(/grant execute on function public\.market_participants\(\) to anon, authenticated/.test(v79),
    'schema_v79 drops the function and never restores its real grant');
});

// ---------------------------------------------------------------------
// NO LANE MAY RETURN EMPTY IN SILENCE.
//
// This is the general form of the bug the crypto lane had. Every early
// `return` out of a candidate lane has to leave something behind -- an
// error or an intake note -- or the run reports "nothing on the wires this
// run", which reads identically to a genuinely quiet board and is how a
// broken read survives unnoticed for as long as the field-name bug did.
test('every lane that gives up says why', () => {
  const src = read('agents/planner.js');
  const lanes = ['newsCandidates', 'cryptoCandidates', 'reviewCandidates'];

  for (const lane of lanes) {
    const start = src.indexOf(`async function ${lane}`);
    assert.ok(start > 0, `${lane} not found`);

    // Cut at the function's own closing brace -- a `}` alone in column 1.
    // Slicing to the NEXT function instead swallows the comment block
    // between them, which pushed the body's apparent end far past the real
    // one and made the "is this the final return" guard never apply. The
    // first version of this check reported the lane's own last line as a
    // silent early return; only running it found that.
    const rest = src.slice(start);
    const endIdx = rest.search(/\n\}\s*(\n|$)/);
    assert.ok(endIdx > 0, `could not find the end of ${lane}`);
    const lines = code(rest.slice(0, endIdx)).split('\n');

    // Which of the bare returns is the lane's own final one. Every EARLIER
    // one is a guard, and a guard that reports nothing is the bug.
    // Matches a return ANYWHERE on the line, not only alone on it. The
    // production form was `if (!movers.length) return [];` -- a one-line
    // guard -- so a regex anchored to a bare line missed exactly the shape
    // the bug took. Found by falsifying this check rather than by writing it.
    const isBare = (l) => /return (\[\]|out);/.test(l);
    let last = -1;
    for (let i = 0; i < lines.length; i++) if (isBare(lines[i])) last = i;
    assert.ok(last >= 0, `${lane} has no bare return -- has this scan stopped matching?`);

    // The report has to be inside the SAME GUARD as the return, not merely
    // nearby. A fixed window of preceding lines is not enough: the news
    // lane's one-line guard sits directly under the seed loop's own
    // errors.push, so a 12-line window was satisfied by an unrelated report
    // and the check passed with the bug in place. Found by falsifying it.
    const indentOf = (l) => l.match(/^\s*/)[0].length;

    for (let i = 0; i < last; i++) {
      if (!isBare(lines[i])) continue;

      // A one-line guard -- `if (x) return [];` -- has no body to report
      // from, so it can only pass by reporting on that same line. This is
      // the exact form the production bug took.
      if (/\bif\s*\(/.test(lines[i])) {
        assert.ok(/errors\.push\(|await note\(/.test(lines[i]),
          `${lane} gives up on one line at its line ${i + 1} and reports nothing `
          + `-- the run would read "nothing on the wires this run", which is what a `
          + `genuinely quiet board reads as, so a broken read looks identical`);
        continue;
      }

      // Otherwise the guard's body is the run of lines at or deeper than
      // this return, back to the line that opened the block.
      const depth = indentOf(lines[i]);
      const window = [];
      for (let j = i - 1; j >= 0; j--) {
        if (lines[j].trim() && indentOf(lines[j]) < depth) break;
        window.push(lines[j]);
      }
      assert.ok(/errors\.push\(|await note\(/.test(window.join('\n')),
        `${lane} gives up at its line ${i + 1} and its guard reports nothing `
        + `-- the run would read "nothing on the wires this run", which is what a `
        + `genuinely quiet board reads as, so a broken read looks identical`);
    }
  }
});

(async () => {
  for (const [name, fn] of tests) {
    try {
      await fn();
      passed++;
      console.log(`  ok  ${name}`);
    } catch (e) {
      console.error(`FAIL  ${name}`);
      console.error(`      ${e.message}`);
      process.exitCode = 1;
    }
  }
  console.log(`\n${passed} passed${process.exitCode ? ', SOME FAILED' : ', all green'}\n`);
})();
