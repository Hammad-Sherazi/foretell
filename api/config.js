// Public client config. The anon key and Turnstile site key are both
// designed to be public -- Row Level Security and Cloudflare's
// server-side check are what actually enforce anything, not secrecy of
// these values. Genuine secrets (service role key, Turnstile secret,
// cron secret) live only in api/verify.js and api/cron/maintenance.js
// and are never sent to the browser.
module.exports = (req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=300');
  res.status(200).json({
    url: process.env.SUPABASE_URL,
    anonKey: process.env.SUPABASE_ANON_KEY,
    turnstileSiteKey: process.env.TURNSTILE_SITE_KEY || null,
  });
};
