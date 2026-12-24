#!/usr/bin/env node
// scripts/setup-planner-agent.js
//
// Provisions the one account agents/planner.js runs as.
//
// This is the account that decides what the whole platform pays attention
// to, so it gets its own file rather than a line in setup-agents.js -- for
// the same reason setup-reporter-agent.js does. It is also the only account
// that will ever hold can_plan, and a capability bundled into a list of ten
// is a capability nobody looks at twice.
//
// WHAT THIS ACCOUNT CAN AND CANNOT DO, which is the point:
//
//   it CAN   file directives -- "this subject is worth a market", "go and
//            look at this market again"
//   it CANNOT trade. It holds no can_propose_markets and no
//            can_promote_markets, so it cannot create a market even if it
//            wanted to; agents/planner.js requires nothing that places an
//            order; and schema_v76 gives a directive no column to put a
//            side, a price or a size in. The model chooses what to look at.
//            agents/lib/dispositions.js still decides everything else, from
//            a live price and a real external reading.
//
// Run it ONCE, locally, with your own service-role key. Safe to re-run: it
// skips if the account already exists rather than duplicating it.
//
// Required env vars:
//   SUPABASE_URL
//   SUPABASE_SERVICE_ROLE_KEY
//
// Usage: node scripts/setup-planner-agent.js
//
// Prerequisite: supabase/schema_v76_agent_directives.sql must be applied
// first -- it is what creates can_plan, agent_directives and
// file_directive(), and without it this account registers fine and then
// fails on every run.

const crypto = require('crypto');

const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY } = process.env;

if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
  console.error('Missing SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY in the environment.');
  process.exit(1);
}

const USERNAME = 'planner-agent';
const HANDLER = 'planner';
// Two directives per lane per run, over five lanes. The ceiling that
// actually matters is the droplet: 1 vCPU, ~51ms per generated token, one
// inference at a time, and llm.js holds a 120s whole-run budget. Reading
// headlines costs a selection call plus one extraction per candidate, so
// this is sized to fit inside that rather than to a number that sounded
// generous.
//
// review_move_pts is deliberately 5, the same bar agents/lib/reentry.js
// enforces. A planner queueing reviews on a 3-point move against handlers
// that refuse anything under 5 would file work every one of them declines,
// which is the flag-that-fires-on-correct-behaviour failure in queue form.
// scripts/test-planner.js asserts the two numbers stay equal.
const CONFIG = {
  categories: ['news', 'crypto', 'weather', 'policy', 'sports'],
  max_per_category: 2,
  news_window_hours: 12,
  review_move_pts: 5,
  ttl_hours: 6,
};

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
  const existing = await restGet(`users?username=eq.${USERNAME}&select=id,can_plan`);
  if (existing.length > 0) {
    const row = existing[0];
    console.log(`${USERNAME} already exists (id ${row.id}).`);
    if (!row.can_plan) {
      console.log('  it does NOT hold can_plan -- granting it now.');
      await restPatch(`users?id=eq.${row.id}`, { can_plan: true });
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
  // Note it gets NO can_propose_markets and NO can_promote_markets. That
  // is not tidiness, it is the boundary: this account decides what deserves
  // attention and is structurally unable to act on its own decision. A
  // factory with the capability has to claim the directive and verify the
  // subject against its own data source before any market exists.
  //
  // An admin changing can_plan LATER goes through
  // admin_set_capability('plan'), which schema_v76 added in the same
  // migration as the column -- schema_v43 added one without its governance
  // and it ended up flipped by hand in the SQL editor.
  await restPatch(`users?id=eq.${accountId}`, {
    verified_at: new Date().toISOString(),
    is_agent_operated: true,
    agent_operator: 'Foretell Agent Ops',
    agent_declared_at: new Date().toISOString(),
    agent_label: 'planner',
    can_plan: true,
  });

  await restInsert('agent_registry', [{
    account_id: accountId, slug: USERNAME, handler: HANDLER,
    config: CONFIG, credential_password: password,
    enabled: false, // same convention as every agent before it
  }]);

  console.log(`  done: account ${accountId}, handler ${HANDLER}, enabled = false`);
  console.log(
    '\nA NEW row ships disabled; an existing one keeps the state shown above.\nThe orchestrator only\n' +
    'reads rows where enabled = true, so there is no way to trial-run a\n' +
    'disabled agent -- enabling it IS the trial. What makes that safe here is\n' +
    'that you choose when the run happens, and that this account cannot trade:\n\n' +
    '  1. make sure OLLAMA_URL is reachable. Without a model this handler\n' +
    '     files nothing and reports "no model configured", and every other\n' +
    '     agent falls back to exactly what it did before the queue existed.\n' +
    `  2. update public.agent_registry set enabled = true where slug = '${USERNAME}';\n` +
    '  3. trigger ONE run deliberately rather than waiting for the hourly\n' +
    '     schedule: GitHub Actions -> "Run agents" -> Run workflow\n' +
    '  4. read what it decided, before any other agent acts on it:\n' +
    '       select kind, category, subject, rationale, evidence\n' +
    '         from public.agent_directives order by created_at desc limit 10;\n' +
    `       select last_run_at, last_result from public.agent_registry where slug = '${USERNAME}';\n` +
    '  5. after a few hours, check whether anything actually drained it --\n' +
    '     a queue nobody claims is the same failure as an RPC nobody calls:\n' +
    '       select * from public.directive_throughput(7);\n' +
    '  6. if it is not what you want, turn it straight back off with the same\n' +
    '     update. Nothing it filed is load-bearing: unclaimed directives\n' +
    '     expire on their own and prune_expired_directives() clears them.'
  );
}

main().catch((e) => { console.error(e); process.exit(1); });
