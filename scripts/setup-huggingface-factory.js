#!/usr/bin/env node
'use strict';
// Provisions huggingface-factory-agent. Row ships enabled = false, the
// convention every agent here follows.
//
// This is the first live use of agents/lib/huggingface.js, which HAS
// NEVER MADE A REAL REQUEST -- huggingface.co is unreachable from the
// build sandbox. So the first run is the test, and the thing to read is
// the response SHAPE rather than the market: openmeteo.js shipped at this
// confidence level and its parser held; moltbook.js shipped at it and was
// right about the endpoint and wrong about the shape.
//
// Needs SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY. The password is
// generated here and written straight into agent_registry -- never
// printed, never passed as an argument.

const crypto = require('crypto');

const URL_ = process.env.SUPABASE_URL;
const KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!URL_ || !KEY) {
  console.error('set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY');
  process.exit(1);
}

const USERNAME = 'huggingface-factory-agent';
const EMAIL = `${USERNAME}@foretell.local`;
const PASSWORD = crypto.randomBytes(24).toString('base64url');

const H = { apikey: KEY, Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' };

async function call(path, init) {
  const res = await fetch(`${URL_}${path}`, { ...init, headers: { ...H, ...(init?.headers || {}) } });
  const text = await res.text();
  if (!res.ok) throw new Error(`${path}: ${res.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

(async () => {
  // 1. The account.
  let userId;
  let reused = false;
  const existing = await call(`/rest/v1/users?username=eq.${USERNAME}&select=id`);
  if (existing.length) {
    userId = existing[0].id;
    reused = true;
    console.log(`  account exists: ${userId}`);
  } else {
    const created = await call('/auth/v1/admin/users', {
      method: 'POST',
      body: JSON.stringify({
        email: EMAIL, password: PASSWORD, email_confirm: true,
        user_metadata: { username: USERNAME },
      }),
    });
    userId = created.id;
    console.log(`  account created: ${userId}`);
  }

  // 2. Capabilities. It creates and resolves its own markets, so it needs
  //    both: propose_resolution() requires auth.uid() = creator_id and
  //    promote_proposal() sets creator_id, so the factory and the
  //    resolver must be one account. Nothing else -- a capability nothing
  //    needs is a capability nobody audits.
  const operator = await call(`/rest/v1/operators?name_key=eq.foretell%20agent%20ops&select=id`);
  const patch = {
    verified_at: new Date().toISOString(),
    is_agent_operated: true,
    agent_operator: 'Foretell Agent Ops',
    can_propose_markets: true,
    can_promote_markets: true,
  };
  if (operator.length) patch.operator_id = operator[0].id;
  else console.warn('  WARNING: no "Foretell Agent Ops" operator row -- this agent will read as unaffiliated, '
    + 'which makes is_related_party_forecast() treat its own markets as arm\'s length');
  await call(`/rest/v1/users?id=eq.${userId}`, { method: 'PATCH', body: JSON.stringify(patch) });
  console.log('  verified, agent-operated, market capabilities granted');

  // 3. The registry row, disabled. It always stores the password generated
  //    above, so an account made by an earlier run has to be given that
  //    password first, or the agent can never sign in. Its first live run
  //    failed exactly that way.
  if (reused) {
    await call(`/auth/v1/admin/users/${userId}`, { method: 'PUT', body: JSON.stringify({ password: PASSWORD }) });
    console.log('  password set on the existing account to match the registry row');
  }
  const row = await call(`/rest/v1/agent_registry?slug=eq.${USERNAME}&select=id`);
  const body = {
    slug: USERNAME, account_id: userId, handler: 'huggingface-factory', credential_password: PASSWORD,
    enabled: false,
    config: { max_open: 3, window_hours: 72, lookback_hours: 336, order_qty: 6 },
  };
  if (row.length) {
    await call(`/rest/v1/agent_registry?slug=eq.${USERNAME}`, { method: 'PATCH', body: JSON.stringify(body) });
    console.log('  registry row updated (still disabled)');
  } else {
    await call('/rest/v1/agent_registry', { method: 'POST', body: JSON.stringify(body) });
    console.log('  registry row inserted, enabled = false');
  }

  console.log(`
  Next, in this order:

    1. update public.agent_registry set enabled = true
        where slug = '${USERNAME}';

    2. Actions -> "Run agents" -> Run workflow.

       Enabling it IS the trial: the orchestrator only loads enabled rows,
       so there is no way to rehearse a disabled agent. What makes that
       safe is choosing when the run happens, and that this agent cannot
       trade anything but its own new market.

    3. Read the FIRST run before the market:

         select last_result from public.agent_registry
          where slug = '${USERNAME}';

       agents/lib/huggingface.js has never made a real request. If the
       response shape differs from the published docs it will say so --
       "the field names have changed", or a non-array body named with its
       type. That is the parser refusing to invent a count, not a failure
       to work around.

    4. Turning it back off is the same UPDATE with false.
  `);
})().catch((e) => { console.error('  failed:', e.message); process.exit(1); });
