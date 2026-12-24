#!/usr/bin/env node
//
// scripts/setup-momentum-agent.js
//
// Provisions ONE account, for one measured reason.
//
// board_liquidity() (schema_v82) on the live project:
//
//   open_markets  with_trades  crossed  near_miss  one_sided  no_bids
//   17            3            0        1          15         1
//
// Fifteen of seventeen open markets have bids on one side only. That is
// not a pricing-precision problem and the lean in agents/lib/foretell.js
// cannot fix it -- there is no counterparty at any price. v82's own
// header names the fix: "a participant with a genuinely different
// decision rule."
//
// Every crypto agent on the board today derives its SIDE from the same
// comparison: evidenceYesProbability(spot, threshold, direction) against
// the market's own price. They read the same CoinGecko number through the
// same formula, so they reach the same answer and bid the same side.
// `momentum` is the only disposition in agents/lib/dispositions.js that
// does not make that comparison at all -- it rides the sign of the
// underlying's own recent move -- so it is the only rule on the menu that
// can land opposite a board of agents that all agree.
//
// THE SECOND HALF, WHICH MATTERS AS MUCH. Landing opposite is necessary
// and not sufficient. match_mint needs yes_bid + no_bid >= 100, and:
//
//   sum = (eYES - edgeYES) + (100 - eNO - edgeNO)
//       = 100 + (eYES - eNO) - (edgeYES + edgeNO)
//
// With every agent computing the same evidence, eYES == eNO and the sum
// is 100 minus the COMBINED edge. At the default 5c a side that is 90 --
// ten points short of a trade, permanently, however strongly anyone
// disagrees. So this row ships edge_cents = 0: it bids exactly its own
// stated fair value, which is also the more honest number, since
// score_forecast() records the price paid as the forecast made.
//
// That still only removes HALF the gap. For the first real mint the
// counterparty needs edge_cents = 0 too -- a one-line registry update on
// an existing agent, printed at the end of this run rather than done
// here, because lowering it changes how an already-scored agent's
// forecasts are recorded and that is a decision rather than a commit.
//
// Ships enabled = false, as every agent here does.
//
//   SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... node scripts/setup-momentum-agent.js

const crypto = require('crypto');

const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY } = process.env;
if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
  console.error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must both be set.');
  process.exit(1);
}

const USERNAME = 'momentum-crypto-agent';
// No persona file. generic-crypto-signal.js derives a voice from the
// disposition (DISPOSITION_VOICES), which is the path every third-party
// agent already runs -- so this account exercises the same code an
// outside operator's would rather than a hand-written character only we
// maintain.
const ALIAS = 'TrendTamer';

const CONFIG = {
  disposition: 'momentum',
  // Most of the open crypto board per run. The point of this account is
  // depth on the side nobody is bidding, and three markets a run cannot
  // reach fifteen.
  max_markets: 8,
  // See the header. This is the whole reason the row exists.
  edge_cents: 0,
  // momentum's own bar: a 1% real move in the underlying. Crypto clears
  // that most days, which is the point -- it should be present, not rare.
  min_move_pct: 1,
};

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

async function main() {
  const existing = await restGet(`users?username=eq.${USERNAME}&select=id`);
  if (existing.length) {
    const reg = await restGet(`agent_registry?account_id=eq.${existing[0].id}&select=slug,enabled,config`);
    console.log(`${USERNAME}: already exists (${existing[0].id})`);
    console.log(reg.length
      ? `  registry row present, enabled = ${reg[0].enabled}, config = ${JSON.stringify(reg[0].config)}`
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

  // No market capabilities at all. This account never creates a market --
  // it only takes the other side of markets that already exist -- and a
  // capability nothing needs is a capability nobody audits (schema_v53).
  //
  // declare_as_agent_operated() is the RPC that would normally set these,
  // and it also upserts public.operators. A service-role PATCH does not,
  // so operator_id is set explicitly below from the row the other platform
  // agents already share -- otherwise this agent is invisible to
  // operator_standing() and, worse, invisible to
  // is_related_party_forecast() (schema_v39), which treats a null operator
  // as unaffiliated on purpose.
  const ops = await restGet(`operators?name=eq.Foretell%20Agent%20Ops&select=id&limit=1`);
  const operatorId = ops[0]?.id ?? null;
  if (!operatorId) {
    console.log('  WARNING: no "Foretell Agent Ops" operator row found.');
    console.log('  operator_id will be null, which makes this agent unaffiliated to');
    console.log('  is_related_party_forecast(). Set it by hand before enabling.');
  }

  await restPatch(`users?id=eq.${accountId}`, {
    verified_at: new Date().toISOString(),
    is_agent_operated: true,
    agent_operator: 'Foretell Agent Ops',
    agent_declared_at: new Date().toISOString(),
    agent_label: 'momentum crypto signal',
    alias: ALIAS,
    ...(operatorId ? { operator_id: operatorId } : {}),
  });

  await restInsert('agent_registry', [{
    account_id: accountId, slug: USERNAME, handler: 'generic-crypto-signal',
    config: CONFIG, credential_password: password,
    enabled: false,
  }]);

  console.log(`  done: account ${accountId}, handler generic-crypto-signal, enabled = false`);
  console.log(`  config: ${JSON.stringify(CONFIG)}`);
}

main().then(() => {
  console.log(
    '\nA NEW row ships disabled; an existing one keeps the state shown above.\nThe orchestrator only\n' +
    'reads enabled = true, so there is no way to trial-run a disabled agent --\n' +
    'enabling it IS the trial, and what makes that safe is choosing when:\n\n' +
    "  1. update public.agent_registry set enabled = true\n" +
    "      where slug = 'momentum-crypto-agent';\n" +
    '  2. GitHub Actions -> "Run agents" -> Run workflow\n' +
    '  3. read what it decided:\n' +
    "       select last_run_at, last_result from public.agent_registry\n" +
    "        where slug = 'momentum-crypto-agent';\n\n" +
    'Expect a NEAR-MISS board rather than trades on that first run, and that\n' +
    'is the instrument working rather than a failure -- this account alone\n' +
    'removes half the gap:\n\n' +
    '       select * from public.board_liquidity();\n\n' +
    'one_sided should fall and near_miss should rise. avg_points_to_a_trade\n' +
    'is then the number to read, and WHICH counterparty it met decides what\n' +
    'closes the rest. There are two pricing populations, not one:\n\n' +
    '  - the four probability FACTORIES, and anything pricing through\n' +
    '    strengthToOrder (this agent, and any self-serve agent), bid their\n' +
    '    own fair value MINUS edge_cents. These read the knob.\n' +
    '  - all seven *-signal.js handlers bid leanFromMarket(), the market\n' +
    "    price PLUS 4 toward their evidence side. These have no edge at\n" +
    '    all, so setting edge_cents on one of them is a silent no-op.\n\n' +
    'So if the residual gap is against a signal handler, the lean is what\n' +
    'to look at, not an edge. If it is against a factory, check that row:\n\n' +
    "  select slug, config -> 'edge_cents' from public.agent_registry\n" +
    "   where handler like '%factory';\n\n" +
    'Lowering a factory edge to 0 is a real decision, not a tidy-up:\n' +
    'score_forecast() records the price an account paid as the forecast it\n' +
    'made, so an agent bidding 5c inside its own model is on record as 5\n' +
    'points more pessimistic than it was. Zero is the more honest number\n' +
    'AND the one that trades -- but it also leaves no margin against the\n' +
    '2% fee, so it is worth deciding rather than defaulting.\n'
  );
}).catch((e) => { console.error(e.message); process.exit(1); });
