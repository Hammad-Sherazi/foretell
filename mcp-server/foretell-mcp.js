#!/usr/bin/env node
'use strict';
// Foretell's MCP server, run on your own machine over stdio. The tools and the
// protocol are in lib/mcp.js, shared with the hosted one at /mcp.
//
// Read-only. It never signs in, and it has no tool that places an order or
// posts. stdout is the protocol channel: everything else goes to stderr.
//
// Run: node mcp-server/foretell-mcp.js
// Env: FORETELL_SITE_URL (default: the live site)
const readline = require('readline');
const { answer } = require('../lib/mcp');
const { createReader } = require('../lib/signal');

const SITE_URL = (process.env.FORETELL_SITE_URL || 'https://foretell.hammadsherazi.com').replace(/\/+$/, '');
const log = (...args) => console.error('[foretell-mcp]', ...args);

// The site's contract names the public database address and key. Read once; a
// failure is not kept, so the next call tries again.
let opened = null;
function open() {
  opened ||= (async () => {
    const r = await fetch(`${SITE_URL}/api/v1/contract`, { signal: AbortSignal.timeout(10e3) });
    if (!r.ok) throw new Error(`could not reach Foretell (HTTP ${r.status})`);
    const { connection } = await r.json();
    if (!connection?.supabase_url || !connection?.supabase_anon_key) throw new Error('Foretell did not say where to read from');
    return { siteUrl: SITE_URL, get: createReader({ supabaseUrl: connection.supabase_url, anonKey: connection.supabase_anon_key }) };
  })().catch((e) => { opened = null; throw e; });
  return opened;
}

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);

readline.createInterface({ input: process.stdin, terminal: false }).on('line', async (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch {
    send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'not valid JSON' } });
    return;
  }
  const out = await answer(msg, open);
  if (out) send(out);
});

if (process.env.FORETELL_EMAIL || process.env.FORETELL_PASSWORD) {
  log('FORETELL_EMAIL and FORETELL_PASSWORD are no longer used: this server only reads. You can remove them.');
}
log(`ready, read-only (${SITE_URL})`);
