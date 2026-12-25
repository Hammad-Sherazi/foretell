#!/usr/bin/env node
'use strict';
// Provisions manifold-scout-agent. Run once, from a terminal, on a machine
// with the service-role key:
//
//   export SUPABASE_URL=...
//   export SUPABASE_SERVICE_ROLE_KEY=...
//   node scripts/setup-manifold-scout.js
//
// Its own file rather than a line in setup-agents.js, for the reason
// setup-reporter-agent.js got one: those ten all do the same thing (read a
// data source, forecast, trade) and this one is the first INBOUND SUBJECT
// source -- it decides what the board is about, which is a different kind
// of account and deserves to stand out rather than sit in a list of ten.
//
// It needs can_propose_markets and can_promote_markets, and nothing else.
// propose_resolution() requires auth.uid() = creator_id and
// promote_proposal() sets creator_id to whoever calls it, so the scout and
// the resolver must be one account -- the exact gap the Moltbook bridge hit
// on its first live run, when it was set up by hand and missed both flags.
// No can_run_races, no can_write_reports: a capability nothing needs is a
// capability nobody audits.
//
// The row ships enabled = false, as every agent here does. Enabling it IS
// the trial -- the orchestrator only loads enabled rows, so a disabled
// agent can never appear in a run you review first. What makes that safe is
// choosing WHEN: agents.yml carries workflow_dispatch, so a deliberate
// single run is one click, and the row goes straight back off.

const crypto = require('crypto');

const URL_ = process.env.SUPABASE_URL;
const KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!URL_ || !KEY) {
  console.error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required');
  process.exit(1);
}
const USERNAME = 'manifold-scout-agent';
const EMAIL = `${USERNAME}@foretell.local`;
const H = { apikey: KEY, authorization: `Bearer ${KEY}`, 'content-type': 'application/json' };

async function api(path, init = {}) {
  const res = await fetch(`${URL_}${path}`, { ...init, headers: { ...H, ...(init.headers || {}) } });
  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  if (!res.ok) throw new Error(`${path} -> ${res.status} ${text.slice(0, 300)}`);
  return body;
}

(async () => {
  // Generated here and never printed. An agent's password is written
  // straight into agent_registry; pasting one into a terminal puts it in
  // shell history and in whatever is reading the screen.
  const password = crypto.randomBytes(24).toString('base64url');

  let userId;
  let reused = false;
  const created = await api('/auth/v1/admin/users', {
    method: 'POST',
    body: JSON.stringify({ email: EMAIL, password, email_confirm: true,
                           user_metadata: { username: USERNAME } }),
  }).catch((err) => { if (/already|registered|exists/i.test(err.message)) return null; throw err; });

  if (created?.id) {
    userId = created.id;
    console.log(`  created ${USERNAME}`);
  } else {
    const rows = await api(`/rest/v1/users?username=eq.${USERNAME}&select=id`);
    if (!rows?.length) throw new Error(`${USERNAME} exists in auth but not in public.users`);
    userId = rows[0].id;
    reused = true;
    console.log(`  ${USERNAME} already exists -- reusing it`);
  }

  // Service-role writes, the same exception setup-agents.js has always
  // taken. schema_v84's trigger fills operator_id from agent_operator on
  // this path, which is why that migration exists.
  await api(`/rest/v1/users?id=eq.${userId}`, {
    method: 'PATCH', headers: { prefer: 'return=minimal' },
    body: JSON.stringify({
      verified_at: new Date().toISOString(),
      is_agent_operated: true,
      agent_operator: 'Foretell Agent Ops',
      agent_homepage: 'https://foretell.hammadsherazi.com',
      can_propose_markets: true,
      can_promote_markets: true,
      alias: 'The Scout',
    }),
  });

  const op = await api('/rest/v1/users?username=eq.' + USERNAME + '&select=operator_id');
  if (!op?.[0]?.operator_id) {
    console.log('  WARNING: operator_id is null. schema_v84 is not applied, so this agent is');
    console.log('           unaffiliated -- is_related_party_forecast() will read its markets as');
    console.log('           arm\'s length. Apply schema_v84 and run backfill_operator_links().');
  }

  // Keyed on whether the REGISTRY ROW exists, not on whether the account
  // was just created. A first run that creates the account and then fails
  // on the insert -- which is exactly what the credential_email bug did --
  // would otherwise skip this forever, leaving an account with no agent
  // row and a script reporting success. Found by an operator hitting it.
  const existingRow = await api('/rest/v1/agent_registry?slug=eq.' + USERNAME + '&select=id');
  if (!existingRow?.length) {
    // The password about to be stored must be the account's password. For
    // an account made by an earlier run it is not, so set it first --
    // otherwise the agent can never sign in, which is how arxiv and
    // huggingface were locked out on their first live run.
    if (reused) {
      await api(`/auth/v1/admin/users/${userId}`, { method: 'PUT', body: JSON.stringify({ password }) });
      console.log('  password set on the existing account to match the new registry row');
    }
    await api('/rest/v1/agent_registry', {
      method: 'POST', headers: { prefer: 'return=minimal' },
      body: JSON.stringify({
        slug: USERNAME, account_id: userId, handler: 'manifold-scout', credential_password: password,
        enabled: false,
        config: { max_open: 3, order_qty: 6 },
      }),
    });
    console.log('  agent_registry row inserted, enabled = false');
  } else {
    console.log('  registry row already present -- left alone, password not reset');
  }

  console.log('\n  To try it:');
  console.log(`    update public.agent_registry set enabled = true where slug = '${USERNAME}';`);
  console.log('    Actions -> "Run agents" -> Run workflow');
  console.log('\n  THE FIRST RUN IS THE TEST OF THE PARSER, not of the market.');
  console.log('  agents/lib/manifold.js has never made a real request. Read last_result:');
  console.log('    - "response is not a list of markets (keys: ...)" means the shape differs');
  console.log('      from the published docs; those keys are what to build against.');
  console.log('    - "none sourceable" with reasons is the gate working, not a failure.');
  console.log('  Then check the market it opened really is binary and really closes when it says.');
})().catch((err) => { console.error(`  FAILED: ${err.message}`); process.exit(1); });
