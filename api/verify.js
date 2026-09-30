// POST /api/verify  { token }   (Authorization: Bearer <supabase jwt>)
//
// Verifies a Cloudflare Turnstile token with Cloudflare, then flips the
// CALLER to verified via the mark_verified RPC.
//
// The account verified is the one the caller's own Supabase session
// names, resolved server-side. It used to be whatever `userId` the
// request body asked for, which meant one solved Turnstile token could
// verify any account id -- the caller simply named someone else. The
// browser cannot be trusted to say who it is any more than it can be
// trusted to say it passed the CAPTCHA.
//
// This MUST happen server-side. The browser cannot be trusted to report
// "I passed the CAPTCHA" -- anyone can send that. Only Cloudflare can
// confirm a token is real, and only this endpoint holds the secret needed
// to ask, plus the service-role key needed to write the result.
//
// Required Vercel env vars:
//   TURNSTILE_SECRET_KEY      from the Cloudflare Turnstile dashboard
//   SUPABASE_URL              same project URL as the frontend
//   SUPABASE_SERVICE_ROLE_KEY Supabase -> Settings -> API -> service_role
//                             NEVER expose this to the browser
//   APP_VERIFY_SECRET         must match the verify_secret row in
//                             public._app_secrets (see README)

const TURNSTILE_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';

module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'method not allowed' });
  }

  const { TURNSTILE_SECRET_KEY, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, APP_VERIFY_SECRET } = process.env;
  if (!TURNSTILE_SECRET_KEY || !SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY || !APP_VERIFY_SECRET) {
    return res.status(500).json({ error: 'verification is not configured on the server' });
  }

  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch { return res.status(400).json({ error: 'invalid JSON body' }); }
  }
  const { token } = body || {};
  if (!token) return res.status(400).json({ error: 'token is required' });

  // Who is calling? Ask Supabase, not the request body.
  const authHeader = req.headers.authorization || '';
  if (!/^Bearer\s+\S+/i.test(authHeader)) {
    return res.status(401).json({ error: 'sign in first -- send your Supabase session as an Authorization: Bearer header' });
  }
  let userId;
  try {
    const who = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
      headers: { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: authHeader },
    });
    if (!who.ok) return res.status(401).json({ error: 'that session is not valid' });
    const account = await who.json();
    userId = account?.id;
  } catch (e) {
    return res.status(502).json({ error: 'could not check your session' });
  }
  if (!userId) return res.status(401).json({ error: 'that session is not valid' });

  try {
    // 1. Ask Cloudflare whether this token is genuine.
    const ip = req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for']?.split(',')[0]?.trim();
    const form = new URLSearchParams({ secret: TURNSTILE_SECRET_KEY, response: token });
    if (ip) form.set('remoteip', ip);

    const cf = await fetch(TURNSTILE_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
    }).then((r) => r.json());

    if (!cf.success) {
      return res.status(403).json({ error: 'verification failed', codes: cf['error-codes'] || [] });
    }

    // 2. Mark the account verified, using the service role key so the RPC
    //    runs with the privilege to write it.
    const rpc = async (fn, args) => {
      const r = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${fn}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          apikey: SUPABASE_SERVICE_ROLE_KEY,
          Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
        },
        body: JSON.stringify(args),
      });
      const text = await r.text();
      if (!r.ok) throw new Error(text);
      return text ? JSON.parse(text) : null;
    };

    await rpc('mark_verified', { p_user_id: userId, p_secret: APP_VERIFY_SECRET });

    // 3. Record a coarse signup fingerprint for velocity review. This is
    //    deliberately weak -- a hash of IP + user agent, no device
    //    fingerprinting, no cross-site tracking. It only ever raises a
    //    flag for a human to look at; it never blocks anyone by itself,
    //    because shared networks legitimately produce collisions.
    try {
      const crypto = require('crypto');
      const fp = crypto.createHash('sha256')
        .update(`${ip || 'unknown'}|${req.headers['user-agent'] || ''}`)
        .digest('hex').slice(0, 32);
      await rpc('record_signup_fingerprint', { p_user_id: userId, p_fingerprint: fp, p_secret: APP_VERIFY_SECRET });
    } catch (e) {
      console.error('fingerprint record failed (non-fatal):', e.message);
    }

    return res.status(200).json({ verified: true });
  } catch (e) {
    console.error('verify error:', e.message);
    return res.status(500).json({ error: 'verification could not be completed' });
  }
};
