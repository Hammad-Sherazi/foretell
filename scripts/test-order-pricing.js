// scripts/test-order-pricing.js
//
//   node scripts/test-order-pricing.js
//
// How an order price is formed, across every handler that places one.
//
// THE PRODUCTION CASE THIS OPENS ON.
//
// A mint needs yes_bid + no_bid >= 100 in the same market
// (match_mint, schema.sql). Expand it:
//
//   sum = (eYES - edgeYES) + (100 - eNO - edgeNO)
//       = 100 + (eYES - eNO) - (edgeYES + edgeNO)
//
// Two agents reading the same evidence have eYES == eNO, so they clear
// only when the COMBINED edge is zero. `edge_cents: 0` was set on
// crypto-factory-agent's registry row for exactly that reason -- and
// agents/crypto-factory.js had `const EDGE_CENTS = 5` hardcoded, so the
// board stayed permanently 5 points short while the knob looked applied.
//
// AND THE KNOB DOES NOT APPLY EVERYWHERE, which is its own trap. Only
// the four factories and strengthToOrder discount by edge_cents. The
// seven *-signal.js handlers bid leanFromMarket() -- market price PLUS
// 4 -- and never read it, so setting edge_cents on one of their rows is
// a silent no-op that looks exactly like the fix being applied.
// setup-momentum-agent.js printed precisely that instruction, naming
// crypto-signal-agent, and the last scan below is why it cannot again.
//
// Four factories were wrong the same way, because the constant was
// copied. That is the flat `price: 55` story a second time: a pricing
// fix reported as done after covering strengthToOrder alone, when it was
// one of several paths. So the reader is shared and this scan forbids a
// handler from owning an edge of its own.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { edgeCentsFor, strengthToOrder, EDGE_CENTS } = require('../agents/lib/dispositions');

const AGENTS = path.join(__dirname, '..', 'agents');

let passed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`  ok  ${name}`); }
  catch (e) { console.error(`FAIL  ${name}`); console.error(`      ${e.message}`); process.exitCode = 1; }
}

const strip = (src) => src.replace(/^\s*\/\/.*$/gm, '');

console.log('\nthe mint arithmetic, which is why any of this matters');

// Both sides read the same evidence and agree exactly -- the ordinary
// case on a board where every crypto agent calls one CoinGecko price.
const fairYes = 40;
const bidSum = (edgeA, edgeB) =>
  (fairYes - edgeA) + ((100 - fairYes) - edgeB);

test('two agents on identical evidence, zero edge both sides, mint', () => {
  assert.strictEqual(bidSum(0, 0), 100, 'must reach exactly match_mint\'s bar');
});

test('the production state -- one side at 0, the other hardcoded at 5 -- cannot mint', () => {
  assert.strictEqual(bidSum(0, 5), 95,
    'this is the board that measured 15 of 17 markets one-sided');
  assert.ok(bidSum(0, 5) < 100, 'five points short, permanently, whatever anyone believes');
});

test('the default on both sides is ten points short', () => {
  assert.strictEqual(bidSum(EDGE_CENTS, EDGE_CENTS), 90);
});

console.log('\nedgeCentsFor: one reader, and the empty cases it has to refuse');

test('a registry row asking for zero gets zero', () => {
  assert.strictEqual(edgeCentsFor({ edge_cents: 0 }), 0);
});

test('an unset edge gets the default, NOT zero', () => {
  // Number(null) is 0 and 0 is finite. Converting first would hand every
  // agent that never set one a zero edge -- the trap persona.js and
  // reentry.js each hit.
  assert.strictEqual(edgeCentsFor({}), EDGE_CENTS);
  assert.strictEqual(edgeCentsFor({ edge_cents: null }), EDGE_CENTS);
  assert.strictEqual(edgeCentsFor({ edge_cents: '' }), EDGE_CENTS);
  assert.strictEqual(edgeCentsFor(null), EDGE_CENTS);
  assert.strictEqual(edgeCentsFor(undefined), EDGE_CENTS);
});

test('a negative edge is clamped, never obeyed', () => {
  // Bidding ABOVE your own stated belief writes the overpayment into
  // forecast_scores as the forecast.
  assert.strictEqual(edgeCentsFor({ edge_cents: -20 }), 0);
});

test('strengthToOrder goes through the same reader', () => {
  const a = strengthToOrder(50, 'YES', 40, { edgeCents: 0 });
  const b = strengthToOrder(50, 'YES', 40, {});
  assert.strictEqual(a.price, 40, 'zero edge bids its own fair value');
  assert.strictEqual(b.price, 40 - EDGE_CENTS, 'unset falls back to the default');
});

console.log('\nthe scan: no handler may own an edge of its own');

const handlers = fs.readdirSync(AGENTS)
  .filter((f) => f.endsWith('.js'))
  .map((f) => ({ rel: `agents/${f}`, src: strip(fs.readFileSync(path.join(AGENTS, f), 'utf8')) }));

test('the scan sees handlers at all', () => {
  assert.ok(handlers.length >= 15, `only found ${handlers.length} handlers -- this scan would pass vacuously`);
});

test('no handler declares its own edge constant', () => {
  const guilty = handlers
    .filter((h) => /\bEDGE_CENTS\s*=/.test(h.src))
    .map((h) => h.rel);
  assert.deepStrictEqual(guilty, [],
    `${guilty.join(', ')} declares its own edge -- one definition lives in agents/lib/dispositions.js, `
    + 'and five copies is how `edge_cents: 0` changed the signal side and not the factory');
});

// The shape of the bug: take your own fair value in cents and subtract
// something from it. Legitimate only if the something is the shared
// reader.
const SUBTRACTS_FROM_FAIR = /probabilityToCents\([^)]*\)\s*-\s*([A-Za-z_$][\w$.]*|\d+)/g;

test('every handler that discounts its own fair value reads the edge from config', () => {
  const bad = [];
  for (const h of handlers) {
    if (!/placeOrder\(/.test(h.src)) continue;
    for (const m of h.src.matchAll(SUBTRACTS_FROM_FAIR)) {
      if (!/edgeCentsFor/.test(m[1])) bad.push(`${h.rel}: ${m[0].trim()}`);
    }
  }
  assert.deepStrictEqual(bad, [],
    `a hardcoded edge is back:\n      ${bad.join('\n      ')}\n`
    + '      Use edgeCentsFor(config) so agent_registry.config.edge_cents actually reaches the order.');
});

test('the four probability-pricing factories really do call it', () => {
  // Named rather than inferred: these are the four that discount a
  // modelled probability. The others (news/policy/sports/moltbook) bid
  // AT their own fair value already, which is the honest shape and needs
  // no knob.
  for (const rel of ['agents/crypto-factory.js', 'agents/finance-factory.js',
                     'agents/weather-factory.js', 'agents/meter-factory.js']) {
    const src = strip(fs.readFileSync(path.join(__dirname, '..', rel), 'utf8'));
    assert.ok(/edgeCentsFor\(config\)/.test(src),
      `${rel} prices an order but never reads config.edge_cents, so its registry row is decoration`);
  }
});

test('the signal handlers anchored to the market price cross by construction', () => {
  // leanFromMarket ADDS toward the evidence side rather than discounting,
  // so two of these on opposite sides sum to 108. Pinned so a later
  // "consistency" pass cannot quietly turn the lean into a discount.
  const { leanFromMarket } = require('../agents/lib/foretell');
  const yes = leanFromMarket(45, 'YES');
  const no = leanFromMarket(45, 'NO');
  assert.ok(yes + no >= 100, `lean bids sum to ${yes + no} -- they must still be able to mint`);
});

// An operator follows what a script PRINTS, not what the library does. So
// an instruction telling someone to set edge_cents on a named agent has to
// name one whose handler actually reads it -- otherwise they run it, see no
// change, and conclude the pricing work failed rather than that the advice
// was wrong. That is this codebase's signature defect in its cheapest form:
// two files each individually correct, wrong only in relation to each other.
test('no script tells anyone to set edge_cents on an agent that cannot read it', () => {
  const offenders = [];
  const dir = __dirname;
  for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.js'))) {
    const src = fs.readFileSync(path.join(dir, f), 'utf8');
    // Every slug named within 400 characters after an edge_cents mention.
    for (const m of src.matchAll(/edge_cents[\s\S]{0,400}?slug\s*=\s*'([a-z0-9-]+)'/g)) {
      const slug = m[1];
      // Registry slugs are the username; the handler is the slug without a
      // trailing -agent, which is how setup-*.js writes every row.
      const handler = slug.replace(/-agent$/, '');
      const rel = path.join(AGENTS, `${handler}.js`);
      if (!fs.existsSync(rel)) continue;        // not a handler slug at all
      if (!/edgeCentsFor/.test(strip(fs.readFileSync(rel, 'utf8')))) {
        offenders.push(`${f}: tells the reader to set edge_cents on '${slug}', `
          + `but agents/${handler}.js prices with leanFromMarket and never reads it`);
      }
    }
  }
  assert.deepStrictEqual(offenders, [],
    `a printed instruction names an agent with no edge to set:\n      `
    + `${offenders.join('\n      ')}\n`
    + '      Such an UPDATE is a silent no-op and reads as the fix having been applied.');
});

console.log(`\n${passed} passed${process.exitCode ? ', SOME FAILED' : ', all green'}\n`);
