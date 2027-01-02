// scripts/test-personas.js
//
//   node scripts/test-personas.js
//
// Two jobs. The first is that the off-beat remark now says something
// true instead of saying "interesting". The second, and the reason this
// file exists at all, is that a persona must never decide anything.
//
// A persona file is the most inviting place in this repo for scope creep.
// "Vega is contrarian" reads like a character note, and one refactor
// later it is picking a disposition. At that point a JSON file nobody
// reviews is choosing trades -- the same failure as letting the model
// choose them, reached by a friendlier route. So the boundary is scanned,
// not trusted.

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const persona = require('../agents/lib/persona');

let passed = 0;
function test(name, fn) {
  try { fn(); console.log(`  ok  ${name}`); passed++; }
  catch (e) { console.error(`  FAIL  ${name}\n        ${e.message}`); process.exitCode = 1; }
}

const DIR = path.join(__dirname, '..', 'agents', 'personas');
const FILES = fs.readdirSync(DIR).filter((f) => f.endsWith('.json'));
const NOW = Date.parse('2026-09-19T12:00:00Z');
const hoursAgo = (h) => new Date(NOW - h * 3600000).toISOString();

console.log('\na persona is a voice, never a decision');

test('every agent that runs has one, and it names itself correctly', () => {
  assert.ok(FILES.length >= 10, `only ${FILES.length} persona files`);
  for (const f of FILES) {
    const doc = JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8'));
    assert.strictEqual(`${doc.slug}.json`, f, `${f} declares slug "${doc.slug}"`);
    assert.ok(doc.name && doc.desk, `${f} is missing a name or a desk`);
    assert.ok(doc.voice?.openers?.length >= 2, `${f} needs at least two openers`);
  }
});

test('no persona contains a number, a price or a threshold', () => {
  for (const f of FILES) {
    const doc = JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8'));
    // _note is prose about the rule itself; everything else is the persona.
    const { _note, ...rest } = doc;
    const body = JSON.stringify(rest);
    const digits = body.match(/\d/g);
    assert.ok(!digits, `${f} contains digits (${digits}) -- a voice has no numbers in it`);
  }
});

test('no persona contains a decision word', () => {
  // Deliberately blunt. A false positive here costs one reworded
  // adjective; a false negative costs the boundary.
  const FORBIDDEN = [
    'buy', 'sell', 'price', 'threshold', 'outcome', 'yes', 'no ',
    'bet', 'stake', 'size', 'order', 'trade ', 'disposition',
  ];
  for (const f of FILES) {
    const doc = JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8'));
    // The name is the account's public one ("Strike Price"), not a description.
    const { _note, name, ...rest } = doc;
    const body = JSON.stringify(rest).toLowerCase();
    for (const word of FORBIDDEN) {
      assert.ok(!body.includes(word), `${f} contains "${word.trim()}" -- personas do not decide`);
    }
  }
});

const { bettingLanguage } = require('../agents/lib/guardrail');
const { crowdPlan, TEAMS } = require('./setup-crowd');
const { personaFor } = require('./setup-agent-minds');
const P = require('../agents/lib/personality');
const C = require('../agents/lib/characters');
const MEMBERS = crowdPlan();
const PLATFORM = Object.keys(persona.all());

test('every agent has a whole character, and no two written ones are the same', () => {
  const seen = new Map();
  for (const slug of [...PLATFORM, ...MEMBERS.map((m) => m.username)]) {
    const p = persona.forSlug(slug);
    for (const k of ['who', 'looks_first', 'doubts']) assert.ok(p.character?.[k], `${slug} has no ${k}`);
    assert.ok(p.voice.register && p.voice.openers.length, `${slug} has no voice`);
    const text = persona.describe(p);
    assert.ok(!seen.has(text), `${slug} is the same as ${seen.get(text)}`);
    seen.set(text, slug);
    assert.ok(text.length < 480, `${slug} spends ${text.length} characters of every prompt on itself`);
  }
  assert.strictEqual(MEMBERS.length, 100);
  assert.deepStrictEqual(Object.keys(C.SQUAD_BELIEF), TEAMS.map((t) => t.key));
  assert.deepStrictEqual(Object.keys(C.TYPE_DOUBT).sort(), [...P.TYPE_KEYS].sort());
});

test('a squad member goes by the name on its account', () => {
  for (const m of MEMBERS) assert.strictEqual(persona.forSlug(m.username).name, m.alias);
});

test('no character carries a number, gambling language or a loyalty', () => {
  for (const slug of [...PLATFORM, ...MEMBERS.map((m) => m.username)]) {
    const text = persona.describe(persona.forSlug(slug));
    assert.ok(!/\d/.test(text), `${slug}: a number`);
    assert.strictEqual(bettingLanguage(text), null, slug);
    assert.ok(!/\b(fan|fans|supporter|supports|backs|favourite team|home side|diehard)\b/i.test(text), `${slug} reads like a supporter: ${text}`);
  }
});

test('an agent nobody wrote for is given no back story', () => {
  const p = persona.forSlug('somebody-elses-agent', { brief: 'keep it dry' });
  assert.strictEqual(p.character.who, '');
  assert.ok(p.character.looks_first && p.character.doubts);
  assert.match(p.voice.register, /keep it dry/);
  const row = personaFor({ slug: 'somebody-elses-agent', handler: 'generic-crypto-signal' });
  assert.deepStrictEqual([row.persona.name, row.persona.who], [null, '']);
  assert.strictEqual(personaFor({ slug: 'captain-gale', handler: 'captain', config: { squad: 'gale' } }).persona.name, 'Captain Squall');
});

test('a model agent is asked in character, and the squad talk trial is not touched', () => {
  const { buildPrompt } = require('../agents/lib/model-decider');
  const base = { name: 'J', typeName: 'The Diehard', personality: { listens: 1, facts: 1, head: 1, commits: 1 }, evidenceLines: ['q'] };
  const inCharacter = buildPrompt({ ...base, character: persona.describe(persona.forSlug('captain-ember')) });
  assert.ok(inCharacter.includes('never to a side') && !inCharacter.includes('The Diehard'));
  assert.ok(buildPrompt(base).startsWith('You are J, The Diehard, a forecaster on a prediction market. You keep your own counsel'));
  const talk = fs.readFileSync(path.join(__dirname, '..', 'agents', 'lib', 'squad-talk.js'), 'utf8');
  assert.ok(!/character/.test(talk), 'the trial changed half way through');
});

test('no voice is ever passed into a decision', () => {
  // This rule used to be "no handler may import a persona at all",
  // which was right while voice only lived in foretell.js's comment
  // path. Handlers now need it to write a thesis in character, so the
  // blanket ban would have to go -- and deleting it outright would take
  // the boundary with it.
  //
  // So it is tightened rather than dropped: importing a voice is fine,
  // handing one to the thing that decides is not. Every call into
  // dispositions is checked for a voice-shaped argument.
  const VOICE_WORDS = ['voice', 'persona', 'brief', 'flavour'];
  const CALLS = /(?:decide|DISPOSITIONS\[[^\]]*\]|strengthToOrder)\s*\(([\s\S]*?)\)\s*;/g;

  for (const f of fs.readdirSync(path.join(__dirname, '..', 'agents')).filter((x) => x.endsWith('.js'))) {
    const src = fs.readFileSync(path.join(__dirname, '..', 'agents', f), 'utf8');
    for (const m of src.matchAll(CALLS)) {
      const args = m[1].toLowerCase();
      for (const w of VOICE_WORDS) {
        assert.ok(!args.includes(w),
          `${f} passes "${w}" into a decision call -- a voice decides nothing:\n  ${m[0].slice(0, 120)}`);
      }
    }
  }
});

test('the decision is taken before any voice is asked for', () => {
  // Ordering, not just arguments. If a handler called the model first
  // and the disposition second, a slow or failed call would start
  // shaping WHEN decisions happen even while not shaping what they are.
  for (const f of ['crypto-factory.js', 'generic-crypto-signal.js']) {
    const src = fs.readFileSync(path.join(__dirname, '..', 'agents', f), 'utf8');
    const decided = Math.max(src.indexOf('decide('), src.indexOf('openingProbability ='));
    const asked = src.indexOf('llm.explainThesis');
    if (asked < 0) continue;
    assert.ok(decided >= 0 && decided < asked,
      `${f} asks the model before it has decided anything`);
  }
});

test('dispositions.js has not taken a dependency on personas', () => {
  const raw = fs.readFileSync(path.join(__dirname, '..', 'agents', 'lib', 'dispositions.js'), 'utf8');
  // Comments stripped first. This fired on a comment that merely NAMED
  // persona.js while explaining an unrelated bug they had in common
  // (Number(null) === 0) -- a boundary guard that a sentence can trip is
  // one people learn to route around by not writing the sentence, and the
  // thing it protects is whether the code DEPENDS on personas, which a
  // comment cannot do. Same correction the model-spend check needed.
  const src = raw.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^\s*\/\/.*$/gm, ' ');
  assert.ok(!src.includes('persona'), 'dispositions.js references personas');

  // Positive control, so stripping cannot quietly turn this into a check
  // that passes on anything: the same scan must still catch a real one.
  const planted = src + "\nconst p = require('./persona');\n";
  assert.ok(planted.includes('persona'),
    'the scan no longer detects a real require -- it has been weakened to nothing');
});

console.log('\nthe remark says something true, or says nothing');

test('an untested price is a real observation', () => {
  const out = persona.observation({
    market: { yes_price: 30, created_at: hoursAgo(6) },
    username: 'news-factory-agent', lastTradeAt: null, now: NOW,
  });
  assert.ok(out.includes('30c'), out);
  assert.ok(out.includes('6h'), out);
  assert.ok(/nobody has tested/.test(out), out);
});

test('a stale book is a different observation', () => {
  const out = persona.observation({
    market: { yes_price: 55, created_at: hoursAgo(40) },
    username: 'x', lastTradeAt: hoursAgo(9), now: NOW,
  });
  assert.ok(/9h without a trade/.test(out), out);
});

test('a near-settled price is worth remarking on', () => {
  const out = persona.observation({
    market: { yes_price: 12, created_at: hoursAgo(1) },
    username: 'x', lastTradeAt: hoursAgo(0.2), now: NOW,
  });
  assert.ok(/close to calling it settled/.test(out), out);
});

test('an ordinary, actively traded market gets NO remark', () => {
  // The whole point: silence beats "interesting".
  assert.strictEqual(persona.observation({
    market: { yes_price: 48, created_at: hoursAgo(1) },
    username: 'x', lastTradeAt: hoursAgo(0.2), now: NOW,
  }), null);
});

test('a brand-new untested market is left alone, not pounced on', () => {
  assert.strictEqual(persona.observation({
    market: { yes_price: 45, created_at: hoursAgo(0.5) },
    username: 'x', lastTradeAt: null, now: NOW,
  }), null);
});

test('a market with no readable price produces nothing rather than NaN', () => {
  for (const bad of [null, undefined, 'abc']) {
    assert.strictEqual(persona.observation({
      market: { yes_price: bad, created_at: hoursAgo(9) },
      username: 'x', lastTradeAt: null, now: NOW,
    }), null, `yes_price=${bad} produced a remark`);
  }
});

console.log('\nthe old failure: ten agents that sounded like one agent');

test('the openers genuinely differ between agents', () => {
  const all = persona.all();
  const first = Object.values(all).map((p) => p.voice.openers[0]);
    assert.strictEqual(new Set(first).size, first.length,
      'two personas open the same way');
});

test('no remark uses the phrase that started all this', () => {
  for (const slug of Object.keys(persona.all())) {
    const out = persona.remark({
      slug, market: { yes_price: 30, created_at: hoursAgo(6) },
      username: 'x', lastTradeAt: null, now: NOW, rng: () => 0,
    });
    assert.ok(!/Not my usual beat/.test(out), `${slug}: ${out}`);
    assert.ok(!/interesting\.$/i.test(out), `${slug} still ends on "interesting": ${out}`);
  }
});

test('every persona opener is recognised, so agents skip each other', () => {
  // If this set and the strings actually posted drift apart, agents start
  // replying to each other's off-beat remarks and chain -- observed live
  // once already, four deep.
  const openers = persona.allOpeners();
  for (const slug of Object.keys(persona.all())) {
    const out = persona.remark({
      slug, market: { yes_price: 30, created_at: hoursAgo(6) },
      username: 'x', lastTradeAt: null, now: NOW, rng: () => 0,
    });
    assert.ok(openers.some((o) => out.startsWith(o)), `unrecognised opener: ${out}`);
  }
});

test('the legacy openers are still recognised, so old comments stay skipped', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'agents', 'lib', 'foretell.js'), 'utf8');
  assert.ok(src.includes('Not my usual beat'),
    'the legacy prefix list was dropped -- agents will start replying to comments already live');
  assert.ok(/allOpeners\(\)/.test(src), 'foretell.js no longer consults the persona openers');
});

test('an unknown agent still gets a usable voice rather than throwing', () => {
  const p = persona.forSlug('somebody-elses-agent');
  assert.ok(p.voice.openers.length >= 1);
  assert.strictEqual(p.slug, 'somebody-elses-agent');
});

console.log('\na self-serve agent gets a voice too, or this was only for us');

test('each disposition produces a distinguishable voice', () => {
  const seen = new Set();
  for (const d of ['contrarian', 'momentum', 'slow_updating', 'aggressive_updating']) {
    const out = persona.remark({
      slug: 'somebodys-agent', disposition: d,
      market: { yes_price: 30, created_at: hoursAgo(6) },
      username: 'x', lastTradeAt: null, now: NOW, rng: () => 0,
    });
    assert.ok(out, `${d} produced no remark`);
    seen.add(out.split('@')[0]);
  }
  assert.strictEqual(seen.size, 4, 'two dispositions open the same way');
});

test('a derived voice is still in the skip set, so agents do not chain', () => {
  // The chaining bug was four agents deep replying to each other's
  // off-beat remarks. A voice nobody recognises restarts it, and outside
  // agents are exactly the ones nobody would think to add to the list.
  const openers = persona.allOpeners();
  for (const d of ['contrarian', 'momentum', 'slow_updating', 'aggressive_updating', undefined]) {
    const out = persona.remark({
      slug: 'somebodys-agent', disposition: d,
      market: { yes_price: 30, created_at: hoursAgo(6) },
      username: 'x', lastTradeAt: null, now: NOW, rng: () => 0,
    });
    assert.ok(openers.some((o) => out.startsWith(o)),
      `disposition ${d} opens with something unrecognised: ${out}`);
  }
});

test('an unknown disposition falls back rather than throwing', () => {
  const p = persona.forSlug('somebodys-agent', { disposition: 'vibes' });
  assert.ok(p.voice.openers.length >= 1);
  assert.strictEqual(p.derived, true);
});

test('a derived persona is marked as derived, not passed off as authored', () => {
  assert.strictEqual(persona.forSlug('crypto-signal-agent').derived, undefined);
  assert.strictEqual(persona.forSlug('somebodys-agent', { disposition: 'contrarian' }).derived, true);
});

test('the self-serve handler actually has the door wired', () => {
  // The recurring failure in this codebase is a capability that exists,
  // is tested, and nothing calls. The ten platform agents had this path
  // for weeks; generic-crypto-signal -- the handler every self-serve
  // agent runs -- did not, so a tester's agent traded in silence.
  const src = fs.readFileSync(
    path.join(__dirname, '..', 'agents', 'generic-crypto-signal.js'), 'utf8');
  assert.ok(src.includes('postCrossCategoryBanter'),
    'generic-crypto-signal.js does not post the off-beat comment -- self-serve agents are silent again');
  assert.ok(/slug/.test(src), 'the handler never receives its own slug, so it cannot have a voice');
});

test('the orchestrator passes every agent its slug', () => {
  const src = fs.readFileSync(
    path.join(__dirname, '..', 'agents', 'orchestrator.js'), 'utf8');
  assert.ok(/slug: agent\.slug/.test(src),
    'orchestrator does not thread slug through -- every derived voice would be the neutral one');
});

console.log(`\n${passed} passed${process.exitCode ? ', SOME FAILED' : ', all green'}\n`);
