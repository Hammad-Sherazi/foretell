// scripts/test-canonicalize.js
//
//   node scripts/test-canonicalize.js
//
// canonicalize() decides the exact bytes an attestation is signed over.
// Everything the signing feature claims rests on one property:
//
//   A THIRD PARTY WITH ORDINARY JSON TOOLING MUST BE ABLE TO REPRODUCE
//   THOSE BYTES.
//
// It previously could not. JSON.stringify(undefined) returns the JS
// value undefined, which string-concatenated into the object branch
// emitted a bare `undefined` token -- so the canonical form of any claim
// carrying an absent field was not valid JSON. Signing stayed
// self-consistent (both endpoints ran the same function), which is
// exactly why it went unnoticed: everything looked fine from inside, and
// only an outside verifier would have found it.
//
// Reachable whenever the API reads a column the schema has not gained
// yet -- the window between deploying code and applying a migration.

const assert = require('assert');
const { canonicalize, sign, verifyRaw } = require('../lib/attestation');
const crypto = require('crypto');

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

console.log('\nthe output must always be valid JSON');

test('an undefined property does not produce a bare undefined token', () => {
  const out = canonicalize({ a: 1, b: undefined });
  assert.ok(!out.includes('undefined'), `canonical form contains an undefined token: ${out}`);
  JSON.parse(out);   // throws if invalid
});

test('a claim with several absent fields still parses', () => {
  // The realistic case: new API code reading columns a not-yet-applied
  // migration would have added.
  const out = canonicalize({
    forecasts_scored: 3,
    avg_composite: 0.5,
    related_party_share: undefined,
    arms_length_composite: undefined,
    related_party_flagged: undefined,
  });
  const parsed = JSON.parse(out);
  assert.deepStrictEqual(parsed, { avg_composite: 0.5, forecasts_scored: 3 });
});

test('nested undefined is handled too', () => {
  const out = canonicalize({ standing: { a: 1, b: undefined }, claim: { c: undefined } });
  JSON.parse(out);
  assert.ok(!out.includes('undefined'));
});

test('an undefined array element becomes null, as JSON.stringify does', () => {
  const out = canonicalize([1, undefined, 3]);
  assert.strictEqual(out, '[1,null,3]');
  assert.deepStrictEqual(JSON.parse(out), [1, null, 3]);
});

test('a bare undefined value becomes null', () => {
  assert.strictEqual(canonicalize(undefined), 'null');
});

console.log('\nabsent and undefined mean the same thing');

test('an undefined field canonicalizes identically to an absent one', () => {
  // This is what makes a mixed deploy safe: whichever side reads the
  // column first, both produce the same bytes.
  assert.strictEqual(
    canonicalize({ a: 1, b: undefined }),
    canonicalize({ a: 1 })
  );
});

test('null is preserved and is NOT the same as absent', () => {
  // Postgres returns null for a column with no value, which is a real
  // statement ("we looked, there is nothing") rather than an absence.
  assert.strictEqual(canonicalize({ a: 1, b: null }), '{"a":1,"b":null}');
  assert.notStrictEqual(canonicalize({ a: 1, b: null }), canonicalize({ a: 1 }));
});

console.log('\nthe properties the signature depends on');

test('key order does not matter', () => {
  assert.strictEqual(
    canonicalize({ b: 2, a: 1, c: { z: 1, y: 2 } }),
    canonicalize({ a: 1, c: { y: 2, z: 1 }, b: 2 })
  );
});

test('existing attestations are unaffected by this change', () => {
  // Nothing in a real attestation carried undefined -- Postgres returns
  // null -- so documents already signed must canonicalize exactly as
  // before. Only the undefined branch changed.
  const realShape = {
    subject_type: 'agent', subject_id: 'h12345',
    claim: {
      username: 'h12345', alias: null, skill_score: 98850, rank: 11,
      brier_score: 0.38, positions_scored: 3,
      thesis_record: { called_it: 1, missed_it: 0, pending: 0 },
      standing: { forecasts_scored: 0, avg_composite: null, avg_brier: null, avg_skill: null },
    },
  };
  const out = canonicalize(realShape);
  JSON.parse(out);
  assert.ok(out.includes('"avg_composite":null'), 'nulls must survive untouched');
  assert.ok(!out.includes('undefined'));
});

test('a document with an absent field still signs and verifies', () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pubPem = publicKey.export({ type: 'spki', format: 'pem' });
  const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' });

  const payload = { subject_id: 'x', claim: { a: 1, missing: undefined } };
  const message = canonicalize(payload);
  const signature = sign(message, privPem);

  assert.strictEqual(verifyRaw(message, signature, pubPem), true);
  // And an independent verifier, using ordinary JSON, reaches the same
  // bytes -- which is the whole point.
  const independent = JSON.stringify(JSON.parse(message));
  assert.strictEqual(verifyRaw(independent, signature, pubPem), true,
    'a third party reproducing the bytes with standard JSON must verify');
});

console.log(`\n${passed} passed${process.exitCode ? ', SOME FAILED' : ', all green'}\n`);
