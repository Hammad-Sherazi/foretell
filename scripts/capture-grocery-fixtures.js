#!/usr/bin/env node
//
// scripts/capture-grocery-fixtures.js
//
//   node scripts/capture-grocery-fixtures.js
//
// PHASE 0 of the grocery build, and it is blocking on purpose -- same
// discipline as scripts/capture-faa-fixtures.js, for the same reason.
//
// The whole scoring design rests on one thing being obtainable: THE SAME
// ITEM'S PRICE AT THREE OR MORE RETAILERS, TIMESTAMPED, REPEATABLY. An
// agent's score is its REGRET against the cheapest basket that was
// actually achievable that week, and regret is uncomputable unless we
// recorded what was on offer at the moment it chose. If this script
// comes back with nothing usable, the design collapses to
// savings-versus-last-week, which is the weak version everyone already
// ships -- so this runs before a line of the real thing is written.
//
// Market: AUSTRALIA. Woolworths + Coles is ~65% of the market, so two
// integrations produce a meaningful comparison, versus five-plus parsers
// before the first number means anything in the UK. Aldi AU has only a
// limited online presence and is a known hole in any AU comparison.
//
// CONFIDENCE, per the bridge-pattern checklist in AGENTS.md: every URL
// below is INFERRED -- these are the retailers' own web-app endpoints,
// not documented public APIs, and nothing here has ever made a real
// request. That is one notch weaker than agents/lib/openmeteo.js shipped
// at (published docs) and the same as agents/lib/moltbook.js, which was
// right about the endpoint and wrong about the response shape. The
// browser's own network tab is the authority: open the site, search for
// milk, and read what the page itself calls.
//
// COURTESY, and it is not optional. These are commercial sites, not a
// government feed with no published rate limit. Requests are serial,
// spaced well apart, carry a real identifying User-Agent, and total
// under a dozen for the whole run. Honour robots.txt before this becomes
// anything that runs on a schedule.
//
// LICENSING, and this is the one real difference from the FAA script.
// FAA fixtures are public-domain US government work, so they are
// committed and npm test exercises them forever. A retailer's price data
// is commercial, and AGENTS.md already had to turn redistributability
// into a correctness constraint once -- OpenSky's no-redistribution
// clause ruled out an otherwise perfect data source because this
// platform publishes signed, redistributable claims. Same shape here:
//
//   raw responses  -> scripts/fixtures/grocery/raw/   (GITIGNORED)
//   the shape      -> scripts/fixtures/grocery/shape-report.md  (commit this)
//
// The shape report carries key names, types and nesting and NO prices or
// product names, so it is safe to commit and is the thing the parser
// gets written against. Redacted fixtures for the test suite -- real
// structure, synthetic values -- are Phase 1's job.
//
// Zero dependencies, plain Node 18+ fetch, no environment variables, no
// secrets. Same posture as every other script here.

const fs = require('fs');
const path = require('path');

const OUT_DIR = path.join(__dirname, 'fixtures', 'grocery');
const RAW_DIR = path.join(OUT_DIR, 'raw');

const TIMEOUT_MS = 20000;

// Spaced far wider than the FAA script's 1500ms. Nothing here is urgent
// and a burst from one IP against a retailer is how an endpoint acquires
// a rate limit it did not previously have.
const GAP_MS = 3000;

// A real, identifying agent string. A product whose entire claim is
// auditability does not get to pretend to be a browser.
const UA = 'ForetellGroceryProbe/0.1 (+phase-0 shape discovery; contact: see repo)';

// Two search terms, not twenty. The point of this run is the SHAPE, and
// a second term only exists to confirm the first was not a fluke.
const TERMS = ['milk 2l', 'tinned tomatoes'];

// ---------------------------------------------------------------------
// Candidates.
//
// `build` returns the request for one search term, so a POST-bodied
// search (Woolworths) and a query-string one (Coles) can sit in the same
// list. `name` becomes the fixture filename, so keep it filesystem-safe.
//
// More than one candidate per retailer on purpose: which path is live is
// part of what is unknown, and a 404 on some of them is an expected
// outcome rather than a failure.
// ---------------------------------------------------------------------
const CANDIDATES = [
  {
    name: 'woolworths-search',
    retailer: 'woolworths',
    build: (term) => ({
      url: 'https://www.woolworths.com.au/apis/ui/Search/products',
      method: 'POST',
      body: {
        SearchTerm: term,
        PageNumber: 1,
        PageSize: 24,
        SortType: 'TraderRelevance',
        IsSpecial: false,
      },
    }),
  },
  {
    name: 'woolworths-browse-specials',
    retailer: 'woolworths',
    build: () => ({
      url: 'https://www.woolworths.com.au/apis/ui/PiesCategoriesWithSpecials',
      method: 'GET',
    }),
    once: true, // not per-term
  },
  {
    name: 'coles-search-api',
    retailer: 'coles',
    build: (term) => ({
      url: `https://www.coles.com.au/api/products?q=${encodeURIComponent(term)}&limit=24`,
      method: 'GET',
    }),
  },
  {
    // Coles serves a Next.js app, so its real data route is
    // /_next/data/<buildId>/... and buildId changes on every deploy.
    // Probing it blind is expected to 404; what makes this candidate
    // worth a request is that the 404 CONFIRMS the two-step (fetch the
    // page, read __NEXT_DATA__.buildId, then call the data route)
    // rather than leaving us guessing which shape Coles uses.
    name: 'coles-next-data-blind',
    retailer: 'coles',
    build: (term) =>
      ({ url: `https://www.coles.com.au/_next/data/BUILDID/en/search/products.json?q=${encodeURIComponent(term)}`,
         method: 'GET' }),
    once: true,
  },
  {
    name: 'coles-search-page',
    retailer: 'coles',
    // The HTML page itself. If the JSON routes are closed, the embedded
    // __NEXT_DATA__ blob in this page is the fallback, and knowing that
    // is a genuine Phase 0 result rather than a dead end.
    build: (term) =>
      ({ url: `https://www.coles.com.au/search/products?q=${encodeURIComponent(term)}`,
         method: 'GET', accept: 'text/html' }),
    once: true,
  },
  {
    name: 'iga-search',
    retailer: 'iga',
    build: (term) =>
      ({ url: `https://www.igashop.com.au/api/storefront/stores/products/search?q=${encodeURIComponent(term)}`,
         method: 'GET' }),
    once: true,
  },
];

// ---------------------------------------------------------------------

// agents/lib/openmeteo.js had to learn this the hard way: `fetch failed`
// on its own names nothing, and undici puts the real reason on `cause`.
function describe(e) {
  const base = e?.message || String(e);
  const cause = e?.cause?.code || e?.cause?.message;
  return cause ? `${base} (${cause})` : base;
}

// Bot protection is the most likely outcome here and the most important
// thing to report accurately, because it changes the plan rather than
// ending it: a challenge page means the route is a headless browser
// (Chromium is already installed in this project's environment) or a
// partner feed, NOT that the data is unobtainable. Reporting it as a
// generic failure would hide that.
const CHALLENGE_MARKERS = [
  [/cf-browser-verification|cf_chl|__cf_bm|cloudflare/i, 'Cloudflare'],
  [/_abck|akamai|ak_bmsc/i, 'Akamai'],
  [/perimeterx|_px[0-9]?=/i, 'PerimeterX'],
  [/pardon our interruption|distil|imperva/i, 'Imperva/Distil'],
  [/captcha|are you a human|unusual traffic/i, 'generic captcha'],
  [/access denied|request blocked|forbidden by/i, 'generic block'],
];

function challengeIn(body, status) {
  for (const [re, who] of CHALLENGE_MARKERS) {
    if (re.test(body)) return who;
  }
  // A bare 403 with an HTML body and no marker is still almost certainly
  // bot protection; say so as a guess rather than as a fact.
  if ((status === 403 || status === 429) && body.trimStart().startsWith('<')) {
    return 'unidentified (HTML body on a ' + status + ')';
  }
  return null;
}

// A compact structural summary rather than the whole body. Learning
// WHICH KEYS EXIST is the entire point of the run, and a 400KB dump
// buries it. Values are described, never reproduced -- which is also
// what makes this output committable.
function shapeOf(value, depth = 0) {
  if (value === null) return 'null';
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]';
    return `[${value.length} x ${shapeOf(value[0], depth + 1)}]`;
  }
  if (typeof value === 'object') {
    const keys = Object.keys(value);
    // Depth 6, not the FAA script's 4. That script reads a shallow feed
    // (one row per airport); a grocery body nests wrapper -> results ->
    // element -> pricing -> field, so a cap of 4 collapsed the product
    // keys at exactly the level where the key names ARE the finding.
    // Caught by running the fabricated-input check rather than by
    // reading this, which is why that check exists.
    //
    // And when it does truncate, NAME the keys rather than counting
    // them: a count tells you nothing, and the names are what the
    // parser gets written against.
    if (depth >= 6) return `{ ${keys.join(', ')} }`;
    return `{ ${keys.map((k) => `${k}: ${shapeOf(value[k], depth + 1)}`).join(', ')} }`;
  }
  if (typeof value === 'string') return 'string';
  if (typeof value === 'number') return 'number';
  return typeof value;
}

// The one semantic question Phase 0 has to answer, asked of a parsed
// body: is there a PRICE and a NAME in here anywhere? Walks the object
// looking for keys that smell like each, and reports the PATHS it found
// -- not the values. A response with a product list and no price field
// is a very different finding from one with both.
function findPriceAndName(value, at = '$', found = { price: [], name: [], unit: [] }, depth = 0) {
  if (depth > 6 || value === null || typeof value !== 'object') return found;
  if (Array.isArray(value)) {
    if (value.length) findPriceAndName(value[0], `${at}[0]`, found, depth + 1);
    return found;
  }
  for (const [k, v] of Object.entries(value)) {
    const p = `${at}.${k}`;
    if (/^(price|cost|amount)$|price$|^was|wasprice|saleprice|current.*price/i.test(k)
        && (typeof v === 'number' || typeof v === 'string')) {
      found.price.push(p);
    } else if (/(name|title|description|displayname)$/i.test(k) && typeof v === 'string') {
      found.name.push(p);
    } else if (/(cupprice|unitprice|perunit|packagesize|size|unit)$/i.test(k)) {
      found.unit.push(p);
    }
    if (v && typeof v === 'object') findPriceAndName(v, p, found, depth + 1);
  }
  return found;
}

async function probe(candidate, term) {
  const req = candidate.build(term);
  const started = Date.now();
  const label = candidate.once ? candidate.name : `${candidate.name}--${term.replace(/\W+/g, '-')}`;

  try {
    const res = await fetch(req.url, {
      method: req.method || 'GET',
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: {
        accept: req.accept || 'application/json, text/plain, */*',
        'accept-language': 'en-AU,en;q=0.9',
        'user-agent': UA,
        ...(req.body ? { 'content-type': 'application/json' } : {}),
      },
      ...(req.body ? { body: JSON.stringify(req.body) } : {}),
    });
    const body = await res.text();
    const ms = Date.now() - started;

    const challenge = challengeIn(body, res.status);
    if (challenge) {
      fs.writeFileSync(path.join(RAW_DIR, `${label}.blocked.txt`), body.slice(0, 20000));
      return { label, candidate, ok: false, blocked: challenge, status: res.status, ms,
               note: `bot protection: ${challenge}` };
    }

    if (!res.ok) {
      return { label, candidate, ok: false, status: res.status, ms,
               note: body.slice(0, 200).replace(/\s+/g, ' ') };
    }

    let parsed;
    try {
      parsed = JSON.parse(body);
    } catch {
      // Worth recording rather than discarding. If what comes back is
      // the HTML page, the question becomes whether __NEXT_DATA__ (or an
      // equivalent embedded blob) is in it -- which is a real route, not
      // a failure, and is the single most useful thing this run can say
      // about Coles.
      fs.writeFileSync(path.join(RAW_DIR, `${label}.raw.html`), body);
      const nextData = /id="__NEXT_DATA__"[^>]*>([\s\S]{0,80})/.exec(body);
      const embedded = nextData ? ' -- contains __NEXT_DATA__, so the page itself is a usable route'
                                : ' -- no __NEXT_DATA__ found';
      return { label, candidate, ok: false, status: res.status, ms, html: true,
               note: `200 but HTML (${body.length} bytes)${embedded}` };
    }

    fs.writeFileSync(path.join(RAW_DIR, `${label}.json`), JSON.stringify(parsed, null, 2));
    const fields = findPriceAndName(parsed);
    return { label, candidate, ok: true, status: res.status, ms,
             bytes: body.length, shape: shapeOf(parsed), fields };
  } catch (e) {
    return { label, candidate, ok: false, status: 0, ms: Date.now() - started,
             note: describe(e) };
  }
}

function writeShapeReport(results) {
  const lines = [];
  lines.push('# Grocery Phase 0 — shape report (AU)');
  lines.push('');
  lines.push(`Captured ${new Date().toISOString()} by \`scripts/capture-grocery-fixtures.js\`.`);
  lines.push('');
  lines.push('Key names, types and nesting only. **No prices and no product names**,');
  lines.push('so this file is safe to commit while `raw/` is not — see the licensing');
  lines.push('note in the script header.');
  lines.push('');

  for (const r of results) {
    lines.push(`## ${r.label}  (${r.candidate.retailer})`);
    lines.push('');
    lines.push(`- status: \`${r.status || 'ERR'}\`, ${r.ms}ms`);
    if (r.ok) {
      lines.push(`- bytes: ${r.bytes}`);
      lines.push('- shape:');
      lines.push('');
      lines.push('```');
      lines.push(r.shape);
      lines.push('```');
      lines.push('');
      const f = r.fields;
      lines.push(`- price-ish paths: ${f.price.length ? f.price.slice(0, 8).map((p) => `\`${p}\``).join(', ') : '**none found**'}`);
      lines.push(`- name-ish paths: ${f.name.length ? f.name.slice(0, 8).map((p) => `\`${p}\``).join(', ') : '**none found**'}`);
      lines.push(`- unit/size paths: ${f.unit.length ? f.unit.slice(0, 8).map((p) => `\`${p}\``).join(', ') : 'none found'}`);
    } else {
      lines.push(`- outcome: ${r.note}`);
    }
    lines.push('');
  }

  fs.writeFileSync(path.join(OUT_DIR, 'shape-report.md'), lines.join('\n'));
}

async function main() {
  fs.mkdirSync(RAW_DIR, { recursive: true });

  const jobs = [];
  for (const c of CANDIDATES) {
    if (c.once) jobs.push([c, TERMS[0]]);
    else for (const t of TERMS) jobs.push([c, t]);
  }

  console.log(`\nGrocery Phase 0 — Australia. ${jobs.length} requests, ${GAP_MS}ms apart.`);
  console.log(`Raw   -> ${path.relative(process.cwd(), RAW_DIR)}  (gitignored)`);
  console.log(`Shape -> ${path.relative(process.cwd(), path.join(OUT_DIR, 'shape-report.md'))}  (commit this)\n`);

  const results = [];
  for (const [c, term] of jobs) {
    const r = await probe(c, term);
    results.push(r);

    const head = r.ok ? `ok  ${r.status}` : r.blocked ? `BOT ${r.status}` : `--  ${r.status || 'ERR'}`;
    console.log(`  ${head}  ${String(r.ms).padStart(5)}ms  ${r.label}`);
    if (r.ok) {
      console.log(`        ${r.bytes} bytes`);
      console.log(`        price paths: ${r.fields.price.slice(0, 3).join(', ') || 'NONE'}`);
      console.log(`        name  paths: ${r.fields.name.slice(0, 3).join(', ') || 'NONE'}`);
    } else {
      console.log(`        ${r.note}`);
    }
    await new Promise((res) => setTimeout(res, GAP_MS));
  }

  writeShapeReport(results);

  const live = results.filter((r) => r.ok);
  const priced = live.filter((r) => r.fields.price.length && r.fields.name.length);
  const retailersPriced = new Set(priced.map((r) => r.candidate.retailer));
  const blocked = results.filter((r) => r.blocked);
  const html = results.filter((r) => r.html);

  console.log(`\n${live.length}/${results.length} returned JSON.`);
  console.log(`${priced.length} carried both a price and a name.`);
  console.log(`Retailers with a usable priced response: ${retailersPriced.size} (${[...retailersPriced].join(', ') || 'none'})`);
  if (blocked.length) console.log(`${blocked.length} hit bot protection: ${[...new Set(blocked.map((b) => b.blocked))].join(', ')}`);
  if (html.length) console.log(`${html.length} returned HTML — check the notes above for __NEXT_DATA__.`);
  console.log('');

  // The verdict, stated against the thing the design actually needs
  // rather than against "did any request succeed".
  if (retailersPriced.size >= 2) {
    console.log('VERDICT: viable. Two or more retailers return a priced, named');
    console.log('product list, so the same item can be compared across them and');
    console.log('REGRET is computable. Next: commit shape-report.md, then write');
    console.log('the parser against it (one module per retailer, each stating its');
    console.log('own confidence level, same as agents/lib/faa.js).\n');
  } else if (retailersPriced.size === 1) {
    console.log('VERDICT: half. One retailer is readable, which is enough to show');
    console.log('prices and NOT enough to score anything — regret needs an');
    console.log('alternative to be cheaper than. Before concluding the second is');
    console.log('closed: open it in a browser, watch the network tab, and add the');
    console.log('real path to CANDIDATES.\n');
  } else {
    console.log('VERDICT: blocked. Nothing usable yet. In order:');
    console.log('  1. Open woolworths.com.au and coles.com.au, search for milk,');
    console.log('     and read the network tab. The page calls SOMETHING.');
    console.log('     Add those paths to CANDIDATES and re-run.');
    console.log('  2. If every candidate hit bot protection, the route is a real');
    console.log('     browser session — Chromium + Playwright are already in this');
    console.log('     project\'s environment — or a partner/affiliate feed.');
    console.log('  3. A 403 on every single candidate from a corporate or VPN');
    console.log('     connection is your network, not the retailer. Retry from a');
    console.log('     plain residential connection before believing it.\n');
    console.log('Do NOT write a parser until one of those produces a real shape.');
    console.log('This project has twice paid for building against a guessed');
    console.log('response: agents/lib/moltbook.js and agents/lib/faa.js.\n');
    process.exitCode = 1;
  }
}

// Exported so the pure parts can be exercised offline, and NOT run on
// import -- AGENTS.md's own lesson from agents/orchestrator.js: "a
// function that kills the process cannot be tested, which is precisely
// why this path went unnoticed for so long".
module.exports = { shapeOf, findPriceAndName, challengeIn, describe, CANDIDATES, TERMS };

if (require.main === module) {
  main().catch((e) => { console.error(describe(e)); process.exit(1); });
}
