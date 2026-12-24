#!/usr/bin/env node
//
// scripts/setup-weather-agents.js
//
// Provisions the two accounts the weather category needs:
//
//   weather-factory-agent  creates "will the maximum temperature in
//                          <city> on <date> be above/below <T>C"
//                          markets, and resolves them against
//                          Open-Meteo's observed daily maximum
//   weather-signal-agent   trades them on a fresh multi-model read
//
// weatherbot already exists and is the signal-only (is_bot) lane on the
// same category. Until now it was the ONLY weather agent registered,
// and nothing created a weather market at all -- so the category has
// never run and weatherbot had nothing it could ever signal on.
//
// Deliberately its own file rather than a line in setup-agents.js, the
// same reasoning setup-reporter-agent.js gives: these two are the first
// live use of agents/lib/openmeteo.js, which has NEVER MADE A REAL
// REQUEST -- api.open-meteo.com is unreachable from the build sandbox,
// so every path and field name in it comes from published docs. That is
// worth standing out rather than being buried in a list of ten.
//
//   SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... node scripts/setup-weather-agents.js
//
// Both rows ship enabled = false, as every agent here does.

const crypto = require('crypto');

const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY } = process.env;
if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
  console.error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must both be set.');
  process.exit(1);
}

const AGENTS = [
  {
    username: 'weather-factory-agent',
    handler: 'weather-factory',
    label: 'weather market factory',
    // max_open matters twice now: it caps the board, and since
    // schema_v70 it is also how the stall flag measures this agent's
    // chances -- at cap, creating nothing is correct.
    config: { max_open: 3 },
    capabilities: { can_propose_markets: true, can_promote_markets: true },
  },
  {
    username: 'weather-signal-agent',
    handler: 'weather-signal',
    label: 'weather signal',
    config: { max_markets: 3 },
    capabilities: {},
  },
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
  const existing = await restGet(
    `users?username=eq.${agent.username}&select=id,verified_at,is_agent_operated`);
  if (existing.length) {
    const reg = await restGet(`agent_registry?account_id=eq.${existing[0].id}&select=slug,enabled`);
    console.log(`${agent.username}: already exists (${existing[0].id})`);
    console.log(reg.length
      ? `  registry row present, enabled = ${reg[0].enabled}`
      : '  no agent_registry row -- delete the account and re-run, or insert one by hand.');
    return;
  }

  const password = crypto.randomBytes(18).toString('base64url');

  console.log(`creating ${agent.username}...`);
  const r = await fetch(`${SUPABASE_URL}/auth/v1/admin/users`, {
    method: 'POST', headers: serviceHeaders,
    body: JSON.stringify({
      email: `${agent.username}@foretell.local`, password, email_confirm: true,
      user_metadata: { username: agent.username },
    }),
  });
  const authUser = await r.json();
  if (!r.ok) throw new Error(`create auth user: ${JSON.stringify(authUser)}`);
  const accountId = authUser.id;

  // Let the signup trigger create the public.users row.
  await new Promise((res) => setTimeout(res, 500));

  // Service role bypasses RLS, so provisioning sets these directly, the
  // same trust level setup-agents.js and the orchestrator already
  // operate at. Changing a capability LATER goes through
  // admin_set_capability(), which is what schema_v44/v53 added it for.
  //
  // The factory needs both market capabilities because propose_resolution()
  // requires the creator to also be the resolver (schema_v14); the signal
  // agent never creates a market and so gets neither.
  await restPatch(`users?id=eq.${accountId}`, {
    verified_at: new Date().toISOString(),
    is_agent_operated: true,
    agent_operator: 'Foretell Agent Ops',
    agent_declared_at: new Date().toISOString(),
    agent_label: agent.label,
    ...agent.capabilities,
  });

  await restInsert('agent_registry', [{
    account_id: accountId, slug: agent.username, handler: agent.handler,
    config: agent.config, credential_password: password,
    enabled: false,
  }]);

  console.log(`  done: account ${accountId}, handler ${agent.handler}, enabled = false`);
}

async function main() {
  for (const agent of AGENTS) await provision(agent);

  console.log(
    '\nNEW rows ship disabled; existing ones keep the state shown above.\nThe orchestrator\n' +
    'only reads rows where enabled = true, so there is no way to trial-run a\n' +
    'disabled agent -- enabling it IS the trial. What makes that safe is\n' +
    'choosing when the run happens:\n\n' +
    "  1. update public.agent_registry set enabled = true\n" +
    "      where handler in ('weather-factory', 'weather-signal');\n" +
    '  2. trigger one run deliberately rather than waiting on the hourly\n' +
    '     schedule: GitHub Actions -> "Run agents" -> Run workflow\n' +
    '  3. read what happened -- this is the FIRST real request\n' +
    '     agents/lib/openmeteo.js has ever made, so its response shape is\n' +
    '     the thing to check rather than the market:\n' +
    "       select slug, last_run_at, last_result from public.agent_registry\n" +
    "        where handler like 'weather%';\n" +
    '  4. if the factory created a market, confirm weatherbot can now read\n' +
    '     it -- that pairing is what schema_v70 flagged as broken:\n' +
    "       select question, category from public.markets where category = 'weather';\n" +
    '  5. turn either straight back off with the same update, enabled = false.\n'
  );
}

main().catch((e) => { console.error(e.message); process.exit(1); });
