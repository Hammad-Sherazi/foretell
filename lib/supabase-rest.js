// lib/supabase-rest.js
//
// Tiny shared REST helpers for the anon-key-trust-level api/*.js
// endpoints (attestation issuance, dataset, badge) -- same plain-fetch
// pattern api/market/[id].js and api/card/[username].js already hand-
// roll individually, factored out once a third/fourth caller needed it.
// Anon key only -- never pass a service-role key through this file.

async function rpc(supabaseUrl, anonKey, fn, args = {}) {
  const r = await fetch(`${supabaseUrl}/rest/v1/rpc/${fn}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', apikey: anonKey, Authorization: `Bearer ${anonKey}` },
    body: JSON.stringify(args),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`${fn}: ${text}`);
  return text ? JSON.parse(text) : null;
}

async function restGet(supabaseUrl, anonKey, path) {
  const r = await fetch(`${supabaseUrl}/rest/v1/${path}`, {
    headers: { apikey: anonKey, Authorization: `Bearer ${anonKey}` },
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`GET ${path}: ${text}`);
  return text ? JSON.parse(text) : [];
}

module.exports = { rpc, restGet };
