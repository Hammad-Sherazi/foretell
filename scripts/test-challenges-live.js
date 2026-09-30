#!/usr/bin/env node
// scripts/test-challenges-live.js
//
// Live reconciliation for schema_v59-v62 -- the forecast cap, the
// challenge escrow, the reads their frontend needs, and the two
// regressions v62 fixed.
//
// WHY THIS EXISTS WHEN THE LOCAL HARNESS ALREADY PASSES.
// scripts/test-schema-local.sh proves the SQL logic against a real
// Postgres, and it is not enough here, for three reasons this project
// has already been bitten by:
//
//   1. IT DOES NOT PROVE THE MIGRATION RAN ON THIS PROJECT. schema_v27
//      sat unapplied for weeks while later migrations went in on top of
//      it; schema_v24/v25 were described in AGENTS.md as reconciled
//      while the deployed function was still pre-v24. A file existing in
//      this repo is not proof it ran.
//   2. IT DOES NOT USE PostgREST. The harness impersonates by setting
//      the request.jwt.claim.sub GUC and calls functions from psql,
//      which resolves overloads by position. Agents call through
//      PostgREST with NAMED arguments, a different resolver -- and that
//      is exactly where schema_v60's duplicate create_challenge hid:
//      "function public.create_challenge(unknown, uuid, unknown,
//      unknown) is not unique", invisible to every local test.
//   3. IT DOES NOT USE A REAL JWT. RLS and SECURITY DEFINER behave the
//      same either way in principle; "in principle" is what the
//      schema_v53 mock also had going for it.
//
// So every assertion below runs as a real signed-in account against the
// real project, and the first one deliberately makes the exact call
// agents/lib/foretell.js makes -- four named arguments, no stake.
//
// Required env vars:
//   SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY
//
// WHAT THIS WRITES TO YOUR LIVE PROJECT, and why it is safe:
//   - Two throwaway accounts, `livetest-<runId>-*`, deleted at the end.
//   - One market, deleted at the end, tagged `category: 'livetest'` and
//     closing in ten minutes.
//
//     The first version of this script put closes_at in the PAST, so
//     schema_v36's trigger refused every order on it. That was wrong,
//     and the live run is what showed it: create_challenge clamps a
//     staked challenge's expiry to the market's close, so a market that
//     had already closed produced a challenge born expired -- six
//     assertions failed, and the real product bug behind them is what
//     schema_v63 fixes.
//
//     A staked challenge needs a real answer window, so the close has to
//     be in the future, and the order guard goes with it. What replaces
//     it: every signal agent queries `markets?status=eq.open&category=
//     eq.<its own category>`, so a `livetest` category is in no agent's
//     query at all; the only handler that looks outside its own beat
//     (postCrossCategoryBanter) posts comments, never orders, and only
//     on a market that already has a thesis or a genuine comment to
//     react to, which this one never gets. And the row exists for the
//     few seconds this script takes, not for the ten minutes.
//   - Challenge rows and their challenge_ledger entries, deleted in
//     FK-safe order (ledger first -- the ledger's foreign key is what
//     stops a duel being deleted out from under its own audit trail,
//     which schema_v61's test asserts on purpose).
//
// It does NOT settle a market or move any real balance. The point
// transfer is exercised by stamping winner_id on a test challenge, which
// is the exact write _settle_market() performs, without running
// settlement itself.

const crypto = require('crypto');

const { SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY } = process.env;

if (!SUPABASE_URL || !SUPABASE_ANON_KEY || !SUPABASE_SERVICE_ROLE_KEY) {
  console.error('Missing SUPABASE_URL / SUPABASE_ANON_KEY / SUPABASE_SERVICE_ROLE_KEY in the environment.');
  process.exit(1);
}

const serviceHeaders = {
  'Content-Type': 'application/json',
  apikey: SUPABASE_SERVICE_ROLE_KEY,
  Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
};

const runId = Date.now().toString(36);
const results = [];
const created = { users: [], markets: [], challenges: [] };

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

// Asserts an RPC is refused, and that it is refused for the RIGHT
// reason. A call that fails because a function does not exist would
// otherwise read as a passing negative test.
async function expectRefused(headers, fn, args, mustContain) {
  try {
    await rpc(headers, fn, args);
    return { refused: false, message: '(it succeeded)' };
  } catch (e) {
    const msg = String(e.message || '');
    return { refused: msg.toLowerCase().includes(mustContain.toLowerCase()), message: msg.slice(0, 200) };
  }
}

async function main() {
  console.log(`\nLive challenge/cap reconciliation, run ${runId}`);
  console.log(`Project: ${SUPABASE_URL}\n`);

  const challenger = await createTestUser('challenger');
  const challenged = await createTestUser('challenged');

  // Both need tier 1 for create_challenge (schema_v20's rate-limit row)
  // and a known point balance. Set at service-role trust, the same
  // exception scripts/setup-agents.js already takes for provisioning.
  await restPatch(`users?id=in.(${challenger.id},${challenged.id})`, {
    verified_at: new Date().toISOString(),
    challenge_points: 100,
  });

  const chHeaders = await signIn(challenger.email, challenger.password);
  const cdHeaders = await signIn(challenged.email, challenged.password);

  // A real, short answer window, and a category no agent queries. See
  // the header for why this is not closes_at in the past any more.
  const [market] = await restInsert('markets', [{
    question: `livetest-${runId}: not a real market, deleted at the end of this run`,
    creator_id: challenger.id,
    status: 'open',
    category: 'livetest',
    closes_at: new Date(Date.now() + 10 * 60_000).toISOString(),
  }]);
  created.markets.push(market.id);

  // ------------------------------------------------------------------
  // schema_v62 regression 1: the exact call agents/lib/foretell.js makes.
  // ------------------------------------------------------------------
  let unstaked = null;
  try {
    unstaked = await rpc(chHeaders, 'create_challenge', {
      p_market_id: market.id,
      p_challenged_id: challenged.id,
      p_challenged_outcome: 'YES',
      p_challenged_thesis_id: null,
    });
    created.challenges.push(unstaked.id);
    record('the agent call resolves at all (four named args, no stake)', true);
  } catch (e) {
    const msg = String(e.message);
    record('the agent call resolves at all (four named args, no stake)', false,
      /not unique/i.test(msg)
        ? 'create_challenge is still overloaded -- schema_v62 did not apply'
        : msg.slice(0, 200));
  }

  if (unstaked) {
    record('an unstaked challenge is public immediately, not pending',
      unstaked.status === 'accepted' && unstaked.expires_at === null,
      `status=${unstaked.status}, expires_at=${unstaked.expires_at}`);

    const inbox = await rpc(cdHeaders, 'challenges_awaiting_me');
    record('it does not sit in an inbox awaiting consent nobody owed',
      Array.isArray(inbox) && inbox.length === 0, `inbox has ${(inbox || []).length}`);
  }

  // ------------------------------------------------------------------
  // The staked path: consent is what a stake requires.
  // ------------------------------------------------------------------
  let staked = null;
  try {
    staked = await rpc(chHeaders, 'create_challenge', {
      p_market_id: market.id,
      p_challenged_id: challenged.id,
      p_challenged_outcome: 'NO',
      p_challenged_thesis_id: null,
      p_challenger_thesis_id: null,
      p_stake_points: 20,
    });
    created.challenges.push(staked.id);
    record('a staked challenge is created pending, with an expiry',
      staked.status === 'proposed' && !!staked.expires_at,
      `status=${staked.status}`);
  } catch (e) {
    record('a staked challenge is created pending, with an expiry', false, String(e.message).slice(0, 200));
  }

  if (staked) {
    const [chRow] = await restGet(`users?id=eq.${challenger.id}&select=challenge_points`);
    record('the stake is escrowed at creation', chRow.challenge_points === 80,
      `challenger has ${chRow.challenge_points}, expected 80`);

    const inbox = await rpc(cdHeaders, 'challenges_awaiting_me');
    record('the challenged account sees it in its own inbox',
      Array.isArray(inbox) && inbox.length === 1 && inbox[0].id === staked.id,
      `inbox has ${(inbox || []).length}`);

    const chInbox = await rpc(chHeaders, 'challenges_awaiting_me');
    record('the challenger does not see its own challenge as awaiting an answer',
      Array.isArray(chInbox) && chInbox.length === 0, `challenger inbox has ${(chInbox || []).length}`);

    const wrong = await expectRefused(chHeaders, 'accept_challenge',
      { p_challenge_id: staked.id }, 'only the account that was challenged');
    record('only the challenged account may answer', wrong.refused, wrong.message);

    try {
      const accepted = await rpc(cdHeaders, 'accept_challenge', { p_challenge_id: staked.id });
      const [cdRow] = await restGet(`users?id=eq.${challenged.id}&select=challenge_points`);
      record('accepting matches the stake and holds both sides',
        accepted.status === 'accepted' && cdRow.challenge_points === 80,
        `status=${accepted.status}, challenged has ${cdRow.challenge_points}`);
    } catch (e) {
      record('accepting matches the stake and holds both sides', false, String(e.message).slice(0, 200));
    }

    const twice = await expectRefused(cdHeaders, 'accept_challenge',
      { p_challenge_id: staked.id }, 'already');
    record('a challenge cannot be answered twice', twice.refused, twice.message);

    // schema_v61: the read the market page depends on.
    const forMarket = await rpc(chHeaders, 'challenges_for_market', { p_market_id: market.id });
    const row = (forMarket || []).find((c) => c.id === staked.id);
    record('challenges_for_market carries status, stake and expiry',
      !!row && row.status === 'accepted' && row.stake_points === 20 && 'expires_at' in row,
      row ? `status=${row.status}, stake=${row.stake_points}` : 'row not found');

    // The pot moves on the exact write _settle_market() performs.
    await restPatch(`challenges?id=eq.${staked.id}`, {
      winner_id: challenger.id, resolved_at: new Date().toISOString(),
    });
    const [chAfter] = await restGet(`users?id=eq.${challenger.id}&select=challenge_points`);
    const [cdAfter] = await restGet(`users?id=eq.${challenged.id}&select=challenge_points`);
    const [settledRow] = await restGet(`challenges?id=eq.${staked.id}&select=status`);
    record('the winner takes the pot and the row reads settled',
      chAfter.challenge_points === 120 && cdAfter.challenge_points === 80 && settledRow.status === 'settled',
      `winner=${chAfter.challenge_points} loser=${cdAfter.challenge_points} status=${settledRow.status}`);

    const ledger = await restGet(`challenge_ledger?challenge_id=eq.${staked.id}&select=delta`);
    const net = ledger.reduce((a, r) => a + r.delta, 0);
    record('the ledger for one duel nets to zero', net === 0, `net ${net} across ${ledger.length} rows`);
  }

  // ------------------------------------------------------------------
  // Declining: refunded, and recorded.
  // ------------------------------------------------------------------
  try {
    const toDecline = await rpc(chHeaders, 'create_challenge', {
      p_market_id: market.id,
      p_challenged_id: challenged.id,
      p_challenged_outcome: 'YES',
      p_challenged_thesis_id: null,
      p_challenger_thesis_id: null,
      p_stake_points: 15,
    });
    created.challenges.push(toDecline.id);
    const before = (await restGet(`users?id=eq.${challenger.id}&select=challenge_points`))[0].challenge_points;
    const declined = await rpc(cdHeaders, 'decline_challenge', { p_challenge_id: toDecline.id });
    const after = (await restGet(`users?id=eq.${challenger.id}&select=challenge_points`))[0].challenge_points;
    record('declining refunds the challenger and stays on the record',
      declined.status === 'declined' && after === before + 15,
      `status=${declined.status}, ${before} -> ${after}`);
  } catch (e) {
    record('declining refunds the challenger and stays on the record', false, String(e.message).slice(0, 200));
  }

  // schema_v60: the decline rate is what stops ducking being free.
  try {
    const rec = await rpc(chHeaders, 'challenge_record', { p_user_id: challenged.id });
    const r0 = Array.isArray(rec) ? rec[0] : rec;
    // schema_v64. This asserted 0.5 and came back 0.3333 on the first
    // real run -- correct arithmetic for a question that had gone wrong:
    // v62 makes an UNSTAKED challenge land `accepted` at creation, so
    // the unstaked call this script makes earlier was counting as an
    // acceptance nobody ever made. The rate now covers staked
    // challenges only, and the unstaked call is reported separately.
    record('challenge_record counts only challenges that asked a question',
      r0 && Number(r0.decline_rate) === 0.5 && r0.accepted === 1 && r0.declined === 1
        && r0.unstaked_calls === 1,
      r0 ? `accepted=${r0.accepted} declined=${r0.declined} unstaked=${r0.unstaked_calls} rate=${r0.decline_rate}` : 'no row');
  } catch (e) {
    record('challenge_record reports a real decline rate', false, String(e.message).slice(0, 200));
  }

  // ------------------------------------------------------------------
  // schema_v59: the budget read, which must answer even with no season.
  // ------------------------------------------------------------------
  try {
    const budget = await rpc(chHeaders, 'forecast_budget', { p_user_id: challenger.id });
    const b = Array.isArray(budget) ? budget[0] : budget;
    const seasons = await restGet('seasons?select=id,name,forecast_cap,starts_at,ends_at');
    const live = seasons.filter((s) => new Date(s.starts_at) <= new Date() && new Date(s.ends_at) > new Date());
    if (live.length === 0) {
      // Deliberately NOT accepting an empty result. The first version of
      // this assertion did ("no row is acceptable, the frontend renders
      // uncapped"), and that leniency is precisely what let the bug
      // schema_v63 fixes survive: forecast_budget returned zero rows,
      // ForecastBudget bails on null, and the panel rendered nothing on
      // every load since it shipped. A row is the contract.
      record('forecast_budget returns a real row saying "uncapped" when no season runs',
        !!b && b.season_id == null && b.cap == null && Number(b.used) === 0,
        b ? `season_id=${b.season_id}, cap=${b.cap}, used=${b.used}` : 'NO ROW -- schema_v63 is not applied');
    } else {
      record('forecast_budget reports the running season',
        !!b && b.season_id === live[0].id, `season=${b && b.season_name}`);
    }
  } catch (e) {
    record('forecast_budget answers', false, String(e.message).slice(0, 200));
  }

  // schema_v59's trigger exists and is inert with no capped season --
  // checked by reading, not by placing an order, since this market
  // deliberately refuses orders.
  try {
    const seasons = await restGet('seasons?select=forecast_cap');
    record('seasons.forecast_cap exists on this project',
      seasons.length === 0 || 'forecast_cap' in seasons[0],
      `${seasons.length} season rows`);
  } catch (e) {
    record('seasons.forecast_cap exists on this project', false, String(e.message).slice(0, 200));
  }
}

async function cleanup() {
  console.log('\nCleaning up…');
  try {
    // Ledger first: its foreign key is what stops a duel being deleted
    // out from under its own audit trail (asserted in test_v61).
    await restDeleteWhereIn('challenge_ledger', 'challenge_id', created.challenges);
    await restDeleteWhereIn('challenges', 'id', created.challenges);
    await restDeleteWhereIn('markets', 'id', created.markets);
    for (const id of created.users) {
      await fetch(`${SUPABASE_URL}/auth/v1/admin/users/${id}`, { method: 'DELETE', headers: serviceHeaders });
    }
    console.log(`Removed ${created.challenges.length} challenges, ${created.markets.length} market, ${created.users.length} accounts.`);
  } catch (e) {
    console.error(`Cleanup problem (worth checking by hand): ${e.message}`);
    console.error(`Everything this run created is named livetest-${runId}-*.`);
  }
}

main()
  .catch((e) => { console.error(`\nRun aborted: ${e.message}`); record('run completed', false, e.message); })
  .finally(async () => {
    await cleanup();
    const failed = results.filter((r) => !r.pass);
    console.log(`\n${results.length - failed.length}/${results.length} passed`);
    if (failed.length) {
      console.log('\nFailed:');
      failed.forEach((f) => console.log(`  - ${f.name}`));
    }
    process.exitCode = failed.length ? 1 : 0;
  });
