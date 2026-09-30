// GET /api/attestation-key
//
// The published public half of the keypair every api/attestation/**.js
// endpoint signs with -- see scripts/generate-attestation-keypair.js for
// how it's generated. Not a secret: publishing it is the entire point
// of asymmetric signing. Serving it from the site itself, rather than
// only documenting it as an env var someone has to trust blindly, means
// a third-party verifier can fetch the current key directly instead of
// copy-pasting one out of a README that might drift from what's
// actually deployed.
//
// No secrets: reads only the PUBLIC half. ATTESTATION_PRIVATE_KEY_PEM is
// never touched by this file.

module.exports = (req, res) => {
  const publicKeyPem = process.env.ATTESTATION_PUBLIC_KEY_PEM;
  if (!publicKeyPem) {
    res.status(500).json({ error: 'attestation signing is not configured on the server' });
    return;
  }
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  // Long cache -- this key only changes if it's ever rotated (a rare,
  // deliberate event, see the generation script's own warning), and a
  // rotation is exactly the case where a stale cached copy would be
  // actively wrong, so keep this shorter than "forever" regardless.
  res.setHeader('Cache-Control', 'public, max-age=3600, s-maxage=3600');
  res.status(200).json({
    algorithm: 'ed25519',
    public_key_pem: publicKeyPem,
    note: 'Verify an attestation by canonicalizing it with its signature/algorithm fields removed (recursive alphabetical key sort, see lib/attestation.js canonicalize()) and checking the signature against this key. Or just POST the whole attestation to /api/verify-attestation and let the server do it.',
  });
};
