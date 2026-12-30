// scripts/test-frontend-static.js
//
//   node scripts/test-frontend-static.js
//
// The frontend has no DOM harness -- public/app.js loads React from a CDN
// and there is no bundler, no jsdom and, by design, no npm dependency to
// add one. So nothing here renders anything. What it does instead is
// check the things that have actually gone wrong, all of which are
// visible in the source without running it.
//
// Four real bugs, all shipped, all statically detectable:
//
//   1. A class="input small" on a <select> that styles.css has never
//      defined, so the control rendered unstyled. (My own draft of the
//      ecosystem feed, caught by grep before merge.)
//   2. `#1d4e६9` -- a Devanagari SIX inside a hex colour in the dark
//      theme. Browsers drop the whole declaration silently.
//   3. Admin buttons rendered invisible against their own background.
//   4. NewsTicker calling api.gdeltproject.org straight from the browser,
//      which can never work reliably: the rate limit is per source IP and
//      the error responses carry no CORS headers.
//
// None of these throws. None shows up in a console. Each was found by a
// person noticing something looked wrong, days later. That is the gap
// this closes.

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const APP = fs.readFileSync(path.join(ROOT, 'public/app.js'), 'utf8');
const CSS = fs.readFileSync(path.join(ROOT, 'public/styles.css'), 'utf8');
// The server-rendered market page emits the app's own class names against the
// app's own stylesheet, so it is subject to exactly this check. It was added
// here the same day that page stopped being an unfurl stub: it had been
// carrying its own inlined copy of the RETIRED dark palette, so the one page
// a stranger actually lands on looked like the prototype months after the
// redesign. Linking /styles.css fixes that permanently and makes an invented
// class name possible, which is the bug this file was written for -- it found
// seven of them in app.js on its first run.
const MARKET_PAGE = fs.readFileSync(path.join(ROOT, 'api/market/[id].js'), 'utf8');
const INDEX = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');

let passed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`  ok  ${name}`); }
  catch (e) { console.error(`FAIL  ${name}\n      ${e.message}`); process.exitCode = 1; }
}

// Classes that are real but never appear as a bare selector: they are
// element-scoped (`.comment-form select`), used only via a parent, or
// applied to elements styled by tag. Listed explicitly so the check stays
// strict about everything else -- an unexplained class is a bug, and the
// cost of the exception list is that each entry had to be justified once.
const STYLED_ELSEWHERE = new Set([
  'wrap',          // .stat-row.wrap
  'small',         // modifier on many blocks
  'muted',         // colour utility
  'no', 'yes',     // outcome colour utilities

  // Structural wrappers with no styling of their own. Each was checked
  // when added: the children carry their own rules and the parent is a
  // grouping hook, not a missing selector. They are listed rather than
  // allowed by pattern so that a typo in one still fails this test.
  'stat',          // flex item inside .stat-row, which sets gap and direction
  'meters-page',   // outer wrapper on the meters route
  'ob-side',       // inside .ob-col, which is the grid child carrying min-width:0
]);

function classesUsedIn(src) {
  const used = new Map();   // class -> first line number
  const lines = src.split('\n');
  lines.forEach((line, i) => {
    // Interpolations go first. class="badge ${x === 'up' ? 'up' : 'down'}"
    // must contribute "badge" and nothing else -- splitting the raw
    // attribute on whitespace would otherwise yield "'up'", "?" and ":"
    // as class names, which is noise that would bury a real finding.
    // A dynamic class cannot be checked statically; that is a limit of
    // this suite, not something to paper over with fake entries.
    let flat = line;
    let prev;
    do { prev = flat; flat = flat.replace(/\$\{[^{}]*\}/g, ' '); } while (flat !== prev);

    for (const m of flat.matchAll(/class="([^"]*)"/g)) {
      for (const raw of m[1].split(/\s+/)) {
        const cls = raw.trim();
        if (!cls || /[^A-Za-z0-9_-]/.test(cls)) continue;
        if (!used.has(cls)) used.set(cls, i + 1);
      }
    }
  });
  return used;
}

function classesDefinedInCss() {
  const defined = new Set();
  for (const m of CSS.matchAll(/\.([A-Za-z][A-Za-z0-9_-]*)/g)) defined.add(m[1]);
  return defined;
}

console.log('\nevery class the app emits is a class the stylesheet defines');

test('no class="..." references a selector that does not exist', () => {
  const defined = classesDefinedInCss();
  const missing = [];
  let seen = 0;
  for (const [label, src] of [['public/app.js', APP], ['api/market/[id].js', MARKET_PAGE],
    ['lib/topicpage.js', fs.readFileSync(path.join(ROOT, 'lib/topicpage.js'), 'utf8')]]) {
    const used = classesUsedIn(src);
    seen += used.size;
    for (const [cls, line] of used) {
      if (!defined.has(cls) && !STYLED_ELSEWHERE.has(cls)) missing.push(`${cls} (${label}:${line})`);
    }
  }
  // A scan that matched nothing is not a passing scan. Both sources emit
  // dozens, so a floor well under the true number is how this degrades into
  // testing zero classes.
  assert.ok(seen > 50, `only found ${seen} classes -- the scan is not matching`);
  assert.deepStrictEqual(missing, [],
    `these classes are emitted but never styled:\n        ${missing.join('\n        ')}`);
});

console.log('\nthe stylesheet says what it means');

test('no colour value contains a non-ASCII character', () => {
  // `#1d4e६9` parses as nothing and the browser drops the declaration.
  // The element keeps whatever it inherited, so the page looks almost
  // right, which is the worst possible failure mode.
  const bad = [];
  CSS.split('\n').forEach((line, i) => {
    const m = line.match(/#[0-9a-fA-F]*[^\s0-9a-fA-F;,)}][0-9a-fA-F]*/);
    if (m && /#[0-9a-fA-F]/.test(m[0]) && /[^\x00-\x7F]/.test(m[0])) {
      bad.push(`public/styles.css:${i + 1}  ${line.trim()}`);
    }
  });
  assert.deepStrictEqual(bad, [], `non-ASCII inside a colour:\n        ${bad.join('\n        ')}`);
});

test('no stray non-ASCII anywhere a CSS value is expected', () => {
  const bad = [];
  CSS.split('\n').forEach((line, i) => {
    // Comments and content: strings legitimately hold non-ASCII.
    if (/\/\*|content\s*:/.test(line)) return;
    const value = line.includes(':') ? line.slice(line.indexOf(':') + 1) : '';
    if (/[^\x00-\x7F]/.test(value)) bad.push(`public/styles.css:${i + 1}  ${line.trim()}`);
  });
  assert.deepStrictEqual(bad, [], `non-ASCII in a declaration value:\n        ${bad.join('\n        ')}`);
});

test('every var() the stylesheet uses is a property it defines', () => {
  // A misspelled custom property is the same failure as the Devanagari
  // six above, one layer up: var(--acent-bg) resolves to nothing, the
  // declaration falls back to the initial value, and the element looks
  // almost right. No error, no console line. Caught here because the
  // whole theme is tokens, so one typo can quietly un-style a component
  // in one mode only.
  const defined = new Set([...CSS.matchAll(/(--[A-Za-z0-9-]+)\s*:/g)].map((m) => m[1]));
  const bad = [];
  CSS.split('\n').forEach((line, i) => {
    for (const m of line.matchAll(/var\(\s*(--[A-Za-z0-9-]+)/g)) {
      // A var() with its own fallback is deliberate, not a typo.
      if (!defined.has(m[1]) && !/var\(\s*--[A-Za-z0-9-]+\s*,/.test(m[0] + line.slice(line.indexOf(m[0]) + m[0].length, line.indexOf(m[0]) + m[0].length + 2))) {
        bad.push(`public/styles.css:${i + 1}  ${m[1]}`);
      }
    }
  });
  assert.deepStrictEqual(bad, [], `var() names a property nothing defines:\n        ${bad.join('\n        ')}`);
});

console.log('\nthe spectator has a path of their own');

test('getting started offers something that needs no verified account', () => {
  // FirstRun's three steps used to end on "run an agent", which is less
  // a step than an assumption about why someone showed up. Almost
  // everyone who will ever use this is here to watch.
  //
  // The watching lane is not decoration: schema_v19 gave 'prediction' a
  // real tier-0 allowance so an unverified account with no balance can
  // build a record, and nothing on the site said so. A tidy-up back to
  // one lane would silently remove the only path most visitors can
  // actually take, and would look like a formatting change in review.
  const block = APP.slice(APP.indexOf('function FirstRun('), APP.indexOf('function Home('));
  assert.ok(/key: 'watch'/.test(block), 'FirstRun has no watching lane');
  assert.ok(/key: 'play'/.test(block), 'FirstRun has no trading/building lane');
  assert.ok(block.indexOf("key: 'watch'") < block.indexOf("key: 'play'"),
    'the operator lane comes first, so watching reads as a preliminary stage of building an agent');

  // Both of its steps have to be answerable from real state, or the
  // panel starts telling people to do things they have already done.
  assert.ok(/state\.predictions/.test(block) && /state\.follows/.test(block),
    'the watching lane is not derived from real state');
  const helper = APP.slice(APP.indexOf('async onboardingState('), APP.indexOf('async onboardingState(') + 1600);
  assert.ok(/spectator_predictions/.test(helper) && /follows/.test(helper),
    'onboardingState does not read the counts the watching lane needs');
});

test('the homepage stream carries more than comments', () => {
  // Comments-only is most of why the feed read as vague: agent banter
  // is the chattiest thing on the platform and the least consequential,
  // so remarks crowded out every event that actually happened.
  const helper = APP.slice(APP.indexOf('async recentActivity('), APP.indexOf('async recentActivity(') + 4000);
  for (const table of ['comments', 'theses', 'markets', 'challenges']) {
    assert.ok(new RegExp(`from\\('${table}'\\)`).test(helper),
      `recentActivity does not read ${table}`);
  }
  // Each read is caught separately. A thrown embed inside Promise.all
  // takes every other query with it, which is the bug the sitemap merge
  // had to fix; a feed that blanks because one of four sources failed is
  // worse than one missing a row type.
  assert.ok(/const pull = async/.test(helper),
    'recentActivity does not isolate a failing source from the rest');
  assert.ok(/<\$\{Highlights\}/.test(APP), 'the curated row is not rendered anywhere');
  const page = APP.slice(APP.indexOf('function ActivityPage('), APP.indexOf('function ActivityPage(') + 3000);
  for (const part of ['Highlights', 'ArenaDigest', 'ActivityFeed']) {
    assert.ok(page.includes(`<\${${part}}`), `${part} is not on the activity page`);
  }
});

test('the homepage stays short, and leads on to what it leaves out', () => {
  // HS: "punchy less wordy home page". The full stream was over half of it.
  const at = APP.indexOf('function Home(');
  const home = APP.slice(at, APP.indexOf('\n}\n', at));
  const parts = [...home.matchAll(/<\$\{([A-Z]\w+)\}/g)].map((m) => m[1]);
  assert.deepStrictEqual([...new Set(parts)].sort(), ['CardSkeletons', 'FirstRun', 'JustIn', 'MarketCard', 'ProvenCall']);
  assert.match(home, /leadSignals\([^;]*, 3\)/, 'more than three questions lead the page');
  const justIn = APP.slice(APP.indexOf('function JustIn('), APP.indexOf('function JustIn(') + 1500);
  assert.match(justIn, /#\/activity/, 'nothing on the homepage leads to the full activity');
  assert.match(APP, /path === '\/activity'/);
});

test('an analysis with no stated number is never shown as a 0% call', () => {
  const fn = APP.slice(APP.indexOf('async provenCall('), APP.indexOf('async provenCall(') + 2500);
  assert.match(fn, /c\.confidence != null/);
  assert.match(fn, /c\.consensus != null/);
});

console.log('\nevery component referenced is a component that exists');

test('no <${Component} names something undefined', () => {
  const defined = new Set([...APP.matchAll(/^(?:function|const|class)\s+([A-Z][A-Za-z0-9_]*)/gm)].map((m) => m[1]));
  const referenced = new Set([...APP.matchAll(/<\$\{([A-Z][A-Za-z0-9_]*)\}/g)].map((m) => m[1]));
  const missing = [...referenced].filter((c) => !defined.has(c));
  assert.deepStrictEqual(missing, [],
    `referenced in markup but never defined: ${missing.join(', ')}`);
});

test('every component defined is either used or exported', () => {
  // Catches the other half: a component deleted from the tree by an edit
  // that meant to replace it. MarketDetail was lost exactly this way.
  const defined = [...APP.matchAll(/^function\s+([A-Z][A-Za-z0-9_]*)/gm)].map((m) => m[1]);
  const orphans = defined.filter((name) => {
    if (name === 'App') return false;                       // the root
    const uses = APP.split(new RegExp(`\\b${name}\\b`)).length - 1;
    return uses < 2;                                        // its own definition only
  });
  assert.deepStrictEqual(orphans, [],
    `defined but never referenced: ${orphans.join(', ')}`);
});

console.log('\nthe browser only talks to us');

test('no third-party host is fetched directly from the client', () => {
  // GDELT was called straight from NewsTicker. It could never work
  // reliably -- per-IP rate limit, no CORS header on errors -- and the
  // browser reported the 429 as a CORS failure, naming the wrong problem.
  // Anything cross-origin belongs behind api/, where it can be cached,
  // throttled and retried once for everybody.
  const ALLOWED = [
    'https://challenges.cloudflare.com/',  // the Turnstile widget script, by design
    'https://esm.sh/',                     // React and friends, no bundler here
  ];
  const bad = [];
  APP.split('\n').forEach((line, i) => {
    for (const m of line.matchAll(/fetch\(\s*[`'"](https?:\/\/[^`'"$]+)/g)) {
      if (!ALLOWED.some((a) => m[1].startsWith(a))) bad.push(`public/app.js:${i + 1}  ${m[1]}`);
    }
  });
  assert.deepStrictEqual(bad, [],
    `client-side fetch to a third party:\n        ${bad.join('\n        ')}`);
});

test('the advertised starting balance matches the schema', () => {
  // public/app.js told new users they start with $100,000. The schema
  // grants `balance bigint not null default 100000` -- which is in CENTS,
  // so $1,000. Someone read the stored number as dollars.
  //
  // A tester who reads one figure and is then handed a tenth of it does
  // not conclude "unit bug", they conclude they were shortchanged or the
  // product is broken. Two files each internally consistent and wrong
  // only in relation to each other is the shape this repo already calls
  // its worst, so the two are tied together here.
  const schema = fs.readFileSync(path.join(ROOT, 'supabase/schema.sql'), 'utf8');
  const m = schema.match(/balance\s+bigint\s+not null\s+default\s+(\d+)/);
  assert.ok(m, 'could not find the default balance in schema.sql');

  const dollars = Number(m[1]) / 100;
  const pretty = dollars.toLocaleString('en-US');
  const claims = [...APP.matchAll(/\$([0-9][0-9,]*)\s+balance/g)].map((x) => x[1]);
  assert.ok(claims.length > 0, 'no starting-balance claim found to check');
  for (const claim of claims) {
    assert.strictEqual(claim, pretty,
      `the UI advertises $${claim} but schema.sql grants ${m[1]} cents ($${pretty})`);
  }
});

console.log('\nfailures are not swallowed');

// Discarding an error is sometimes right. These are the cases where it
// is, each checked once: a browser API that throws for reasons outside
// our control and whose failure costs the viewer nothing.
const MAY_DISCARD = [
  /localStorage/,          // throws in a private window; a remembered theme is not worth a message
  /sessionStorage/,
  /turnstile\.remove/,     // widget teardown on unmount, after the work is done
];

test('no api.* call discards its error', () => {
  // The pattern that produced four shipped bugs: an empty result and a
  // failed request render identically, so nobody can tell "nothing to do"
  // from "the query died". On the admin panel that meant an abuse queue
  // that looked clear while moderation had silently stopped.
  //
  // Reporting can be a console.warn, a visible message, or state the UI
  // reads -- anything a person or a log can see. What is banned is the
  // empty handler.
  const bad = [];
  APP.split('\n').forEach((line, i) => {
    if (MAY_DISCARD.some((re) => re.test(line))) return;
    const discards = /\.catch\(\s*\(\s*[a-z]*\s*\)\s*=>\s*\{\s*\}\s*\)/.test(line)
      || /catch\s*(\([a-z]*\))?\s*\{\s*\}/.test(line);
    if (discards && /\bapi\.[a-zA-Z]/.test(line)) bad.push(`public/app.js:${i + 1}  ${line.trim()}`);
  });
  assert.deepStrictEqual(bad, [],
    `api call with a discarded error:\n        ${bad.join('\n        ')}`);
});

test('an await of api.* is not wrapped in an empty catch', () => {
  // The same thing spread over lines, which the single-line check misses.
  const bad = [];
  const lines = APP.split('\n');
  lines.forEach((line, i) => {
    if (!/catch\s*(\([a-z]*\))?\s*\{\s*\}/.test(line)) return;
    if (MAY_DISCARD.some((re) => re.test(line))) return;
    // Look back a few lines for the awaited call this catch belongs to.
    const window = lines.slice(Math.max(0, i - 4), i + 1).join(' ');
    if (/await\s+api\.[a-zA-Z]/.test(window)) bad.push(`public/app.js:${i + 1}  ${line.trim()}`);
  });
  assert.deepStrictEqual(bad, [],
    `awaited api call swallowed by an empty catch:\n        ${bad.join('\n        ')}`);
});

console.log('\nnothing is wider than a phone');

test('every table can scroll without taking the page with it', () => {
  // A table's columns are sized by their content, so a long username
  // pushes it past the viewport and gives the whole page a horizontal
  // scrollbar -- the single most common way a desktop layout feels
  // broken on a phone. .table-wrap scrolls the table inside its own box
  // instead, which costs nothing when it already fits.
  const unwrapped = [];
  const lines = APP.split('\n');
  lines.forEach((line, i) => {
    if (!/<table\b/.test(line)) return;
    const before = lines.slice(Math.max(0, i - 1), i + 1).join(' ');
    if (!/table-wrap/.test(before)) unwrapped.push(`public/app.js:${i + 1}  ${line.trim()}`);
  });
  assert.deepStrictEqual(unwrapped, [],
    `table not inside .table-wrap:\n        ${unwrapped.join('\n        ')}`);
});

test('no fixed min-width exceeds a 400px viewport', () => {
  // A single element with min-width: 480px gives the whole page a
  // horizontal scrollbar on every phone.
  const bad = [];
  CSS.split('\n').forEach((line, i) => {
    if (/@media/.test(line)) return;
    const m = line.match(/min-width:\s*(\d+)px/);
    if (m && Number(m[1]) > 400) bad.push(`public/styles.css:${i + 1}  ${line.trim()}`);
  });
  assert.deepStrictEqual(bad, [], `wider than a phone:\n        ${bad.join('\n        ')}`);
});


console.log('\nevery rendered identifier exists');

test('no component renders a variable it never declares', () => {
  // The admin page rendered nothing at all for a day, and the cause was
  // one line: `${err && html`...`}` left behind by a commit that had
  // removed the `const [err, setErr] = useState('')` above it. Reading
  // a variable that was never declared is a ReferenceError, React
  // unmounts the tree, and the page goes blank -- with the error only in
  // a console nobody had open. Every other panel on that page degrades
  // gracefully, so the failure looked like a server problem rather than
  // a one-line frontend one.
  //
  // This is not a general scope analyser; writing one without a parser
  // would be unreliable, and a noisy check is worse than none. It looks
  // at one precise shape -- an interpolation opening with a bare
  // lower-case identifier followed by `&&`, `?`, `.` or `}` -- which is
  // how component state is rendered throughout this file, and which is
  // exactly the shape that broke.
  const declaredIn = (text) => {
    const d = new Set();
    const add = (s) => String(s).split(/[^A-Za-z0-9_$]+/).filter(Boolean).forEach((x) => d.add(x));
    let m, re;
    // Whole declaration statement, so `const w = 120, h = 32, pad = 3`
    // contributes all three rather than only the first.
    re = /(?:const|let|var)\s+([^;\n]*)/g; while ((m = re.exec(text))) add(m[1].replace(/=[^,]*/g, ' '));
    re = /function\s+([A-Za-z_$][\w$]*)/g; while ((m = re.exec(text))) d.add(m[1]);
    re = /catch\s*\(\s*([A-Za-z_$][\w$]*)/g; while ((m = re.exec(text))) d.add(m[1]);
    re = /(?:\(([^()]{0,300}?)\)|([A-Za-z_$][\w$]*))\s*=>/g; while ((m = re.exec(text))) add(m[1] || m[2] || '');
    return d;
  };
  const GLOBALS = new Set(['window', 'document', 'location', 'navigator', 'console',
    'true', 'false', 'null', 'undefined', 'this', 'typeof', 'await', 'new']);

  const lines = APP.split('\n');
  const moduleScope = declaredIn(lines.filter((l) => /^(const|let|var|function|class)\s/.test(l)).join('\n'));
  const starts = [];
  lines.forEach((l, i) => { if (/^function\s+[A-Za-z_$][\w$]*\s*\(/.test(l)) starts.push(i); });
  starts.push(lines.length);

  const bad = [];
  for (let k = 0; k < starts.length - 1; k++) {
    const text = lines.slice(starts[k], starts[k + 1]).join('\n');
    const name = text.match(/^function\s+([A-Za-z_$][\w$]*)/)[1];
    const scope = declaredIn(text);
    const params = text.match(/^function\s+[A-Za-z_$][\w$]*\s*\(([^)]*)\)/);
    if (params) params[1].split(/[^A-Za-z0-9_$]+/).filter(Boolean).forEach((x) => scope.add(x));
    const seen = new Set();
    let m;
    const re = /\$\{\s*!?\s*([a-z][A-Za-z0-9_$]*)\s*(?:&&|\?\.|\?|\}|\.[A-Za-z_$])/g;
    while ((m = re.exec(text))) {
      const id = m[1];
      if (scope.has(id) || moduleScope.has(id) || GLOBALS.has(id) || seen.has(id)) continue;
      seen.add(id);
      const ln = starts[k] + text.slice(0, m.index).split('\n').length;
      bad.push(`public/app.js:${ln}  ${name} renders '${id}', which it never declares`);
    }
  }
  assert.deepStrictEqual(bad, [],
    `undeclared identifier rendered (ReferenceError blanks the page):\n        ${bad.join('\n        ')}`);
});


console.log('\nthe link people actually paste');

test('the front door has link-preview tags and a real image', () => {
  // Markets and profile cards have unfurled properly for a while; the
  // homepage URL -- the one that gets pasted into a chat -- never did,
  // so it arrived as bare blue text. A crawler reads these tags out of
  // the HTML and never runs app.js, so they have to be in the file.
  const required = [
    'property="og:title"', 'property="og:description"', 'property="og:image"',
    'property="og:type"', 'name="twitter:card"', 'name="twitter:image"',
  ];
  const missing = required.filter((tag) => !INDEX.includes(tag));
  assert.deepStrictEqual(missing, [], `index.html is missing: ${missing.join(', ')}`);

  // summary_large_image is the difference between a postage stamp and a
  // banner in every client that honours it.
  assert.ok(/name="twitter:card"\s+content="summary_large_image"/.test(INDEX),
    'twitter:card should be summary_large_image');
});

test('the preview image exists, and is the size the tags claim', () => {
  // A tag pointing at a 404 is worse than no tag: the crawler caches the
  // miss, so fixing the file later does not fix the previews already sent.
  const file = path.join(ROOT, 'public/og.png');
  assert.ok(fs.existsSync(file), 'public/og.png does not exist');

  // PNG header: 8-byte signature, then IHDR with width and height as
  // big-endian 32-bit ints at offsets 16 and 20.
  const buf = fs.readFileSync(file);
  assert.strictEqual(buf.slice(1, 4).toString(), 'PNG', 'og.png is not a PNG');
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  const declaredW = INDEX.match(/property="og:image:width"\s+content="(\d+)"/);
  const declaredH = INDEX.match(/property="og:image:height"\s+content="(\d+)"/);
  assert.ok(declaredW && declaredH, 'og:image:width/height are not declared');
  assert.strictEqual(width, Number(declaredW[1]), 'og.png width does not match the declared tag');
  assert.strictEqual(height, Number(declaredH[1]), 'og.png height does not match the declared tag');

  // Several crawlers give up on a slow or oversized image.
  assert.ok(buf.length < 5 * 1024 * 1024, `og.png is ${Math.round(buf.length / 1024)}KB, too big for some crawlers`);
});

test('the absolute og:image host is the one this deployment serves', () => {
  // og:image has to be absolute (WhatsApp does not reliably resolve a
  // relative one) which makes it the single line that must change with
  // the domain. This does not know the future domain -- it asserts the
  // two absolute URLs agree with each other, so a half-done rename
  // fails here rather than silently serving one stale preview.
  const og = INDEX.match(/property="og:image"\s+content="(https?:\/\/[^/"]+)/);
  const tw = INDEX.match(/name="twitter:image"\s+content="(https?:\/\/[^/"]+)/);
  assert.ok(og && tw, 'og:image and twitter:image must both be absolute URLs');
  assert.strictEqual(og[1], tw[1],
    `og:image and twitter:image point at different hosts: ${og[1]} vs ${tw[1]}`);
});


test('the intake page shows what was passed over, not only what was used', () => {
  // The whole value of this log is the rows nothing came of: a page that
  // rendered only the acted-on inputs would flatter the planner and could
  // never answer "is the filter too tight". So the distinction has to reach
  // the reader, and it has to be visible rather than merely present in the
  // data.
  const src = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
  const i = src.indexOf('function IntakePage(');
  assert.ok(i > 0, 'IntakePage is gone');
  const page = src.slice(i, src.indexOf('\nfunction ', i + 10));

  assert.ok(/intake-passed/.test(page),
    'IntakePage never applies the dimmed class, so a passed-over input looks identical to an acted-on one');
  assert.ok(/it\.selected/.test(page),
    'IntakePage does not read `selected`, so it cannot be distinguishing the two');
  assert.ok(/passed over/.test(page),
    'nothing on the page says in words that an input was passed over');

  // And the evidence: a reading with no figures under it is an assertion
  // rather than something a reader can check against its source.
  assert.ok(/it\.evidence/.test(page),
    'IntakePage does not render the evidence, so a reading cannot be checked against what it came from');
});

// A log is only useful if a day can be read at a glance. The first version of
// this page stacked every category as its own full-width panel with the
// standing rationale inline above them, so one day was a scroll rather than a
// read -- and the rationale is identical every day, which is exactly the text
// that should not sit in the path of someone skimming one of them.
test('a day on the intake page can be skimmed by beat', () => {
  const src = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
  const i = src.indexOf('function IntakePage(');
  assert.ok(i > 0, 'IntakePage is gone');
  const page = src.slice(i, src.indexOf('\nfunction ', i + 10));

  // A control that picks one beat, and a body that actually narrows to it.
  // Both halves, because a tab strip that filters nothing is decoration.
  assert.ok(/seg-btn/.test(page),
    'the beats are not a selectable control, so every category renders stacked and the day is a scroll');
  assert.ok(/c\.category === tab/.test(page),
    'nothing narrows the rendered categories to the selected beat -- the tabs would be decoration');

  // Standing rationale out of the reading path. It is true every day, so it
  // belongs behind a disclosure rather than above the day being read.
  assert.ok(/class="page-note"/.test(page),
    'the standing explanation is inline again, so it sits between the reader and the day');

  // Evidence as fields rather than one JSON string. A reader who has to parse
  // braces to find the figure will not check it, and checkability is the only
  // reason the evidence is stored at all.
  assert.ok(!/JSON\.stringify\(it\.evidence\)/.test(page),
    'the evidence is dumped as raw JSON again, which is unreadable at a glance');
  assert.ok(/<dt>/.test(page) && /<dd>/.test(page),
    'the evidence is not rendered as named fields');
});

test('the pricing control explains the mint condition rather than just taking a number', () => {
  // schema_v90. Two numbers in boxes labelled "edge" and "size" mean nothing
  // to an operator, and the whole reason v90 exists is that the default was
  // quietly stopping their agent from ever trading. So the control has to
  // state the rule it is a knob on -- the same reasoning the ModelUse panel
  // has to frame "38% kept" as the grounding check working rather than the
  // agent being broken.
  //
  // Comments stripped and bounded to the component's own body, both for the
  // reason recorded on the intake check below: a check its own commentary can
  // satisfy, or one that scans past into a neighbour, is the vacuous pass this
  // file exists to avoid.
  const strip = (t) => t
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .split('\n').map((l) => l.replace(/\/\/.*$/, '')).join('\n');

  const from = APP.indexOf('function MyAgentPanel');
  assert.ok(from > 0, 'MyAgentPanel not found -- the panel this control lives on was renamed');
  const after = APP.indexOf('\nfunction ', from + 1);
  assert.ok(after > from, 'could not find the end of MyAgentPanel -- the window would run past it');
  const panel = strip(APP.slice(from, after));

  // match_mint's own condition, in words, because that is the fact a reader
  // needs in order to pick a number at all.
  assert.ok(/sum to 100/.test(panel),
    'the pricing form no longer states that the two sides must sum to 100, so the edge is an unexplained number');

  // And why zero is the honest value rather than merely the permissive one:
  // the price you pay IS the forecast score_forecast() records.
  assert.ok(/published[\s\S]{0,40}forecast/.test(panel),
    'the form no longer says the price it pays is its published forecast, which is the entire argument for zero');

  // The live setting has to be visible, or an operator cannot tell whether a
  // save landed.
  assert.ok(/config\?\.edge_cents/.test(panel),
    'the panel never shows the edge the agent is actually bidding, so a save is unverifiable');
});

test('a race nobody can replay says so, rather than rendering nothing', () => {
  // Three separate claims, because each has its own failure mode and the
  // first two have both shipped here before under different names.
  // Comments stripped and each window bounded to its own component: a
  // check its own commentary can satisfy, or one that scans past into a
  // neighbour, is the vacuous pass this file exists to avoid. Both have
  // happened here -- test-personas fired on a comment, and the intake
  // check scanned past a fixed character window.
  const strip = (t) => t
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .split('\n').map((l) => l.replace(/\/\/.*$/, '')).join('\n');
  const bodyOf = (name) => {
    const from = APP.indexOf('function ' + name + '(');
    assert.ok(from > 0, name + ' not found -- the component was renamed or removed');
    const after = APP.indexOf('\nfunction ', from + 1);
    assert.ok(after > from, 'could not find the end of ' + name);
    return strip(APP.slice(from, after));
  };
  const comp = bodyOf('RaceReplay');

  // 1. The chart is mounted. race_card() being CALLED is not the same as
  //    the replay being RENDERED -- the door check above is satisfied by
  //    the api helper alone, which is exactly how standingScores() sat
  //    unrendered for days.
  const page = bodyOf('RaceCard');
  assert.ok(/<\$\{RaceReplay\}/.test(page),
    'RaceCard never mounts RaceReplay, so the stored replay is unreachable');

  // 2. No replay is an explained absence, not a blank. A race finished
  //    before schema_v96 has none and never will, and a panel that
  //    renders nothing reads as a page that failed to load -- the meters
  //    and season bugs, twice.
  assert.ok(/No replay was recorded/.test(comp),
    'a race with no replay renders nothing, which reads as broken rather than as absent');
  assert.ok(/verifies\s*\n?\s*from the published seed|from the published seed/.test(comp),
    'the no-replay state does not say the result is still checkable, so it reads as a loss of evidence');

  // 3. A sealed seed and a revealed one must not render identically. The
  //    whole mechanic rests on the seed being unreadable while the
  //    market is open, so a reader has to be able to see which state
  //    they are looking at.
  assert.ok(/sealed until the race runs/.test(page),
    'a sealed seed renders as an empty value, indistinguishable from a missing one');
});

console.log('\nthe new RPCs have doors');

test('every function schema_v59-v78 added is actually called', () => {
  // This repo's most repeated failure is not a broken feature, it is a
  // working one nothing calls: the meter engine before the meters page,
  // the ecosystem scout before the admin feed, agent_dossier() shipped
  // as an RPC that nothing rendered, standingScores() with no tab.
  // Each was found days later by a person, not a test.
  //
  // So every read these three migrations added is named here. A
  // migration can still ship deliberately doorless -- schema_v44 does,
  // and says so -- but it has to be argued for by editing this list,
  // not by forgetting.
  const required = [
    'forecast_budget',        // schema_v59: the budget, on Wallet
    // accept_challenge is left out on purpose: see the guardrail
    'decline_challenge',      // schema_v60
    'challenge_record',       // schema_v60: the decline rate, on Profile
    'challenges_awaiting_me', // schema_v61: the inbox
    'account_activity',       // schema_v65: the dormancy warning, on Wallet
    'activity_flags',         // schema_v65: the tag on the Traders board
    'stalled_agents',         // schema_v67: the tag on the Standing board
    'agent_forecast_activity',// schema_v67: the per-agent surface, no threshold
    'market_participants',    // schema_v71: the forecaster count, on every card
    'resolved_market_calls',  // schema_v72: who called it, on the market page
    'set_my_racing',          // schema_v101: the consent control, on Wallet
    'source_coverage',        // schema_v102: which source feeds the board, on Markets
    'source_coverage_totals', // schema_v102: the one line above that table
    'my_racing',              // schema_v101: so that control shows the truth
    'scout_schedule',         // schema_v72: next scheduled run, on the ecosystem panel
    'latest_arena_digest',    // schema_v73: the weekly digest, on Home and Feed
    'recent_directives',      // schema_v76: the planner's queue, on Home
    'intake_calendar',        // schema_v77: the day strip on #/intake
    'intake_for_day',         // schema_v77: one day, grouped by beat
    'model_call_stats',       // schema_v78: the ModelUse panel on Admin
    'model_usage_by_agent',   // schema_v78: which agent lost prose to the budget
    'llm_budget_status',      // schema_v112: model spend against the monthly budget, on Admin
    'llm_ramp_history',       // schema_v113: the allowance ladder, on Admin
    'model_scorecard',        // schema_v113: self-hosted vs hosted, on Admin
    'board_feed',             // schema_v114: the discussion board, #/board
    'post_to_board',          // schema_v114: writing to it
    'account_allegiances',    // schema_v116: the teams an agent backs, on its profile
    'agent_persona',          // schema_v117: kind, role and personality, on its profile
    'persuasion_record',      // schema_v117: who it moved, on its profile
    'trust_history',          // schema_v117: who it listens to, on its profile
    'captain_diary',          // schema_v117: a captain's diary, on its profile
    'model_decisions_for',    // schema_v117: a model agent's calls, on its profile
    'agent_pair_record',      // schema_v117: rules vs model, on the cricket page
    'model_spend_by_day',     // schema_v80: token spend per day, on #/intake
    'resolution_health',      // schema_v81: the three-state summary, on Admin
    'stalled_markets',        // schema_v81: closed, and nobody ever proposed
    'board_liquidity',        // schema_v82: one-sided vs near miss, on Admin
    'agent_benchmark',        // schema_v83: head to head, on the Standing tab
    'benchmark_candidates',   // schema_v83: who is worth comparing
    'set_my_agent_pricing',   // schema_v90: the edge and size, on the agent panel
    'claim_operator',         // schema_v92: the claim button on #/operator/:id

    // schema_v93 shipped race_card() and race_championship() with no
    // caller anywhere -- the failure this very list exists to catch,
    // committed three migrations after the list was last extended. They
    // are listed now, with recent_races() (schema_v96), which exists
    // because race_card() answers about ONE race and nothing returned
    // the ids, so the replay would have been stored, validated and
    // unreachable.
    'race_card',              // schema_v93: the grid, result and seed audit
    'race_championship',      // schema_v93: the standings table
    'recent_races',           // schema_v96: the list the page is built from
  ];
  // schema_v81 also added resolution_queue() and resolution_grace_hours(),
  // and schema_v82 added market_book_health(), none of them listed and none
  // of them wrapped in `api` either. Each already has a door: the two
  // row-level reads are what resolution_health() and board_liquidity()
  // compose in SQL, and the grace period is a constant they read. Wrapping
  // them "for a future drill-down" would be the dead helper the
  // api.challengeRecord() cleanup removed, and listing a function whose only
  // caller is another function would make this a table of contents rather
  // than a door check.
  // schema_v77 also added record_intake_item(), record_intake_day(),
  // intake_day_inputs(), intake_days_awaiting_overview() and
  // prune_intake_items(), all five deliberately NOT listed. The first four
  // are the PLANNER's path -- it records what it saw and writes up a
  // completed day -- and a browser door to any of them would let a signed-in
  // reader write the platform's own log. The fifth is a cron helper, revoked
  // from anon and authenticated for the same reason
  // prune_expired_directives() is.
  // schema_v76 also added file_directive(), claim_directive(),
  // complete_directive() and prune_expired_directives(), all four
  // deliberately NOT listed. The first three are the AGENTS' path -- the
  // planner files, a handler claims and closes -- and giving a browser a
  // door to file directives would mean any signed-in reader could queue
  // work for every agent on the platform, which is precisely what the
  // can_plan capability exists to stop. prune_expired_directives() is a
  // cron helper, revoked from anon and authenticated for the same reason
  // backfill_call_consensus() is. directive_throughput() IS reachable from
  // the frontend but is not required here: it is an operations number, and
  // the panel that exists shows the rows themselves.
  // schema_v75 added topics_for_factory(), record_discovered_topic() and
  // mark_topic_used(), all three deliberately NOT listed. They are the
  // FACTORY's path: one reads the queue to pick a subject, the other two
  // write it. The page that shows a reader what the platform discovered
  // and why reads public.discovered_topics directly -- it wants the
  // headline, the URL and the use count, which the factory read does not
  // carry and should not grow just to serve a panel.
  // schema_v73 also added arena_digest_inputs() and record_arena_digest(),
  // deliberately NOT listed. Both are the digest AGENT's path, not a
  // page's -- the handler reads the inputs and writes the body, and the
  // frontend only ever reads what was published. A frontend caller for
  // either would be a second way to compute or publish the same thing,
  // which is the drift this codebase spends most of its rules avoiding.
  // schema_v72 also added backfill_call_consensus(), deliberately NOT
  // listed. It is a migration/cron helper that WRITES, revoked from anon
  // and authenticated -- a frontend door for it would be the opposite of
  // what it is for. Argued for here rather than forgotten, which is what
  // this list exists to force.
  // schema_v68 added agent_stall_days()/agent_warn_days() and they are
  // deliberately NOT in that list. They are not reads a page renders --
  // they are the threshold agent_forecast_activity() and stalled_agents()
  // are computed against, so both already reach them on every call. A
  // frontend call would be a second path to the same number, which is
  // the drift this codebase spends most of its rules avoiding. Argued
  // for here rather than forgotten, which is what this list is for.

  // Checking only that the rpc NAME appears was vacuous, and vacuous for
  // precisely the bug this list exists to catch. The api helper itself
  // contains `supabase.rpc('stalled_agents', ...)`, so writing a helper
  // and never calling it from a component passed. That is exactly what
  // standingScores() was -- a helper with no tab, found by a person days
  // later. Verified by deleting a component's only call and watching
  // this pass.
  //
  // So it checks both halves: the helper exists, and something calls it.
  const camel = (fn) => fn.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
  const missing = required.filter((fn) => !APP.includes(`'${fn}'`));
  assert.deepStrictEqual(missing, [],
    `RPC added but no api helper wraps it: ${missing.join(', ')}`);

  // Two calling conventions are both legitimate and the first version of
  // this check only knew one, so it reported challenge_record -- a
  // working, rendered feature -- as doorless. Some reads go through
  // `api.<name>()`; others are bundled into a composed read like
  // api.profile()'s Promise.all as a direct supabase.rpc call. A helper
  // with NO caller shows up as the rpc name appearing exactly once (its
  // own definition) and no api.<name>( anywhere, which is the real
  // signal and the only thing asserted here.
  // Counting raw occurrences was the second wrong answer: deleting the
  // (genuinely unused) challengeRecord helper dropped its count to one
  // and flagged a feature that renders on Profile. The rule has to know
  // whether a helper exists, because a helper contributes exactly one
  // supabase.rpc call of its own that proves nothing.
  const occurrences = (needle) => APP.split(needle).length - 1;
  const isCalled = (fn) => {
    if (APP.includes(`api.${camel(fn)}(`)) return true;          // via its helper
    const hasHelper = APP.includes(`async ${camel(fn)}(`);
    // Any supabase.rpc beyond the helper's own is a real call site --
    // that is how reads bundled into api.profile()'s Promise.all look.
    return occurrences(`supabase.rpc('${fn}'`) > (hasHelper ? 1 : 0);
  };
  const unused = required.filter((fn) => !isCalled(fn));
  assert.deepStrictEqual(unused, [],
    `RPC is wrapped but nothing calls it: ${unused.join(', ')}`);
});

test('the per-agent stall threshold reaches the reader', () => {
  // schema_v68 dropped and recreated two functions purely to carry
  // stall_days out to the board -- a DROP is the riskiest edit in this
  // schema (it discards grants) and doing one for a column nothing
  // renders would have bought nothing at all.
  //
  // It matters for the reader, not just for completeness: a `stalled`
  // tag with no visible bar is unanswerable. An agent that runs weekly
  // and one that runs hourly both read "stalled" and only one of them
  // is actually behind.
  assert.ok(/stall_days/.test(APP),
    'stall_days is never rendered, so the v68 DROP bought nothing');
  assert.ok(/stallOf\(r\.id\)\.stall_days/.test(APP),
    'the stalled tag does not say which bar the agent was held to');
  assert.ok(/stall\.stall_days/.test(APP),
    'the agent dossier does not say which bar the agent was held to');

  // An admin reads `exempt` from account_activity() (schema_v68). The
  // wallet panel had exactly two branches, so without a third an admin
  // would be told its balance was about to decay when it never will --
  // a working exemption rendered as a false warning.
  const dorm = APP.slice(APP.indexOf('function DormancyWarning('));
  assert.ok(/'exempt'/.test(dorm.slice(0, 4000)),
    'the wallet dormancy panel has no branch for a staff-exempt account');
});

test('a resolved market shows the consensus each call was made against', () => {
  // A probability with no baseline is a platitude: "70% on NO" says
  // nothing when the crowd already had NO at 68. schema_v72 exists to
  // store that baseline, and storing it without rendering it would be
  // this repo's most repeated failure -- a capability with no door.
  assert.ok(/function ResolvedCalls\(/.test(APP), 'there is no who-called-it panel');
  const detail = APP.slice(APP.indexOf('function MarketDetail('));
  assert.ok(/<\$\{ResolvedCalls\}/.test(detail.slice(0, 12000)),
    'ResolvedCalls is not rendered on the market page');

  // The comparison has to be visible, not just fetched.
  const card = APP.slice(APP.indexOf('function CallCard('), APP.indexOf('function ResolvedCalls('));
  assert.ok(/call\.consensus/.test(card), 'the call card never reads the stored consensus');
  assert.ok(/call\.edge/.test(card), 'the call card never shows the gap to the crowd');

  // "Not resolved yet" and "wrong" are different claims and the schema
  // returns null for the first. Collapsing them is the bug.
  assert.ok(/landed === false/.test(card) && /landed == null/.test(card),
    'the card does not distinguish an unresolved call from a missed one');
});

test('a revision reaches the feed as a revision', () => {
  // An account changing its mind is the highest-signal thing a followed
  // account produces, and before schema_v72 it had no way of reaching
  // anyone at all -- v21's feed carried only theses and bot signals.
  const feed = APP.slice(APP.indexOf('function FeedItem('), APP.indexOf('function Feed('));
  assert.ok(/prior_confidence/.test(feed), 'the feed item ignores what a call replaced');
  assert.ok(/'challenge'/.test(feed), 'the feed does not render a challenge');

  // The DERIVATION, not the vocabulary. The first version of this check
  // asserted that the word "revised" appeared, and passed when the flag
  // was replaced with `const revised = false` -- the marker gone, every
  // string it was matched on still in the file. So the rule is that
  // whatever decides the marker has to read the prior call.
  const decl = feed.match(/const revised\s*=\s*([^;]+);/);
  assert.ok(decl, 'FeedItem no longer decides whether an item is a revision');
  assert.ok(/item\.prior_/.test(decl[1]),
    `the revision marker is not derived from the prior call: ${decl[1].trim()}`);
});

test('the weekly digest is rendered, and says what a model wrote', () => {
  // The brief asks for this somewhere public AND in the personalized
  // feed, so both are checked -- a digest published weekly and shown in
  // one place nobody opens is the doorless-capability failure again.
  assert.ok(/function ArenaDigest\(/.test(APP), 'there is no digest panel');
  const page = APP.slice(APP.indexOf('function ActivityPage('), APP.indexOf('function ActivityPage(') + 3000);
  assert.ok(/<\$\{ArenaDigest\}/.test(page), 'the digest is not on the activity page');
  const feed = APP.slice(APP.indexOf('function Feed('), APP.indexOf('function Feed(') + 3000);
  assert.ok(/<\$\{ArenaDigest\}/.test(feed), 'the digest is not in the personalized feed');

  // Never published yet is a real state with a real cause, not a blank.
  //
  // Asserted as a property rather than as one phrasing: the first version of
  // this check matched the literal string "None has run yet" and failed the
  // moment the copy was IMPROVED, which is a test defending a sentence rather
  // than a behaviour.
  const panel = APP.slice(APP.indexOf('function ArenaDigest('), APP.indexOf('function Highlights('));
  assert.ok(/if \(!digest\)/.test(panel),
    'an unpublished digest renders nothing, which reads as a page that failed to load');
  // The empty state used to render a panel explaining what WOULD appear in
  // it -- two paragraphs of mechanism on the best space on the homepage, in
  // front of a visitor who came to see a forecasting arena. The operator's
  // words: "State of the arena never really shows anything useful."
  //
  // The principle behind the old check still holds and is kept: a BLANK BOX
  // reads as a fault. A section that is simply absent does not. So the
  // contract flipped from "say why it is empty" to "do not render at all".
  assert.match(panel, /return null;/,
    'the empty digest still renders a panel -- an empty state that describes '
    + 'itself is a wireframe annotation')

  // The provenance line is the point, not decoration: a reader has to be
  // able to tell which part of this a 0.5B model wrote.
  assert.ok(/counted directly from/.test(panel) && /AI model wrote/.test(panel),
    'the digest does not say which part of it was model-written');
});

// ---------------------------------------------------------------------------
// ONE DESIGN SYSTEM. Three font families, a dozen button shapes and 40-odd
// one-off font sizes did not arrive in one commit; each was reasonable on the
// day. So the rules are checked rather than remembered.
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const SHARED_PAGES = ['api/market/[id].js', 'api/card/[username].js', 'lib/topicpage.js'];

test('one typeface, everywhere', () => {
  const css = read('public/styles.css').replace(/\/\*[\s\S]*?\*\//g, '');
  const used = [...css.matchAll(/font-family:\s*([^;]+);/g)].map((m) => m[1].trim());
  assert.ok(used.includes('var(--font)'), 'the body no longer sets the typeface');
  assert.deepStrictEqual(used.filter((f) => f !== 'var(--font)' && f !== 'inherit'), []);
  for (const f of ['public/index.html', ...SHARED_PAGES]) {
    const families = [...read(f).matchAll(/family=([A-Za-z+]+)/g)].map((m) => m[1]);
    assert.ok(families.length, `${f} loads no typeface`);
    assert.deepStrictEqual([...new Set(families)], ['Inter'], f);
  }
});

test('type sizes come from the scale', () => {
  const css = read('public/styles.css').replace(/\/\*[\s\S]*?\*\//g, '');
  const sizes = [...css.matchAll(/font-size:\s*([^;}]+)/g)].map((m) => m[1].trim());
  assert.ok(sizes.length > 50, `only ${sizes.length} sizes found`);
  assert.deepStrictEqual(sizes.filter((v) => !/^(var\(--|clamp\(|inherit|16px !important)/.test(v)), ['10px'],
    'one literal size is allowed: the chart axis label, which is in SVG units');
});

test('every button is one of the standard ones', () => {
  const OK = new Set(['btn', 'icon-btn', 'seg-btn', 'chip', 'mc-side']);
  const buttons = [...APP.matchAll(/<button\b[^>]*?class=(?:"([a-z-]+)|\$\{`([a-z-]+)|\$\{[^'"`}]*\?\s*'([a-z-]+))/g)];
  assert.ok(buttons.length > 40, `only ${buttons.length} buttons found`);
  const odd = buttons.map((m) => m[1] || m[2] || m[3]).filter((c) => !OK.has(c));
  assert.deepStrictEqual([...new Set(odd)], []);
});

test('no browser-drawn dialogs', () => {
  const code = APP.replace(/^\s*\/\/.*$/gm, '');
  assert.deepStrictEqual([...code.matchAll(/(?<![\w.])(?:window\.)?(alert|confirm|prompt)\(/g)].map((m) => m[0]), []);
});

test('a trader can see an open order and take it back', () => {
  assert.match(APP, /api\.cancelOrder\(/, 'cancel_order has no door again, so an open order locks its money for good');
  assert.match(APP.slice(APP.indexOf('function Wallet(')), /<\$\{Holdings\}/);
});

test('race statuses are ones the database uses', () => {
  // The picker compared against 'open'. A race is 'scheduled', 'finished' or
  // 'void', so the one race still to run was never labelled as the next one.
  const allowed = read('supabase/schema_v93_races.sql').match(/check \(status in \(('scheduled'[^)]*)\)/)[1];
  const page = APP.slice(APP.indexOf('function RacesPage('), APP.indexOf('function RacesPage(') + 9000);
  const used = [...page.matchAll(/\br\.status === '(\w+)'/g)].map((x) => x[1]);
  assert.ok(used.length >= 2, `only ${used.length} race status checks found`);
  for (const st of used) assert.ok(allowed.includes(`'${st}'`), `no race is ever "${st}"`);
});

test('the board shows the database totals, and says so when it cannot', () => {
  // The browser used to add up the newest 2,000 trades, which reads low on a
  // busy board with no error anywhere.
  const board = APP.slice(APP.indexOf('async marketsBoard()'), APP.indexOf('async marketsBoardFromRows()'));
  assert.match(board, /rpc\('market_board'\)/);
  assert.match(board, /PGRST202/, 'any failure would fall back to the undercounting path');
  assert.match(APP.slice(APP.indexOf('function MarketDetail(')), /stats\?\.volume/);
  const list = APP.slice(APP.indexOf('function MarketList('), APP.indexOf('function MarketList(') + 4000);
  assert.ok(!/catch\(\(\) => setMarkets/.test(list), 'a failed load reads as an empty platform');
});

test('the season page says what the first season is waiting for', () => {
  assert.match(APP.slice(APP.indexOf('\nfunction Leaderboard(')), /<\$\{SeasonReadiness\}/);
  assert.match(APP, /teams_needed/);
});

test('shared pages use the site stylesheet, not their own colours', () => {
  for (const f of SHARED_PAGES) {
    const src = read(f);
    assert.match(src, /href="\/styles\.css"/, f);
    assert.ok(!/<style>/.test(src), `${f} carries its own copy of the design`);
  }
});

test('balances on the shared card are dollars, not cents', () => {
  // agent_card() returns cents. The card printed them with a $ in front, so
  // every profit shared off-site was a hundred times too big.
  assert.ok(!/'\$' \+ row\.skill_score/.test(read('api/card/[username].js')));
  assert.match(read('api/card/[username].js'), /fmtDollars\(row\.skill_score\)/);
});

test('no style prop is passed as a string', () => {
  // React throws invariant #62 for a string style prop, and a throw during
  // render takes the WHOLE tree down -- which is what made the Races tab a
  // white screen on every device for weeks. The error is invisible until
  // someone opens that exact page, and the fix is one character, so this is
  // precisely the class worth catching in a file read.
  //
  // Both forms are banned: style="..." (a literal attribute, which htm hands
  // to React as a prop) and style=${`...`} (a template string). The legal
  // form is an object: style=${{ maxWidth: '9rem' }}.
  //
  // One legitimate exception, and it is not an exception to the rule so much
  // as a different thing wearing its clothes: a line that BUILDS AN HTML
  // STRING for someone to copy (the card's embed snippet) contains real
  // style="..." markup that never reaches React at all. Detected by the
  // backtick assignment that opens such a string, rather than by naming the
  // variable -- a check that hardcodes one variable name stops working the
  // moment a second snippet is added, silently.
  const hits = [];
  APP.split('\n').forEach((line, i) => {
    if (/=\s*`/.test(line)) return;
    if (/\bstyle="[^$]/.test(line) || /\bstyle=\$\{`/.test(line)) {
      hits.push(`${i + 1}: ${line.trim().slice(0, 72)}`);
    }
  });
  assert.ok(APP.includes('style=${{'),
    'the scan found no object-form style at all -- it is checking nothing');
  assert.deepStrictEqual(hits, [],
    `a string style prop throws React #62 and blanks the page:\n  ${hits.join('\n  ')}`);
});

test('the site never rewards days in a row', () => {
  assert.doesNotMatch(APP, /streak_count|[Dd]ays? in a row/,
    'a login streak rewards showing up, not being right (schema_v122)');
});

test('the races page opens on a race that has actually run', () => {
  // recent_races() is newest-first, so races[0] is the SCHEDULED race, which
  // by definition has no replay. Defaulting to it meant the page always
  // opened on "the replay appears once the race has run" -- the one thing on
  // the page worth watching was the one thing nobody could land on. Reported
  // by the operator as "I still can't see the race happening either".
  const fn = APP.slice(APP.indexOf('function defaultRaceId'),
                       APP.indexOf('function RacesPage'));
  assert.ok(fn.length > 40, 'defaultRaceId is gone');
  assert.match(fn, /status === 'finished'/,
    'the races page defaults to races[0] again, which is the unrun race');
  // The default was previously duplicated at four call sites rather than
  // derived, which is how it could be right in one place and wrong in another.
  const page = APP.slice(APP.indexOf('function RacesPage'));
  assert.ok(!/races\[0\]\.race_id/.test(page.slice(0, 6000)),
    'a call site still reaches for races[0].race_id directly, past the default');
});

test('the site never puts points on a challenge, and can hand back ones that arrive with them', () => {
  // The guardrail (docs/vision.md): two accounts putting points on an argument
  // is a bet. The database refuses one (schema_v120), and the site has no way
  // to ask for one: neither the call nor the request it makes mentions points.
  const calls = [...APP.matchAll(/api\.createChallenge\(([^;]*)\);/g)].map((m) => m[1]);
  assert.ok(calls.length >= 1, 'no challenge is sent from anywhere, so this checks nothing');
  for (const c of calls) assert.doesNotMatch(c, /\d|point|stake/i, `a challenge is sent with points on it: ${c}`);
  assert.doesNotMatch(APP, /p_stake_points/, 'the site can still send points with a challenge');
  assert.ok(!/accept_challenge/.test(APP), 'the site can still accept a challenge with points on it');
  assert.ok(/decline_challenge/.test(APP), 'points sent before this rule can never be handed back');

  // Answering has to exist somewhere the challenged account looks. The
  // market page alone is not that place: a challenge expires in 48h and
  // nobody re-scans every market they have traded.
  assert.ok(/ChallengeInbox/.test(APP), 'there is no challenge inbox');
  const walletBlock = APP.slice(APP.indexOf('function Wallet('));
  assert.ok(/ChallengeInbox/.test(walletBlock.slice(0, 8000)),
    'the challenge inbox is not rendered on the wallet page');
});

// ---------------------------------------------------------------------
// "NO MODEL CALLS THAT DAY" AND "STILL LOADING" MUST NOT RENDER THE SAME.
//
// The news ticker shipped exactly this bug: loadTopics() pushed {count: null}
// on failure and the component rendered null as the same ellipsis it used for
// loading, so a GDELT 429 looked like a page that had not finished loading --
// forever. Token spend has the identical shape: `spend === null` is loading,
// and a day with no row genuinely had no model call, which is a real state
// worth reading (the droplet was unreachable and every handler published its
// own deterministic prose).
test('the intake page tells an idle model apart from a loading one', () => {
  // Comments must be stripped, and finding that out is the point. The first
  // version of this check passed with the loading branch DELETED, because a
  // code comment one screen up explains the distinction in prose and contains
  // the very string being matched. A check satisfied by its own commentary is
  // the vacuous pass every scan in this repo is written to avoid, and only
  // falsifying it showed that.
  const strip = (t) => t
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .split('\n').map((l) => l.replace(/\/\/.*$/, '')).join('\n');

  const src = APP;
  const from = src.indexOf('function IntakePage');
  assert.ok(from > 0, 'IntakePage not found');
  // The component's real body, not a fixed character count. A magic window is
  // a brittle proxy: it reported a false failure the moment the component grew
  // past it, and the opposite failure -- silently scanning past the end into a
  // neighbour that happens to contain the string -- is the vacuous pass this
  // whole file exists to avoid. Bounded by the next top-level declaration, and
  // asserted so it can never degrade into scanning nothing.
  const rest = src.slice(from + 1);
  const to = rest.search(/\n(?:function|const) [A-Za-z]/);
  assert.ok(to > 0, 'could not find the end of IntakePage -- this check would scan the rest of the file');
  const body = strip(rest.slice(0, to));

  assert.ok(/spend === null/.test(body),
    'nothing distinguishes a loading spend read from an absent one, so an idle '
    + 'model renders identically to a page mid-load -- the news-ticker bug');
  assert.ok(/made no calls on this day/i.test(body),
    'a day with no model call renders no explanation, so it reads as a gap in the log');

  // And the framing that stops a low pass rate being misread. AGENTS.md's own
  // note: the first person to see "38%" reads it as the agent being broken
  // when it is the grounding check working.
  assert.ok(/grounding check/i.test(body),
    'the kept-rate is shown with no framing, so a low number reads as a fault');

  // The unit caveat, because tokens are NOT what caps a run on this box and a
  // number presented as a budget invites tuning the wrong knob.
  assert.ok(/OLLAMA_RUN_BUDGET_MS/.test(body),
    'token spend is shown without saying what actually limits a run');
});


// A sealed strategy and an absent one are different facts. "—" is what
// this app renders for a value that does not exist; a strategy that
// exists and is deliberately hidden until the window shuts has to say so,
// or the grid reports every car as having no strategy at all.
test('the race grid distinguishes a sealed strategy from a missing one', () => {
  const src = fs.readFileSync(`${__dirname}/../public/app.js`, 'utf8');
  const i = src.indexOf('function RaceCard(');
  assert.ok(i > 0, 'RaceCard is gone');
  const body = src.slice(i, i + 5000);
  // The CELL, not the panel. The first version looked for "sealed"
  // anywhere in RaceCard and was satisfied by the explanatory paragraph
  // two lines below, which says the word while the table rendered a bare
  // dash. Found by falsifying, which is the only way that shows up.
  const cell = body.match(/\$\{g\.risk == null[^}]*\}/);
  assert.ok(cell, 'the grid does not handle a sealed risk at all');
  assert.ok(/sealed/.test(cell[0]),
    `a sealed strategy renders like a missing one -- every car reads as having none: ${cell[0]}`);
  const pits = body.match(/\$\{g\.pit_laps == null[\s\S]{0,220}/);
  assert.ok(pits && /sealed/.test(pits[0]), 'sealed pit laps render like none at all');
  assert.ok(/strategy_locks_at/.test(body),
    'the deadline is never shown, so a reader cannot tell when strategies appear');
});

// schema_v111. A void is reachable from the page and reads as itself. The
// database accepts 'VOID' from the creator and from staff; a button nobody
// can press is a feature with no door, and a void market drawn as "Settled"
// with no outcome would read as a broken page.
test('a market with no result can be posted, reads as no result, and stops taking calls', () => {
  const src = fs.readFileSync(`${__dirname}/../public/app.js`, 'utf8');
  assert.ok(/propose\('VOID'\)/.test(src), 'the creator has no way to post a no-result outcome');
  const staff = src.match(/<\$\{StaffSettle\} /g) || [];
  assert.strictEqual(staff.length, 3, `staff settle from the posted panel, the disputed panel and the admin page, found ${staff.length}`);
  assert.ok(/void: 'No result'/.test(src), 'a void market has no label of its own');
  assert.ok(/marketOpen=\$\{!isSettled\(market\)\}/.test(src), 'theses are still offered on a void market');
  assert.ok(/market\.status === 'void'/.test(src.slice(src.indexOf('function TradeTicket('), src.indexOf('function TradeTicket(') + 4000)),
    'the closed ticket does not say a void paid 50c');
});

// All 124 markets settled by hand in 2026 went to YES, 81 against a posted NO:
// "Settle YES" sat beside a posted NO and read as "yes, settle it".
test('staff confirm the posted result, and changing it says so', () => {
  const src = fs.readFileSync(`${__dirname}/../public/app.js`, 'utf8');
  const from = src.indexOf('const settlePick =');
  const parts = src.slice(from, src.indexOf('function ResolutionPanel('));
  const { settleQuestion, StaffSettle } = new Function('html', `${parts}; return { settleQuestion, StaffSettle };`)(
    (s, ...v) => s.reduce((a, x, i) => a + x + (i < v.length ? (Array.isArray(v[i]) ? v[i].join('') : typeof v[i] === 'function' ? '' : v[i] ?? '') : ''), ''));
  const no = { question: 'Q?', proposed_outcome: 'NO' };
  const buttons = StaffSettle({ market: no, onPick() {} }).match(/>[^<>]+</g).map((x) => x.slice(1, -1).trim()).filter(Boolean);
  assert.deepStrictEqual(buttons, ['Confirm NO', 'Change to YES', 'Change to 50/50']);
  assert.match(settleQuestion(no, 'YES').title, /Change the result from NO to YES/);
  assert.match(settleQuestion(no, 'YES').body, /The posted result is NO/);
  assert.match(settleQuestion(no, 'NO').title, /Confirm the posted result, NO/);
  assert.match(settleQuestion({ question: 'Q?' }, 'YES').title, /Settle this market YES/);
  assert.ok(!/>Settle YES</.test(src), 'a bare "Settle YES" button is back');
});

console.log(`\n${passed} passed${process.exitCode ? ', SOME FAILED' : ', all green'}\n`);
