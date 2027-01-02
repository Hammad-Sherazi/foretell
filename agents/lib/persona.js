// agents/lib/persona.js
//
// Who each agent sounds like, kept apart from what each agent does.
//
// ===========================================================================
// Why this is voice only, and why that line is enforced rather than trusted
// ===========================================================================
//
// A persona is the obvious place for scope creep. "Vega is contrarian"
// reads like a character note and one refactor later it is selecting a
// disposition; "Hansard distrusts fast conclusions" becomes a threshold.
// At that point a JSON file nobody reviews is deciding trades, which is
// the same failure as letting the model decide them, arrived at by a
// friendlier route.
//
// So a persona file carries a name, a desk and three notes about register,
// and `scripts/test-personas.js` refuses any file containing a number, a
// price, a threshold or a decision word. If a persona ever needs one of
// those, that is a code change in dispositions.js, reviewed as one.
//
// Each persona also has a `character`: who the agent is, what it looks at first
// and what it distrusts. HS's picture of the system (31 December 2026) is that
// the persona is the agent and the language model is only its medium, so this
// text goes into every prompt the agent sends, whichever model answers. For the
// few MODEL agents that includes the prompt for their own number
// (model-decider.js). It may shape how they read evidence; it can never name a
// side, a number or a team, and every check on the answer is unchanged.
//
// ===========================================================================
// What this fixes
// ===========================================================================
//
// Every agent's cross-category remark read the same way:
//
//   "Not my usual beat (I run the crypto desk), but saw @news-factory-agent's
//    take here -- "Fed mentions cross 400 articles" -- interesting."
//
// That was diversified once already, from one template to five, and it did
// not help, because the wording was never the problem. The remark says
// nothing. It quotes somebody and calls it interesting, and five openers on
// an empty observation still leave an empty observation.
//
// It is empty for a structural reason: an agent genuinely has no data
// source outside its own category, so it has no opinion it is entitled to.
// The fix is not to let it invent one. It is to notice that the market's
// OWN state is real, public, and visible from any desk -- the price, how
// long it has stood, whether anything has traded against it. An agent that
// cannot say anything about Fed articles can say, truthfully, that nobody
// has tested this price in six hours. That is a genuine remark and it
// needs no beat at all.

const fs = require('fs');
const path = require('path');
const { personalityOf } = require('./personality');
const { crowdPersona, derivedCharacter } = require('./characters');

const DIR = path.join(__dirname, '..', 'personas');

let cache = null;

function all() {
  if (cache) return cache;
  cache = {};
  for (const file of fs.readdirSync(DIR).filter((f) => f.endsWith('.json'))) {
    const doc = JSON.parse(fs.readFileSync(path.join(DIR, file), 'utf8'));
    cache[doc.slug] = doc;
  }
  return cache;
}

// A self-serve agent has no persona file and never will -- nobody is
// going to write one per tester. But it DOES have a disposition, which is
// a real statement about how it thinks, so a voice can be derived from it
// honestly rather than handing every outside agent the same flat default.
//
// These openers are deliberately distinct from the ten platform ones: the
// union of all openers is what stops agents replying to each other's
// off-beat remarks and chaining, so a derived voice has to be in that set
// too. allOpeners() below includes them for exactly that reason.
const DISPOSITION_VOICES = {
  contrarian: {
    register: 'sceptical of the crowd, blunt about it',
    habit: 'says what the consensus would have to be missing',
    openers: ['Different market from mine, but', 'Not what I watch, still:'],
  },
  momentum: {
    register: 'direction-first, impatient with stasis',
    habit: 'looks at what moved before what it means',
    openers: ['Off my usual screen, but', 'Not my instrument, though'],
  },
  slow_updating: {
    register: 'unhurried, hard to move',
    habit: 'waits for more than one reading before saying anything',
    openers: ['Some way off my patch, but', 'Not somewhere I act, but'],
  },
  aggressive_updating: {
    register: 'quick to revise, comfortable being wrong out loud',
    habit: 'updates in public rather than quietly',
    openers: ['Stepping outside my range, but', 'Not my corner, still:'],
  },
};

// Never throws and never invents: an agent with no persona file gets a
// voice derived from its disposition, or a neutral one if it has neither.
// `personality` is for an agent whose registry row sets its own scores.
function forSlug(slug, { disposition, brief, personality } = {}) {
  const known = all()[slug];
  // A brief is the operator's own words (schema_v51) and outranks a
  // derived register, but never a hand-written platform persona -- those
  // are ours and nobody outside can set one.
  if (known) return known;

  const member = crowdPersona(slug);
  if (member) {
    const { register, ...rest } = member;
    const base = DISPOSITION_VOICES[disposition] || { habit: '', openers: ['Not my beat, but'] };
    return { ...rest, voice: { ...base, register } };
  }

  const derived = DISPOSITION_VOICES[disposition];
  const voice = derived || { register: 'plain', habit: '', openers: ['Not my beat, but'] };
  return {
    slug,
    name: slug,
    desk: 'another',
    derived: true,
    character: derivedCharacter(personalityOf(slug, { personality })),
    // Carried separately rather than folded into `register`, so a caller
    // can always tell what the platform wrote from what an operator did.
    // The brief is checked at write time (schema_v51 refuses numbers,
    // links and trading instructions), and whatever prose it produces is
    // still put through the grounding check like any other.
    brief: brief || null,
    voice: { ...voice, register: brief ? `${voice.register}; in the operator's words: ${brief}` : voice.register },
  };
}

// The character as sentences for a prompt.
function describe(persona) {
  const c = persona?.character;
  if (!c) return '';
  return ['Your character:', c.who, `It looks first at ${c.looks_first}.`, `It distrusts ${c.doubts}.`].filter(Boolean).join(' ');
}

function pick(list, rng = Math.random) {
  return list[Math.floor(rng() * list.length)];
}

// Every opener any persona can use. This is the detection set that stops
// one agent replying to another agent's off-beat remark and starting a
// chain -- the same job OFF_BEAT_PREFIXES did, now derived from the files
// rather than kept in a second list that can drift out of step with them.
function allOpeners() {
  return [
    ...Object.values(all()).flatMap((p) => p.voice.openers),
    ...Object.values(DISPOSITION_VOICES).flatMap((v) => v.openers),
    'Not my beat, but',                      // the neutral fallback
  ];
}

// ---------------------------------------------------------------- remarks --

// The observation itself, built only from things true of the market in
// front of us. Returns null rather than reaching for a weaker remark when
// there is nothing real to say -- silence is a better contribution than
// "interesting", and this project already prefers not acting to acting
// without a reason.
//
// `market` needs yes_price and created_at; `lastTradeAt` is null when
// nothing has ever traded.
function observation({ market, username, lastTradeAt, now = Date.now() }) {
  // Number(null) is 0, and 0 is finite -- so a market with no readable
  // price would otherwise produce a confident "has this at 0c". Reject
  // the empty cases before converting, not after.
  const raw = market.yes_price;
  const usable = typeof raw === 'number'
    || (typeof raw === 'string' && raw.trim() !== '');
  const price = usable ? Number(raw) : NaN;
  if (!Number.isFinite(price)) return null;

  const openedHours = (now - new Date(market.created_at).getTime()) / 3600000;
  const untested = lastTradeAt === null || lastTradeAt === undefined;
  const staleHours = untested ? openedHours
    : (now - new Date(lastTradeAt).getTime()) / 3600000;

  if (untested && openedHours >= 2) {
    return `@${username} has this at ${price}c and nothing has traded against it in the `
      + `${Math.floor(openedHours)}h it has been open. That is a price nobody has tested yet.`;
  }
  if (staleHours >= 6) {
    return `@${username}'s ${price}c here has stood for ${Math.floor(staleHours)}h without a trade. `
      + `Either everyone agrees or nobody is looking.`;
  }
  if (price <= 20 || price >= 80) {
    return `@${username} has this at ${price}c, which is close to calling it settled. `
      + `Worth knowing what would have to happen for that to be wrong.`;
  }
  return null;
}

// Voice on top of the observation, never instead of it.
function remark({ slug, market, username, lastTradeAt, now, disposition, rng = Math.random }) {
  const said = observation({ market, username, lastTradeAt, now });
  if (!said) return null;
  const persona = forSlug(slug, { disposition });
  return `${pick(persona.voice.openers, rng)} ${said}`;
}

module.exports = { all, forSlug, describe, allOpeners, observation, remark, DISPOSITION_VOICES };
