#!/usr/bin/env node
'use strict';
// Provisions cricket-factory-agent. Row ships enabled = false.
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

const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SPORTMONKS_API_TOKEN,
        CRICKETDATA_API_TOKEN } = process.env;
if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
  console.error('set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY');
  process.exit(1);
}
if (!SPORTMONKS_API_TOKEN) {
  console.error('set SPORTMONKS_API_TOKEN -- the free plan at sportmonks.com covers BBL, T20I');
  console.error('and CSA T20 Challenge, and the token goes into agent_registry.config.');
  process.exit(1);
}

if (!CRICKETDATA_API_TOKEN) {
  console.warn('  NOTE: no CRICKETDATA_API_TOKEN -- every resolution will settle on');
  console.warn('  Sportmonks alone and record cross_check: "unavailable". That is the');
  console.warn('  pre-existing behaviour, not a fault. A free key at cricketdata.org');
  console.warn('  (100 requests/day) adds an independent read of the number each market');
  console.warn('  settles on, and a disagreement then leaves the market open for a human');
  console.warn('  instead of paying out on a number one provider has wrong.\n');
}

const USERNAME = 'cricket-factory-agent';
const ALIAS = 'The Twelfth Man';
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
    can_propose_markets: true,
    can_promote_markets: true,
    alias: ALIAS,
  };
  if (op[0]?.id) patch.operator_id = op[0].id;
  else console.warn('  WARNING: no "Foretell Agent Ops" operator row -- this agent will read as '
    + "unaffiliated, so is_related_party_forecast() treats its own markets as arm's length");
  await api(`/rest/v1/users?id=eq.${userId}`, { method: 'PATCH', body: JSON.stringify(patch) });
  console.log('  verified, agent-operated, market capabilities granted');

  // Keyed on the REGISTRY ROW, not on whether the account was just
  // created -- a first run that creates the account and then fails would
  // otherwise skip this forever.
  const row = await api(`/rest/v1/agent_registry?slug=eq.${USERNAME}&select=id`);
  if (!row.length) {
    await api('/rest/v1/agent_registry', {
      method: 'POST', headers: { prefer: 'return=minimal' },
      body: JSON.stringify({
        slug: USERNAME, account_id: userId, handler: 'cricket-factory',
        credential_password: PASSWORD, enabled: false,
        config: {
          sportmonks_api_key: SPORTMONKS_API_TOKEN,
          // OPTIONAL second provider, used only as a settlement
          // cross-check. Absent, every resolution reads
          // cross_check: 'unavailable' and settles on Sportmonks alone --
          // which is exactly what happened before this existed, so
          // omitting it is a supported state rather than a degradation.
          ...(CRICKETDATA_API_TOKEN ? { cricketdata_api_key: CRICKETDATA_API_TOKEN } : {}),
          max_open: 4, order_qty: 6,
          sample_size: 20, min_sample: 8,
          min_lead_hours: 2, max_lead_hours: 72,
          // Left empty so the free tier's own league set applies. Narrow
          // it only if the feed returns leagues the plan cannot settle.
          league_ids: [],
          // Populated per team once a first run reports real fixture ids.
          // Without it the factory has no sample and correctly refuses to
          // price -- which is the honest first-run behaviour, not a bug.
          history_fixture_ids: {},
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

  THE FIRST RUN IS THE TEST OF THE PARSER, not of the market.
  agents/lib/cricket.js has never made a real request. Read last_result:

    select last_result from public.agent_registry
     where slug = '${USERNAME}';

    - "no data key (keys: ...)" means the response shape differs from
      Sportmonks' published docs; those keys are what to build against.
    - "too few to price a threshold" is the gate working, NOT a failure.
      history_fixture_ids starts empty, so the first run has no sample and
      correctly refuses to mint. Fill it from the fixtures the first run
      reports, then the second run prices properly.

  THE SETTLEMENT CROSS-CHECK, if CRICKETDATA_API_TOKEN is set:
  each resolution reads the first-innings total from a SECOND provider and
  compares. Three outcomes, and the third is the one that matters --
    agree       -> settles, and says so in the published evidence
    disagree    -> REFUSES, leaving the market open for a human
    unavailable -> settles on Sportmonks alone (an outage, a spent daily
                   quota, or a match it could not identify unambiguously)
  Treating "unavailable" as a disagreement would let one provider's outage
  freeze every cricket market, so it deliberately does not.

  It does NOT make cricket a two-sided category. Both the factory's read
  and cricket-signal's still come from Sportmonks, and
  scripts/test-handler-lanes.js is right not to count it. This closes a
  settlement risk, which is a different thing.

  WHY THIS MARKET AND NOT "WILL TEAM A BEAT TEAM B":
  a reported 5-9% of T20s end with NO RESULT, and a no-result is neither
  YES nor NO -- so a winner market cannot settle. A first-innings total
  can: if the innings was completed the runs are on the card, whatever
  the weather did afterwards. And when the innings was NEVER completed,
  this resolver leaves the market open for a human rather than settling
  on an absence. See docs/strategy-cricket.md.
  `);
})().catch((e) => { console.error(`  FAILED: ${e.message}`); process.exit(1); });
