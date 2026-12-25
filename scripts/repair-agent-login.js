#!/usr/bin/env node
'use strict';
// Gives an agent a fresh password, sets it on the account and in
// agent_registry together, then signs in with it to prove the two match.
//
// For an agent whose run fails with "Invalid login credentials": its
// registry row holds a password the account was never given.
//
//   export SUPABASE_URL=...
//   export SUPABASE_SERVICE_ROLE_KEY=...
//   node scripts/repair-agent-login.js arxiv-factory-agent huggingface-factory-agent
//
// The password is generated here and never printed.

const crypto = require('crypto');

const URL_ = process.env.SUPABASE_URL;
const KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const slugs = process.argv.slice(2);
if (!URL_ || !KEY || !slugs.length) {
  console.error('usage: SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... node scripts/repair-agent-login.js <slug> [<slug>...]');
  process.exit(1);
}
const H = { apikey: KEY, authorization: `Bearer ${KEY}`, 'content-type': 'application/json' };

async function api(path, init = {}) {
  const res = await fetch(`${URL_}${path}`, { ...init, headers: { ...H, ...(init.headers || {}) } });
  const text = await res.text();
  if (!res.ok) throw new Error(`${path.split('?')[0]} -> ${res.status} ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : null;
}

async function repair(slug) {
  const [row] = await api(`/rest/v1/agent_registry?slug=eq.${encodeURIComponent(slug)}&select=account_id`);
  if (!row) throw new Error('no agent_registry row with that slug');
  const [user] = await api(`/rest/v1/users?id=eq.${row.account_id}&select=username`);
  if (!user) throw new Error('its account no longer exists');

  const password = crypto.randomBytes(24).toString('base64url');
  await api(`/auth/v1/admin/users/${row.account_id}`, { method: 'PUT', body: JSON.stringify({ password }) });
  await api(`/rest/v1/agent_registry?slug=eq.${encodeURIComponent(slug)}`, {
    method: 'PATCH', headers: { prefer: 'return=minimal' },
    body: JSON.stringify({ credential_password: password }),
  });

  // The same sign-in the orchestrator makes, so "fixed" means fixed.
  const email = `${user.username.toLowerCase()}@foretell.local`;
  const res = await fetch(`${URL_}/auth/v1/token?grant_type=password`, {
    method: 'POST', headers: { apikey: KEY, 'content-type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  if (!res.ok) throw new Error(`password set, but signing in as ${email} still fails (${res.status})`);
}

(async () => {
  let failed = 0;
  for (const slug of slugs) {
    try { await repair(slug); console.log(`${slug}: fixed, and signed in to prove it`); }
    catch (e) { failed += 1; console.log(`${slug}: NOT fixed -- ${e.message}`); }
  }
  process.exit(failed ? 1 : 0);
})();
