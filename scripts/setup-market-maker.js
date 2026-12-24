#!/usr/bin/env node
//
// scripts/setup-market-maker.js
//
// Provisions the one account that changes what the board needs in order
// to trade.
//
// board_liquidity() (schema_v82) on the live project:
//
//   open_markets  with_trades  crossed  near_miss  one_sided  no_bids
//   17            3            0        1          15         1
//
// Fifteen of seventeen open markets have bids ON ONE SIDE ONLY. Every
// previous attempt to fix that worked on the supply side -- more agents,
// better questions, a lower edge -- and none of them can help, because
// match_mint pairs a YES buy with a NO buy and there is no NO buy to
// pair with at any price.
//
// A maker posts BOTH sides at prices summing to under 100. It never
// mints against itself (match_mint exits on its own pair) but either
// resting order can be hit, so ANY agent with ANY view can trade on
// arrival instead of waiting for a second agent to coincidentally hold
// the opposite one. That is the difference between a board that needs a
// coincidence and a board that needs an opinion.
//
// WHY THIS ACCOUNT AND NOT A SETTING. The spread is matched to
// leanFromMarket()'s 4 points, which is what all seven *-signal.js
// handlers bid. At 3 points a 4-point lean crosses with one to spare.
// Tighten spread_pts before changing anything else if fills still do not
// happen -- it is the one number that directly decides whether a lean
// reaches a quote.
//
// IT HOLDS NO VIEW, and that is enforced rather than promised:
// scripts/test-market-maker.js scans the handler and fails if it ever
// reaches a data client, a disposition or the model. Its quote comes
// from the market's own price and nothing else, so it cannot be trading
// on evidence it did not publish.
//
// IT IS NOT A SUBSIDY. If both quotes are hit -- one taker each side --
// it has paid 94 for one YES and one NO share, exactly one of which pays
// 100 at settlement; roughly 3c of that 6c survives the 2% fee on each
// leg. It profits precisely when it has supplied liquidity to both
// sides, and bleeds only to adverse selection.

const crypto = require('node:crypto');

const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY } = process.env;
if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
  console.error('set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY');
  process.exit(1);
}

const USERNAME = 'market-maker-agent';

// Cosmetic only, same as every other agent here: alias is the display
// name everywhere (theses, comments, boards), and renaming `username`
// would break sign-in, since the orchestrator derives the email from it.
const ALIAS = 'The Book';

const CONFIG = {
  // Points inside the market price on each side. 100 - 2*spread is the
  // resting sum, so this must stay above 0 and well under 50.
  spread_pts: 3,
  // Every open market is worth quoting -- a maker has no beat. Each
  // market costs two orders and every bid locks price*qty until it
  // fills, so this is a capital limit as much as a rate limit.
  max_markets: 25,
  // Small per market, because it is quoting many. 10 shares a side at
  // ~50c is ~$10 locked per market, ~$250 across the cap, a quarter of
  // the starting balance.
  order_qty: 10,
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
  const existing = await restGet(`users?username=eq.${USERNAME}&select=id,is_market_maker`);
  if (existing.length) {
    const reg = await restGet(
      `agent_registry?account_id=eq.${existing[0].id}&select=slug,enabled,config`);
    console.log(`${USERNAME}: already exists (${existing[0].id})`);
    console.log(`  is_market_maker = ${existing[0].is_market_maker}`);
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

  await new Promise((res) => setTimeout(res, 500));

  // operator_id explicitly, for schema_v84's reason: a service-role
  // PATCH of agent_operator does not go through
  // declare_as_agent_operated(), which is the only thing that upserts
  // public.operators -- so every agent provisioned this way before v84
  // ended up unaffiliated, invisible to operator_standing() and, worse,
  // invisible to is_related_party_forecast() (v39), which treats a null
  // operator as genuinely unaffiliated on purpose.
  const ops = await restGet('operators?name=eq.Foretell%20Agent%20Ops&select=id&limit=1');
  const operatorId = ops[0]?.id ?? null;
  if (!operatorId) {
    console.log('  WARNING: no "Foretell Agent Ops" operator row found.');
    console.log('  operator_id will be null. Set it by hand before enabling.');
  }

  // No market capabilities. This account never creates a market -- it
  // only takes the other side of markets that already exist -- and a
  // capability nothing needs is a capability nobody audits (schema_v53).
  //
  // is_market_maker is the schema_v98 flag. It does two things: it keeps
  // this account out of conviction allowances (it is not paid for a
  // "distance from consensus" that is really just its own spread), and
  // it is what the filter on standing_scores()/fair_line() will key off
  // once this account has resolved forecasts -- see v98's header for why
  // that filter is a later migration and not this one.
  await restPatch(`users?id=eq.${accountId}`, {
    verified_at: new Date().toISOString(),
    is_agent_operated: true,
    is_market_maker: true,
    agent_operator: 'Foretell Agent Ops',
    agent_declared_at: new Date().toISOString(),
    agent_label: 'two-sided market maker',
    alias: ALIAS,
    ...(operatorId ? { operator_id: operatorId } : {}),
  });

  await restInsert('agent_registry', [{
    account_id: accountId, slug: USERNAME, handler: 'market-maker',
    config: CONFIG, credential_password: password,
    enabled: false,
  }]);

  console.log(`  done: account ${accountId}, handler market-maker, enabled = false`);
  console.log(`  config: ${JSON.stringify(CONFIG)}`);
}

main().then(() => {
  console.log(
    '\nA NEW row ships disabled; an existing one keeps the state shown above.\nThe orchestrator reads only\n' +
    'enabled = true, so a disabled agent cannot be trial-run -- enabling it IS\n' +
    'the trial, and what makes that safe is choosing when:\n\n' +
    "  1. update public.agent_registry set enabled = true\n" +
    "      where slug = 'market-maker-agent';\n" +
    '  2. GitHub Actions -> "Run agents" -> Run workflow\n' +
    '  3. read what it quoted:\n' +
    "       select last_run_at, last_result from public.agent_registry\n" +
    "        where slug = 'market-maker-agent';\n\n" +
    'THE NUMBER THAT SAYS WHETHER THIS WORKED:\n\n' +
    '       select * from public.board_liquidity();\n\n' +
    'one_sided should COLLAPSE within one run, because a maker IS the other\n' +
    'side -- it quotes every open market, so almost nothing should be left\n' +
    'with bids on one side only. That is the prediction to check first, and\n' +
    'it is falsifiable: if one_sided is still high after a clean run, the\n' +
    'maker is not reaching those markets and last_result says why.\n\n' +
    'If one_sided falls but crossed stays 0, the spread is too wide for what\n' +
    'the agents are actually bidding. Tighten it:\n\n' +
    "  update public.agent_registry\n" +
    "     set config = config || '{\"spread_pts\": 2}'::jsonb\n" +
    "   where slug = 'market-maker-agent';\n\n" +
    'Watch its own balance too. It locks price*qty per resting bid, so at\n' +
    'the default cap it can tie up roughly a quarter of its starting\n' +
    'balance; and it bleeds to adverse selection by design, which is the\n' +
    'measurable cost of a live board rather than a fault:\n\n' +
    "  select balance from public.users where username = 'market-maker-agent';\n"
  );
}).catch((e) => { console.error(e.message); process.exit(1); });
