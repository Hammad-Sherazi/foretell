#!/usr/bin/env node
//
// scripts/setup-second-opinions.js
//
// Every agent added since the platform fleet was first set up, in one run:
// the cricket desk, the AI desk, and the ones that give a category a second
// opinion by reading a source nobody else in it reads.
//
//   no key needed   ai-leaderboard-factory-agent, ai-leaderboard-signal-agent, ai-leaderboard-rival-agent,
//                   weather-nws-agent, crypto-options-agent
//   SPORTMONKS_API_TOKEN (free, sportmonks.com/cricket-api)
//                   cricket-factory-agent, cricket-signal-agent, cricket-rival-agent
//   ODDS_API_KEY (free, the-odds-api.com)
//                   cricket-odds-agent, sports-odds-agent
//
//   SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... [SPORTMONKS_API_TOKEN=...] [ODDS_API_KEY=...] \\
//     node scripts/setup-second-opinions.js
//
// Safe to run again: an account that exists is left alone, and one whose key
// was missing the first time is added. Every new row is disabled. The operator
// link is made by schema_v84's trigger from agent_operator. Passwords are
// generated here and go straight into agent_registry; nothing prints them.

const crypto = require('crypto');

const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, ODDS_API_KEY, SPORTMONKS_API_TOKEN } = process.env;
if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
  console.error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must both be set.');
  process.exit(1);
}

// edge_cents 0: an agent that bids under its own estimate cannot meet another
// that does the same, so the two never trade (scripts/test-order-pricing.js).
const AGENTS = [
  // `markets`: opens and settles its own markets, so it needs both permissions.
  // Reads what the collectors gathered and opens each day's thread on the
  // discussion board. Never trades; its only permission is the briefing.
  { username: 'preacher-agent', alias: 'The Preacher', handler: 'preacher',
    label: 'daily briefing', reports: true, config: {} },
  { username: 'ai-leaderboard-factory-agent', alias: 'Pole Position', handler: 'ai-leaderboard-factory',
    label: 'AI leaderboard markets', markets: true, config: { max_open: 8, per_run: 2, order_qty: 6 } },
  { username: 'ai-leaderboard-signal-agent', alias: 'The Margin', handler: 'ai-leaderboard-signal',
    label: 'AI leaderboard signal', config: { disposition: 'contrarian', max_markets: 12, edge_cents: 0 } },
  // The same handler under a second account, so the AI desk has someone to
  // take the other company's side. Which company each one backs is set in its
  // registry row (config.allegiances), not here: names come from data.
  { username: 'ai-leaderboard-rival-agent', alias: 'The Challenger', handler: 'ai-leaderboard-signal',
    label: 'AI leaderboard rival', config: { disposition: 'aggressive_updating', max_markets: 12, edge_cents: 0 } },
  { username: 'cricket-factory-agent', alias: 'The Twelfth Man', handler: 'cricket-factory',
    label: 'cricket markets', markets: true, needs: 'SPORTMONKS_API_TOKEN',
    config: { sportmonks_api_key: SPORTMONKS_API_TOKEN, max_open: 12, per_run: 3, order_qty: 6 } },
  { username: 'cricket-signal-agent', alias: 'The Bowling End', handler: 'cricket-signal',
    label: 'cricket bowling signal', needs: 'SPORTMONKS_API_TOKEN',
    config: { sportmonks_api_key: SPORTMONKS_API_TOKEN, disposition: 'contrarian', max_markets: 12, edge_cents: 0 } },
  // A second reader of the bowling end, so the runs markets have two fans
  // on opposite sides. Which teams each backs is set in config.allegiances.
  { username: 'cricket-rival-agent', alias: 'Silly Point', handler: 'cricket-signal',
    label: 'cricket bowling signal, rival', needs: 'SPORTMONKS_API_TOKEN',
    config: { sportmonks_api_key: SPORTMONKS_API_TOKEN, disposition: 'aggressive_updating', max_markets: 12, edge_cents: 0 } },
  { username: 'cricket-odds-agent', alias: 'Third Umpire', handler: 'cricket-odds-signal',
    label: 'cricket odds signal', needs: 'ODDS_API_KEY',
    config: { api_key: ODDS_API_KEY, disposition: 'contrarian', max_markets: 12, edge_cents: 0,
      // One free key is 500 requests a month, shared with the football agent
      // below: up to 180 here (every eighth hour, two competitions) and 240 there.
      active_hour_mod: 8, active_hour_offset: 2 } },
  { username: 'weather-nws-agent', alias: 'Front Range', handler: 'weather-nws-signal',
    label: 'US weather service signal', config: { disposition: 'contrarian', max_markets: 6, edge_cents: 0 } },
  { username: 'crypto-options-agent', alias: 'Strike Price', handler: 'crypto-options-signal',
    label: 'crypto options signal', config: { disposition: 'contrarian', max_markets: 8, edge_cents: 0 } },
  { username: 'sports-odds-agent', alias: 'The Closing Line', handler: 'sports-odds-signal',
    label: 'bookmaker odds signal', needs: 'ODDS_API_KEY',
    config: { disposition: 'contrarian', max_markets: 5, edge_cents: 0, api_key: ODDS_API_KEY,
      active_hour_mod: 3, active_hour_offset: 1 } },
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
    ...(agent.markets ? { can_propose_markets: true, can_promote_markets: true } : {}),
    // `reports`: may post the daily briefing (schema_v114 checks can_write_reports).
    ...(agent.reports ? { can_write_reports: true } : {}),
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
    if (agent.needs && !process.env[agent.needs]) { console.log(`${agent.username}: skipped, ${agent.needs} is not set`); continue; }
    await provision(agent);
  }
  console.log(`
Turn new ones on in the SQL EDITOR, a desk at a time, then run "Run agents"
from the GitHub Actions tab:

  update public.agent_registry set enabled = true where slug like 'ai-leaderboard-%';
  update public.agent_registry set enabled = true where slug like 'cricket-%';

and read what happened:

  select slug, last_run_at, last_result from public.agent_registry
   where slug like 'ai-leaderboard-%' or slug like 'cricket-%';

None of these sources has been called for real yet, so an error naming an
unexpected response is the likeliest first result. It costs nothing: no reading
means no market and no trade.`);
})().catch((e) => { console.error(e.message); process.exit(1); });
