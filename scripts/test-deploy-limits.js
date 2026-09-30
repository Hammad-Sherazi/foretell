// scripts/test-deploy-limits.js
//
//   node scripts/test-deploy-limits.js
//
// The platform limits that break a deployment rather than a test.
//
// On 18 September every deployment on a branch failed for about eight
// seconds' worth of build while GitHub Actions stayed green and reported
// nothing wrong. The cause was that Vercel counts each file under api/ as
// a Serverless Function, the Hobby plan allows twelve per deployment, and
// this project had been sitting at exactly twelve with nothing anywhere
// saying so. Adding two ticker endpoints took it to fourteen.
//
// Nothing in the repo could have told you that. The ceiling was invisible
// until it was crossed, the error was only visible in a build log this
// environment cannot reach, and the obvious suspect (a maxDuration added
// in the same commit) was wrong -- which cost a wasted push to find out.
//
// So the limit lives here now, as a number with a reason attached.

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');

// Vercel Hobby: twelve Serverless Functions per deployment.
// https://vercel.com/docs/limits -- raise this ONLY together with the
// plan, and say which plan in the commit that does it.
const MAX_FUNCTIONS = 12;

let passed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`  ok  ${name}`); }
  catch (e) { console.error(`FAIL  ${name}\n      ${e.message}`); process.exitCode = 1; }
}

function apiFunctions(dir = path.join(ROOT, 'api'), acc = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) apiFunctions(full, acc);
    else if (entry.name.endsWith('.js')) acc.push(path.relative(ROOT, full));
  }
  return acc;
}

console.log('\nthe deployment fits the plan');

test(`api/ holds at most ${MAX_FUNCTIONS} serverless functions`, () => {
  const fns = apiFunctions().sort();
  assert.ok(fns.length <= MAX_FUNCTIONS,
    `${fns.length} functions, ${MAX_FUNCTIONS} allowed. Vercel rejects the whole ` +
    `deployment, so this is a broken deploy rather than a slow one. Merge two ` +
    `related endpoints behind one [param] file -- api/v1/[resource].js and ` +
    `api/seo/[kind].js both exist for exactly this reason.\n        ` +
    fns.join('\n        '));
});

test('the count is reported even when it passes', () => {
  // Visible in every run, so the headroom is never a surprise again.
  const n = apiFunctions().length;
  console.log(`      ${n}/${MAX_FUNCTIONS} used, ${MAX_FUNCTIONS - n} spare`);
  assert.ok(n > 0);
});

console.log('\nevery rewrite points at a file that exists');

test('vercel.json rewrites resolve to real functions', () => {
  // The merge that freed up room also moved /sitemap.xml and /robots.txt
  // onto a new path. A rewrite pointing at a deleted function is a 404
  // that no test would otherwise catch.
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'vercel.json'), 'utf8'));
  const missing = [];

  for (const { source, destination } of cfg.rewrites || []) {
    if (!destination.startsWith('/api/')) continue;
    const rel = destination.slice(1).split('?')[0];
    // A concrete segment may be served by a [param] file in that folder.
    const direct = path.join(ROOT, `${rel}.js`);
    const parent = path.dirname(path.join(ROOT, rel));
    const viaParam = fs.existsSync(parent)
      && fs.readdirSync(parent).some((f) => /^\[.+\]\.js$/.test(f));
    if (!fs.existsSync(direct) && !viaParam) missing.push(`${source} -> ${destination}`);
  }

  assert.deepStrictEqual(missing, [],
    `rewrites with no function behind them:\n        ${missing.join('\n        ')}`);
});

console.log(`\n${passed} passed${process.exitCode ? ', SOME FAILED' : ', all green'}\n`);
