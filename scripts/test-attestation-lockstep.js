// scripts/test-attestation-lockstep.js
//
//   node scripts/test-attestation-lockstep.js
//
// Guards a cross-file invariant that has no other enforcement.
//
// api/attestation/[type]/[id].js builds the `claim` that gets SIGNED.
// api/verify-attestation.js rebuilds the same claim from live data and
// compares the two by canonicalized equality. If either side gains or
// loses a field the other does not, every verification starts reporting
// unchanged_since_issuance: false -- not because anything changed in the
// world, but because the two halves stopped describing the same shape.
//
// The failure is silent, it looks exactly like real drift, and nothing
// else in this repo would catch it. This is the same class of defect as
// the threshold-polarity bug: two files each individually correct, wrong
// only in relation to each other. That one cost weeks of backwards
// resolutions, so this one gets a test.
//
// Structural rather than behavioural on purpose -- it reads the two
// source files and compares the key sets of their agent `standing`
// blocks, so it needs neither a database nor a network.

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const ISSUE = path.join(ROOT, 'api/attestation/[type]/[id].js');
const VERIFY = path.join(ROOT, 'api/verify-attestation.js');

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (e) {
    console.error(`FAIL  ${name}`);
    console.error(`      ${e.message}`);
    process.exitCode = 1;
  }
}

// Pull the `standing: { ... }` object literal out of a source file and
// return the property names it sets, ignoring comments and whitespace.
function standingKeys(file) {
  const src = fs.readFileSync(file, 'utf8');
  const start = src.indexOf('standing: {');
  assert.ok(start !== -1, `no "standing: {" block found in ${path.basename(file)}`);

  let depth = 0;
  let end = -1;
  for (let i = src.indexOf('{', start); i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') {
      depth--;
      if (depth === 0) { end = i; break; }
    }
  }
  assert.ok(end !== -1, `unbalanced braces in the standing block of ${path.basename(file)}`);

  const body = src.slice(start + 'standing: {'.length, end)
    .replace(/\/\/[^\n]*/g, '')          // line comments
    .replace(/\/\*[\s\S]*?\*\//g, '');   // block comments

  // Keys are the identifiers at the start of a property, i.e. after a
  // comma or the opening brace, followed by a colon.
  const keys = [];
  for (const m of body.matchAll(/(^|,)\s*([A-Za-z_$][\w$]*)\s*:/g)) keys.push(m[2]);
  return keys;
}

console.log('\nthe two halves of an attestation must describe the same shape');

const issueKeys = standingKeys(ISSUE);
const verifyKeys = standingKeys(VERIFY);

test('both files expose a parseable standing block', () => {
  assert.ok(issueKeys.length >= 4, `issuing side has too few keys: ${issueKeys.join(', ')}`);
  assert.ok(verifyKeys.length >= 4, `verifying side has too few keys: ${verifyKeys.join(', ')}`);
});

test('the key sets are identical', () => {
  const a = [...issueKeys].sort();
  const b = [...verifyKeys].sort();
  const onlyIssued = a.filter((k) => !b.includes(k));
  const onlyVerified = b.filter((k) => !a.includes(k));
  assert.deepStrictEqual(
    { onlyIssued, onlyVerified }, { onlyIssued: [], onlyVerified: [] },
    'the signed claim and the recomputed claim disagree on which fields exist, which would make ' +
    'every verification report a change that never happened'
  );
});

test('no field is set twice on either side', () => {
  for (const [label, keys] of [['issuing', issueKeys], ['verifying', verifyKeys]]) {
    assert.strictEqual(new Set(keys).size, keys.length,
      `${label} side repeats a key: ${keys.join(', ')}`);
  }
});

test('the related-party disclosure is present on both sides', () => {
  // The specific fields added in schema_v39. A credential that omits
  // these can read as a strong record while being made entirely of
  // markets the holder opened.
  for (const k of ['related_party_share', 'arms_length_composite', 'related_party_flagged']) {
    assert.ok(issueKeys.includes(k), `issuing side is missing ${k}`);
    assert.ok(verifyKeys.includes(k), `verifying side is missing ${k}`);
  }
});

test('the original standing fields survived the additions', () => {
  for (const k of ['forecasts_scored', 'avg_composite', 'avg_brier', 'avg_skill']) {
    assert.ok(issueKeys.includes(k), `issuing side lost ${k}`);
    assert.ok(verifyKeys.includes(k), `verifying side lost ${k}`);
  }
});

console.log(`\n${passed} passed${process.exitCode ? ', SOME FAILED' : ', all green'}\n`);
