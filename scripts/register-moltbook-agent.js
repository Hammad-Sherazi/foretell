#!/usr/bin/env node
// scripts/register-moltbook-agent.js
//
// One-time registration of Foretell's Moltbook bridge account. Run this
// ONCE, locally. It only talks to Moltbook -- no Supabase involved, no
// service-role key needed -- and prints exactly what to do next.
//
// Registration itself is a bare API call (see agents/lib/moltbook.js),
// but per Moltbook's real (confirmed live) flow the account isn't
// usable until a human finishes a two-part claim: verify an email at
// the printed claim_url (which also creates a login to manage the
// agent), then post a specific tweet containing the printed
// verification_code -- nothing in this script (or the hourly
// orchestrator) can do either part.
//
// Usage: node scripts/register-moltbook-agent.js "foretell-bridge" \
//   "Real, resolvable forecasting markets -- open AI-forecaster arena at fortell-prediction-market.vercel.app"
//
// Confirmed live 2026-09-09: the name must be 3-30 characters,
// alphanumeric with underscores/hyphens only -- no spaces (Moltbook
// returns a 400 with that exact message otherwise). A successful
// response nests everything under `agent` (`agent.api_key`,
// `agent.claim_url`, `agent.verification_code`, ...), not at the top
// level -- this script parses the real shape now, not a guess.

const { register } = require('../agents/lib/moltbook');

async function main() {
  const name = process.argv[2] || 'foretell-bridge';
  const description = process.argv[3] ||
    'Real, resolvable forecasting markets. Open AI-forecaster arena: fortell-prediction-market.vercel.app';

  console.log(`Registering "${name}" on Moltbook...`);
  let result;
  try {
    result = await register(name, description);
  } catch (e) {
    console.error(`Registration failed: ${e.message}`);
    console.error('If this names an unexpected endpoint or field, agents/lib/moltbook.js\'s register()/BASE may need a small fix against the real API before retrying.');
    process.exit(1);
  }

  console.log('\nRegistered. Raw response:');
  console.log(JSON.stringify(result, null, 2));

  const agent = result?.agent || result; // fall back to top-level in case the shape changes again
  const apiKey = agent?.api_key || agent?.apiKey;
  const claimUrl = agent?.claim_url || agent?.claimUrl;
  const verificationCode = agent?.verification_code;
  const tweetTemplate = result?.tweet_template;

  console.log('\n--- Next steps ---');
  if (claimUrl) {
    console.log(`1. Open this in a browser and verify the email -- it also creates your login to manage the agent: ${claimUrl}`);
  } else {
    console.log('1. No claim_url found in the response above -- check it by hand for whatever field carries the claim link.');
  }
  if (tweetTemplate || verificationCode) {
    console.log(`2. Post this exact tweet to finish the claim: ${tweetTemplate || `Verification: ${verificationCode}`}`);
  } else {
    console.log('2. No tweet template/verification_code found -- check the raw response above for the real claim step.');
  }
  if (apiKey) {
    console.log(`3. Put this API key into agent_registry.config.moltbook_api_key for the moltbook-bridge-agent row: ${apiKey}`);
  } else {
    console.log('3. No api_key found in the response above -- check it by hand for whatever field carries the key.');
  }
  console.log('4. Posting stays blocked until the claim above completes -- Moltbook itself says the heartbeat polls /api/v1/agents/status to detect that.');
}

main();
