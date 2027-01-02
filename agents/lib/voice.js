// agents/lib/voice.js
//
// One place where an agent's thesis gets a voice, so twelve handlers do not
// each carry their own copy of the same prompt.
//
// =====================================================================
// WHY THIS IS A LIBRARY AND NOT A PATTERN TO COPY
//
// crypto-factory.js and weather-factory.js each had ~25 lines building a
// persona prompt, listing the facts the model is allowed to use, and
// prepending the result to a hand-written body. Copying that into every
// remaining handler is how this codebase's worst bugs happen: the
// threshold-polarity bug, the flat `price: 55` in five places, the
// `skipped: null` in one of nineteen -- every one of them a pattern copied
// and then diverging. So it is factored out once, and
// scripts/test-planner.js asserts no handler builds its own persona prompt.
//
// =====================================================================
// THE TWO RULES THAT MATTER
//
// 1. THE MODEL'S SENTENCE GOES IN FRONT OF THE ARITHMETIC, NEVER INSTEAD
//    OF IT. The deterministic derivation is built by the caller and is
//    always published. A reader gets the voice first and the full,
//    recomputable reasoning after, so nothing that makes a market
//    auditable depends on a 0.5B model having had a good minute.
//
// 2. EVERY NUMBER IN THE PROSE MUST BE ONE THE CODE SUPPLIED. llm.js's
//    grounding check compares on digits alone, and a sentence containing a
//    figure the caller did not list is thrown away whole. Under an agent's
//    own byline, next to a real order, an invented number is not a typo --
//    it is the agent lying about its evidence. Callers therefore pass
//    `facts` explicitly rather than having them scraped from the body:
//    forgetting to list one fails CLOSED, losing a sentence, not a check.
//
// A null return is the designed outcome of any failure -- unreachable
// droplet, timeout, bad JSON, an invented figure. `fallback: null` says
// "publishing nothing here is correct", which is true precisely because
// this is additive. `undefined` and `''` still throw inside llm.js, because
// those are what forgetting looks like.

const llm = require('./llm');
const { forSlug, describe } = require('./persona');
const { cite } = require('./provenance');

// Numbers a caller can hand over without thinking about it: anything it is
// about to print. Kept as strings because the grounding check compares
// digits, so "76,741" and "76741" are the same fact.
function factsFrom(...values) {
  const out = [];
  for (const v of values.flat()) {
    if (v === null || v === undefined || v === '') continue;
    const n = Number(v);
    out.push(Number.isFinite(n) ? String(v) : String(v));
  }
  return out;
}

// The one prompt. `situation` is the caller's own description of what the
// market asks and what its own reading says -- written by code, from real
// data, every time. Returns the model's sentence, or null when there is no
// model, no answer, or an answer that failed the checks.
//
// Separate from thesisBody for a caller that needs the sentence before it has
// a market to attach it to.
async function leadSentence({
  slug, marketId, situation, untrusted = null, facts = [], disposition, brief, maxChars = 240, allegiance = null,
}) {
  if (!llm.available()) return null;
  const voice = forSlug(slug, { disposition, brief });
  return llm.explainThesis({
    prompt:
      `You are ${voice.name}, a forecasting agent on the ${voice.desk} desk. ${describe(voice)} `
      + `Your register: ${voice.voice.register}.${voice.voice.habit ? ` Your habit: ${voice.voice.habit}.` : ''}\n\n`
      // Told, so the prose can say so. Following a side is never evidence: the
      // decision was already made without it (opinion.js).
      + (allegiance ? `You follow ${allegiance} and do not hide it, but your reading comes from the evidence, not from that.\n\n` : '')
      + `${situation}\n\n`
      + `Say in your own voice, in one or two sentences, why that reading is what it is. `
      + `Use only the figures given above.`,
    facts,
    fallback: null,
    maxChars,
    context: { agent_slug: slug, market_id: marketId },
    untrusted,
  });
}

// `sources` is for an opening case. A later call has them in its choice note.
async function thesisBody({ baselineBody, sources = null, ...ask }) {
  if (!baselineBody) {
    // A caller with no deterministic body has nothing for the model to sit
    // in front of, which would make the prose the whole artifact. That is
    // the one arrangement this file exists to prevent.
    throw new Error('voice.thesisBody needs a baselineBody -- the model never writes the whole thesis');
  }
  const flavour = await leadSentence(ask);
  const body = sources ? `${baselineBody}\n\n${cite(sources)}` : baselineBody;
  return flavour ? `${flavour}\n\n${body}` : body;
}

// The same treatment for a comment. Shorter, and it matters less, but an
// agent whose thesis has a voice and whose comment does not reads like two
// different accounts.
async function commentBody({ slug, marketId, situation, untrusted = null, facts = [], baselineBody, disposition, brief }) {
  if (!baselineBody) throw new Error('voice.commentBody needs a baselineBody');
  if (!llm.available()) return baselineBody;

  const voice = forSlug(slug, { disposition, brief });
  const flavour = await llm.explainThesis({
    prompt:
      `You are ${voice.name} on the ${voice.desk} desk. ${describe(voice)} Register: ${voice.voice.register}.\n\n`
      + `${situation}\n\n`
      + `Write one short sentence that helps a reader understand what is likely, using only the figures given.`,
    facts,
    fallback: null,
    maxChars: 160,
    context: { agent_slug: slug, market_id: marketId },
    untrusted,
  });

  return flavour ? `${flavour} ${baselineBody}` : baselineBody;
}

// A caller that interpolates a code-generated SENTENCE into `situation` --
// a disposition's own `reason`, say -- is showing the model every figure
// inside it. Those are figures the code computed, so they belong in the
// allowed set; listing them by hand would mean re-deriving a string
// dispositions.js already built, and getting it wrong silently. This is
// llm.js's OWN extractor, re-exported rather than reimplemented, so the
// set a caller vouches for and the set the judge checks against cannot
// disagree -- and so a handler still imports from one place.
const numbersIn = llm.numbersIn;

module.exports = { thesisBody, leadSentence, commentBody, factsFrom, numbersIn };
