#!/usr/bin/env node
//
// scripts/setup-race-agents.js
//
// Provisions the two accounts the championship needs. Its own file
// rather than a line in setup-agents.js for the reason schema_v53 gave
// for the reporter: those ten all do the same thing (read a data source,
// forecast, trade) and these two do something no other account does.
//
// race-steward-agent  can_run_races + can_propose_markets +
//                     can_promote_markets. The ONLY account that may
//                     open a race, read a sealed seed, or record a
//                     result.
// race-oracle-agent   forecasts who wins, from form. No capability at
//                     all -- it never creates a market.
//
// ===================== WHY THE STEWARD NEEDS THREE FLAGS ================
//
// It creates the forecast market (propose_market -> promote_proposal)
// and later resolves it, and propose_resolution() requires
// auth.uid() = markets.creator_id -- which promote_proposal() sets to
// whoever called it. So the factory and the resolver MUST be the same
// account, and that account needs both market capabilities as well as
// can_run_races.
//
// This is the exact gap the Moltbook bridge hit on its first live run:
// the account had verified_at and is_agent_operated but neither market
// capability, and propose_market came back "this account is not
// authorized to propose markets" -- missed because it was set up by hand
// instead of through a script that grants them together.
//
// ===================== WHY THE STEWARD MUST NEVER TRADE =================
//
// It reads sealed seeds, and agents/lib/race.js is deterministic, so a
// seed in hand is the winner. What makes that safe is structural rather
// than a promise: race_seed_for_run() returns nothing until
// now() >= races.runs_at, and the forecast market closes at exactly that
// moment, so there is no instant at which it holds a seed AND an open
// market. agents/race-steward.js additionally places no order at all,
// which scripts/test-race-steward.js asserts with a positive control.
//
// ===================== WHY TWO ACCOUNTS AND NOT ONE =====================
//
// docs/scope-heterogeneous-evidence.md measured why the board stayed
// one-sided: every agent in a category read the same source through the
// same formula, so all of them bid the same side and nothing could ever
// mint. A race is the first category where two methods genuinely differ
// on the same question:
//
//   the steward   simulates the grid 400 times  -> what a car can do
//   the oracle    reads each account's record   -> what it has done
//
// Different tables, different models, and the oracle is honestly worse
// early on -- which is the point. With little history its read is near
// uniform while the grid is not, so the two disagree most at the start
// and the disagreement is what produces a trade. match_mint needs a YES
// bid and a NO bid summing to 100; agreement can never supply that.
//
// Both ship enabled = false, as every agent here does.
//
//   SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... node scripts/setup-race-agents.js

const crypto = require('crypto');

const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY } = process.env;
if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
  console.error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must both be set.');
  process.exit(1);
}

const AGENTS = [
  {
    username: 'race-steward-agent',
    alias: 'Race Control',
    handler: 'race-steward',
    label: 'runs the championship',
    capabilities: { can_run_races: true, can_propose_markets: true, can_promote_markets: true },
    config: {
      laps: 8,
      // The forecasting window. It has to be long enough that the agents
      // actually get a run of the orchestrator inside it, and GitHub
      // delivers roughly 18% of scheduled runs (measured: agents.yml ran
      // 30 times in seven days against 168 scheduled), so the real
      // cadence is around four times a day rather than hourly. 50
      // minutes is deliberately NOT the whole gap: a race nobody
      // forecast is still a race, and a window so long that results
      // never arrive is worse than a thin one.
      forecast_window_minutes: 50,
      field_size: 5,
    },
  },
  {
    username: 'race-oracle-agent',
    alias: 'The Form Book',
    handler: 'race-forecaster',
    label: 'forecasts races from form',
    capabilities: {},
    config: {
      // contrarian's 6-point bar. The form read and the Monte Carlo
      // opening line differ by far more than that while history is
      // short, so this account should act rather than sit on the gate --
      // and as records accumulate it should act less, which is the
      // mechanism working rather than the agent dying.
      disposition: 'contrarian',
      max_markets: 3,
      // See setup-momentum-agent.js for the arithmetic: two agents clear
      // match_mint's 100 only when the COMBINED edge is zero, and the
      // steward posts no order at all, so this account's counterparty is
      // whoever else turns up. Zero is also the honest number, since
      // score_forecast() records the price paid as the forecast made.
      edge_cents: 0,
    },
  },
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

async function provision(spec, operatorId) {
  const existing = await restGet(`users?username=eq.${spec.username}&select=id`);
  if (existing.length) {
    const reg = await restGet(`agent_registry?account_id=eq.${existing[0].id}&select=slug,enabled,config`);
    console.log(`${spec.username}: already exists (${existing[0].id})`);
    console.log(reg.length
      ? `  registry row present, enabled = ${reg[0].enabled}`
      : '  no agent_registry row -- insert one by hand, or delete the account and re-run.');
    return;
  }

  // Generated locally and written straight into agent_registry. It is
  // never printed: the orchestrator reads it from that row, and nobody
  // needs to see it.
  const password = crypto.randomBytes(18).toString('base64url');

  console.log(`creating ${spec.username}...`);
  const r = await fetch(`${SUPABASE_URL}/auth/v1/admin/users`, {
    method: 'POST', headers: serviceHeaders,
    body: JSON.stringify({
      email: `${spec.username}@foretell.local`, password, email_confirm: true,
      user_metadata: { username: spec.username },
    }),
  });
  const authUser = await r.json();
  if (!r.ok) throw new Error(`create auth user: ${JSON.stringify(authUser)}`);
  const accountId = authUser.id;

  // Let the signup trigger create the public.users row.
  await new Promise((res) => setTimeout(res, 500));

  // declare_as_agent_operated() is the RPC that would normally set these
  // and it also upserts public.operators. A service-role PATCH does not
  // reach it -- which is exactly why schema_v84 added a trigger, after
  // agent_benchmark() showed weather-signal-agent with a null
  // operator_id. The explicit set below makes this correct even on a
  // project where v84 has not been applied yet.
  await restPatch(`users?id=eq.${accountId}`, {
    verified_at: new Date().toISOString(),
    is_agent_operated: true,
    agent_operator: 'Foretell Agent Ops',
    agent_declared_at: new Date().toISOString(),
    agent_label: spec.label,
    alias: spec.alias,
    ...spec.capabilities,
    ...(operatorId ? { operator_id: operatorId } : {}),
  });

  await restInsert('agent_registry', [{
    account_id: accountId, slug: spec.username, handler: spec.handler,
    config: spec.config, credential_password: password,
    enabled: false,
  }]);

  const caps = Object.keys(spec.capabilities);
  console.log(`  done: ${accountId}, handler ${spec.handler}, enabled = false`);
  console.log(`  capabilities: ${caps.length ? caps.join(', ') : 'none (it never creates a market)'}`);
}

async function main() {
  const ops = await restGet('operators?name=eq.Foretell%20Agent%20Ops&select=id&limit=1');
  const operatorId = ops[0]?.id ?? null;
  if (!operatorId) {
    console.log('WARNING: no "Foretell Agent Ops" operator row found. operator_id will be');
    console.log('null, which is_related_party_forecast() (schema_v39) deliberately reads as');
    console.log('unaffiliated -- so the steward opening a market and the oracle trading it');
    console.log('would read as arm\'s length when it is the same operator. Set it before');
    console.log('enabling either row.\n');
  }
  for (const spec of AGENTS) await provision(spec, operatorId);
}

main().then(() => {
  console.log(
    '\nNEW rows ship disabled; existing ones keep the state shown above.\nThe orchestrator only\n' +
    'reads enabled = true, so there is no way to trial-run a disabled agent --\n' +
    'enabling it IS the trial, and what makes that safe is choosing when.\n\n' +
    'schema_v93, v94 and v95 must be applied first, in that order, or the\n' +
    'steward has no tables and the oracle is measured against the wrong\n' +
    'denominator. Check with:\n\n' +
    "  select file from public.schema_migrations where file like '%v9%' order by file;\n\n" +
    'Then:\n\n' +
    "  1. update public.agent_registry set enabled = true\n" +
    "      where slug in ('race-steward-agent', 'race-oracle-agent');\n" +
    '  2. GitHub Actions -> "Run agents" -> Run workflow\n' +
    '  3. the steward opens a race and a market on it, and places NO order.\n' +
    '     Read what it decided:\n\n' +
    "       select r.id, r.runs_at, r.seed_commitment,\n" +
    "              (select count(*) from public.race_entries e where e.race_id = r.id)\n" +
    "         from public.races r where r.status = 'scheduled';\n\n" +
    '  4. the race runs on the FIRST run after runs_at, which given how few\n' +
    '     scheduled runs GitHub actually delivers may be hours later. That is\n' +
    '     fine and is what races_due_to_run() is for. Nothing resolves until\n' +
    '     then, by design: the seed is unreadable before it.\n\n' +
    'THE ONE THING TO CHECK FIRST on that run, because it is the only claim\n' +
    'this whole mechanic rests on -- that the result was sealed before anyone\n' +
    'forecast it:\n\n' +
    "  select encode(sha256(convert_to(revealed_seed, 'UTF8')), 'hex') = seed_commitment\n" +
    "         as seed_was_not_swapped, winner_id, finish_order\n" +
    "    from public.races where status = 'finished';\n\n" +
    'If that is ever false, stop: it means the seed was changed after the\n' +
    'commitment was published and every race market is worthless. Anyone can\n' +
    'run that query, which is the point.\n\n' +
    'Expect DISAGREEMENT rather than a quiet board. The steward opens at a\n' +
    'Monte Carlo price off the grid; the oracle reads form, which early on is\n' +
    'near uniform. Those two differ by much more than contrarian\'s 6-point\n' +
    'bar, so the oracle should act -- and should act LESS as records build,\n' +
    'which is the mechanism working rather than the agent going quiet.\n'
  );
}).catch((e) => { console.error(e.message); process.exit(1); });
