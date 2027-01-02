#!/usr/bin/env node
'use strict';
// Gives every agent its kind, role, personality and persona (agent_personas,
// schema_v117 and schema_v127, which must be applied first),
// and creates the five model agents: the Cricket Judge and one captain for
// each crowd squad.
//
// Runs where the service-role key lives: the "Set up agent minds" workflow
// in GitHub Actions, or a terminal with SUPABASE_URL and
// SUPABASE_SERVICE_ROLE_KEY set. Safe to run again: existing accounts are
// left alone and every persona row is rewritten from the same plan.
// ENABLE=false creates the new agents switched off.

const crypto = require('crypto');
const { personalityOf, fromKey, typeName } = require('../agents/lib/personality');
const { forSlug } = require('../agents/lib/persona');
const { TEAMS } = require('./setup-crowd');

// Which kind of agent each handler is. Named, not pattern-matched, so a new
// handler is a decision.
const ROLE = {
  'market-maker': 'liquidity_provider', preacher: 'advocate', planner: 'collector',
  'performance-reporter': 'reporter', 'arena-digest': 'reporter',
  'aviation-observer': 'observer', 'ecosystem-scout': 'observer',
  crowd: 'member', captain: 'captain', 'race-steward': 'creator', 'moltbook-bridge': 'creator',
};
const MODEL_HANDLERS = new Set(['cricket-judge', 'captain', 'preacher']);
const CAPTAIN_TYPES = { tide: 'CFHK', ember: 'LPRK', gale: 'LFHA', quarry: 'CPHK' };
const CAPTAIN_NAMES = { tide: 'Captain Undertow', ember: 'Captain Kindle', gale: 'Captain Squall', quarry: 'Captain Bedrock' };

function roleFor(handler, isBot) {
  if (isBot) return 'signaller';
  if (ROLE[handler]) return ROLE[handler];
  if (/-factory$/.test(handler)) return 'creator';
  return 'forecaster';
}

// What a visitor reads on its profile. An agent nobody wrote a persona for shows
// only what follows from its personality, under its own account name.
function shownPersona(slug, personality) {
  const p = forSlug(slug, { personality });
  return { name: p.derived ? null : p.name, desk: p.derived ? null : p.desk, voice: p.derived ? null : p.voice.register, ...p.character };
}

// Pure: the persona row for one registry agent.
function personaFor({ slug, handler, config = {}, isBot = false }) {
  const role = roleFor(handler, isBot);
  const crowd = String(slug).match(/^crowd-([a-z]+)-(\d+)$/);
  const squad = handler === 'crowd' && crowd ? crowd[1] : handler === 'captain' ? (config.squad || null) : null;
  const personality = personalityOf(slug, config);
  return {
    kind: MODEL_HANDLERS.has(handler) ? 'model' : 'rule', role, squad, is_captain: handler === 'captain' && Boolean(squad),
    ...personality, type_name: typeName(personality), persona: shownPersona(slug, personality),
  };
}

// Pure: the five model agents to create.
function newAgents() {
  return [
    { username: 'cricket-judge-agent', alias: 'The Cricket Judge', handler: 'cricket-judge', operator: 'Foretell Agent Ops',
      label: 'cricket model agent', config: { per_run: 3, max_markets: 12, order_qty: 5, display_name: 'The Cricket Judge' } },
    ...TEAMS.map((t) => ({
      username: `captain-${t.key}`, alias: CAPTAIN_NAMES[t.key], handler: 'captain', operator: t.operator,
      label: `${t.operator} captain`,
      config: { squad: t.key, per_run: 2, order_qty: 5, personality: fromKey(CAPTAIN_TYPES[t.key], `captain-${t.key}`) },
    })),
  ];
}

async function main(env = process.env) {
  const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY } = env;
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) throw new Error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must both be set.');
  const enable = String(env.ENABLE ?? 'true') !== 'false';
  const H = { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`, 'Content-Type': 'application/json' };
  const api = async (path, init = {}) => {
    const r = await fetch(`${SUPABASE_URL}${path}`, { ...init, headers: { ...H, ...(init.headers || {}) } });
    const text = await r.text();
    if (!r.ok) throw new Error(`${init.method || 'GET'} ${path.split('?')[0]}: ${r.status} ${text.slice(0, 200)}`);
    return text ? JSON.parse(text) : null;
  };
  const lines = [];
  for (const a of newAgents()) {
    const found = await api(`/rest/v1/users?username=eq.${a.username}&select=id`);
    if (found.length) { lines.push(`${a.username}: already exists`); continue; }
    const password = crypto.randomBytes(18).toString('base64url');
    const account = await api('/auth/v1/admin/users', {
      method: 'POST',
      body: JSON.stringify({ email: `${a.username}@foretell.local`, password, email_confirm: true, user_metadata: { username: a.username } }),
    });
    await new Promise((res) => setTimeout(res, 500));   // the signup trigger makes the users row
    const now = new Date().toISOString();
    await api(`/rest/v1/users?id=eq.${account.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ verified_at: now, is_agent_operated: true, agent_operator: a.operator,
        agent_declared_at: now, agent_label: a.label, alias: a.alias }),
    });
    await api('/rest/v1/agent_registry', {
      method: 'POST', headers: { Prefer: 'return=minimal' },
      body: JSON.stringify([{ account_id: account.id, slug: a.username, handler: a.handler, config: a.config, credential_password: password, enabled: enable }]),
    });
    lines.push(`${a.username}: created, ${enable ? 'enabled' : 'disabled'}`);
  }

  const registry = await api('/rest/v1/agent_registry?select=slug,handler,config,account_id,users!inner(is_bot)&limit=1000');
  const rows = registry.map((r) => ({ user_id: r.account_id, ...personaFor({ slug: r.slug, handler: r.handler, config: r.config || {}, isBot: r.users?.is_bot }), updated_at: new Date().toISOString() }));
  // One captain per squad, enforced by a unique index: write captains last.
  rows.sort((x, y) => Number(x.is_captain) - Number(y.is_captain));
  for (let i = 0; i < rows.length; i += 100) {
    await api('/rest/v1/agent_personas?on_conflict=user_id', {
      method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' }, body: JSON.stringify(rows.slice(i, i + 100)),
    });
  }
  const written = rows.filter((r) => r.persona.who).length;
  const kinds = rows.reduce((m, r) => ({ ...m, [r.kind]: (m[r.kind] || 0) + 1 }), {});
  lines.push(`personas: ${rows.length} written (${Object.entries(kinds).map(([k, n]) => `${n} ${k}`).join(', ')}), ${written} with a written character`);
  return lines.join('\n');
}

if (require.main === module) main().then((l) => console.log(l)).catch((e) => { console.error(e.message); process.exit(1); });
module.exports = { main, personaFor, roleFor, newAgents, MODEL_HANDLERS };
