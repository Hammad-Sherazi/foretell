#!/usr/bin/env node
// scripts/generate-attestation-keypair.js
//
// Run this ONCE, locally, to generate the Ed25519 keypair
// api/attestation/**.js signs with. Never commit the private key output
// to the repo -- same "secrets only ever live in Vercel env vars" rule
// AGENTS.md already states for TURNSTILE_SECRET_KEY/CRON_SECRET/etc.
//
// Usage: node scripts/generate-attestation-keypair.js
//
// Then, in the Vercel project's Settings -> Environment Variables:
//   ATTESTATION_PRIVATE_KEY_PEM  -- paste the PRIVATE key block below.
//                                   Never expose this to the browser --
//                                   only api/attestation/**.js reads it.
//   ATTESTATION_PUBLIC_KEY_PEM   -- paste the PUBLIC key block below.
//                                   Not a secret -- this is the whole
//                                   point of asymmetric signing, it's
//                                   meant to be published (also served
//                                   back out at GET /api/attestation-key
//                                   so nobody has to trust an env var
//                                   they can't see).
//
// Re-running this script produces a NEW, unrelated keypair -- every
// attestation ever issued under the old key becomes unverifiable against
// the new one. Only do this if the private key has actually leaked.

const crypto = require('crypto');

const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' });
const publicPem = publicKey.export({ type: 'spki', format: 'pem' });

console.log('Generated a new Ed25519 keypair for Standing attestations.\n');
console.log('=== ATTESTATION_PRIVATE_KEY_PEM (Vercel secret, never commit) ===');
console.log(privatePem);
console.log('=== ATTESTATION_PUBLIC_KEY_PEM (safe to publish) ===');
console.log(publicPem);
console.log('Set both as Vercel env vars, then redeploy. Verify with:');
console.log('  curl https://<your-site>/api/attestation-key');
