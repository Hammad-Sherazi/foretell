#!/usr/bin/env node
//
// scripts/capture-faa-fixtures.js
//
//   node scripts/capture-faa-fixtures.js
//
// PHASE 0 of the aviation build, and it is blocking on purpose.
//
// nasstatus.faa.gov is unreachable from the build sandbox (403 at the
// egress proxy, same policy that blocks esm.sh and api.open-meteo.com),
// so every field name in agents/lib/faa.js comes from documentation
// rather than from a response this code has seen. That is exactly the
// confidence level agents/lib/openmeteo.js shipped at -- which turned
// out right about the endpoint and would not have been guaranteed to be.
//
// This script closes that gap from a machine that CAN reach the FAA. It
// writes raw responses to scripts/fixtures/faa/ and prints the shape it
// found, so the parser can be checked against reality rather than
// against a guess. Commit the fixtures: they are public-domain US
// government data (17 U.S.C. section 105), so there is no licence
// question about keeping them in the repo, and they turn the parser into
// something npm test can exercise forever.
//
// It probes SEVERAL candidate endpoints because which one is live is
// part of what is unknown. A 404 on some of them is an expected outcome,
// not a failure -- what matters is that at least one returns JSON.
//
// Zero dependencies, plain Node 18+ fetch, same posture as every other
// script here.

const fs = require('fs');
const path = require('path');

const OUT_DIR = path.join(__dirname, 'fixtures', 'faa');

// Fixtures are DATE-STAMPED, and that is not tidiness.
//
// The first capture (2026-09-30) caught a quiet airspace: four standing
// administrative NOTAMs and not one traffic-management event. The second
// (2026-10-21) caught a real BOS ground delay programme. They prove
// DIFFERENT things -- the first that a standing closure is a notice and
// not a programme, the second that ALIASES' delay field names are right
// -- and the second capture, written to the same filenames, destroyed
// the first. The suite noticed, because its SNA assertion had nothing
// left to assert on.
//
// Evidence from a feed that keeps no history cannot be re-taken. So each
// run writes its own dated file and every one of them stays in the glob
// the test suite reads.
const STAMP = new Date().toISOString().slice(0, 10);
const stamped = (name, ext) => path.join(OUT_DIR, `${name}-${STAMP}.${ext}`);

// Candidates, most-likely first. The FAA has moved this feed around
// (nasstatus, nasstatus-alpha, and the older soa.smext.faa.gov ASWS
// service), and documentation disagrees about which is current -- so ask
// all of them once rather than pick one and be wrong silently.
//
// `name` becomes the fixture filename, so keep it filesystem-safe.
const CANDIDATES = [
  { name: 'nasstatus-airport-status-information',
    url: 'https://nasstatus.faa.gov/api/airport-status-information' },
  { name: 'nasstatus-airport-events',
    url: 'https://nasstatus.faa.gov/api/airport-events' },
  { name: 'nasstatus-alpha-airport-events',
    url: 'https://nasstatus-alpha.faa.gov/api/airport-events' },
  { name: 'nasstatus-root',
    url: 'https://nasstatus.faa.gov/api/status' },
  { name: 'asws-atl',
    url: 'https://soa.smext.faa.gov/asws/api/airport/status/ATL' },
  { name: 'asws-ewr',
    url: 'https://soa.smext.faa.gov/asws/api/airport/status/EWR' },
];

const TIMEOUT_MS = 20000;

// Describe an error the way agents/lib/openmeteo.js had to learn to:
// `fetch failed` on its own names nothing, and undici puts the real
// reason on `cause`.
function describe(e) {
  const base = e?.message || String(e);
  const cause = e?.cause?.code || e?.cause?.message;
  return cause ? `${base} (${cause})` : base;
}

// A compact structural summary rather than the whole body. The point of
// running this is to learn the SHAPE -- which keys exist, how deep, what
// an element of each array looks like -- and a 400KB dump buries that.
function shapeOf(value, depth = 0) {
  if (value === null) return 'null';
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]';
    return `[${value.length} x ${shapeOf(value[0], depth + 1)}]`;
  }
  if (typeof value === 'object') {
    const keys = Object.keys(value);
    if (depth >= 3) return `{${keys.length} keys}`;
    return `{ ${keys.map((k) => `${k}: ${shapeOf(value[k], depth + 1)}`).join(', ')} }`;
  }
  if (typeof value === 'string') return value.length > 40 ? 'string(long)' : `string("${value}")`;
  return typeof value;
}

async function probe(candidate) {
  const started = Date.now();
  try {
    const res = await fetch(candidate.url, {
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { accept: 'application/json' },
    });
    const body = await res.text();
    const ms = Date.now() - started;

    if (!res.ok) {
      return { ...candidate, ok: false, status: res.status, ms,
               note: body.slice(0, 160).replace(/\s+/g, ' ') };
    }

    let parsed;
    try {
      parsed = JSON.parse(body);
    } catch {
      // Worth recording rather than discarding: if the feed is XML or
      // HTML, that is the single most useful thing this run can tell us,
      // and the parser has to be written differently.
      const ext = body.trimStart().startsWith('<') ? 'xml-or-html' : 'unknown';
      fs.writeFileSync(stamped(candidate.name, 'raw.txt'), body);
      return { ...candidate, ok: false, status: res.status, ms,
               note: `200 but not JSON (${ext}) -- saved as .raw.txt` };
    }

    fs.writeFileSync(stamped(candidate.name, 'json'), JSON.stringify(parsed, null, 2));
    return { ...candidate, ok: true, status: res.status, ms,
             bytes: body.length, shape: shapeOf(parsed) };
  } catch (e) {
    return { ...candidate, ok: false, status: 0, ms: Date.now() - started,
             note: describe(e) };
  }
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  console.log(`\nProbing ${CANDIDATES.length} candidate FAA endpoints.`);
  console.log(`Fixtures -> ${path.relative(process.cwd(), OUT_DIR)}\n`);

  const results = [];
  for (const c of CANDIDATES) {
    // Serial and spaced. This is a government feed with no published
    // rate limit, which is a reason for courtesy rather than a licence
    // to hammer it -- and six requests in a burst from one IP is how a
    // feed with no published limit acquires one.
    const r = await probe(c);
    results.push(r);
    const head = r.ok ? `ok  ${r.status}` : `--  ${r.status || 'ERR'}`;
    console.log(`  ${head}  ${r.ms}ms  ${c.name}`);
    if (r.ok) console.log(`        ${r.bytes} bytes  ${r.shape}`);
    else console.log(`        ${r.note}`);
    await new Promise((res) => setTimeout(res, 1500));
  }

  const live = results.filter((r) => r.ok);
  console.log(`\n${live.length} of ${results.length} returned JSON.\n`);

  if (live.length === 0) {
    console.log('Nothing usable. Before assuming the feed is gone:');
    console.log('  - open https://nasstatus.faa.gov/ in a browser and watch the');
    console.log('    network tab; the real path is whatever the page itself calls');
    console.log('  - add it to CANDIDATES and re-run');
    console.log('  - a 403 from every candidate on a corporate network is a proxy,');
    console.log('    not the FAA\n');
    process.exitCode = 1;
    return;
  }

  console.log('Next: commit scripts/fixtures/faa/, then run');
  console.log('  node scripts/test-faa.js');
  console.log('which reads those files and will tell you plainly whether the');
  console.log('parser written against documentation matches what the FAA sent.\n');
}

main().catch((e) => { console.error(describe(e)); process.exit(1); });
