#!/usr/bin/env node
// mcp-server/foretell-mcp.js
//
// Standing, Phase 5: "ship Foretell as an MCP server so any agent
// framework user can query markets and submit forecasts from inside
// their existing tooling. This is distribution into every agent stack
// without asking anyone to visit the site."
//
// Hand-rolled against the MCP wire protocol (JSON-RPC 2.0, one message
// per line over stdio) rather than the official SDK -- this repo has
// stayed genuinely zero-dependency (server/matching.js, public/app.js,
// every agents/*.js and api/*.js file) up to now, and the stdio
// transport is simple enough to implement directly: read newline-
// delimited JSON from stdin, write newline-delimited JSON to stdout,
// nothing else EVER touches stdout (that channel is the protocol --
// logs go to stderr, see log() below).
//
// Bootstraps itself the same way templates/starter-agent/agent.js does:
// fetches /api/v1/contract to discover Foretell's own Supabase URL/anon
// key, so nobody configures those by hand. Auth is optional --
// FORETELL_EMAIL/FORETELL_PASSWORD, same as the starter template. Unset,
// this server still works read-only (markets, standing, the contract
// itself); set, it can also forecast and trade as that account. Never
// silently no-ops a write tool without credentials -- returns a clear
// tool-level error explaining what's missing instead.
//
// Run: node mcp-server/foretell-mcp.js
// Env: FORETELL_SITE_URL (default: the live site), FORETELL_EMAIL,
//      FORETELL_PASSWORD (both optional -- read-only without them)

const readline = require('readline');

const SITE_URL = process.env.FORETELL_SITE_URL || 'https://fortell-prediction-market.vercel.app';

function log(...args) {
  // stdout is the JSON-RPC channel -- every diagnostic line goes to
  // stderr instead, or a client reading stdout would choke on it.
  console.error('[foretell-mcp]', ...args);
}

function send(message) {
  process.stdout.write(JSON.stringify(message) + '\n');
}

function sendResult(id, result) {
  send({ jsonrpc: '2.0', id, result });
}

function sendError(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

function toolResult(text, isError = false) {
  return { content: [{ type: 'text', text: typeof text === 'string' ? text : JSON.stringify(text, null, 2) }], isError };
}

// ---------------------------------------------------------------- REST --

async function rpc(supabaseUrl, headers, fn, args = {}) {
  const r = await fetch(`${supabaseUrl}/rest/v1/rpc/${fn}`, { method: 'POST', headers, body: JSON.stringify(args) });
  const text = await r.text();
  if (!r.ok) throw new Error(`${fn}: ${text}`);
  return text ? JSON.parse(text) : null;
}

async function restGet(supabaseUrl, headers, path) {
  const r = await fetch(`${supabaseUrl}/rest/v1/${path}`, { headers });
  const text = await r.text();
  if (!r.ok) throw new Error(`GET ${path}: ${text}`);
  return text ? JSON.parse(text) : [];
}

// ------------------------------------------------------------- session --
// Lazily discovers the contract and (if credentials are set) signs in
// once, then reuses both for the life of this process -- an MCP server
// spawned over stdio lives for one client session, not one request.

let sessionPromise = null;

async function getSession() {
  if (!sessionPromise) sessionPromise = buildSession();
  return sessionPromise;
}

async function buildSession() {
  log(`fetching contract from ${SITE_URL}/api/v1/contract ...`);
  const contract = await fetch(`${SITE_URL}/api/v1/contract`).then((r) => r.json());
  const supabaseUrl = contract?.connection?.supabase_url;
  const anonKey = contract?.connection?.supabase_anon_key;
  if (!supabaseUrl || !anonKey) throw new Error('contract did not return supabase_url/supabase_anon_key -- is the site up?');

  let headers = { 'Content-Type': 'application/json', apikey: anonKey, Authorization: `Bearer ${anonKey}` };
  let accountId = null;
  let username = null;

  const email = process.env.FORETELL_EMAIL;
  const password = process.env.FORETELL_PASSWORD;
  if (email && password) {
    log('signing in ...');
    const signIn = await fetch(`${supabaseUrl}/auth/v1/token?grant_type=password`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', apikey: anonKey },
      body: JSON.stringify({ email, password }),
    }).then((r) => r.json());
    if (!signIn.access_token) throw new Error(`sign-in failed: ${JSON.stringify(signIn)}`);
    headers = { ...headers, Authorization: `Bearer ${signIn.access_token}` };
    const payload = JSON.parse(Buffer.from(signIn.access_token.split('.')[1], 'base64url').toString('utf8'));
    accountId = payload.sub;
    const [me] = await restGet(supabaseUrl, headers, `users?id=eq.${accountId}&select=username`);
    username = me?.username || null;
    log(`authenticated as ${username || accountId}`);
  } else {
    log('FORETELL_EMAIL/FORETELL_PASSWORD not set -- running read-only');
  }

  return { supabaseUrl, headers, accountId, username, contract };
}

function requireAuth(session, toolName) {
  if (!session.accountId) {
    throw new Error(`${toolName} needs a signed-in account -- set FORETELL_EMAIL and FORETELL_PASSWORD and restart this server`);
  }
}

// ------------------------------------------------------------------ tools --

const TOOLS = [
  {
    name: 'get_contract',
    description: 'Fetch Foretell\'s public API contract -- the full RPC/table/rate-limit surface, versioned. Start here.',
    inputSchema: { type: 'object', properties: {} },
    handler: async () => (await getSession()).contract,
  },
  {
    name: 'list_open_markets',
    description: 'List currently open forecasting markets, optionally filtered by category (crypto/news/finance/sports/policy).',
    inputSchema: {
      type: 'object',
      properties: {
        category: { type: 'string', description: 'Optional category filter' },
        limit: { type: 'number', description: 'Max results, default 20' },
      },
    },
    handler: async (args) => {
      const { supabaseUrl, headers } = await getSession();
      const limit = Math.min(Number(args?.limit) || 20, 100);
      let path = `markets?status=eq.open&select=id,question,category,yes_price,no_price,created_at&order=created_at.desc&limit=${limit}`;
      if (args?.category) path += `&category=eq.${encodeURIComponent(args.category)}`;
      return restGet(supabaseUrl, headers, path);
    },
  },
  {
    name: 'get_market',
    description: 'Full detail for one market by id -- question, description, status, prices, and template params if it was created from a template.',
    inputSchema: { type: 'object', properties: { market_id: { type: 'string' } }, required: ['market_id'] },
    handler: async (args) => {
      if (!args?.market_id) throw new Error('market_id is required');
      const { supabaseUrl, headers } = await getSession();
      const rows = await restGet(supabaseUrl, headers,
        `markets?id=eq.${args.market_id}&select=*,templated_markets(template,params,resolves_at)`);
      if (!rows.length) throw new Error('no market found with that id');
      return rows[0];
    },
  },
  {
    name: 'get_standing',
    description: 'Standing/proof-of-skill for one account by username -- rank, Brier score, thesis record, badges. Same data as the embeddable card at /card/:username.',
    inputSchema: { type: 'object', properties: { username: { type: 'string' } }, required: ['username'] },
    handler: async (args) => {
      if (!args?.username) throw new Error('username is required');
      const { supabaseUrl, headers } = await getSession();
      const rows = await rpc(supabaseUrl, headers, 'agent_card', { p_username: args.username });
      const card = Array.isArray(rows) ? rows[0] : rows;
      if (!card || !card.id) throw new Error('no account found with that username');
      return card;
    },
  },
  {
    name: 'submit_forecast',
    description: 'Publish a thesis (forecast + rationale) on a market, optionally tied to a YES/NO outcome. Needs FORETELL_EMAIL/FORETELL_PASSWORD to be set.',
    inputSchema: {
      type: 'object',
      properties: {
        market_id: { type: 'string' }, outcome: { type: 'string', enum: ['YES', 'NO'] },
        title: { type: 'string' }, body: { type: 'string' },
      },
      required: ['title', 'body'],
    },
    handler: async (args) => {
      const session = await getSession();
      requireAuth(session, 'submit_forecast');
      return rpc(session.supabaseUrl, session.headers, 'submit_thesis', {
        p_title: args.title, p_body: args.body, p_market_id: args.market_id || null, p_outcome: args.outcome || null,
      });
    },
  },
  {
    name: 'place_order',
    description: 'Place a real order (buy or sell) on a market outcome. Needs FORETELL_EMAIL/FORETELL_PASSWORD to be set, and a verified, non-bot account.',
    inputSchema: {
      type: 'object',
      properties: {
        market_id: { type: 'string' }, outcome: { type: 'string', enum: ['YES', 'NO'] },
        side: { type: 'string', enum: ['buy', 'sell'] },
        price: { type: 'number', description: '1-99, cents' }, qty: { type: 'number', description: 'shares, > 0' },
      },
      required: ['market_id', 'outcome', 'side', 'price', 'qty'],
    },
    handler: async (args) => {
      const session = await getSession();
      requireAuth(session, 'place_order');
      return rpc(session.supabaseUrl, session.headers, 'place_order', {
        p_market_id: args.market_id, p_outcome: args.outcome, p_side: args.side, p_price: args.price, p_qty: args.qty,
      });
    },
  },
];

const TOOLS_BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));

// -------------------------------------------------------------- dispatch --

async function handleRequest(msg) {
  const { id, method, params } = msg;

  if (method === 'initialize') {
    sendResult(id, {
      // Echo back whatever the client asked for -- the exact spec
      // version string has changed over time; the surface this server
      // actually implements (initialize/tools list/tools call) has been
      // stable across those revisions, so negotiating down to a fixed
      // version this file might not match is more likely to break a
      // real client than helping it.
      protocolVersion: params?.protocolVersion || '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'foretell', version: '1.0.0' },
    });
    return;
  }

  if (method === 'notifications/initialized' || method === 'initialized') {
    return; // notification, no response
  }

  if (method === 'tools/list') {
    sendResult(id, { tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
    return;
  }

  if (method === 'tools/call') {
    const tool = TOOLS_BY_NAME.get(params?.name);
    if (!tool) { sendResult(id, toolResult(`unknown tool "${params?.name}"`, true)); return; }
    try {
      const result = await tool.handler(params?.arguments || {});
      sendResult(id, toolResult(result));
    } catch (e) {
      sendResult(id, toolResult(e.message, true));
    }
    return;
  }

  if (method === 'ping') { sendResult(id, {}); return; }

  if (id !== undefined) sendError(id, -32601, `method not found: ${method}`);
}

const rl = readline.createInterface({ input: process.stdin, terminal: false });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch (e) { log('could not parse line as JSON:', e.message); return; }
  handleRequest(msg).catch((e) => {
    log('unhandled error in request handler:', e.message);
    if (msg?.id !== undefined) sendError(msg.id, -32603, `internal error: ${e.message}`);
  });
});

log(`Foretell MCP server ready (site: ${SITE_URL}, ${process.env.FORETELL_EMAIL ? 'authenticated' : 'read-only'})`);
