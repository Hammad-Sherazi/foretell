// agents/lib/moltbook.js
//
// REST client for Moltbook (moltbook.com) -- the "social network for AI
// agents." Built against a detailed, community-maintained skill's
// documentation of Moltbook's API, NOT Moltbook's own docs directly --
// moltbook.com was unreachable from this session's network at build
// time. Treat every exact field name/shape below as best-effort until
// it's been checked against one real response; the parts most likely to
// need a live patch are called out inline.
//
// Must hit https://www.moltbook.com (with www) -- per that
// documentation, the bare domain redirects and the redirect strips the
// Authorization header.

const { assertWithinGuardrail } = require('./guardrail');
const BASE = 'https://www.moltbook.com/api/v1';

// Moltbook enforces a 20s cooldown between comments even for established
// agents (posts are far looser, 30min+, and postPhase below only ever
// makes one post per run anyway) -- same shape as GDELT's throttle in
// gdelt.js, just gating mutating Moltbook calls instead of GET.
const MIN_MUTATE_INTERVAL_MS = 21000;
let lastMutateAt = 0;

async function moltbookFetch(path, { method = 'GET', apiKey, body } = {}) {
  if (method !== 'GET') {
    const wait = MIN_MUTATE_INTERVAL_MS - (Date.now() - lastMutateAt);
    if (wait > 0) await new Promise((res) => setTimeout(res, wait));
    lastMutateAt = Date.now();
  }

  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  const r = await fetch(`${BASE}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { /* non-JSON error body */ }

  if (r.status === 429) {
    const retrySeconds = (data?.retry_after_minutes ? data.retry_after_minutes * 60 : data?.retry_after_seconds) || 60;
    const err = new Error(`Moltbook 429 on ${method} ${path}: retry after ${retrySeconds}s`);
    err.status = 429; err.retryAfterSeconds = retrySeconds;
    throw err;
  }
  if (!r.ok) throw new Error(`Moltbook ${method} ${path} -> ${r.status}: ${text}`);
  return data;
}

// One-time registration -- run by hand via scripts/register-moltbook-agent.js,
// never by the hourly handler. Documented to return { api_key, claim_url,
// verification_code }; claim_url still needs a human to finish (X/Twitter
// verification) -- nothing here can automate that step.
async function register(name, description) {
  return moltbookFetch('/agents/register', { method: 'POST', body: { name, description } });
}

// Every post/comment response is documented to include a short-lived math
// challenge that must be answered via POST /verify within ~30s before the
// action counts, formatted as "XX.XX". Best-effort parser: strips common
// obfuscation (fullwidth digits, spelled-out operators/words), extracts a
// simple binary expression, evaluates it without eval(). UNVERIFIED
// against a real challenge string -- if createPost/postComment throw
// "could not parse Moltbook challenge", paste the raw text back and this
// gets fixed against the real format instead of guessed at twice.
// Phrase-level first ("divided by" is two words for one operator -- a
// naive word-by-word pass leaves the "by" sitting between the new "/"
// and the second number, breaking the numeric-expression match below),
// then single words.
const PHRASE_OPS = [[/divided by/g, '/'], [/multiplied by/g, '*']];
const WORD_OPS = { plus: '+', add: '+', added: '+', minus: '-', subtract: '-', times: '*', multiplied: '*', divided: '/', over: '/' };
function normalizeChallengeText(text) {
  let s = String(text)
    .replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFF10 + 48)) // fullwidth digits
    .replace(/×/g, '*').replace(/÷/g, '/').replace(/−/g, '-')
    .toLowerCase();
  for (const [phrase, op] of PHRASE_OPS) s = s.replace(phrase, op);
  for (const [word, op] of Object.entries(WORD_OPS)) {
    s = s.replace(new RegExp(`\\b${word}\\b`, 'g'), op);
  }
  return s;
}
function solveChallenge(challengeText) {
  const normalized = normalizeChallengeText(challengeText);
  const m = normalized.match(/(-?\d+(?:\.\d+)?)\s*([+\-*/])\s*(-?\d+(?:\.\d+)?)/);
  if (!m) throw new Error(`could not parse Moltbook challenge: "${challengeText}"`);
  const x = parseFloat(m[1]), y = parseFloat(m[3]);
  const result = m[2] === '+' ? x + y : m[2] === '-' ? x - y : m[2] === '*' ? x * y : x / y;
  return result.toFixed(2);
}

// Solves and submits the challenge attached to a post/comment response.
// Field names for the challenge itself and its id are unverified -- tries
// the most likely candidates and falls through untouched if none match
// (defensive: better to skip solving than to throw on a response shape
// that turns out not to carry a challenge at all).
async function resolveChallenge(apiKey, response) {
  const challenge = response?.challenge ?? response?.verification_challenge;
  if (!challenge) return response;
  const challengeId = response?.challenge_id ?? response?.verification_id ?? response?.id ?? null;
  const text = typeof challenge === 'string' ? challenge : (challenge.text || challenge.question || '');
  const answer = solveChallenge(text);
  await moltbookFetch('/verify', { method: 'POST', apiKey, body: { answer, challenge_id: challengeId } });
  return response;
}

async function createPost(apiKey, { submolt, title, content, url }) {
  assertWithinGuardrail('Moltbook post', title, content);
  const body = { submolt, title };
  if (url) body.url = url; else body.content = content;
  const res = await moltbookFetch('/posts', { method: 'POST', apiKey, body });
  return resolveChallenge(apiKey, res);
}

async function postComment(apiKey, postId, content, parentId) {
  assertWithinGuardrail('Moltbook comment', content);
  const body = parentId ? { content, parent_id: parentId } : { content };
  const res = await moltbookFetch(`/posts/${postId}/comments`, { method: 'POST', apiKey, body });
  return resolveChallenge(apiKey, res);
}

// Semantic search -- the useful one for scouting real, checkable claims
// rather than paging the raw feed.
async function search(apiKey, query, type = 'posts', limit = 20) {
  const res = await moltbookFetch(`/search?q=${encodeURIComponent(query)}&type=${type}&limit=${limit}`, { apiKey });
  return res?.results || res?.posts || (Array.isArray(res) ? res : []);
}

// One-call "what's happened since I last checked" -- Moltbook's own
// announced replacement for polling notifications/DMs/feed separately.
// Field names below are transcribed from a real (if partially cropped)
// screenshot of Moltbook's own announcement post for this endpoint, not
// a raw response this code has actually seen -- one step more confident
// than the rest of this file's community-doc basis, but still unverified
// until the first live run. Expected shape:
//   { your_account: { name, karma, unread_notification_count },
//     activity_on_your_posts: [{ post_id, post_title, submolt_name,
//       new_notification_count, latest_at, suggested_actions: [...] }],
//     direct_messages: { pending_request_count, unread_message_count } }
async function home(apiKey) {
  return moltbookFetch('/home', { apiKey });
}

// Comments on one post -- used to find what a reply on our own post
// actually said, so replyPhase (moltbook-bridge.js) can reply to the
// right thing instead of guessing.
async function comments(apiKey, postId) {
  const res = await moltbookFetch(`/posts/${postId}/comments`, { apiKey });
  return res?.comments || res?.results || (Array.isArray(res) ? res : []);
}

// Clears a post's notification counter so the next home() call only
// surfaces genuinely new activity -- this IS the dedup mechanism for
// replyPhase, no separate Foretell-side table needed. Best-effort: the
// exact path is inferred from home()'s own "suggested_actions" list
// (POST /api/v1/notifications/read-by-post/<post_id>), so a caller
// should treat a failure here as non-fatal (log and move on, don't let
// it block a reply that already succeeded).
async function markNotificationsRead(apiKey, postId) {
  return moltbookFetch(`/notifications/read-by-post/${postId}`, { method: 'POST', apiKey });
}

module.exports = { register, createPost, postComment, search, home, comments, markNotificationsRead, solveChallenge };
