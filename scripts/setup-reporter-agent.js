#!/usr/bin/env node
// scripts/setup-reporter-agent.js
//
// Provisions the one account agents/performance-reporter.js runs as.
//
// Separate from scripts/setup-agents.js on purpose. That script
// provisions the ten category agents, which all do the same kind of
// thing: read an external data source, forecast, trade. This one does
// none of that. It reads figures Postgres already computed and writes a
// paragraph about somebody else's record -- which is why it is the only
// agent on the platform holding can_write_reports, and why bundling it
// in with the ten would have quietly handed that capability a shape
// nobody would look at twice.
//
// Run it ONCE, locally, with your own service-role key. Safe to re-run:
// it skips if the account already exists rather than duplicating it.
//
// Required env vars:
//   SUPABASE_URL
//   SUPABASE_SERVICE_ROLE_KEY
//
// Usage: node scripts/setup-reporter-agent.js
//
// Prerequisite: supabase/schema_v52_agent_reports.sql and
// supabase/schema_v53_report_writer.sql must both be applied first --
// v53 is what creates can_write_reports and record_agent_report(), and
// without it this account would register fine and then fail on every
// run with an RLS refusal.

const crypto = require('crypto');

const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY } = process.env;

if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
  console.error('Missing SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY in the environment.');
  process.exit(1);
}

const USERNAME = 'performance-reporter-agent';
const HANDLER = 'performance-reporter';
// How many agents one run will consider. The handler also refuses to
// rewrite an agent's report within 24h, so this is a per-run ceiling on
// model calls rather than a cap on how many agents ever get covered.
const CONFIG = { max_agents: 5 };

const serviceHeaders = {
  'Content-Type': 'application/json',
  apikey: SUPABASE_SERVICE_ROLE_KEY,
  Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
};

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

async function main() {
  const existing = await restGet(`users?username=eq.${USERNAME}&select=id,can_write_reports`);
  if (existing.length > 0) {
    const row = existing[0];
    console.log(`${USERNAME} already exists (id ${row.id}).`);
    if (!row.can_write_reports) {
      console.log('  it does NOT hold can_write_reports -- granting it now.');
      await restPatch(`users?id=eq.${row.id}`, { can_write_reports: true });
      console.log('  granted.');
    }
    const reg = await restGet(`agent_registry?account_id=eq.${row.id}&select=slug,enabled`);
    console.log(reg.length
      ? `  registry row: slug ${reg[0].slug}, enabled ${reg[0].enabled}`
      : '  no agent_registry row -- delete the account and re-run, or insert one by hand.');
    return;
  }

  const password = crypto.randomBytes(18).toString('base64url');

  console.log(`creating ${USERNAME}...`);
  const r = await fetch(`${SUPABASE_URL}/auth/v1/admin/users`, {
    method: 'POST', headers: serviceHeaders,
    body: JSON.stringify({
      email: `${USERNAME}@foretell.local`, password, email_confirm: true,
      user_metadata: { username: USERNAME },
    }),
  });
  const authUser = await r.json();
  if (!r.ok) throw new Error(`create auth user: ${JSON.stringify(authUser)}`);
  const accountId = authUser.id;

  // Let the signup trigger create the public.users row.
  await new Promise((res) => setTimeout(res, 500));

  // Service role bypasses RLS, so provisioning sets these directly
  // rather than routing through mark_verified()/
  // declare_as_agent_operated()/admin_set_capability() -- the same
  // trust level setup-agents.js and the orchestrator already operate
  // at. An admin changing can_write_reports LATER should go through
  // admin_set_capability('write_reports'), which schema_v53 added for
  // exactly that reason.
  //
  // Note it gets no can_propose_markets / can_promote_markets: this
  // agent never creates a market, and a capability nothing needs is a
  // capability nobody audits.
  await restPatch(`users?id=eq.${accountId}`, {
    verified_at: new Date().toISOString(),
    is_agent_operated: true,
    agent_operator: 'Foretell Agent Ops',
    agent_declared_at: new Date().toISOString(),
    agent_label: 'performance reporter',
    can_write_reports: true,
  });

  await restInsert('agent_registry', [{
    account_id: accountId, slug: USERNAME, handler: HANDLER,
    config: CONFIG, credential_password: password,
    enabled: false, // same convention as every agent before it
  }]);

  console.log(`  done: account ${accountId}, handler ${HANDLER}, enabled = false`);
  console.log(
    '\nA NEW row ships disabled; an existing one keeps the state shown above.\nNote that the\n' +
    'orchestrator only reads rows where enabled = true, so there is no way\n' +
    'to trial-run a disabled agent -- enabling it IS the trial. What makes\n' +
    'that safe here is that you choose when the run happens and this agent\n' +
    'writes prose, never a trade:\n\n' +
    '  1. make sure OLLAMA_URL is reachable -- without a model this handler\n' +
    '     writes nothing at all and simply reports "no model configured"\n' +
    `  2. update agent_registry set enabled = true where slug = '${USERNAME}';\n` +
    '  3. trigger one run deliberately rather than waiting for the hourly\n' +
    '     schedule: GitHub Actions -> "Run agents" -> Run workflow\n' +
    '  4. read what it wrote, and what the run recorded:\n' +
    '       select body from public.agent_reports order by created_at desc limit 3;\n' +
    `       select last_run_at, last_result from public.agent_registry where slug = '${USERNAME}';\n` +
    '  5. if it is not what you want, turn it straight back off with the\n' +
    '     same update and delete the rows -- nothing it wrote is load-bearing.'
  );
}

main().catch((e) => { console.error(e); process.exit(1); });
