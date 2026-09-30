#!/usr/bin/env node
// scripts/setup-agents.js
//
// One-time bulk provisioning for the 10 category agents (5 market-
// factory + 5 signal/companion, one pair per category: crypto, news,
// finance, sports, policy). Run this ONCE, locally, with your own
// Supabase service-role key -- it creates every account via the
// Supabase Auth Admin API, sets each account's flags directly (service
// role already bypasses RLS entirely, same trust level
// api/cron/maintenance.js and agents/orchestrator.js already operate
// at -- see AGENTS.md on schema_v11), and inserts each agent_registry
// row (also service-role-only, by design -- see schema_v9).
//
// Safe to re-run: skips any agent whose username already exists rather
// than erroring or duplicating it.
//
// Required env vars:
//   SUPABASE_URL
//   SUPABASE_SERVICE_ROLE_KEY
// Optional (only the categories with a key set actually get created --
// crypto and news need no key at all):
//   ALPHAVANTAGE_API_KEY   -- https://www.alphavantage.co/support/#api-key
//   SPORTSDB_API_KEY       -- https://www.thesportsdb.com/free_sports_api
//   CONGRESS_API_KEY       -- https://api.congress.gov/sign-up/
//   FRED_API_KEY           -- https://fred.stlouisfed.org/docs/api/api_key.html
//                              (supplementary macro context in finance
//                              agents' theses only -- not required; the
//                              two finance agents work fine without it,
//                              just without the extra color)
//
// Usage: node scripts/setup-agents.js

const crypto = require('crypto');

const {
  SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY,
  ALPHAVANTAGE_API_KEY, SPORTSDB_API_KEY, CONGRESS_API_KEY, FRED_API_KEY,
} = process.env;

if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
  console.error('Missing SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY in the environment.');
  process.exit(1);
}

const serviceHeaders = {
  'Content-Type': 'application/json',
  apikey: SUPABASE_SERVICE_ROLE_KEY,
  Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
};

function randomPassword() {
  return crypto.randomBytes(18).toString('base64url');
}

function emailFor(username) {
  return `${username.toLowerCase()}@foretell.local`;
}

async function restGet(path) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, { headers: serviceHeaders });
  const text = await r.text();
  if (!r.ok) throw new Error(`GET ${path}: ${text}`);
  return text ? JSON.parse(text) : [];
}

async function restPatch(path, body) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    method: 'PATCH', headers: { ...serviceHeaders, Prefer: 'return=minimal' }, body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error(`PATCH ${path}: ${await r.text()}`);
}

async function restInsert(path, body) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    method: 'POST', headers: { ...serviceHeaders, Prefer: 'return=representation' }, body: JSON.stringify(body),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`POST ${path}: ${text}`);
  return JSON.parse(text);
}

async function createAuthUser(username, password) {
  const r = await fetch(`${SUPABASE_URL}/auth/v1/admin/users`, {
    method: 'POST', headers: serviceHeaders,
    body: JSON.stringify({
      email: emailFor(username), password, email_confirm: true,
      user_metadata: { username },
    }),
  });
  const data = await r.json();
  if (!r.ok) throw new Error(`create auth user ${username}: ${JSON.stringify(data)}`);
  return data; // { id, email, ... }
}

// Each entry: username, role ('factory' | 'signal'), category, handler
// module name, registry config, and whether it needs propose/promote
// capability (only factories, which both create and later resolve their
// own markets -- see attach_market_template()/propose_resolution()'s
// same-account requirement, AGENTS.md's schema_v14 notes).
const AGENTS = [
  { username: 'crypto-factory-agent', role: 'factory', category: 'crypto', handler: 'crypto-factory',
    config: { window_hours: 24, offset_pct: 4, max_open: 2 } },
  { username: 'crypto-signal-agent', role: 'signal', category: 'crypto', handler: 'crypto-signal',
    config: { max_markets: 3, disagreement_pct: 8 } },

  { username: 'news-factory-agent', role: 'factory', category: 'news', handler: 'news-factory',
    config: { window_hours: 12, threshold: 25, max_open: 2 } },
  { username: 'news-signal-agent', role: 'signal', category: 'news', handler: 'news-signal',
    config: { max_markets: 3, disagreement_margin: 8, window_hours: 12 } },

  { username: 'finance-factory-agent', role: 'factory', category: 'finance', handler: 'finance-factory',
    config: (k) => ({
      api_key: k.av, window_hours: 24, offset_pct: 3, max_open: 1, active_hour_mod: 4, active_hour_offset: 0,
      ...(k.fred ? { fred_api_key: k.fred, fred_series: 'CPIAUCSL', fred_series_label: 'CPI' } : {}),
    }),
    needsKey: 'av' },
  { username: 'finance-signal-agent', role: 'signal', category: 'finance', handler: 'finance-signal',
    config: (k) => ({
      api_key: k.av, active_hour_mod: 4, active_hour_offset: 2, disagreement_pct: 5,
      ...(k.fred ? { fred_api_key: k.fred, fred_series: 'CPIAUCSL', fred_series_label: 'CPI' } : {}),
    }),
    needsKey: 'av' },

  { username: 'sports-factory-agent', role: 'factory', category: 'sports', handler: 'sports-factory',
    config: (k) => ({ api_key: k.sports, league_id: '4328', buffer_hours: 4, max_open: 1 }),
    needsKey: 'sports' },
  { username: 'sports-signal-agent', role: 'signal', category: 'sports', handler: 'sports-signal',
    config: (k) => ({ api_key: k.sports, max_markets: 2, win_margin: 2 }),
    needsKey: 'sports' },

  { username: 'policy-factory-agent', role: 'factory', category: 'policy', handler: 'policy-factory',
    config: (k) => ({ api_key: k.congress, window_hours: 240, max_open: 1 }),
    needsKey: 'congress' },
  { username: 'policy-signal-agent', role: 'signal', category: 'policy', handler: 'policy-signal',
    config: (k) => ({ api_key: k.congress, max_markets: 2 }),
    needsKey: 'congress' },
];

async function main() {
  const keys = { av: ALPHAVANTAGE_API_KEY, sports: SPORTSDB_API_KEY, congress: CONGRESS_API_KEY, fred: FRED_API_KEY };
  const summary = [];

  for (const agent of AGENTS) {
    if (agent.needsKey && !keys[agent.needsKey]) {
      console.log(`skip ${agent.username}: no ${agent.needsKey} API key set in the environment`);
      continue;
    }

    const existing = await restGet(`users?username=eq.${agent.username}&select=id`);
    if (existing.length > 0) {
      console.log(`skip ${agent.username}: already exists (id ${existing[0].id})`);
      continue;
    }

    const password = randomPassword();
    console.log(`creating ${agent.username}...`);
    const authUser = await createAuthUser(agent.username, password);
    const accountId = authUser.id;

    // Give the trigger-created public.users row a moment, then apply
    // this agent's flags directly (service role bypasses RLS, so no
    // need to route through declare_as_agent_operated()/
    // admin_set_capability()/mark_verified() for provisioning).
    await new Promise((res) => setTimeout(res, 500));
    const patch = {
      verified_at: new Date().toISOString(),
      is_agent_operated: true,
      agent_operator: 'Foretell Agent Ops',
      agent_declared_at: new Date().toISOString(),
      agent_label: `${agent.category} ${agent.role}`,
    };
    if (agent.role === 'factory') {
      patch.can_propose_markets = true;
      patch.can_promote_markets = true;
    }
    await restPatch(`users?id=eq.${accountId}`, patch);

    const config = typeof agent.config === 'function' ? agent.config(keys) : agent.config;
    await restInsert('agent_registry', [{
      account_id: accountId, slug: agent.username, handler: agent.handler,
      config, credential_password: password,
      enabled: false, // deliberately off -- see the note at the end of this script
    }]);

    summary.push({ username: agent.username, category: agent.category, role: agent.role, handler: agent.handler });
    console.log(`  done: account ${accountId}, handler ${agent.handler}`);
  }

  console.log('\n--- summary ---');
  console.table(summary);
  console.log(
    `${summary.length} agent(s) provisioned, all with enabled = false -- this is genuinely new,\n` +
    `never-run-live code that places real trades and creates real markets against real API\n` +
    `quota, so nothing starts until you say so. Once you've reviewed it, try one manually first:\n` +
    `  node agents/orchestrator.js   (with SUPABASE_ANON_KEY also set)\n` +
    `then flip individual agents on in the SQL editor, e.g.:\n` +
    `  update agent_registry set enabled = true where slug in ('crypto-factory-agent','crypto-signal-agent');\n` +
    `A disabled row is simply skipped by the orchestrator -- flip any of them back off the same way.`
  );
}

main().catch((e) => { console.error(e); process.exit(1); });
