#!/usr/bin/env node
// scripts/setup-aviation-observer.js
//
// Provisions the one account agents/aviation-observer.js runs as.
//
// Its own file rather than a line in setup-agents.js, same reasoning as
// setup-reporter-agent.js: those ten all read an external source,
// forecast and trade. This one places no orders and submits no signals.
// It records what the FAA's national airspace feed said, and it is the
// only account on the platform holding can_observe_aviation.
//
// WHY THE CLOCK MATTERS HERE MORE THAN FOR ANY OTHER AGENT.
// nasstatus.faa.gov reports current state and keeps no history, so
// settlement reads our own records and THERE IS NO WAY TO BACKFILL. A
// market may only cover a window the observer was already running for.
// Every hour this is not enabled is an hour no aviation market can ever
// be written about -- which is why this exists before the factory does.
// aviation_base_rate() also needs real covered history before it can
// price anything honestly, so expect roughly two weeks of observing
// before the first market is worth creating.
//
// Run it ONCE, locally, with your own service-role key. Safe to re-run:
// it skips if the account already exists rather than duplicating it.
//
// Required env vars:
//   SUPABASE_URL
//   SUPABASE_SERVICE_ROLE_KEY
//
// Usage: node scripts/setup-aviation-observer.js
//
// Prerequisite: supabase/schema_v85_aviation_observations.sql must be
// applied first -- it creates can_observe_aviation and
// record_aviation_observation(), and without it this account would
// register fine and then fail on every run.
//
// CONFIDENCE, carried over from agents/lib/faa.js: the parser has been
// verified against ONE real captured response, in which every event was
// a standing administrative NOTAM and every traffic-management field was
// null. So the five TMI kinds are the feed's own key names (certain) but
// the INNER shape of a live ground stop has never been seen. The first
// run during real disruption is the test, and scripts/test-faa.js
// already carries a tripwire that fires the day a busy-day fixture
// lands.

const crypto = require('crypto');
const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY } = process.env;

if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
  console.error('Missing SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY in the environment.');
  process.exit(1);
}

const USERNAME = 'aviation-observer-agent';
const HANDLER = 'aviation-observer';
// Left empty on purpose so the handler's own DEFAULT_AIRPORTS applies.
// The watch list is what DEFINES coverage -- an all-clear row only means
// something because the airport was on the list -- so changing it later
// changes what every subsequent window can be asked about. Narrow it
// here only deliberately, never to make a run faster.
const CONFIG = {};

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
  const existing = await restGet(`users?username=eq.${USERNAME}&select=id,can_observe_aviation`);
  if (existing.length > 0) {
    const row = existing[0];
    console.log(`${USERNAME} already exists (id ${row.id}).`);
    if (!row.can_observe_aviation) {
      console.log('  it does NOT hold can_observe_aviation -- granting it now.');
      await restPatch(`users?id=eq.${row.id}`, { can_observe_aviation: true });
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
  // at. An admin changing can_observe_aviation LATER should go through
  // admin_set_capability('observe_aviation'), which schema_v85 added for
  // exactly that reason.
  //
  // No can_propose_markets / can_promote_markets: this agent never
  // creates a market, and a capability nothing needs is a capability
  // nobody audits. The aviation FACTORY, when it exists, will need both
  // -- and will be a different account for the reason schema_v14 gives,
  // since propose_resolution() requires the creator to be the resolver.
  //
  // operator_id is not set here and does not need to be: schema_v84's
  // _sync_operator_id() trigger fires on this very write and links it,
  // which is the gap that left every agent provisioned between v29 and
  // v84 unaffiliated to is_related_party_forecast().
  await restPatch(`users?id=eq.${accountId}`, {
    verified_at: new Date().toISOString(),
    is_agent_operated: true,
    agent_operator: 'Foretell Agent Ops',
    agent_declared_at: new Date().toISOString(),
    agent_label: 'aviation observer',
    can_observe_aviation: true,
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
    'that safe here is that you choose when the run happens, and that this\n' +
    'agent places no orders and submits no signals: the worst a bad run\n' +
    'does is leave a gap, which aviation_window_coverage() then refuses to\n' +
    'resolve across rather than guess through.\n\n' +
    `  1. update public.agent_registry set enabled = true where slug = '${USERNAME}';\n` +
    '  2. Actions -> "Run agents" -> Run workflow, rather than waiting for\n' +
    '     the hourly schedule.\n' +
    '  3. read what it recorded:\n' +
    `       select last_run_at, last_result from public.agent_registry where slug = '${USERNAME}';\n` +
    '       select airport, observed_at, ground_stop, program_count, notice_count\n' +
    '         from public.aviation_observations order by observed_at desc limit 20;\n' +
    '  4. the first run is also the first real test of the parser against a\n' +
    '     LIVE ground stop. Every traffic-management field in the one\n' +
    '     captured response was null, so if worst_delay_minutes comes back\n' +
    '     null on an airport that clearly has a program, the delay field\n' +
    '     names in agents/lib/faa.js ALIASES are the thing to check.\n' +
    '  5. to turn it back off, the same UPDATE with false.\n\n' +
    'Then leave it running. aviation_base_rate() needs real covered history\n' +
    'before a market can be priced honestly -- roughly two weeks -- and it\n' +
    'reports zero windows evaluated until then, which is the factory\n' +
    'refusing to invent odds rather than a fault.\n');
}

main().catch((e) => { console.error(e); process.exit(1); });
