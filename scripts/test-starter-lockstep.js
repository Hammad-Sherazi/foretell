// scripts/test-starter-lockstep.js
//
//   node scripts/test-starter-lockstep.js
//
// templates/starter-agent/agent.js inlines its own copy of the
// disposition logic on purpose -- a third party's fork is not expected to
// track this repo's lib (AGENTS.md, Standing Phase 2). The cost of that
// decision is the bug class this codebase keeps returning to: two files
// each individually correct, wrong only in relation to each other.
//
// It already happened once. Phase 7 removed the flat `price: 55` from the
// factories and left it in strengthToOrder, on BOTH sides -- so every
// self-serve agent and every forked starter agent bid a constant instead
// of its own belief, long after the platform had stopped opening markets
// at 50c.
//
// So the duplication stays and this test holds it honest: the two
// implementations must produce identical orders across a real grid of
// inputs. Behavioural, not a text diff -- the template is allowed to be
// written differently, it is not allowed to decide differently.
//
// The template self-executes on import (it is a runnable agent, not a
// module), so its source is parsed rather than required.

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const lib = require('../agents/lib/dispositions');

let passed = 0;
function test(name, fn) {
  try { fn(); console.log(`  ok  ${name}`); passed++; }
  catch (e) { console.error(`  FAIL  ${name}\n        ${e.message}`); process.exitCode = 1; }
}

// Slice a declaration from `from` to the close of its body.
//
// It skips the parameter list before looking for the opening brace,
// because `opts = {}` in a signature is otherwise read as the body -- and
// the extractor then silently returns a two-character function. That is
// what happened the moment the template's strengthToOrder was aligned to
// the library's opts shape.
function sliceBody(src, from) {
  const firstBrace = src.indexOf('{', from);
  let k = src.indexOf('(', from);
  // Only skip a parameter list if there IS one before the body -- for
  // `const DISPOSITIONS = {` the first paren belongs to a method inside
  // the object, and walking from it runs straight past the end.
  if (k !== -1 && k < firstBrace) {
    let d = 0;
    for (; k < src.length; k++) {
      if (src[k] === '(') d++;
      else if (src[k] === ')' && --d === 0) { k++; break; }
    }
  } else {
    k = firstBrace;
  }
  let depth = 0, j = src.indexOf('{', k);
  for (; j < src.length; j++) {
    if (src[j] === '{') depth++;
    else if (src[j] === '}' && --depth === 0) break;
  }
  return src.slice(from, j + 1);
}

function extractFromTemplate() {
  const src = fs.readFileSync(
    path.join(__dirname, '..', 'templates', 'starter-agent', 'agent.js'), 'utf8');
  const grab = (name) => {
    const i = src.indexOf(`function ${name}(`);
    if (i === -1) throw new Error(`template has no ${name}()`);
    return sliceBody(src, i);
  };
  const consts = (src.match(/^const (?:EDGE_CENTS|FULL_CONVICTION_PTS) = \d+;$/gm) || []).join('\n');
  // eslint-disable-next-line no-new-func
  return new Function(
    `${consts}\n${grab('clampPct')}\n${grab('strengthToOrder')}\nreturn strengthToOrder;`)();
}

const templateFn = extractFromTemplate();

// The dispositions themselves are object-literal methods, not function
// declarations, so they need their own slice. Same brace walk.
function extractTemplateParts() {
  const src = fs.readFileSync(
    path.join(__dirname, '..', 'templates', 'starter-agent', 'agent.js'), 'utf8');
  const slice = (marker, from) => {
    const i = src.indexOf(marker, from || 0);
    if (i === -1) throw new Error(`template has no ${marker}`);
    return sliceBody(src, i);
  };
  const fn = (name) => slice(`function ${name}(`);
  // eslint-disable-next-line no-new-func
  return new Function(
    `${fn('clampPct')}
     ${slice('const DISPOSITIONS = {')};
     ${fn('thresholdDirection')}
     ${fn('evidenceYesProbabilityFor')}
     ${fn('directionalChangePct')}
     return { DISPOSITIONS, thresholdDirection, evidenceYesProbabilityFor, directionalChangePct };`)();
}

const tpl = extractTemplateParts();
const thr = require('../agents/lib/threshold');

console.log('\nthe fork had never had the polarity fix at all');

// This is not hypothetical drift. The template shipped with
// `50 + pctFromThreshold * 5` and no direction anywhere in the file --
// the exact pre-fix arithmetic agents/lib/threshold.js was written to
// replace -- so every third-party fork argued the wrong side of every
// "will X be below $T" market it touched, while the platform's own
// agents had been correct for weeks.
test('the fork reads a below-market the same way the library does', () => {
  let compared = 0;
  for (const [price, threshold] of [[110, 100], [90, 100], [76741, 76000], [2300, 2373]]) {
    for (const direction of ['above', 'below']) {
      assert.strictEqual(
        Math.round(tpl.evidenceYesProbabilityFor(price, threshold, direction) * 1e9),
        Math.round(thr.evidenceYesProbability(price, threshold, direction) * 1e9),
        `${direction} ${price}/${threshold}: fork and library disagree on the evidence`);
      compared++;
    }
  }
  assert.ok(compared === 8, `compared ${compared}, expected 8`);
  // And the un-fixed formula must actually differ, or the assertion above
  // is satisfied by code that never had the bug to begin with.
  const naive = (p, t) => Math.max(1, Math.min(99, 50 + (p - t) / t * 100 * 5));
  assert.notStrictEqual(
    tpl.evidenceYesProbabilityFor(110, 100, 'below'), naive(110, 100),
    'the fork still computes the direction-blind formula');
});

test('the fork picks the same direction off the same market', () => {
  for (const [params, question] of [
    [{ direction: 'below' }, 'Will BTC be above $1?'],
    [{ is_above: false }, null],
    [{}, 'Will BTC be below $76,741 in 24 hours?'],
    [{}, 'Will BTC be above $76,741 in 24 hours?'],
    [{}, null],
  ]) {
    assert.strictEqual(
      tpl.thresholdDirection(params, question),
      thr.thresholdDirection(params, question),
      `fork and library disagree on ${JSON.stringify(params)} / ${question}`);
  }
});

test('the fork and the library agree on momentum, side and prose', () => {
  let compared = 0;
  for (const change of [3.2, -3.2, 0.4, -0.9, null]) {
    for (const direction of ['above', 'below']) {
      const inputs = {
        evidenceYesProbability: 40,
        recentChangePct: thr.directionalChangePct(change, direction),
        underlyingChangePct: change,
      };
      const a = lib.DISPOSITIONS.momentum(inputs);
      const b = tpl.DISPOSITIONS.momentum(inputs);
      assert.strictEqual(b.act, a.act, `act differs for ${change} on a ${direction}-market`);
      assert.strictEqual(b.outcome, a.outcome, `side differs for ${change} on a ${direction}-market`);
      assert.strictEqual(b.strength, a.strength, `strength differs for ${change} on a ${direction}-market`);
      compared++;
    }
  }
  assert.ok(compared === 10, `compared ${compared}, expected 10`);
  // The one that matters, pinned on its own: a rally on a below-market.
  assert.strictEqual(
    tpl.DISPOSITIONS.momentum({
      evidenceYesProbability: 40,
      recentChangePct: tpl.directionalChangePct(3.2, 'below'),
      underlyingChangePct: 3.2,
    }).outcome, 'NO', 'the fork still buys YES on a rally in a below-market');
});

console.log('\nthe fork and the library must decide identically');

test('both price at belief minus the edge, across a real grid', () => {
  let compared = 0;
  for (const strength of [0, 1, 3, 7, 12, 25, 40, 100]) {
    for (const outcome of ['YES', 'NO']) {
      for (const evidence of [2, 18, 35, 50, 64, 88, 99]) {
        const a = lib.strengthToOrder(strength, outcome, evidence);
        const b = templateFn(strength, outcome, evidence);
        assert.deepStrictEqual(b, a,
          `strength=${strength} ${outcome} evidence=${evidence}: lib ${JSON.stringify(a)} vs template ${JSON.stringify(b)}`);
        compared++;
      }
    }
  }
  assert.ok(compared >= 100, `only compared ${compared} cases`);
});

test('both fall back to the midpoint when no belief is supplied', () => {
  for (const outcome of ['YES', 'NO']) {
    assert.deepStrictEqual(templateFn(10, outcome, undefined), lib.strengthToOrder(10, outcome, undefined));
    assert.deepStrictEqual(templateFn(10, outcome, null), lib.strengthToOrder(10, outcome, null));
  }
});

console.log('\nthe bug this replaced cannot come back');

test('a real edge is no longer a one-share order', () => {
  // The old formula was round(strength / 100 * 10). A 10-point
  // disagreement -- large, in a prediction market -- produced 1 share, so
  // every honest trade on the platform was minimum size.
  const { qty } = lib.strengthToOrder(10, 'YES', 60);
  assert.ok(qty >= 5, `a 10pt edge still only buys ${qty} shares`);
  assert.strictEqual(Math.max(1, Math.round(10 / 100 * 10)), 1,
    'the old formula did not produce 1 share -- this regression test is checking the wrong thing');
});

test('an agent never bids above what it says the outcome is worth', () => {
  for (const evidence of [5, 20, 35, 50, 70, 95]) {
    const yes = lib.strengthToOrder(50, 'YES', evidence);
    assert.ok(yes.price < evidence || evidence <= lib.EDGE_CENTS,
      `bid ${yes.price} for YES it values at ${evidence}`);
    const no = lib.strengthToOrder(50, 'NO', evidence);
    const noWorth = 100 - evidence;
    assert.ok(no.price < noWorth || noWorth <= lib.EDGE_CENTS,
      `bid ${no.price} for NO it values at ${noWorth}`);
  }
});

test('the price stays inside the legal 1-99 range at both extremes', () => {
  for (const evidence of [0, 1, 2, 98, 99, 100]) {
    for (const outcome of ['YES', 'NO']) {
      const { price } = lib.strengthToOrder(50, outcome, evidence);
      assert.ok(price >= 1 && price <= 99, `price ${price} out of range`);
    }
  }
});

test('quantity is bounded by the cap the caller asks for', () => {
  assert.strictEqual(lib.strengthToOrder(100, 'YES', 60, { maxQty: 6 }).qty, 6);
  assert.strictEqual(lib.strengthToOrder(0, 'YES', 60, { maxQty: 6 }).qty, 1);
});

test('the fork honours the same opts, not a fourth positional argument', () => {
  // The template used to take `maxQty = 20` positionally while the library
  // took `{ maxQty }`. The grid above only ever passed three arguments, so
  // the two could have diverged here with nothing failing -- which is the
  // exact shape of drift this file exists to catch.
  for (const maxQty of [1, 6, 20]) {
    assert.deepStrictEqual(
      templateFn(100, 'YES', 60, { maxQty }),
      lib.strengthToOrder(100, 'YES', 60, { maxQty }),
      `maxQty ${maxQty}: fork and library disagree on size`);
  }
});

console.log('\nthe edge is why a disagreeing book still never crosses');

test('two opposite-side agents on the same evidence are short by the combined edge', () => {
  // match_mint needs yes_bid + no_bid >= 100. This is the measured cause
  // of a board that read 15 of 17 one-sided with its single near miss one
  // point away -- not a tuning preference.
  for (const evidence of [30, 42, 50, 61, 75]) {
    const yes = lib.strengthToOrder(50, 'YES', evidence).price;
    const no = lib.strengthToOrder(50, 'NO', evidence).price;
    assert.strictEqual(yes + no, 100 - 2 * lib.EDGE_CENTS,
      `evidence ${evidence}: bids summed to ${yes + no}`);
    assert.ok(yes + no < 100, 'the default edge must not already cross, or this test proves nothing');
  }
});

test('at zero edge the same two agents clear exactly', () => {
  for (const evidence of [30, 42, 50, 61, 75]) {
    const yes = lib.strengthToOrder(50, 'YES', evidence, { edgeCents: 0 }).price;
    const no = lib.strengthToOrder(50, 'NO', evidence, { edgeCents: 0 }).price;
    assert.ok(yes + no >= 100, `evidence ${evidence}: ${yes} + ${no} = ${yes + no}, still short`);
  }
});

test('a negative edge is refused rather than obeyed, in both implementations', () => {
  // Bidding above your own stated belief is what this function's own
  // history warns about, and the price paid is what gets recorded as the
  // forecast. So it clamps rather than trusting the caller.
  for (const bad of [-1, -20, '-5']) {
    const a = lib.strengthToOrder(50, 'YES', 60, { edgeCents: bad });
    const b = templateFn(50, 'YES', 60, { edgeCents: bad });
    assert.strictEqual(a.price, 60, `library bid ${a.price} for something it values at 60`);
    assert.strictEqual(b.price, 60, `fork bid ${b.price} for something it values at 60`);
  }
});

test('an unset or unusable edge falls back to the default, not to zero', () => {
  for (const missing of [undefined, null, 'abc', NaN]) {
    assert.strictEqual(
      lib.strengthToOrder(50, 'YES', 60, { edgeCents: missing }).price,
      lib.strengthToOrder(50, 'YES', 60).price,
      `${JSON.stringify(missing)} silently changed the edge`);
  }
});

console.log(`\n${passed} passed${process.exitCode ? ', SOME FAILED' : ', all green'}\n`);
