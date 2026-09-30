#!/usr/bin/env node
// scripts/test-v4-v5-live.js
//
// Live reconciliation for the two things AGENTS.md has flagged as "not yet
// exercised against a live DB" since schema_v4/v5 shipped:
//   - v4 abuse detection: record_signup_fingerprint(), scan_for_automation()
//   - v5 agent pipeline: propose_market -> promote_proposal/reject_proposal,
//     recommend_action -> decide_recommendation, admin_set_capability
//
// Same discipline as every other live reconciliation in this project
// (v15-v25, all documented in AGENTS.md): real accounts, real RPC calls
// through PostgREST with real bearer tokens (never service-role
// impersonation for the calls actually being tested -- these functions
// check auth.uid()/capability flags, and a service-role call bypasses
// that check entirely, which would prove nothing), asserted against
// actual returned/read state. Everything this script creates is prefixed
// `livetest-<runId>-` and cleaned up at the end, success or failure.
//
// ONE THING IS GENUINELY MANUFACTURED, not naturally exercised:
// scan_for_automation()'s two branches need either 5 daily claims spaced
// 20h+ apart (claim_daily()'s real cooldown -- 4+ days to do for real) or
// an account genuinely 7+ days old. Neither fits in one run, so this
// script inserts synthetic `grants` rows directly (same shape claim_daily
// itself would leave) and backdates one throwaway account's created_at --
// same "manufacture a real scenario" approach already used live for the
// v22 badges reconciliation (which traded a market to 20/80 rather than
// waiting for organic price movement). It's testing the SQL logic against
// real data shaped the way the real thing would eventually shape it, not
// a mocked call. Flagged clearly in the output when it runs.
//
// NOTE: scan_for_automation() is NOT scoped to this script's test
// accounts -- it evaluates every account on the platform every time it's
// called. Running it live may also flag real accounts that happen to
// independently match either pattern (e.g. a genuine daily player who
// checks in at a consistent time). That's expected, documented v4
// behavior (advisory signals only, reviewed by a human, never auto-
// punishing) and not something this script introduces -- but the admin
// abuse queue may show a few new rows after this runs that aren't test
// artifacts. Also worth knowing, noticed while writing this: the
// function has no dedup, so calling it more than once (this script only
// calls it once) inserts a fresh duplicate signal for every still-
// qualifying account each time -- true in production too, now visible
// via schema_v28's cron_health() since scan_for_automation runs nightly.
//
// Required env vars:
//   SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY
//   APP_VERIFY_SECRET  -- must match public._app_secrets.verify_secret
//                         (the same value api/verify.js uses in prod)
// Optional:
//   ADMIN_EMAIL, ADMIN_PASSWORD -- your own is_admin account's real
//     login. Without these, the recommend_action -> decide_recommendation
//     approval loop stops short of the actual admin action and prints
//     manual instructions instead (approve it in the live AdminPanel).
//     Only ever set these in your own shell for this one run -- don't
//     commit them, don't leave them exported.
//
// Usage: node scripts/test-v4-v5-live.js

const crypto = require('crypto');

const {
  SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY,
  APP_VERIFY_SECRET, ADMIN_EMAIL, ADMIN_PASSWORD,
} = process.env;

if (!SUPABASE_URL || !SUPABASE_ANON_KEY || !SUPABASE_SERVICE_ROLE_KEY || !APP_VERIFY_SECRET) {
  console.error('Missing one of SUPABASE_URL / SUPABASE_ANON_KEY / SUPABASE_SERVICE_ROLE_KEY / APP_VERIFY_SECRET in the environment.');
  console.error('APP_VERIFY_SECRET must match the value already in public._app_secrets (key = \'verify_secret\').');
  process.exit(1);
}

const serviceHeaders = {
  'Content-Type': 'application/json',
  apikey: SUPABASE_SERVICE_ROLE_KEY,
  Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
};

const runId = Date.now().toString(36);
const results = [];
const created = { users: [], markets: [] };

function record(name, pass, detail) {
  results.push({ name, pass });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? ' -- ' + detail : ''}`);
}

async function restGet(path) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, { headers: serviceHeaders });
  const text = await r.text();
  if (!r.ok) throw new Error(`GET ${path}: ${text}`);
  return text ? JSON.parse(text) : [];
}
async function restPatch(path, body) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    method: 'PATCH', headers: { ...serviceHeaders, Prefer: 'return=representation' }, body: JSON.stringify(body),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`PATCH ${path}: ${text}`);
  return text ? JSON.parse(text) : [];
}
async function restInsert(path, body) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    method: 'POST', headers: { ...serviceHeaders, Prefer: 'return=representation' }, body: JSON.stringify(body),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`POST ${path}: ${text}`);
  return text ? JSON.parse(text) : [];
}
async function restDeleteWhereIn(path, column, ids) {
  if (!ids.length) return;
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${path}?${column}=in.(${ids.join(',')})`, {
    method: 'DELETE', headers: { ...serviceHeaders, Prefer: 'return=minimal' },
  });
  if (!r.ok) throw new Error(`DELETE ${path} where ${column} in (...): ${await r.text()}`);
}

async function createTestUser(role) {
  const username = `livetest-${runId}-${role}`;
  const password = crypto.randomBytes(18).toString('base64url');
  const email = `${username}@foretell.local`;
  const r = await fetch(`${SUPABASE_URL}/auth/v1/admin/users`, {
    method: 'POST', headers: serviceHeaders,
    body: JSON.stringify({ email, password, email_confirm: true, user_metadata: { username } }),
  });
  const data = await r.json();
  if (!r.ok) throw new Error(`create auth user ${username}: ${JSON.stringify(data)}`);
  created.users.push(data.id);
  await new Promise((res) => setTimeout(res, 400)); // let handle_new_user()'s trigger land
  return { id: data.id, username, email, password };
}

async function signIn(email, password) {
  const r = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=password`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', apikey: SUPABASE_ANON_KEY },
    body: JSON.stringify({ email, password }),
  });
  const data = await r.json();
  if (!data.access_token) throw new Error(`sign-in failed for ${email}: ${JSON.stringify(data)}`);
  return { 'Content-Type': 'application/json', apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${data.access_token}` };
}

async function rpc(headers, fn, args = {}) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${fn}`, { method: 'POST', headers, body: JSON.stringify(args) });
  const text = await r.text();
  if (!r.ok) throw new Error(text);
  return text ? JSON.parse(text) : null;
}

async function testSignupFingerprint() {
  console.log('\n--- v4: record_signup_fingerprint (signup velocity) ---');
  const fingerprint = `livetest-fp-${runId}`;
  const accounts = [];
  for (let i = 0; i < 5; i++) accounts.push(await createTestUser(`fp${i}`));

  for (let i = 0; i < 4; i++) {
    await rpc(serviceHeaders, 'record_signup_fingerprint', {
      p_user_id: accounts[i].id, p_fingerprint: fingerprint, p_secret: APP_VERIFY_SECRET,
    });
  }
  const ids = accounts.slice(0, 4).map((a) => a.id).join(',');
  const before = await restGet(`abuse_signals?kind=eq.signup_velocity&user_id=in.(${ids})`);
  record('4 signups sharing a fingerprint -- no signal yet', before.length === 0, `${before.length} row(s)`);

  await rpc(serviceHeaders, 'record_signup_fingerprint', {
    p_user_id: accounts[4].id, p_fingerprint: fingerprint, p_secret: APP_VERIFY_SECRET,
  });
  const after = await restGet(`abuse_signals?kind=eq.signup_velocity&user_id=eq.${accounts[4].id}`);
  record('5th signup on the same fingerprint fires signup_velocity', after.length === 1, after[0]?.detail);

  try {
    await rpc(serviceHeaders, 'record_signup_fingerprint', {
      p_user_id: accounts[0].id, p_fingerprint: fingerprint, p_secret: 'definitely-wrong-secret',
    });
    record('a wrong secret is rejected', false, 'call unexpectedly succeeded');
  } catch (e) {
    record('a wrong secret is rejected', /invalid secret/i.test(e.message), e.message);
  }
}

async function testScanForAutomation() {
  console.log('\n--- v4: scan_for_automation (manufactured scenario -- see file header) ---');
  const scripted = await createTestUser('scripted');
  const farmer = await createTestUser('farmer');

  // scripted_claims: >=5 daily grants inside 14 days, <120s time-of-day stddev.
  const base = new Date(); base.setUTCHours(9, 0, 0, 0);
  await restInsert('grants', [1, 2, 3, 4, 5].map((daysAgo) => ({
    user_id: scripted.id, amount: 500, kind: 'daily', note: 'livetest synthetic grant',
    created_at: new Date(base.getTime() - daysAgo * 86400000 + (daysAgo % 2) * 30000).toISOString(),
  })));

  // claim_only: account >7 days old, >=5 grants, zero trades (naturally true -- throwaway never trades).
  await restPatch(`users?id=eq.${farmer.id}`, { created_at: new Date(Date.now() - 10 * 86400000).toISOString() });
  await restInsert('grants', [1, 2, 3, 4, 5, 6].map((daysAgo) => ({
    user_id: farmer.id, amount: 500, kind: 'daily', note: 'livetest synthetic grant',
    created_at: new Date(Date.now() - daysAgo * 86400000).toISOString(),
  })));

  const flagged = await rpc(serviceHeaders, 'scan_for_automation');
  console.log(`scan_for_automation() flagged ${flagged} account(s) platform-wide this run (includes any real accounts that independently qualify -- see the file header note).`);

  const scriptedSignal = await restGet(`abuse_signals?kind=eq.scripted_claims&user_id=eq.${scripted.id}`);
  record('scripted_claims fires for low-variance claim timing', scriptedSignal.length > 0, scriptedSignal[0]?.detail);

  const farmerSignal = await restGet(`abuse_signals?kind=eq.claim_only&user_id=eq.${farmer.id}`);
  record('claim_only fires for a >7-day account with grants and zero trades', farmerSignal.length > 0, farmerSignal[0]?.detail);
}

async function testProposalPipeline() {
  console.log('\n--- v5: propose_market / promote_proposal / reject_proposal ---');
  const proposer = await createTestUser('proposer');
  const promoter = await createTestUser('promoter');
  const bystander = await createTestUser('bystander'); // no capability flags at all

  await restPatch(`users?id=eq.${proposer.id}`, { can_propose_markets: true });
  await restPatch(`users?id=eq.${promoter.id}`, { can_promote_markets: true });

  const proposerAuth = await signIn(proposer.email, proposer.password);
  const promoterAuth = await signIn(promoter.email, promoter.password);
  const bystanderAuth = await signIn(bystander.email, bystander.password);

  try {
    await rpc(bystanderAuth, 'propose_market', { p_question: `[livetest ${runId}] should never be created` });
    record('propose_market rejects an unauthorized account', false, 'call unexpectedly succeeded');
  } catch (e) {
    record('propose_market rejects an unauthorized account', /not authorized to propose/i.test(e.message), e.message);
  }

  const proposal = await rpc(proposerAuth, 'propose_market', {
    p_question: `[livetest ${runId}] will this proposal promote cleanly?`,
    p_description: 'synthetic proposal from scripts/test-v4-v5-live.js',
  });
  record('propose_market creates a pending proposal', proposal?.status === 'pending', proposal?.id);

  try {
    await rpc(bystanderAuth, 'promote_proposal', { p_proposal_id: proposal.id });
    record('promote_proposal rejects an unauthorized account', false, 'call unexpectedly succeeded');
  } catch (e) {
    record('promote_proposal rejects an unauthorized account', /not authorized to promote/i.test(e.message), e.message);
  }

  const market = await rpc(promoterAuth, 'promote_proposal', { p_proposal_id: proposal.id });
  created.markets.push(market.id);
  record('promote_proposal creates a real market with the promoter as creator', market?.creator_id === promoter.id, market?.id);

  const [proposalAfter] = await restGet(`market_proposals?id=eq.${proposal.id}&select=status,promoted_market_id`);
  record('the proposal flips to promoted and links the new market',
    proposalAfter?.status === 'promoted' && proposalAfter?.promoted_market_id === market.id, JSON.stringify(proposalAfter));

  try {
    await rpc(promoterAuth, 'promote_proposal', { p_proposal_id: proposal.id });
    record('promoting an already-reviewed proposal is rejected', false, 'call unexpectedly succeeded');
  } catch (e) {
    record('promoting an already-reviewed proposal is rejected', /already reviewed/i.test(e.message), e.message);
  }

  const proposal2 = await rpc(proposerAuth, 'propose_market', { p_question: `[livetest ${runId}] will this proposal be rejected cleanly?` });
  try {
    await rpc(bystanderAuth, 'reject_proposal', { p_proposal_id: proposal2.id });
    record('reject_proposal rejects an unauthorized account', false, 'call unexpectedly succeeded');
  } catch (e) {
    record('reject_proposal rejects an unauthorized account', /not authorized to review/i.test(e.message), e.message);
  }
  const rejected = await rpc(promoterAuth, 'reject_proposal', { p_proposal_id: proposal2.id, p_reason: 'synthetic test rejection' });
  record('reject_proposal marks the proposal rejected', rejected?.status === 'rejected', rejected?.id);

  return { bystanderAuth };
}

async function testRecommendations(bystanderAuth) {
  console.log('\n--- v5: recommend_action / decide_recommendation / admin_set_capability ---');
  const filer = await createTestUser('filer');
  const target = await createTestUser('target');
  await restPatch(`users?id=eq.${filer.id}`, { can_assist_admin: true });
  const filerAuth = await signIn(filer.email, filer.password);

  try {
    await rpc(bystanderAuth, 'recommend_action', {
      p_target_type: 'user', p_target_id: target.id, p_action: 'restrict_user', p_reason: 'should be rejected -- no capability',
    });
    record('recommend_action rejects an unauthorized account', false, 'call unexpectedly succeeded');
  } catch (e) {
    record('recommend_action rejects an unauthorized account', /not authorized to file recommendations/i.test(e.message), e.message);
  }

  const rec = await rpc(filerAuth, 'recommend_action', {
    p_target_type: 'user', p_target_id: target.id, p_action: 'restrict_user',
    p_reason: `synthetic test recommendation, run ${runId}`,
  });
  record('recommend_action files a pending recommendation', rec?.status === 'pending', rec?.id);

  try {
    await rpc(filerAuth, 'decide_recommendation', { p_id: rec.id, p_approve: true });
    record('decide_recommendation rejects a non-admin caller', false, 'call unexpectedly succeeded');
  } catch (e) {
    record('decide_recommendation rejects a non-admin caller', /admin only/i.test(e.message), e.message);
  }

  if (ADMIN_EMAIL && ADMIN_PASSWORD) {
    const adminAuth = await signIn(ADMIN_EMAIL, ADMIN_PASSWORD);

    const decided = await rpc(adminAuth, 'decide_recommendation', { p_id: rec.id, p_approve: true });
    record('admin approval flips status to approved', decided?.status === 'approved', decided?.id);

    const [targetAfter] = await restGet(`users?id=eq.${target.id}&select=restricted_until`);
    record('approving a restrict_user recommendation actually restricts the target', !!targetAfter?.restricted_until, targetAfter?.restricted_until);

    try {
      await rpc(adminAuth, 'decide_recommendation', { p_id: rec.id, p_approve: true });
      record('re-deciding an already-decided recommendation is rejected', false, 'call unexpectedly succeeded');
    } catch (e) {
      record('re-deciding an already-decided recommendation is rejected', /already decided/i.test(e.message), e.message);
    }

    const granted = await rpc(adminAuth, 'admin_set_capability', {
      p_user_id: filer.id, p_capability: 'propose_markets', p_value: true, p_label: 'livetest grant',
    });
    record('admin_set_capability grants a capability', granted?.can_propose_markets === true);
    const revoked = await rpc(adminAuth, 'admin_set_capability', {
      p_user_id: filer.id, p_capability: 'propose_markets', p_value: false,
    });
    record('admin_set_capability revokes a capability', revoked?.can_propose_markets === false);
  } else {
    console.log('\n>>> ADMIN_EMAIL / ADMIN_PASSWORD not set -- stopping short of the live admin actions.');
    console.log('>>> There is nothing to finish by hand: cleanup() runs right after this and deletes the');
    console.log(`>>> recommendation and its target/filer accounts (livetest-${runId}-*) regardless, so`);
    console.log('>>> approving it in AdminPanel is not possible after this run exits. To actually exercise');
    console.log('>>> the approval -> admin_restrict_user path live, re-run this script with ADMIN_EMAIL/');
    console.log('>>> ADMIN_PASSWORD set to your own is_admin account\'s login.');
  }
}

async function cleanup() {
  console.log(`\n--- cleaning up ${created.users.length} throwaway account(s) and ${created.markets.length} market(s) ---`);
  try {
    await restDeleteWhereIn('agent_recommendations', 'agent_id', created.users);
    await restDeleteWhereIn('agent_recommendations', 'target_id', created.users);
    await restDeleteWhereIn('market_proposals', 'proposed_by', created.users);
    await restDeleteWhereIn('markets', 'id', created.markets);
    await restDeleteWhereIn('abuse_signals', 'user_id', created.users);
    await restDeleteWhereIn('rate_events', 'user_id', created.users);
    await restDeleteWhereIn('grants', 'user_id', created.users);

    for (const id of created.users) {
      const r = await fetch(`${SUPABASE_URL}/auth/v1/admin/users/${id}`, { method: 'DELETE', headers: serviceHeaders });
      if (!r.ok) console.error(`  could not delete auth user ${id}: ${await r.text()}`);
    }
    console.log('cleanup done.');
  } catch (e) {
    console.error(`cleanup hit an error: ${e.message}`);
    console.error(`Any leftovers are prefixed "livetest-${runId}-" -- safe to remove by hand via`);
    console.error(`  select id, username from public.users where username like 'livetest-${runId}-%';`);
    console.error('then delete each via the Supabase Auth dashboard (cascades to public.users).');
  }
}

async function main() {
  console.log(`=== v4/v5 live reconciliation, run ${runId} ===`);
  try {
    await testSignupFingerprint();
    await testScanForAutomation();
    const { bystanderAuth } = await testProposalPipeline();
    await testRecommendations(bystanderAuth);
  } finally {
    await cleanup();
  }

  const failed = results.filter((r) => !r.pass);
  console.log(`\n=== ${results.length - failed.length}/${results.length} passed ===`);
  if (failed.length > 0) {
    console.log('Failed:');
    for (const f of failed) console.log(`  - ${f.name}`);
    process.exit(1);
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
