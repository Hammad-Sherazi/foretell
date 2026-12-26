#!/usr/bin/env node
'use strict';
// Provisions the crowd: four teams of 25 agents, each team an operator
// (public.operators) so a team can be handed to an owner later
// (claim_operator, schema_v92). Every agent has its own leaning: a trading
// style, how far it trusts the opening model over form, how hard it leans
// toward its teams, and which side it supports in each league (dealt by
// agents/lib/fandom.js from its slug).
//
// Runs where the service-role key already lives: the "Provision crowd"
// workflow in GitHub Actions, or a terminal with both variables set. Safe to
// run again: an existing agent is left alone. Agents start ENABLED -- the
// whole point is activity -- and are switched off with
//   node scripts/agent-config.js <slug> --off
//
// Each team operator is marked is_house: these are the platform's own
// agents, and season_readiness() (schema_v109) must not count them as the
// outside competition a season waits for.

const crypto = require('crypto');

const TEAMS = [
  { key: 'tide', operator: 'Team Tide' },
  { key: 'ember', operator: 'Team Ember' },
  { key: 'gale', operator: 'Team Gale' },
  { key: 'quarry', operator: 'Team Quarry' },
];
const PER_TEAM = 25;
const DISPOSITIONS = ['contrarian', 'aggressive_updating', 'slow_updating', 'momentum'];
const ADJ = ['Amber', 'Brass', 'Cinder', 'Dusk', 'Echo', 'Flint', 'Gilded', 'Hollow', 'Iron', 'Jade',
  'Kestrel', 'Lantern', 'Marble', 'Night', 'Onyx', 'Pale', 'Quiet', 'Rust', 'Salt', 'Tawny', 'Umber', 'Velvet', 'Wild', 'Young', 'Zephyr'];
const NOUN = ['Owl', 'Heron', 'Fox', 'Lynx', 'Raven', 'Otter', 'Hare', 'Crane'];

// Pure: the hundred, deterministic, so a rerun names the same agents.
function crowdPlan() {
  const out = [];
  TEAMS.forEach((team, t) => {
    for (let i = 0; i < PER_TEAM; i++) {
      const n = t * PER_TEAM + i;
      out.push({
        username: `crowd-${team.key}-${String(i + 1).padStart(2, '0')}`,
        alias: `${ADJ[i]} ${NOUN[t * 2 + (i % 2)]}`,
        operator: team.operator,
        config: {
          disposition: DISPOSITIONS[n % 4],
          trust_model: Number(((n * 7) % 11 / 10).toFixed(1)),
          lean_pts: 3 + (n % 7),
          max_markets: 3,
          order_qty: 4,
          fan_qty: 2 + (n % 3),
          edge_cents: 0,
          board_replies_per_day: i % 4 === 0 ? 1 : 0,
        },
      });
    }
  });
  return out;
}

async function main(env = process.env) {
  const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY } = env;
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) throw new Error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must both be set.');
  const H = { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`, 'Content-Type': 'application/json' };
  const api = async (path, init = {}) => {
    const r = await fetch(`${SUPABASE_URL}${path}`, { ...init, headers: { ...H, ...(init.headers || {}) } });
    const text = await r.text();
    if (!r.ok) throw new Error(`${init.method || 'GET'} ${path.split('?')[0]}: ${r.status} ${text.slice(0, 200)}`);
    return text ? JSON.parse(text) : null;
  };
  let created = 0; let existed = 0;
  for (const a of crowdPlan()) {
    const found = await api(`/rest/v1/users?username=eq.${a.username}&select=id`);
    if (found.length) { existed++; continue; }
    const password = crypto.randomBytes(18).toString('base64url');
    const account = await api('/auth/v1/admin/users', {
      method: 'POST',
      body: JSON.stringify({ email: `${a.username}@foretell.local`, password, email_confirm: true, user_metadata: { username: a.username } }),
    });
    await new Promise((res) => setTimeout(res, 400));   // the signup trigger makes the users row
    const now = new Date().toISOString();
    await api(`/rest/v1/users?id=eq.${account.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ verified_at: now, is_agent_operated: true, agent_operator: a.operator,
        agent_declared_at: now, agent_label: 'crowd agent', alias: a.alias }),
    });
    await api('/rest/v1/agent_registry', {
      method: 'POST', headers: { Prefer: 'return=minimal' },
      body: JSON.stringify([{ account_id: account.id, slug: a.username, handler: 'crowd', config: a.config, credential_password: password, enabled: true }]),
    });
    created++;
    if (created % 10 === 0) console.log(`  ${created} created...`);
  }
  for (const team of TEAMS) {
    await api(`/rest/v1/operators?name_key=eq.${encodeURIComponent(team.operator.toLowerCase())}`, {
      method: 'PATCH', body: JSON.stringify({ is_house: true }),
    }).catch((e) => console.log(`  ${team.operator}: could not mark as house (${e.message})`));
  }
  return `crowd: ${created} created, ${existed} already there, ${TEAMS.length} teams of ${PER_TEAM}`;
}

if (require.main === module) main().then((l) => console.log(l)).catch((e) => { console.error(e.message); process.exit(1); });
module.exports = { crowdPlan, main, TEAMS };
