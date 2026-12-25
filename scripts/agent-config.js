#!/usr/bin/env node
'use strict';
// Change an agent's registry row from the terminal, so nothing needs the SQL
// editor: switch it on or off, and set the teams or companies it openly backs.
//
//   export SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=...
//   node scripts/agent-config.js <slug> [--on|--off] [--favour "Name:points" ...] [--no-favours]
//
//   node scripts/agent-config.js preacher-agent --on
//   node scripts/agent-config.js cricket-signal-agent --favour "Brisbane Heat:6" --favour "Sydney Sixers:6"
//
// Only `enabled` and `config.allegiances` are touched; every other key in the
// row's config is kept. Points are capped at 10 here as well as in
// agents/lib/allegiance.js. Prints the row as it now stands, without the
// password or any API key.

const MAX_LEAN = 10;

function parseArgs(argv) {
  const [slug, ...rest] = argv;
  if (!slug || slug.startsWith('--')) throw new Error('first argument is the agent slug, e.g. cricket-signal-agent');
  const out = { slug, enabled: undefined, favours: undefined };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--on') out.enabled = true;
    else if (a === '--off') out.enabled = false;
    else if (a === '--no-favours') out.favours = [];
    else if (a === '--favour') {
      const raw = rest[++i] || '';
      const m = raw.match(/^(.+?):\s*(\d+)$/);
      if (!m) throw new Error(`--favour needs "Name:points", got "${raw}"`);
      const pts = Number(m[2]);
      if (!(pts >= 1 && pts <= MAX_LEAN)) throw new Error(`points must be 1 to ${MAX_LEAN}, got ${pts}`);
      (out.favours ||= []).push({ favours: m[1].trim(), lean_pts: pts });
    } else throw new Error(`unknown option ${a}`);
  }
  if (out.enabled === undefined && out.favours === undefined) throw new Error('nothing to change: give --on, --off, --favour or --no-favours');
  return out;
}

async function main(argv = process.argv.slice(2), env = process.env) {
  const args = parseArgs(argv);
  const base = env.SUPABASE_URL; const key = env.SUPABASE_SERVICE_ROLE_KEY;
  if (!base || !key) throw new Error('set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY first');
  const H = { apikey: key, authorization: `Bearer ${key}`, 'content-type': 'application/json' };
  const api = async (path, init = {}) => {
    const res = await fetch(`${base}${path}`, { ...init, headers: { ...H, ...(init.headers || {}) } });
    const text = await res.text();
    if (!res.ok) throw new Error(`${res.status} ${text.slice(0, 200)}`);
    return text ? JSON.parse(text) : null;
  };
  const q = `/rest/v1/agent_registry?slug=eq.${encodeURIComponent(args.slug)}`;
  const [row] = await api(`${q}&select=slug,enabled,config`);
  if (!row) throw new Error(`no agent called ${args.slug} -- run scripts/setup-second-opinions.js first`);

  const patch = {};
  if (args.enabled !== undefined) patch.enabled = args.enabled;
  if (args.favours !== undefined) {
    const config = { ...(row.config || {}) };
    if (args.favours.length) config.allegiances = args.favours; else delete config.allegiances;
    patch.config = config;
  }
  const [after] = await api(`${q}&select=slug,enabled,config`, {
    method: 'PATCH', headers: { Prefer: 'return=representation' }, body: JSON.stringify(patch),
  });
  const backs = (after.config?.allegiances || []).map((a) => `${a.favours} (+${a.lean_pts})`).join(', ') || 'nobody';
  return `${after.slug}: ${after.enabled ? 'on' : 'off'}, backs ${backs}`;
}

if (require.main === module) {
  main().then((line) => console.log(line)).catch((e) => { console.error(e.message); process.exit(1); });
}
module.exports = { parseArgs, main };
