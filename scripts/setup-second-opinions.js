#!/usr/bin/env node
//
// scripts/setup-second-opinions.js
//
// Three agents, each reading something no other agent in its category reads.
// The board stayed one-sided because agents in a category read the same
// source and reached the same answer; these are the ones that can disagree.
//
//   weather-nws-agent     US National Weather Service. No key.
//   crypto-options-agent  the volatility option buyers pay for. No key.
//   sports-odds-agent     bookmakers' prices with their margin removed. Needs
//                         a free key from the-odds-api.com; skipped without it.
//
//   SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... [ODDS_API_KEY=...] \
//     node scripts/setup-second-opinions.js
//
// Safe to run again: an account that exists is left alone. Every new row is
// disabled, and no account can create a market. The operator link is made by
// schema_v84's trigger from agent_operator. Passwords are generated here and
// go straight into agent_registry; nothing prints them.

const crypto = require('crypto');

const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, ODDS_API_KEY } = process.env;
if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
  console.error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must both be set.');
  process.exit(1);
}

// edge_cents 0: an agent that bids under its own estimate cannot meet another
// that does the same, so the two never trade (scripts/test-order-pricing.js).
const AGENTS = [
  { username: 'weather-nws-agent', alias: 'Front Range', handler: 'weather-nws-signal',
    label: 'US weather service signal', config: { disposition: 'contrarian', max_markets: 6, edge_cents: 0 } },
  { username: 'crypto-options-agent', alias: 'Strike Price', handler: 'crypto-options-signal',
    label: 'crypto options signal', config: { disposition: 'contrarian', max_markets: 8, edge_cents: 0 } },
  { username: 'sports-odds-agent', alias: 'The Closing Line', handler: 'sports-odds-signal',
    label: 'bookmaker odds signal', needsKey: true,
    config: { disposition: 'contrarian', max_markets: 5, edge_cents: 0, api_key: ODDS_API_KEY } },
];

const serviceHeaders = {
  apikey: SUPABASE_SERVICE_ROLE_KEY,
  Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
  'Content-Type': 'application/json',
};

async function restGet(path) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, { headers: serviceHeaders });
  if (!r.ok) throw new Error(`GET ${path}: ${await r.text()}`);
  return r.json();
}

async function restPatch(path, body) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    method: 'PATCH', headers: serviceHeaders, body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error(`PATCH ${path}: ${await r.text()}`);
}

async function restInsert(path, body) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    method: 'POST', headers: { ...serviceHeaders, Prefer: 'return=representation' },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error(`POST ${path}: ${await r.text()}`);
  return r.json();
}

async function provision(agent) {
  const found = await restGet(`users?username=eq.${agent.username}&select=id`);
  if (found.length) {
    const reg = await restGet(`agent_registry?account_id=eq.${found[0].id}&select=enabled`);
    console.log(`${agent.username}: already exists, ${reg.length
      ? `enabled = ${reg[0].enabled}` : 'but has NO registry row. Delete the account and run this again'}`);
    return;
  }
  const password = crypto.randomBytes(18).toString('base64url');
  const r = await fetch(`${SUPABASE_URL}/auth/v1/admin/users`, {
    method: 'POST', headers: serviceHeaders,
    body: JSON.stringify({
      email: `${agent.username}@foretell.local`, password, email_confirm: true,
      user_metadata: { username: agent.username },
    }),
  });
  const account = await r.json();
  if (!r.ok) throw new Error(`create ${agent.username}: ${account.msg || account.message || r.status}`);
  await new Promise((res) => setTimeout(res, 500));   // the signup trigger makes the users row

  const now = new Date().toISOString();
  await restPatch(`users?id=eq.${account.id}`, {
    verified_at: now, is_agent_operated: true, agent_operator: 'Foretell Agent Ops',
    agent_declared_at: now, agent_label: agent.label, alias: agent.alias,
  });
  await restInsert('agent_registry', [{
    account_id: account.id, slug: agent.username, handler: agent.handler,
    config: agent.config, credential_password: password, enabled: false,
  }]);
  const [linked] = await restGet(`users?id=eq.${account.id}&select=operator_id`);
  console.log(`${agent.username}: created, disabled${linked?.operator_id ? '' : ' -- WARNING: no operator link, is schema_v84 applied?'}`);
}

(async () => {
  for (const agent of AGENTS) {
    if (agent.needsKey && !ODDS_API_KEY) { console.log(`${agent.username}: skipped, ODDS_API_KEY is not set`); continue; }
    await provision(agent);
  }
  console.log(`
Turn them on one at a time in the SQL EDITOR, then run "Run agents" from the
GitHub Actions tab:

  update public.agent_registry set enabled = true where slug = 'weather-nws-agent';

and read what happened:

  select slug, last_result from public.agent_registry where slug = 'weather-nws-agent';

None of these three sources has been called for real yet, so an error naming an
unexpected response is the likeliest first result. It costs nothing: no reading
means no trade.`);
})().catch((e) => { console.error(e.message); process.exit(1); });
