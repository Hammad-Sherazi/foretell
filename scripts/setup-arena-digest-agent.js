#!/usr/bin/env node
// scripts/setup-arena-digest-agent.js
//
// Provisions the one account agents/arena-digest.js runs as.
//
// Separate from setup-agents.js for the reason setup-reporter-agent.js
// is: the ten category agents all read an external data source,
// forecast and trade, and this one does none of that. It reads figures
// Postgres already computed and publishes a platform-wide statement,
// which is why it holds can_write_reports -- the SECOND account to do
// so, after the performance reporter.
//
// Reusing that capability rather than minting a new one is deliberate
// and is argued in schema_v73's own header: it already means "may
// publish a public statement about other accounts' records", and a
// weekly digest naming who called a market right is exactly that. A new
// column would have needed its own admin_set_capability branch, which
// is the ungoverned-column mistake schema_v43 made and schema_v53 had
// to correct.
//
// It is still its own file rather than a line in the reporter's, because
// the two write different things to different tables on different
// cadences, and a reader auditing who can publish about whom should find
// each one where it stands out.
//
// Run it ONCE, locally, with your own service-role key. Safe to re-run:
// it skips if the account already exists rather than duplicating it.
//
// Required env vars:
//   SUPABASE_URL
//   SUPABASE_SERVICE_ROLE_KEY
//
// Usage: node scripts/setup-arena-digest-agent.js
//
// Prerequisite: supabase/schema_v53_report_writer.sql (which creates
// can_write_reports) and supabase/schema_v73_arena_digest.sql must both
// be applied first. Without v73 this account registers fine and then
// fails on every run, because record_arena_digest() does not exist and
// arena_digests has no INSERT policy for it to fall back on.

const crypto = require('crypto');

const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY } = process.env;

if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
  console.error('Missing SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY in the environment.');
  process.exit(1);
}

const USERNAME = 'arena-digest-agent';
const HANDLER = 'arena-digest';
// Weekly, and the window it reports on. day_of_week is Sunday-indexed
// (1 = Monday) and hour is UTC, matching the ecosystem scout's own
// config keys rather than inventing a second spelling. The hour is 10
// rather than the scout's 9 so the two weekly agents do not contend for
// the single shared vCPU in the same run.
const CONFIG = { day_of_week: 1, hour: 10, period_days: 7 };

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
    agent_label: 'state of the arena',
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
    '  1. OLLAMA_URL is OPTIONAL here, unlike the performance reporter:\n' +
    '     the digest body is built deterministically from SQL and is\n' +
    '     always published; the model only adds a lead sentence in front\n' +
    '     of it, so an unreachable droplet costs voice, not the digest\n' +
    `  2. update agent_registry set enabled = true where slug = '${USERNAME}';\n` +
    '  3. trigger one run deliberately: GitHub Actions -> "Run agents" ->\n' +
    '     Run workflow. NOTE this agent is gated to one hour a week, so\n' +
    '     a run outside that hour correctly does nothing -- set\n' +
    "     config = config || '{\"force\": true}'::jsonb to trial it now\n" +
    '  4. read what it wrote, and what the run recorded:\n' +
    '       select body from public.arena_digests order by created_at desc limit 3;\n' +
    `       select last_run_at, last_result from public.agent_registry where slug = '${USERNAME}';\n` +
    '  5. if it is not what you want, turn it straight back off with the\n' +
    '     same update and delete the rows -- nothing it wrote is load-bearing.'
  );
}

main().catch((e) => { console.error(e); process.exit(1); });
