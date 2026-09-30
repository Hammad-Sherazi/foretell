// lib/attestation.js
//
// Standing, Phase 4: "signed attestations ... verifiable against a
// published public key." Ed25519 via Node's built-in `crypto` module
// (supported since Node 12, this project already runs Node 18+/20) --
// no new npm dependency, same zero-dependency posture every api/*.js and
// agents/*.js file already holds to. api/verify.js already does
// `require('crypto')` for a signup fingerprint hash, so this isn't even
// the first use of the module in this codebase, just the first
// asymmetric one.
//
// canonicalize() exists because JSON.stringify's key order follows
// insertion order, not a deterministic rule -- two processes building
// "the same" object could produce different bytes and therefore
// different signatures for identical data. Sorting keys recursively
// before signing means anyone re-deriving the same claim, in any
// language, gets byte-identical input to verify against, as long as they
// sort keys the same way (a plain, unsurprising rule: recursive
// alphabetical key sort, arrays left in order).

const crypto = require('crypto');

function canonicalize(value) {
  // Arrays: an undefined element becomes null, matching JSON.stringify.
  if (Array.isArray(value)) {
    return '[' + value.map((v) => (v === undefined ? 'null' : canonicalize(v))).join(',') + ']';
  }
  if (value && typeof value === 'object') {
    // Undefined properties are skipped, also matching JSON.stringify.
    //
    // This is load-bearing, not tidiness. JSON.stringify(undefined)
    // returns the JS value undefined, which string-concatenated into the
    // line below emitted a bare `undefined` token -- so the canonical
    // form of any claim carrying an absent field was NOT VALID JSON.
    //
    // Signing stayed self-consistent, because both the issuing and the
    // verifying endpoint ran this same function. But the entire point of
    // publishing a canonicalization rule is that a third party can
    // reproduce the bytes with ordinary tooling and check the signature
    // themselves, and no standard JSON implementation will ever emit
    // `undefined`. A credential nobody outside can verify is not a
    // credential.
    //
    // Reachable in practice whenever the API reads a column the schema
    // has not gained yet -- exactly the window between deploying code
    // and applying a migration. Postgres returns null (which was always
    // fine); a missing column returns undefined (which was not).
    //
    // Treating absent and undefined as the same thing is correct here:
    // both mean "no data", and collapsing them is what JSON.stringify
    // does anyway.
    const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
    return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalize(value[k])).join(',') + '}';
  }
  if (value === undefined) return 'null';
  return JSON.stringify(value);
}

function sign(payload, privateKeyPem) {
  const privateKey = crypto.createPrivateKey(privateKeyPem);
  const data = Buffer.from(canonicalize(payload));
  return crypto.sign(null, data, privateKey).toString('base64');
}

function verifyRaw(payload, signatureB64, publicKeyPem) {
  try {
    const publicKey = crypto.createPublicKey(publicKeyPem);
    const data = Buffer.from(canonicalize(payload));
    const signature = Buffer.from(signatureB64, 'base64');
    return crypto.verify(null, data, publicKey, signature);
  } catch (e) {
    return false;
  }
}

// Signs `payload` and returns it with `algorithm`/`signature` attached --
// the full object this repo hands out as "an attestation". Signing
// happens over `payload` alone, before those two fields exist, so
// verification has to strip them back off first (see verifyAttestation).
function issueAttestation(payload, privateKeyPem) {
  const signature = sign(payload, privateKeyPem);
  return { ...payload, algorithm: 'ed25519', signature };
}

function verifyAttestation(attestation, publicKeyPem) {
  if (!attestation || typeof attestation !== 'object') return false;
  const { signature, algorithm, ...payload } = attestation;
  if (algorithm !== 'ed25519' || typeof signature !== 'string') return false;
  return verifyRaw(payload, signature, publicKeyPem);
}

function keysFromEnv() {
  const privateKeyPem = process.env.ATTESTATION_PRIVATE_KEY_PEM;
  const publicKeyPem = process.env.ATTESTATION_PUBLIC_KEY_PEM;
  return { privateKeyPem, publicKeyPem };
}

module.exports = { canonicalize, sign, verifyRaw, issueAttestation, verifyAttestation, keysFromEnv };
