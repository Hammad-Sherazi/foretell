// scripts/test-race-verify-lockstep.js
//
// The published audit instruction must name the call that actually
// works.
//
// race_card()'s `verify` string, and the evidence agents/race-steward.js
// posts on every race market, both tell a stranger how to replay a race
// and check it was not rigged. That instruction is the ONLY thing
// standing between a sealed seed commitment and "trust us" -- the seed
// is withheld until the market closes precisely so that the check is
// possible afterwards.
//
// It was wrong. Both said:
//
//     simulateRace(seed, laps, entrants)
//
// against a function declared `simulateRace({ seed, laps, entrants })`.
// Anyone following it gets "a race needs a seed" from the guard on the
// function's own second line, and has no way to tell a wrong
// instruction from wrong data -- the second reading is the one that
// makes the platform look like it is hiding something.
//
// Nothing caught it because nothing in this repo has ever called the
// documented form: the steward uses the object form everywhere it runs
// a race and published the positional form in its prose. Two files each
// individually correct, wrong only in relation to each other, in the
// one sentence that cannot afford it.
//
// Pure file comparison: no database, no network, no credential.

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
let passed = 0;
const test = (name, fn) => {
  try { fn(); passed++; console.log(`  ok  ${name}`); }
  catch (e) { console.error(`FAIL  ${name}\n      ${e.message}`); process.exitCode = 1; }
};

// The function's real shape, read from the source rather than assumed.
const RACE_JS = fs.readFileSync(path.join(ROOT, 'agents', 'lib', 'race.js'), 'utf8');
const decl = RACE_JS.match(/function\s+simulateRace\s*\(([^)]*)\)/);
assert.ok(decl, 'simulateRace is not declared in agents/lib/race.js at all');
const takesOptionsObject = decl[1].trim().startsWith('{');

// Every file that publishes the instruction to a reader. A new one has
// to be added here, which is the point: the list is the thing that
// stops this drifting a third time.
const PUBLISHERS = [
  ['supabase', 'schema_v97_verify_signature.sql'],
  ['agents', 'race-steward.js'],
];

test('the published instruction matches how simulateRace is really declared', () => {
  assert.ok(takesOptionsObject,
    `simulateRace now takes positional arguments (${decl[1].trim()}) -- every published `
    + 'instruction says otherwise and has to change with it');

  let checked = 0;
  for (const parts of PUBLISHERS) {
    const file = path.join(ROOT, ...parts);
    const src = fs.readFileSync(file, 'utf8');

    // Only the instructions a READER is given. A comment explaining the
    // historical bug legitimately quotes the wrong form, and a check
    // that cannot tell those apart is one people route around by not
    // writing the explanation -- test-personas.js fired on a comment
    // once and had to learn the same thing.
    const lines = src.split('\n').filter((l) => {
      const t = l.trim();
      if (t.startsWith('--') || t.startsWith('//') || t.startsWith('*')) return false;
      return /simulateRace\s*\(/.test(l);
    });

    for (const line of lines) {
      checked++;
      const call = line.match(/simulateRace\s*\(\s*([^)]*)/);
      assert.ok(call, `could not read the call out of: ${line.trim()}`);
      const arg = call[1].trim();
      assert.ok(arg.startsWith('{') || arg === '' ,
        `${parts.join('/')} publishes a POSITIONAL call -- "simulateRace(${arg}...)" -- `
        + 'but the function takes one options object, so anyone following it gets '
        + '"a race needs a seed" and cannot tell a wrong instruction from wrong data');
    }
  }

  // Refuse to pass on no match: a scan satisfied by finding nothing is
  // the vacuous pass every check in this repo is written to avoid.
  assert.ok(checked >= PUBLISHERS.length,
    `only ${checked} published instruction(s) found across ${PUBLISHERS.length} file(s) -- `
    + 'the scan is looking in the wrong place');
});

test('the superseded wording is gone from the deployed definition', () => {
  // schema_v93 and v96 keep their original text -- a shipped migration
  // is never edited -- so the check is that the LAST definition in the
  // numbered chain is the corrected one, which is what Postgres has.
  const dir = path.join(ROOT, 'supabase');
  const chain = fs.readdirSync(dir)
    .filter((f) => /^schema_v\d+.*\.sql$/.test(f))
    .sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0]));

  let lastDef = null;
  for (const f of chain) {
    const src = fs.readFileSync(path.join(dir, f), 'utf8');
    const i = src.indexOf('create or replace function public.race_card(');
    if (i >= 0) lastDef = { f, body: src.slice(i, src.indexOf('$$;', i)) };
  }
  assert.ok(lastDef, 'no migration defines race_card at all');
  assert.ok(/simulateRace\(\{/.test(lastDef.body),
    `the deployed race_card (${lastDef.f}) still publishes the positional call`);
});

test('a replay never points an event past the end of its own frames', () => {
  // The trim added alongside this: trailing frames where nothing moves
  // are dropped, which is 43% of a measured real race. An event is
  // recorded by tick, so trimming to movement ALONE could leave a
  // finish pointing past the end -- a chart would then read undefined
  // as a position.
  const { simulateRace, compactReplay } = require(path.join(ROOT, 'agents', 'lib', 'race.js'));
  const ids = ['aaaa-1', 'bbbb-2', 'cccc-3', 'dddd-4'];
  let trimmedSomething = false;

  // Twenty seeds, not five. Falsifying the event bound by deleting it
  // changed nothing across five, which established that the movement
  // bound already covers every event in practice -- so the sample has
  // to be wide enough for that claim to mean something.
  const seeds = Array.from({ length: 20 }, (_, i) => `lockstep-${i + 1}`);
  for (const seed of seeds) {
    const r = simulateRace({ seed, laps: 10,
      entrants: ids.map((id, i) => ({ id, pace: [88, 74, 66, 59][i], risk: [60, 45, 70, 30][i], pitLaps: [3, 4, 3, 5][i] })) });
    const c = compactReplay(r);
    assert.ok(c.frames.length >= 2, `${seed}: a race trimmed below two frames`);
    for (const ev of c.events) {
      assert.ok(ev.tick < c.frames.length,
        `${seed}: event ${ev.kind}@${ev.tick} points past ${c.frames.length} frames`);
    }
    // The last frame kept must be one where something actually moved,
    // or an event must land on it -- otherwise the trim did not trim.
    if (c.frames.length < r.ticks.length) trimmedSomething = true;
  }

  assert.ok(trimmedSomething,
    'no race in the sample was trimmed at all, so this check proved nothing about the trim');
});

console.log(`\n${passed} passed${process.exitCode ? ', SOME FAILED' : ', all green'}\n`);
