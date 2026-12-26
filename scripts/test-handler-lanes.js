// scripts/test-handler-lanes.js
//
// schema_v69 names three handlers that never forecast, and that list is
// read by agent_lane() to decide whether an agent may be flagged as
// stalled. It is a list in one file describing code in another, which is
// this codebase's most repeated bug shape -- the threshold-polarity bug,
// the attestation lockstep, llm.js's reject_reason set. So it is checked
// by reading both, with no database and no network.
//
// The rule, in both directions:
//   a handler that never calls place_order or submit_bot_signal MUST be
//   listed; one that does MUST NOT be.
//
// Getting the classifier itself right took two attempts and that is the
// interesting part. The first version matched only the `placeOrder(`/
// `submitBotSignal(` helpers from agents/lib/foretell.js and reported
// agents/weather.js as a non-forecaster. It is not: it posts to
// `/rest/v1/rpc/submit_bot_signal` with a raw fetch, because it predates
// the helper. Had that misreading been trusted, weatherbot would have
// been written into the exempt list and could never have been flagged
// again -- the exact failure this whole migration exists to prevent,
// arrived at from the opposite side.

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
// The exempt list is a `create or replace` function, so a later
// migration supersedes an earlier one -- schema_v73 added `arena-digest`
// by re-emitting it whole. Reading one hardcoded file therefore tests a
// definition that is no longer deployed, and this check FAILED exactly
// that way when v73 landed: the list in the file it read did not contain
// a handler the live function would.
//
// That is this repo's signature defect (two files each individually
// correct, wrong only in relation to each other) occurring inside the
// test written to prevent it. So the chain is walked in NUMERIC order --
// v10 must not sort before v3 -- and the LAST definition wins, which is
// what Postgres itself does.
function migrationsInOrder() {
  return fs.readdirSync(path.join(ROOT, 'supabase'))
    .filter((f) => f.endsWith('.sql'))
    .map((f) => ({ f, n: Number((f.match(/_v(\d+)_/) || [])[1] || 0) }))
    .sort((a, b) => a.n - b.n)
    .map((x) => path.join(ROOT, 'supabase', x.f));
}

let passed = 0;
let failed = 0;
function test(name, fn) {
  try { fn(); console.log(`  ok  ${name}`); passed++; }
  catch (e) { console.log(`FAIL  ${name}\n      ${e.message}`); failed++; }
}

// Both spellings, because both are live in this repo: the shared helper
// and a direct REST call to the RPC.
const FORECAST_CALLS = [
  // agents/lib/opinion.js, which places the order for a handler that
  // supplies only a reading.
  /\btradeOpinion\s*\(/,
  // agents/lib/opener.js: the market, its opening case and its first order.
  /\bopenMarket\s*\(/,
  /\bplaceOrder\s*\(/,
  // agents/lib/model-decider.js: a model agent's call, which places the
  // order itself. Not when the caller passes trade: false -- that is the
  // advocate, which states positions and never buys.
  { test: (src) => /\bdecideMarket\s*\(/.test(src) && !/trade:\s*false/.test(src) },
  /\bsubmitBotSignal\s*\(/,
  /rpc\/place_order/,
  /rpc\/submit_bot_signal/,
  /'place_order'/,
  /"place_order"/,
  /'submit_bot_signal'/,
  /"submit_bot_signal"/,
];

// A handler is agents/<name>.js. orchestrator.js is the runner, not a
// handler, and agents/lib + agents/personas are not handlers either.
function handlers() {
  return fs.readdirSync(path.join(ROOT, 'agents'))
    .filter((f) => f.endsWith('.js') && f !== 'orchestrator.js')
    .map((f) => f.replace(/\.js$/, ''));
}

// Comments describe calls without making them -- weather.js says
// "submits a signal via submit_bot_signal" in its header and would match
// on prose alone. Strip line comments first, the same precaution
// test-sql-safety.js and the live-script lockstep both needed.
function code(handler) {
  return fs.readFileSync(path.join(ROOT, 'agents', `${handler}.js`), 'utf8')
    .split('\n')
    .map((l) => l.replace(/\/\/.*$/, ''))
    .join('\n');
}

const forecasts = (handler) => FORECAST_CALLS.some((re) => re.test(code(handler)));

// Which categories a handler actually scopes itself to, in either form it
// can be written. Both are real and both have to be understood:
//
//   `...&category=eq.crypto&...`               the direct REST query
//   marketsToReview(..., { category: 'crypto' })   via the schema_v76 helper
//
// The helper form arrived when the signal handlers started claiming review
// directives, and reading only the first form reported all six as "queries
// no category at all" -- a scan that had quietly stopped seeing the thing it
// measures. An interpolated `category=eq.${...}` is deliberately not counted:
// a category computed at runtime is not a static claim about one lane.
const categoriesQueriedBy = (handler) => {
  const src = code(handler);
  const found = new Set();
  for (const m of src.matchAll(/category=eq\.([a-z]+)/g)) found.add(m[1]);
  // Only inside a marketsToReview(...) call. A bare `category: 'crypto'`
  // is NOT the same claim: every factory passes one to
  // createTemplatedMarket to TAG the market it is opening, which says
  // nothing about which lane it reads. Matching it broadly reported all
  // ten factories as category-scoped signal handlers -- over-broad in the
  // dangerous direction, since this check's job is to notice a handler
  // that scopes itself and was left out of the map.
  for (const call of src.matchAll(/marketsToReview\s*\([\s\S]{0,300}?\)\s*;/g)) {
    for (const m of call[0].matchAll(/category:\s*'([a-z]+)'/g)) found.add(m[1]);
    // A MODULE CONSTANT counts too, and this is why. agents/
    // race-forecaster.js passes `category: CATEGORY` with
    // `const CATEGORY = 'race'` at the top -- which is exactly as static
    // a claim about one lane as the literal, just indirected, and it
    // walked straight through the first version of this check. The
    // handler was written, the suite went green, and it would have
    // fallen through to schema_v70's platform-wide count silently: the
    // precise bug v70 exists to fix, for that one agent.
    //
    // An INTERPOLATED `category=eq.${...}` is still deliberately not
    // counted -- a category computed at runtime is not a static claim.
    // A const initialised from a literal is.
    for (const m of call[0].matchAll(/category:\s*([A-Z_][A-Z0-9_]*)\b/g)) {
      const decl = src.match(new RegExp(`const\\s+${m[1]}\\s*=\\s*'([a-z]+)'`));
      if (decl) found.add(decl[1]);
    }
  }
  return [...found];
};


function listedInSql() {
  let last = null;
  for (const file of migrationsInOrder()) {
    const sql = fs.readFileSync(file, 'utf8');
    const m = sql.match(/non_forecasting_handlers\(\)[\s\S]*?select\s+array\[([^\]]*)\]/);
    if (m) last = m[1];            // keep going: a later file supersedes
  }
  assert.ok(last, 'no migration defines non_forecasting_handlers()');
  return last.split(',').map((s) => s.trim().replace(/^'|'$/g, '')).filter(Boolean);
}

console.log('\nthe exempt list and the handlers agree');

test('every listed handler really is a file in agents/', () => {
  const known = new Set(handlers());
  const unknown = listedInSql().filter((h) => !known.has(h));
  assert.deepStrictEqual(unknown, [],
    `non_forecasting_handlers() names handlers that do not exist: ${unknown.join(', ')}`);
});

test('nothing that forecasts is exempt from the stall flag', () => {
  // The dangerous direction. A forecasting agent wrongly listed here can
  // never be flagged again, silently, which is the whole mechanism
  // turned off for that agent with nothing to show it.
  const wrong = listedInSql().filter(forecasts);
  assert.deepStrictEqual(wrong, [],
    `listed as non-forecasting but calls place_order/submit_bot_signal: ${wrong.join(', ')}`);
});

test('nothing that never forecasts is left to be flagged', () => {
  // The other direction, and the live bug: ecosystem-scout,
  // performance-reporter and platform-volume read `stalled` forever
  // under v67/v68 for behaving exactly as designed.
  const listed = new Set(listedInSql());
  const missing = handlers().filter((h) => !forecasts(h) && !listed.has(h));
  assert.deepStrictEqual(missing, [],
    `never forecasts but is not exempt, so it will be flagged stalled forever: ${missing.join(', ')}`);
});

test('the classifier is not matching nothing', () => {
  // A scan that matches zero handlers passes both checks above while
  // testing nothing at all -- the vacuous-pass failure every scan in
  // this repo is written to avoid.
  const all = handlers();
  assert.ok(all.length >= 15, `only ${all.length} handlers found`);
  const n = all.filter(forecasts).length;
  assert.ok(n >= 10, `only ${n} handlers read as forecasting -- the patterns have gone stale`);
  assert.ok(listedInSql().length > 0, 'the exempt list is empty');
});

test('weather.js reads as a forecaster despite using a raw fetch', () => {
  // Pinned by name because getting this one wrong is what the first
  // draft did, and it is the only handler that calls the RPC without
  // the helper. If someone narrows the patterns to the helpers alone,
  // this fails instead of quietly exempting a real bot.
  assert.ok(forecasts('weather'),
    'weather.js posts to rpc/submit_bot_signal and must count as forecasting');
});

console.log('\nthe result object a handler builds is the one it fills');

// Both checks below exist for one live crash, on 2026-09-20 10:09 UTC:
//
//   --- running agent "finance-signal-agent" (finance-signal) ---
//     error: Cannot read properties of null (reading 'push')
//
// finance-signal declared `skipped: null` while every other signal
// handler declares `skipped: []`, and the re-entry gate (agents/lib/
// reentry.js) had since added a per-market `result.skipped.push(...)`.
// It survived review because the off-cycle branch assigns a plain string
// to the same field and returns at once, which reads perfectly sensible.
// It only threw when an active Alpha Vantage hour finally met a finance
// market that failed the gate -- so the whole run exited 1 while fifteen
// other agents had worked.
//
// Both are ordinary facts about one file, so reading it is enough.

function resultInit(src) {
  const m = src.match(/const result = \{([\s\S]*?)\};/);
  return m ? m[1] : null;
}

test('every field a handler pushes to is initialised as an array', () => {
  const bad = [];
  for (const h of handlers()) {
    const src = code(h);
    const init = resultInit(src);
    if (!init) continue;
    const pushed = new Set([...src.matchAll(/result\.([A-Za-z_]+)\.push\(/g)].map((m) => m[1]));
    for (const field of pushed) {
      // `field: []` or `field: [...]`; a bare `field,` shorthand is a
      // variable and cannot be judged from here, so it is skipped.
      const decl = init.match(new RegExp(`\\b${field}\\s*:\\s*([^,\n]*)`));
      if (!decl) { bad.push(`${h}.js: pushes result.${field} which the result object never declares`); continue; }
      if (!decl[1].trim().startsWith('[')) bad.push(`${h}.js: result.${field} is \`${decl[1].trim()}\`, but the handler pushes to it`);
    }
  }
  assert.deepStrictEqual(bad, [], bad.join('\n      '));
});

test('nothing overwrites a list of reasons it has already collected', () => {
  // The same bug's twin, one line away and quieter: finance-signal ended
  // with `result.skipped = 'no reactable finance markets this run'`,
  // AFTER the gate had pushed a reason per market. Every one of those
  // was discarded and replaced by a sentence that was false -- there
  // were reactable markets, they were gated. Publishing why is the
  // obligation reentry.js exists to impose, so silently dropping it is
  // worse than the crash, which at least announced itself.
  //
  // An assignment BEFORE any push is fine and deliberate: that is a
  // whole-run skip that returns immediately. Only order matters here,
  // which is why this needs no flow analysis.
  const bad = [];
  for (const h of handlers()) {
    const lines = code(h).split('\n');
    const fields = new Set([...code(h).matchAll(/result\.([A-Za-z_]+)\.push\(/g)].map((m) => m[1]));
    for (const field of fields) {
      const firstPush = lines.findIndex((l) => l.includes(`result.${field}.push(`));
      const lastAssign = lines.map((l, i) => (new RegExp(`result\\.${field}\\s*=[^=]`).test(l) ? i : -1))
        .filter((i) => i >= 0).pop();
      if (lastAssign !== undefined && firstPush >= 0 && lastAssign > firstPush) {
        bad.push(`${h}.js:${lastAssign + 1}: assigns result.${field} after line ${firstPush + 1} pushed to it, discarding what was collected`);
      }
    }
  }
  assert.deepStrictEqual(bad, [], bad.join('\n      '));
});

// ---------------------------------------------------------------------
// INDEPENDENCE: two agents in one category must not read the same source
//
// board_liquidity() reports 15 of 17 open markets one-sided, and the
// cause is structural rather than a tuning problem. Every category has
// exactly ONE evidence source, and the only category with two agents has
// both reading the same client. The four dispositions do not help: all
// four take the same argument, so they differ in THRESHOLD, not in
// EVIDENCE. Four trigger points on one opinion is not four opinions.
//
// It is not only a liquidity problem. score_forecast()'s skill component
// is consensus loss minus own loss, so when every agent states the same
// probability, consensus IS everyone's number and skill is ~0 for all of
// them -- a homogeneous board makes Standing unable to measure anything.
//
// See docs/scope-heterogeneous-evidence.md, which this scan enforces.
// ---------------------------------------------------------------------

// An EVIDENCE client is an external source of facts about the world. The
// split is listed by name with a reason rather than pattern-matched,
// because the interesting mistakes live exactly on the boundary:
// probability.js and weather.js are MATHS over evidence someone else
// fetched, coins.js is a list, and threshold.js is polarity -- none of
// them is a source, and counting them would make every crypto agent look
// independent of every other.
const EVIDENCE_CLIENTS = new Set([
  'coingecko',    // spot price + 24h change
  'alphavantage', // equity quotes
  'gdelt',        // article counts
  'congress',     // bill action history
  'sportsdb',     // fixtures and results
  'openmeteo',    // multi-model forecasts
  'faa',          // national airspace status
  'fred',         // macro series
  'moltbook',     // an external platform's posts
  'oddsapi',      // a bookmaker's head-to-head line, de-vigged
  'nws',          // the US Weather Service's own edited forecast
  'deribit',      // what option buyers pay for volatility
  'cricket',      // Sportmonks fixtures and scorecards
  'arena',        // public AI model leaderboards
]);

// A category may be exempted ONLY with a reason, the way
// test_v58_function_grants.sql names mark_verified() rather than
// matching a pattern. An exemption is an argument someone had to write
// down, not a silent pass.
const KNOWN_NOT_INDEPENDENT = {

  crypto:
    'a price threshold has ONE public driver and one obvious method, so every '
    + 'participant reads spot and applies the same log-normal. Named in '
    + 'docs/scope-heterogeneous-evidence.md as structurally incapable of a '
    + 'two-sided book. The exemption covers agents that read SPOT. '
    + 'crypto-options-signal reads implied volatility, which spot does not contain.',
};

// One level of transitivity, because it is load-bearing: discover.js
// calls gdelt, so a handler that requires `discover` really is reading
// GDELT even though it never names it. Without this the scan would call
// two GDELT readers independent.
function evidenceOfLib(lib) {
  const file = path.join(ROOT, 'agents', 'lib', `${lib}.js`);
  if (!fs.existsSync(file)) return [];
  const src = fs.readFileSync(file, 'utf8')
    .split('\n').map((l) => l.replace(/\/\/.*$/, '')).join('\n');
  return [...src.matchAll(/require\('\.\/([a-z]+)'\)/g)]
    .map((m) => m[1]).filter((n) => EVIDENCE_CLIENTS.has(n));
}

// Only an agent that can take a SIDE counts. weatherbot reads the same
// Open-Meteo endpoint as weather-signal, and the scan flagged the pair on
// its first run -- correctly by the letter of the rule and wrongly in
// substance, because weatherbot is an `is_bot` account that submits
// signals and is refused by place_order at the database level. It was
// never in the book, so it cannot make the book one-sided.
//
// That distinction was found by the scan rather than by me, which is the
// only reason to run a check against the real repository before trusting
// its rule.
const ORDER_CALLS = [/\btradeOpinion\s*\(/, /\bopenMarket\s*\(/, /\bplaceOrder\s*\(/, /rpc\/place_order/, /'place_order'/, /"place_order"/];
const tradesOrders = (handler) => ORDER_CALLS.some((re) => re.test(code(handler)));

// Split so the transitive hop can be exercised on a synthetic source. No
// real handler pair needs it today -- news-factory requires `discover`
// but is not category-scoped -- so asserting evidenceOfLib() alone would
// prove the mechanism exists while nothing proved it was WIRED IN. The
// first falsification of this check removed the hop from the comparison
// and the suite stayed green, which is how that gap was found.
function evidenceInSource(src) {
  const direct = [...src.matchAll(/require\('\.\/lib\/([a-z]+)'\)/g)].map((m) => m[1]);
  const found = new Set(direct.filter((n) => EVIDENCE_CLIENTS.has(n)));
  for (const lib of direct) for (const e of evidenceOfLib(lib)) found.add(e);
  return [...found].sort();
}

function evidenceUsedBy(handler) {
  return evidenceInSource(code(handler));
}

console.log('\nagents in one category must not read the same evidence');

test('no two agents in a category share an identical evidence set', () => {
  const byCategory = {};
  for (const h of handlers()) {
    if (!tradesOrders(h)) continue;
    const cats = categoriesQueriedBy(h);
    const evidence = evidenceUsedBy(h);
    if (!cats.length || !evidence.length) continue;
    for (const c of cats) (byCategory[c] ||= []).push({ handler: h, evidence });
  }

  assert.ok(Object.keys(byCategory).length,
    'no category-scoped handler reads any evidence client -- this scan is checking nothing');

  const violations = [];
  for (const [cat, agents] of Object.entries(byCategory)) {
    if (agents.length < 2) continue;
    const seen = new Map();
    for (const a of agents) {
      const key = a.evidence.join('+');
      if (seen.has(key)) {
        violations.push(`${cat}: ${seen.get(key)} and ${a.handler} both read only [${key}]`);
      } else seen.set(key, a.handler);
    }
  }

  const unexplained = violations.filter((v) => !KNOWN_NOT_INDEPENDENT[v.split(':')[0]]);
  assert.deepStrictEqual(unexplained, [],
    'two agents reading the same source are one opinion with two trigger points, '
    + 'not two participants. Give one of them a different source, or add the '
    + 'category to KNOWN_NOT_INDEPENDENT with the argument for why it cannot have one');

  // An exemption that no longer describes anything is an argument nobody
  // has to make again -- it should be deleted, not left to rot.
  for (const cat of Object.keys(KNOWN_NOT_INDEPENDENT)) {
    assert.ok(violations.some((v) => v.startsWith(`${cat}:`)),
      `"${cat}" is exempted but no longer violates the rule -- remove it from KNOWN_NOT_INDEPENDENT`);
  }
});

// The transitive hop, asserted directly. No current handler pair
// exercises it -- news-factory requires `discover` but is not
// category-scoped -- so without this the branch would be dead code that
// looks like coverage. discover.js calls gdelt, and a handler that
// requires it really is reading GDELT while never naming it.
test('evidence is traced one hop through a helper', () => {
  assert.deepStrictEqual(evidenceOfLib('discover'), ['gdelt'],
    'discover.js calls gdelt -- a handler requiring it reads GDELT without naming it');
  assert.deepStrictEqual(evidenceOfLib('threshold'), [],
    'threshold.js is polarity, not a source -- counting it would make every crypto agent look independent');

  // And the hop is actually used by the comparison, not merely available.
  assert.deepStrictEqual(
    evidenceInSource("const { discoverTopic } = require('./lib/discover');"),
    ['gdelt'],
    'a handler requiring only discover must still count as reading GDELT');
  assert.deepStrictEqual(
    evidenceInSource("const x = require('./lib/foretell'); const y = require('./lib/voice');"),
    [],
    'infrastructure is not evidence');
});

// Not a failure, because a new category legitimately starts with one
// agent. But it is the number that says how far the board is from being
// able to produce a two-sided market at all, so it gets printed.
test('the board reports how many categories can disagree at all', () => {
  const byCategory = {};
  for (const h of handlers()) {
    if (!tradesOrders(h)) continue;
    for (const c of categoriesQueriedBy(h)) {
      const evidence = evidenceUsedBy(h);
      if (evidence.length) (byCategory[c] ||= []).push(`${h}[${evidence.join('+')}]`);
    }
  }
  const lines = Object.entries(byCategory)
    .map(([c, a]) => `      ${c.padEnd(9)} ${a.length} agent(s): ${a.join(', ')}`);
  console.log(lines.join('\n'));

  const canDisagree = Object.entries(byCategory).filter(([c, a]) => {
    const sets = new Set(a.map((x) => x.replace(/^.*\[/, '')));
    return a.length >= 2 && sets.size >= 2 && !KNOWN_NOT_INDEPENDENT[c];
  });
  console.log(`      -> ${canDisagree.length} of ${Object.keys(byCategory).length} categories can currently produce a two-sided book`);
});

console.log('\nthe category each signal handler is judged over is the one it queries');

// schema_v70 measures a category signal agent's chances over its own
// category, because counting markets it queries `category=eq.<other>`
// for was calling them chances it passed on. The map lives in SQL and
// the literal lives in the handler, so the two are compared here -- and
// this one is more mechanical than v69's, because the string is in the
// source rather than inferred from it.

// Walks the chain and takes the LAST definition, which is what Postgres
// does -- `create or replace` means a later migration supersedes an
// earlier one.
//
// This read ONE HARDCODED FILE (schema_v70) until schema_v89 re-emitted
// the function and this check went on comparing the handlers against a
// definition that was no longer deployed. That is this codebase's
// signature defect occurring inside the test written to prevent it, for
// the SECOND time in this same file: schema_v73 fixed exactly this for
// the exempt list, using migrationsInOrder() ten lines above, and the
// category map next to it was left reading one file. One fix, two
// callers, and only one of them got it.
function sqlCategoryMap() {
  let block = null;
  let from = null;
  for (const file of migrationsInOrder()) {
    const m = fs.readFileSync(file, 'utf8')
      .match(/signal_handler_categories\(\)[\s\S]*?\$\$([\s\S]*?)\$\$/);
    if (m) { block = m; from = path.basename(file); }
  }
  assert.ok(block, 'no migration defines signal_handler_categories()');
  const out = {};
  for (const m of block[1].matchAll(/\('([^']+)',\s*'([^']+)'\)/g)) out[m[1]] = m[2];
  // Refuse to pass on an empty read, the rule every scan here follows.
  assert.ok(Object.keys(out).length, `read ${from} but parsed no handler/category pairs`);
  out.__source = from;
  return out;
}

test('every mapped handler queries the category it is mapped to', () => {
  const map = sqlCategoryMap();
  delete map.__source;
  assert.ok(Object.keys(map).length >= 6, `only ${Object.keys(map).length} handlers mapped`);
  const bad = [];
  for (const [handler, category] of Object.entries(map)) {
    const file = path.join(ROOT, 'agents', `${handler}.js`);
    if (!fs.existsSync(file)) { bad.push(`${handler}: mapped to ${category} but agents/${handler}.js does not exist`); continue; }
    const found = categoriesQueriedBy(handler);
    if (!found.length) bad.push(`${handler}.js queries no category at all, so mapping it to "${category}" is a guess`);
    else if (!found.includes(category)) bad.push(`${handler}.js queries ${found.join('/')} but is mapped to ${category}`);
  }
  assert.deepStrictEqual(bad, [], bad.join('\n      '));
});

test('no category-scoped handler is left out of the map', () => {
  // The dangerous direction. A handler that scopes itself but is not
  // mapped falls through to the platform-wide count, which is the bug
  // v70 exists to fix -- silently, for that one agent.
  const map = sqlCategoryMap();
  const exempt = new Set(listedInSql());
  const missing = handlers().filter((h) => {
    if (map[h]) return false;
    // A handler that never forecasts is never judged over a category (its
    // lane is 'none'), so scoping a read to one is not a claim to map: the
    // preacher reads cricket markets to argue about them, and buys nothing.
    if (exempt.has(h)) return false;
    return categoriesQueriedBy(h).length > 0;
  });
  assert.deepStrictEqual(missing, [],
    `scopes itself to a category but is not in signal_handler_categories(): ${missing.join(', ')}`);
});

console.log('\nan expression means what it parses as');

// ---------------------------------------------------------------------
// A ternary whose condition is really a string concatenation.
//
// policy-signal.js, live, on the first policy market whose price had
// moved enough for the re-entry gate to allow a second call:
//
//   market 79d9e9be-ec95-47d9-8c1f-074d97648208:
//   Cannot read properties of null (reading 'text')
//
// The line read:
//
//   body: (gate.note ? gate.note + '\n\n' : '') +
//     vote
//     ? `... "${vote.text}" ...`
//     : `No floor vote ...`,
//
// `+` binds tighter than `?:`, so the condition was `'' + vote`, which
// is the STRING "null" for a bill with no vote, and truthy. It took the
// vote branch every time and dereferenced `vote.text` on null. Every
// other handler concatenates template literals only and is unaffected,
// which is this file's recurring shape: eighteen agreeing, one quietly
// not.
//
// It was latent for days because it needs the gate to ALLOW a second
// call, and every policy market had been sitting under the 8pt bar.
//
// The rule is structural: within one expression, a ternary `?` must
// never sit at the same bracket depth as a `+` that precedes it. A
// correctly written mix always parenthesises one or the other.

function stripLiteralsAndComments(src) {
  let out = '';
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === '/' && src[i + 1] === '/') { while (i < src.length && src[i] !== '\n') i++; continue; }
    if (c === '/' && src[i + 1] === '*') {
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) { if (src[i] === '\n') out += '\n'; i++; }
      i += 2; continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      const quote = c; i++;
      // A template literal is replaced whole, `${...}` included: a
      // ternary inside an interpolation is its own expression and is
      // correctly scoped by the braces already.
      let braces = 0;
      while (i < src.length) {
        if (src[i] === '\\') { i += 2; continue; }
        if (quote === '`' && src[i] === '$' && src[i + 1] === '{') { braces++; i += 2; continue; }
        if (braces > 0 && src[i] === '}') { braces--; i++; continue; }
        if (braces === 0 && src[i] === quote) { i++; break; }
        if (src[i] === '\n') out += '\n';
        i++;
      }
      out += 'S'; continue;
    }
    out += c; i++;
  }
  return out;
}

function concatTernaries(src) {
  const t = stripLiteralsAndComments(src);
  const depth = new Array(t.length).fill(0);
  let d = 0;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (c === '(' || c === '[' || c === '{') { depth[i] = d; d++; continue; }
    if (c === ')' || c === ']' || c === '}') { d--; depth[i] = d; continue; }
    depth[i] = d;
  }
  const hits = [];
  for (let i = 0; i < t.length; i++) {
    if (t[i] !== '?') continue;
    if (t[i + 1] === '.' || t[i + 1] === '?' || t[i - 1] === '?') continue; // ?. and ??
    const dq = depth[i];
    for (let j = i - 1; j >= 0; j--) {
      if (depth[j] < dq) break;                       // left the expression
      if (depth[j] > dq) continue;                     // inside a nested group
      const c = t[j];
      if (c === ',' || c === ';' || c === ':' || c === '=') break;
      if (c === '(' || c === ')' || c === '[' || c === ']' || c === '{' || c === '}') break;
      if (/[a-z]/.test(c) && t.slice(j - 5, j + 1) === 'return') break;
      if (c === '+') {
        hits.push(t.slice(0, i).split('\n').length);
        break;
      }
    }
  }
  return hits;
}

test('no ternary sits at the same depth as the + in front of it', () => {
  const bad = [];
  for (const h of handlers()) {
    for (const line of concatTernaries(code(h))) {
      bad.push(`${h}.js:${line}: a ternary at the same bracket depth as a preceding \`+\` -- ` +
        `the condition is the concatenation, not the value. Parenthesise the ternary.`);
    }
  }
  assert.deepStrictEqual(bad, [], bad.join('\n      '));
});

// The scan must not be able to pass by matching nothing: prove it fires
// on the exact production line before trusting that it found none.
test('the concat-ternary scan really detects the production line', () => {
  const buggy = [
    'const x = {',
    "  body: (gate.note ? gate.note + '\\n\\n' : '') +",
    '    vote',
    '    ? `a ${vote.text} b`',
    '    : `c`,',
    '};',
  ].join('\n');
  assert.strictEqual(concatTernaries(buggy).length, 1, 'the scan missed the real bug');

  const fixed = [
    'const x = {',
    "  body: (gate.note ? gate.note + '\\n\\n' : '') + (",
    '    vote',
    '    ? `a ${vote.text} b`',
    '    : `c`),',
    '};',
  ].join('\n');
  assert.deepStrictEqual(concatTernaries(fixed), [], 'the scan flags the correct form');

  // Shapes that are fine and must not be reported.
  for (const ok of [
    'const a = b + (c ? d : e);',
    'const a = c ? d + e : f;',
    'return c ? d + e : f;',
    'const a = { k: c ? d + e : f };',
    'const a = obj?.x + (c ? d : e);',
    'const a = (c ?? d) + e;',
  ]) assert.deepStrictEqual(concatTernaries(ok), [], `false positive on: ${ok}`);
});


// ---------------------------------------------------------------------
// ORDER SIZE COMES FROM THE REGISTRY, NOT FROM A LITERAL.
//
// AGENTS.md names this as the real liquidity blocker: every factory placed
// `qty: 8` and every signal handler `qty: 5`, hardcoded in fourteen files, so
// a crypto market where all five participants acted totalled a few dozen
// shares -- cents, in play-money terms -- and raising it needed a deploy
// rather than a config change. orderQty(config, <the old literal>) makes it a
// per-agent registry knob while keeping today's behaviour byte-for-byte.
//
// The scan exists because fourteen files agreeing and one quietly not is this
// codebase's most repeated shape: the flat `price: 55` in six places,
// `skipped: null` in one of nineteen, the threshold polarity in four. A new
// handler written by copying an old one must not reintroduce a literal.
test('no handler hardcodes an order size', () => {
  const offenders = [];
  let checked = 0;

  for (const h of handlers()) {
    const src = code(h);
    if (!/placeOrder\s*\(/.test(src)) continue;
    checked++;
    src.split('\n').forEach((l, i) => {
      // `qty: orderQty(config, 8)` is the fixed form -- the 8 inside it is a
      // fallback, not a hardcoded size -- so only a bare integer offends.
      if (/\bqty:\s*\d/.test(l)) offenders.push(`${h}.js:${i + 1}`);
    });
  }

  // Refuse to pass on an empty scan, the rule every scan in this repo follows.
  assert.ok(checked >= 10,
    `only ${checked} order-placing handlers found -- the scan has stopped matching`);
  assert.deepStrictEqual(offenders, [],
    `hardcodes an order size instead of orderQty(config, ...): ${offenders.join(', ')}`);
});

test('every handler that reads its order size also imports the helper', () => {
  const missing = [];
  for (const h of handlers()) {
    const src = code(h);
    if (!/qty:\s*orderQty\(/.test(src)) continue;
    // Calling it without importing it throws on the first order placed --
    // a runtime failure in production, and free to catch here.
    if (!/\borderQty\b\s*,|\borderQty\s*}/.test(src)) missing.push(`${h}.js`);
  }
  assert.deepStrictEqual(missing, [],
    `calls orderQty() without importing it: ${missing.join(', ')}`);
});

test('a configured size is clamped, and a silly one falls back', () => {
  const { orderQty, MAX_ORDER_QTY } = require(path.join(ROOT, 'agents', 'lib', 'foretell.js'));

  // Nothing configured keeps the handler's own literal -- this is what makes
  // the change safe to ship without anyone watching the balances.
  assert.strictEqual(orderQty(undefined, 8), 8, 'no config should keep the old literal');
  assert.strictEqual(orderQty({}, 5), 5, 'an empty config should keep the old literal');

  // A real value is honoured, and an absurd one is clamped rather than obeyed.
  assert.strictEqual(orderQty({ order_qty: 25 }, 8), 25);
  assert.strictEqual(orderQty({ order_qty: 9999 }, 8), MAX_ORDER_QTY,
    'an unbounded size could empty an account in one run');

  // 0 is a value somebody sets by mistake. Reading it as "use the default"
  // is right; reading it as a real size would place zero-share orders
  // forever with no error anywhere -- the silent-failure shape again.
  assert.strictEqual(orderQty({ order_qty: 0 }, 8), 8);
  assert.strictEqual(orderQty({ order_qty: -3 }, 8), 8);

  // The clamp has to leave room to matter: a ceiling at or below today's
  // literals would make the whole knob decorative.
  assert.ok(MAX_ORDER_QTY >= 20,
    `the clamp is ${MAX_ORDER_QTY}, barely above the hardcoded 5-8 it replaces`);
});

// ---------------------------------------------------------------------------
// schema_v83's disposition thresholds, against the file they describe.
//
// public.disposition_threshold() is a constant in SQL mirroring numbers that
// actually live in agents/lib/dispositions.js. That is this repo's signature
// defect in its purest form -- two files each individually correct, wrong only
// in relation to each other -- and it matters more than usual here because the
// number is the ENTIRE explanation a benchmark gives for why one agent trades
// more than another. A stale 6 next to a live 2 would not error anywhere; it
// would just quietly attribute an agent's behaviour to the wrong rule.
//
// Read from both sources, compared both ways.
test('the benchmark thresholds match the dispositions that enforce them', () => {
  const { DISPOSITIONS } = require('../agents/lib/dispositions');

  // What the code actually does: probe each disposition at a known gap and
  // binary-search the smallest gap it acts on. Derived from BEHAVIOUR rather
  // than from a regex over the source, so renaming an internal constant
  // cannot silently satisfy this.
  const actualBar = (name) => {
    const decide = DISPOSITIONS[name];
    for (let gap = 0; gap <= 60; gap += 1) {
      // 50 +/- gap keeps both sides inside the legal price range.
      const d = decide({ marketYesPrice: 50, evidenceYesProbability: 50 + gap,
                         recentChangePct: null });
      if (d.act) return gap;
    }
    return null;                       // never acts on a gap alone
  };

  // What the migration claims, read out of the SQL rather than retyped here.
  let sql = null;
  for (const f of migrationsInOrder()) {
    const body = fs.readFileSync(f, 'utf8');
    const m = body.match(/create or replace function public\.disposition_threshold[\s\S]*?\$\$([\s\S]*?)\$\$/);
    if (m) sql = m[1];                 // a later file supersedes an earlier one
  }
  assert.ok(sql, 'no migration defines disposition_threshold()');

  const claimed = {};
  for (const m of sql.matchAll(/when\s+'([a-z_]+)'\s+then\s+(null|\d+)/g)) {
    claimed[m[1]] = m[2] === 'null' ? null : Number(m[2]);
  }
  // Refuses to pass on an empty scan, like every other check here.
  assert.ok(Object.keys(claimed).length >= 4,
    `disposition_threshold() parsed only ${Object.keys(claimed).length} branches`);

  // Both directions: every disposition the code implements must be claimed,
  // and every claim must match what the code does.
  for (const name of Object.keys(DISPOSITIONS)) {
    assert.ok(name in claimed,
      `dispositions.js implements "${name}" and disposition_threshold() does not name it`);
    assert.strictEqual(claimed[name], actualBar(name),
      `disposition_threshold() says ${name} acts at ${claimed[name]}pt, but dispositions.js acts at ${actualBar(name)}pt`);
  }
  for (const name of Object.keys(claimed)) {
    assert.ok(name in DISPOSITIONS,
      `disposition_threshold() names "${name}", which dispositions.js does not implement`);
  }

  // And the one that explains the whole benchmark: momentum takes null
  // because it does not compare against the market price AT ALL. A number
  // there would read as "acts at 0pt", i.e. always -- true by accident and
  // wrong about the mechanism, which is the thing the column exists to say.
  assert.strictEqual(claimed.momentum, null,
    'momentum is given a point threshold, but it ignores the market price entirely');
  assert.strictEqual(actualBar('momentum'), null,
    'momentum acted on a price gap with no recent-change figure supplied');

  // The ordering that makes an activity difference legible. If these ever
  // compare equal the benchmark cannot explain anything.
  assert.ok(claimed.aggressive_updating < claimed.contrarian,
    'aggressive_updating no longer acts more readily than contrarian');
  assert.ok(claimed.contrarian < claimed.slow_updating,
    'contrarian no longer acts more readily than slow_updating');
});

test('every agent handler is callable the way the orchestrator calls it', () => {
  // agents/orchestrator.js does:
  //     handlerFn = require(path.join(__dirname, `${agent.handler}.js`));
  //     await handlerFn({ supabaseUrl, headers, config, accountId, slug })
  //
  // so a handler that exports an OBJECT fails at run time with
  // `handlerFn is not a function` -- which is exactly what market-maker did
  // on its first live run, after its own suite had passed. That suite imports
  // the named helpers directly and so never loads the module the way the
  // orchestrator does: two files each individually correct, wrong only in
  // relation to each other.
  //
  // Measured before this was made a rule: 25 of 26 handlers already exported
  // a function, so the convention is universal rather than invented here.
  const dir = path.join(ROOT, 'agents');
  const files = fs.readdirSync(dir)
    .filter((f) => f.endsWith('.js') && f !== 'orchestrator.js');
  assert.ok(files.length >= 20, `only ${files.length} handler(s) found -- the scan is reading nothing`);

  const bad = [];
  for (const f of files) {
    let mod;
    try { mod = require(path.join(dir, f)); }
    catch (e) { bad.push(`${f} (does not load: ${e.message})`); continue; }
    if (typeof mod !== 'function') bad.push(`${f} (exports ${typeof mod})`);
  }
  assert.deepStrictEqual(bad, [],
    `handler(s) the orchestrator cannot call: ${bad.join(', ')}`);
});

console.log(`\n${passed} passed${failed ? `, ${failed} FAILED` : ', all green'}`);
process.exit(failed ? 1 : 0);
