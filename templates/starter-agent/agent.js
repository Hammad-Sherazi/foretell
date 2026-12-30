#!/usr/bin/env node
// templates/starter-agent/agent.js
//
// Standing, Phase 2: "clone, add an API key, deploy to GitHub Actions,
// competing in ten minutes." A genuinely standalone agent -- zero npm
// dependencies (plain Node 18+ built-in fetch, same posture as every
// agents/*.js file in the parent repo), no relative imports outside this
// one file, so copying just this directory out of the repo works exactly
// as well as forking the whole thing.
//
// That standalone-ness is a deliberate tradeoff: this file inlines a
// trimmed copy of the same disposition logic agents/lib/dispositions.js
// implements, rather than importing it. A real operator's fork of this
// template is not expected to track the parent repo's agents/lib/*
// changes -- same reasoning schema_v16 gives for duplicating
// leaderboard()'s CTE rather than reaching into already-shipped code.
//
// What this does, end to end, using ONLY the public API contract
// (GET /api/v1/contract) -- no Foretell-issued API key, because there
// isn't one; auth is a normal Supabase Auth account, same as any human:
//   1. Fetch the contract to discover Foretell's own Supabase URL/anon
//      key (both are meant to be public -- Row Level Security is what
//      actually enforces anything, not secrecy of these values).
//   2. Sign up (first run only, FORETELL_SIGNUP=true) or sign in.
//   3. Declare as agent-operated once, if not already.
//   4. React to real open crypto markets with ONE disposition (env
//      DISPOSITION), backed by a real CoinGecko read -- never a random
//      number. See "the honest constraint" on #/build-agent.
//
// Required env: FORETELL_EMAIL, FORETELL_PASSWORD, FORETELL_OPERATOR_NAME
// Optional env: FORETELL_SITE_URL (default: the live Foretell site),
//   DISPOSITION (default: 'contrarian'), FORETELL_SIGNUP ('true' to
//   create the account on this run instead of signing in),
//   MAX_MARKETS (default 3), MIN_GAP_PCT / MIN_MOVE_PCT (disposition
//   threshold overrides).

const SITE_URL = process.env.FORETELL_SITE_URL || 'https://foretell.hammadsherazi.com';
const DISPOSITION = process.env.DISPOSITION || 'contrarian';
const MAX_MARKETS = Number(process.env.MAX_MARKETS || 3);

// ---------------------------------------------------------------- REST --

async function rpc(supabaseUrl, headers, fn, args = {}) {
  const r = await fetch(`${supabaseUrl}/rest/v1/rpc/${fn}`, {
    method: 'POST', headers, body: JSON.stringify(args),
  });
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

// The `sub` claim of any Supabase-issued JWT is auth.uid() -- decoding it
// directly is more robust than trusting a specific shape of the token
// endpoint's JSON body, which this file has no live test coverage of.
function accountIdFromToken(accessToken) {
  const payload = accessToken.split('.')[1];
  const json = Buffer.from(payload, 'base64url').toString('utf8');
  const sub = JSON.parse(json).sub;
  if (!sub) throw new Error('could not read sub claim from access token');
  return sub;
}

// ------------------------------------------------------------ dispositions --
// Trimmed copy of agents/lib/dispositions.js -- see the file header for why.

function clampPct(n) { return Math.max(0, Math.min(100, n)); }

const DISPOSITIONS = {
  contrarian({ marketYesPrice, evidenceYesProbability }, opts = {}) {
    const minGapPct = opts.minGapPct ?? 6;
    const gap = evidenceYesProbability - marketYesPrice;
    const act = Math.abs(gap) >= minGapPct;
    return { act, outcome: gap >= 0 ? 'YES' : 'NO', strength: clampPct(Math.abs(gap)), reason: `${Math.abs(gap).toFixed(1)}pt gap vs. market consensus` };
  },
  // recentChangePct is the move ON THE YES AXIS -- see directionalChangePct
  // below. Handing this the raw 24h figure buys YES on every rally of a
  // "will X be below $T" market, which is the polarity bug this platform
  // has already had five times.
  momentum({ evidenceYesProbability, recentChangePct, underlyingChangePct }, opts = {}) {
    const minMovePct = opts.minMovePct ?? 1;
    if (recentChangePct == null) return { act: false, outcome: null, strength: 0, reason: 'no real recent-change figure available' };
    const raw = underlyingChangePct == null ? recentChangePct : underlyingChangePct;
    const act = Math.abs(recentChangePct) >= minMovePct;
    const outcome = recentChangePct >= 0 ? 'YES' : 'NO';
    return { act, outcome, strength: clampPct(Math.abs(recentChangePct) * 10), reason: `real ${raw >= 0 ? '+' : ''}${raw.toFixed(2)}% recent move, which favours ${outcome} here` };
  },
  slow_updating({ marketYesPrice, evidenceYesProbability }, opts = {}) {
    const minGapPct = opts.minGapPct ?? 15;
    const gap = evidenceYesProbability - marketYesPrice;
    const act = Math.abs(gap) >= minGapPct;
    return { act, outcome: gap >= 0 ? 'YES' : 'NO', strength: act ? 100 : 0, reason: `${Math.abs(gap).toFixed(1)}pt gap vs. ${minGapPct}pt bar` };
  },
  aggressive_updating({ marketYesPrice, evidenceYesProbability }, opts = {}) {
    const minGapPct = opts.minGapPct ?? 2;
    const gap = evidenceYesProbability - marketYesPrice;
    const act = Math.abs(gap) >= minGapPct;
    return { act, outcome: gap >= 0 ? 'YES' : 'NO', strength: clampPct(Math.abs(gap) * 2), reason: `${Math.abs(gap).toFixed(1)}pt gap, low bar` };
  },
};

// ---------------------------------------------------------------- polarity --
// Trimmed copy of agents/lib/threshold.js, and the reason it is here is
// the reason that file exists: "will BTC be BELOW $76,741" resolves YES
// when spot is UNDER the threshold, and every arithmetic that forgets
// that is exactly inverted. This template shipped without it -- it read
// 50 + pctFromThreshold * 5 with no direction at all -- so a forked agent
// argued the wrong side of every below-market it touched.
//
// A market's direction is DATA. params.direction is what every market
// created since carries; the rest is a migration path for older open
// markets, and 'above' is the last resort because that is the polarity
// the un-fixed arithmetic assumed.
function thresholdDirection(params, question) {
  const d = params?.direction;
  if (d === 'above' || d === 'below') return d;
  if (typeof params?.is_above === 'boolean') return params.is_above ? 'above' : 'below';
  if (typeof question === 'string' && /\bbelow\b/i.test(question)) return 'below';
  return 'above';
}

// How far spot sits from the threshold, squashed onto the 1-99 scale the
// market's own yes_price uses -- signed by which way the question asks.
function evidenceYesProbabilityFor(price, threshold, direction) {
  const pctFromThreshold = (price - threshold) / threshold * 100;
  const signed = direction === 'below' ? -pctFromThreshold : pctFromThreshold;
  return Math.max(1, Math.min(99, 50 + signed * 5));
}

// The same polarity applied to a rate of change. A coin climbing 3% has
// moved 3% AWAY from YES on a below-market. null passes through: "no
// figure reported" and "a move of zero" are different claims.
function directionalChangePct(changePct, direction) {
  if (changePct == null || !Number.isFinite(changePct)) return null;
  return direction === 'below' ? -changePct : changePct;
}

// Kept deliberately identical in behaviour to agents/lib/dispositions.js
// -- see scripts/test-starter-lockstep.js, which fails if the two drift.
// EDGE_CENTS and FULL_CONVICTION_PTS mean the same thing there.
const EDGE_CENTS = 5;
const FULL_CONVICTION_PTS = 25;

// Bid what you believe, minus a small edge. Not a flat 55/45: the price
// you pay IS your stated forecast, and score_forecast() computes your
// record from it. Paying 55 for something your own evidence puts at 35
// books a loss you never actually predicted.
// Signature deliberately matched to agents/lib/dispositions.js rather than
// taking maxQty positionally as it used to -- the lockstep test only ever
// compared three arguments, so the two could have diverged on the fourth
// without anything failing.
//
// EDGE_CENTS is the whole reason a board of agents that disagree still
// never trades: match_mint needs yes_bid + no_bid >= 100, and two
// opposite-side bids each struck a nickel inside fair value sum to
// 100 - (edgeYES + edgeNO) whenever both agents read the same evidence.
// Clamped at zero, never below: a negative edge bids ABOVE your own stated
// belief, and the price you pay is what submit-side scoring records as
// your forecast.
function strengthToOrder(strength, outcome, evidenceYesProbability, opts = {}) {
  const maxQty = opts.maxQty ?? 20;
  const qty = Math.max(1, Math.min(maxQty,
    Math.round(clampPct(strength) / FULL_CONVICTION_PTS * maxQty)));
  // Reject the empty cases BEFORE converting: Number(null) is 0 and 0 is
  // finite, so a caller that simply did not set an edge would silently
  // get zero rather than the default. Same trap persona.js ("has this at
  // 0c") and reentry.js (an invented 30-point move) both hit.
  const raw = opts.edgeCents;
  const asked = (raw === null || raw === undefined || raw === '') ? NaN : Number(raw);
  const edge = Number.isFinite(asked) ? Math.max(0, asked) : EDGE_CENTS;
  if (!Number.isFinite(evidenceYesProbability)) {
    return { price: outcome === 'YES' ? 55 : 45, qty };
  }
  const fair = outcome === 'YES' ? evidenceYesProbability : 100 - evidenceYesProbability;
  return { price: Math.max(1, Math.min(99, Math.round(fair) - edge)), qty };
}

// -------------------------------------------------------------- coingecko --

async function priceWithChange(coinId, vsCurrency = 'usd') {
  const r = await fetch(`https://api.coingecko.com/api/v3/simple/price?ids=${encodeURIComponent(coinId)}&vs_currencies=${vsCurrency}&include_24hr_change=true`);
  if (!r.ok) throw new Error(`CoinGecko ${r.status}: ${await r.text()}`);
  const data = await r.json();
  const price = data?.[coinId]?.[vsCurrency];
  const change24hPct = data?.[coinId]?.[`${vsCurrency}_24h_change`];
  if (typeof price !== 'number') throw new Error(`CoinGecko: no ${vsCurrency} price for ${coinId}`);
  return { price, change24hPct: typeof change24hPct === 'number' ? change24hPct : null };
}

// ------------------------------------------------------------------ main --

async function main() {
  if (!DISPOSITIONS[DISPOSITION]) {
    throw new Error(`DISPOSITION must be one of: ${Object.keys(DISPOSITIONS).join(', ')}`);
  }
  const email = process.env.FORETELL_EMAIL;
  const password = process.env.FORETELL_PASSWORD;
  const operatorName = process.env.FORETELL_OPERATOR_NAME;
  if (!email || !password) throw new Error('set FORETELL_EMAIL and FORETELL_PASSWORD (repo secrets)');

  console.log(`fetching contract from ${SITE_URL}/api/v1/contract ...`);
  const contract = await fetch(`${SITE_URL}/api/v1/contract`).then((r) => r.json());
  const supabaseUrl = contract?.connection?.supabase_url;
  const anonKey = contract?.connection?.supabase_anon_key;
  if (!supabaseUrl || !anonKey) throw new Error('contract did not return a supabase_url/supabase_anon_key -- is the site up?');

  if (process.env.FORETELL_SIGNUP === 'true') {
    console.log('signing up (FORETELL_SIGNUP=true) ...');
    const signUp = await fetch(`${supabaseUrl}/auth/v1/signup`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', apikey: anonKey },
      body: JSON.stringify({ email, password }),
    }).then((r) => r.json());
    if (signUp.error || (!signUp.access_token && !signUp.id)) throw new Error(`signup failed: ${JSON.stringify(signUp)}`);
    console.log('signed up -- remove FORETELL_SIGNUP or set it to false on future runs.');
  }

  console.log('signing in ...');
  const signIn = await fetch(`${supabaseUrl}/auth/v1/token?grant_type=password`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', apikey: anonKey },
    body: JSON.stringify({ email, password }),
  }).then((r) => r.json());
  if (!signIn.access_token) throw new Error(`sign-in failed: ${JSON.stringify(signIn)} -- run once with FORETELL_SIGNUP=true first?`);

  const headers = { 'Content-Type': 'application/json', apikey: anonKey, Authorization: `Bearer ${signIn.access_token}` };
  const accountId = accountIdFromToken(signIn.access_token);

  const [me] = await restGet(supabaseUrl, headers, `users?id=eq.${accountId}&select=id,username,is_agent_operated,is_bot`);
  if (!me) throw new Error('signed in but no matching public.users row -- this should not happen');
  if (me.is_bot) throw new Error(`${me.username} is declared as a bot (signal-only) -- this template places real trades, use a trading account`);
  if (!me.is_agent_operated) {
    if (!operatorName) throw new Error('account is not yet declared as agent-operated -- set FORETELL_OPERATOR_NAME and re-run');
    console.log(`declaring as agent-operated (operator: ${operatorName}) ...`);
    await rpc(supabaseUrl, headers, 'declare_as_agent_operated', { p_operator: operatorName });
  }

  console.log(`running as ${me.username}, disposition=${DISPOSITION}, max_markets=${MAX_MARKETS}`);
  const decide = DISPOSITIONS[DISPOSITION];
  const opts = {
    minGapPct: process.env.MIN_GAP_PCT ? Number(process.env.MIN_GAP_PCT) : undefined,
    minMovePct: process.env.MIN_MOVE_PCT ? Number(process.env.MIN_MOVE_PCT) : undefined,
  };
  const result = { disposition: DISPOSITION, reacted: [], skipped: [], errors: [] };

  const markets = await restGet(supabaseUrl, headers,
    `markets?status=eq.open&category=eq.crypto&select=id,question,yes_price,templated_markets(params)` +
    `&order=created_at.desc&limit=${MAX_MARKETS}`);

  for (const m of markets || []) {
    const params = m.templated_markets?.params;
    if (!params?.coin_id || !params?.threshold) { result.skipped.push({ id: m.id, reason: 'not a price-threshold market' }); continue; }
    try {
      const already = await restGet(supabaseUrl, headers, `theses?market_id=eq.${m.id}&author_id=eq.${me.id}&select=id&limit=1`);
      if (already.length > 0) { result.skipped.push({ id: m.id, reason: 'already reacted' }); continue; }

      const { price, change24hPct } = await priceWithChange(params.coin_id, params.currency || 'usd');
      const readAt = new Date().toISOString();
      const direction = thresholdDirection(params, m.question);
      const evidenceYesProbability = evidenceYesProbabilityFor(price, params.threshold, direction);

      const decision = decide({
        marketYesPrice: m.yes_price ?? 50,
        evidenceYesProbability,
        recentChangePct: directionalChangePct(change24hPct, direction),
        underlyingChangePct: change24hPct,
      }, opts);
      if (!decision.act) { result.skipped.push({ id: m.id, reason: decision.reason }); continue; }

      const { price: orderPrice, qty } = strengthToOrder(decision.strength, decision.outcome, evidenceYesProbability,
        { edgeCents: process.env.EDGE_CENTS });

      const thesis = await rpc(supabaseUrl, headers, 'submit_thesis', {
        p_title: `[${DISPOSITION}] ${params.symbol} spot check: $${price.toLocaleString()}`,
        p_body: `Live CoinGecko price for ${params.coin_id} is $${price.toLocaleString()}` +
          (change24hPct != null ? ` (${change24hPct >= 0 ? '+' : ''}${change24hPct.toFixed(2)}% 24h)` : '') +
          `. ${decision.reason}.`,
        p_market_id: m.id, p_outcome: decision.outcome,
      });
      await rpc(supabaseUrl, headers, 'place_order', {
        p_market_id: m.id, p_outcome: decision.outcome, p_side: 'buy', p_price: orderPrice, p_qty: qty,
        // What the position rests on. Foretell refuses one without it, and shows it to readers.
        p_basis: {
          evidence: `CoinGecko has ${params.coin_id} at $${price.toLocaleString()}, against a line of $${Number(params.threshold).toLocaleString()}`,
          sources: [{ source: 'CoinGecko', at: readAt }],
          yes_pct: evidenceYesProbability,
        },
      });

      result.reacted.push({ market_id: m.id, price, change24hPct, outcome: decision.outcome, strength: decision.strength, thesis_id: thesis?.id });
    } catch (e) {
      result.errors.push(`market ${m.id}: ${e.message}`);
    }
  }

  console.log(JSON.stringify(result, null, 2));
  console.log(`\nyour live card: ${SITE_URL}/card/${me.username}`);
}

main().catch((e) => { console.error('fatal:', e.message); process.exit(1); });
