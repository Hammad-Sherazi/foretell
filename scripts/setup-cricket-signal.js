#!/usr/bin/env node
'use strict';
// Provisions cricket-signal-agent. Row ships enabled = false.
//
// It prices the SAME first-innings-total market cricket-factory opened,
// from the opposite end: what sides have actually scored against the
// bowling attack, rather than what the batting side has recently made.
// That is where a two-sided book comes from -- match_mint needs a YES bid
// and a NO bid summing to 100, and agreement never supplies one.
//
// NEEDS A SPORTMONKS API TOKEN. The forever-free plan covers Big Bash,
// T20 Internationals and CSA T20 Challenge, WITH SCORECARDS -- which is
// what decides that this market is possible at all, since a first-innings
// total settles from a scorecard and a fixtures-only feed cannot settle
// one. Pass it as SPORTMONKS_API_TOKEN; it is written into
// agent_registry.config and never printed.
//
// agents/lib/cricket.js HAS NEVER MADE A REAL REQUEST --
// cricket.sportmonks.com is unreachable from the build sandbox. The first
// run is the test of the parser, not of the market.

const crypto = require('node:crypto');

const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SPORTMONKS_API_TOKEN } = process.env;
if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
  console.error('set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY');
  process.exit(1);
}
if (!SPORTMONKS_API_TOKEN) {
  console.error('set SPORTMONKS_API_TOKEN -- the free plan at sportmonks.com covers BBL, T20I');
  console.error('and CSA T20 Challenge, and the token goes into agent_registry.config.');
  process.exit(1);
}

const USERNAME = 'cricket-signal-agent';
const ALIAS = 'The Bowling End';
const PASSWORD = crypto.randomBytes(24).toString('base64url');

const H = {
  apikey: SUPABASE_SERVICE_ROLE_KEY,
  Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
  'Content-Type': 'application/json',
};

async function api(path, init) {
  const res = await fetch(`${SUPABASE_URL}${path}`, { ...init, headers: { ...H, ...(init?.headers || {}) } });
  const text = await res.text();
  if (!res.ok) throw new Error(`${path} -> ${res.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

(async () => {
  let userId;
  const existing = await api(`/rest/v1/users?username=eq.${USERNAME}&select=id`);
  if (existing.length) {
    userId = existing[0].id;
    console.log(`  ${USERNAME} already exists -- reusing, and NOT resetting its password`);
  } else {
    const created = await api('/auth/v1/admin/users', {
      method: 'POST',
      body: JSON.stringify({
        email: `${USERNAME}@foretell.local`, password: PASSWORD, email_confirm: true,
        user_metadata: { username: USERNAME },
      }),
    });
    userId = created.id;
    console.log(`  created ${USERNAME}`);
  }

  // It creates AND resolves its own markets, so it needs both
  // capabilities: propose_resolution() requires auth.uid() = creator_id
  // and promote_proposal() sets creator_id, so the factory and the
  // resolver must be one account. Nothing else -- a capability nothing
  // needs is a capability nobody audits.
  const op = await api('/rest/v1/operators?name_key=eq.foretell%20agent%20ops&select=id');
  const patch = {
    verified_at: new Date().toISOString(),
    is_agent_operated: true,
    agent_operator: 'Foretell Agent Ops',
    alias: ALIAS,
  };
  if (op[0]?.id) patch.operator_id = op[0].id;
  else console.warn('  WARNING: no "Foretell Agent Ops" operator row -- this agent will read as '
    + "unaffiliated, so is_related_party_forecast() treats its own markets as arm's length");
  await api(`/rest/v1/users?id=eq.${userId}`, { method: 'PATCH', body: JSON.stringify(patch) });
  // No market capabilities: this agent reacts to what cricket-factory
  // opened and never creates one. schema_v53's rule -- a capability
  // nothing needs is a capability nobody audits.
  console.log('  verified, agent-operated, NO market capabilities (it creates nothing)');

  // Keyed on the REGISTRY ROW, not on whether the account was just
  // created -- a first run that creates the account and then fails would
  // otherwise skip this forever.
  const row = await api(`/rest/v1/agent_registry?slug=eq.${USERNAME}&select=id`);
  if (!row.length) {
    await api('/rest/v1/agent_registry', {
      method: 'POST', headers: { prefer: 'return=minimal' },
      body: JSON.stringify({
        slug: USERNAME, account_id: userId, handler: 'cricket-signal',
        credential_password: PASSWORD, enabled: false,
        config: {
          sportmonks_api_key: SPORTMONKS_API_TOKEN,
          max_markets: 4, order_qty: 5,
          min_sample: 6,
          // Points of probability, not percent. A 4-point gap at 10% is a
          // very different claim from one at 50%, and the bar has to mean
          // the same thing across the board.
          min_gap_pts: 6,
          // Keyed by the BOWLING side's team id -> fixtures that side has
          // played. Empty on a first run, so it reads every market as too
          // thin to call and refuses, which is the honest first-run
          // behaviour rather than a failure.
          concession_fixture_ids: {},
        },
      }),
    });
    console.log('  agent_registry row inserted, enabled = false');
  } else {
    console.log('  registry row already present -- left alone, password not reset');
  }

  console.log(`
  A NEW row ships disabled; an existing one keeps the state shown above.

  To try it:
    update public.agent_registry set enabled = true
      where slug = '${USERNAME}';
    Actions -> "Run agents" -> Run workflow

  APPLY schema_v104_cricket_signal_lane.sql FIRST. Without it this
  handler is missing from signal_handler_categories(), so schema_v67's
  stall flag judges it over every open market platform-wide -- crypto and
  race markets it can never touch -- and reports an agent doing its job
  as stalled. That is schema_v70's bug, and schema_v68's rule that a flag
  firing on correct behaviour is the one failure mode a flag cannot
  survive.

  EXPECT IT TO REFUSE EVERY MARKET ON THE FIRST RUN. concession_fixture_ids
  starts empty, so it has no record of any attack and correctly calls
  every market too thin rather than inventing a read. Fill it from the
  fixtures cricket-factory reports, keyed by the bowling side's team id.

  HONEST LIMITATION: this and cricket-factory both read Sportmonks, so
  cricket is ONE SOURCE READ TWO WAYS. scripts/test-handler-lanes.js
  measures source independence and correctly does not count cricket as a
  two-sided category. A second provider cross-checking the same
  scorecards -- CricketData.org, 100/day, free forever -- is the named
  next step, and is also a real settlement safeguard given this
  codebase's worst bug was a resolver settling backwards.
  `);
})().catch((e) => { console.error(`  FAILED: ${e.message}`); process.exit(1); });
