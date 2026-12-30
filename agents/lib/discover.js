// agents/lib/discover.js
//
// Turning real headlines into topic strings the news factory can ask about,
// so the board is not limited to the five subjects in a config file.
//
// ---------------------------------------------------------------------
// THE LINE THIS DOES NOT CROSS
//
// agents/lib/llm.js exports nothing that yields a side, an outcome, a price
// or a size, and scripts/test-llm-guardrails.js enforces it. That line does
// not move here, and the split is the whole design:
//
//   the model names a SUBJECT.
//   the code decides whether it is real, what the question asks, what the
//   threshold is, and what the market opens at.
//
// `extractField()` is already one of the three non-decisional entry points
// that file allows -- read one value out of someone else's text -- and a
// subject is exactly that. Nothing here calls placeOrder, submitThesis or
// propose_market, and nothing here computes a price.
//
// ---------------------------------------------------------------------
// THREE GATES, CHEAPEST FIRST
//
// A model asked to name subjects will confidently name one that does not
// exist, and a market about nothing is worse than no market. So a candidate
// has to survive, in order of what each check costs:
//
//   1. GROUNDING, free and local. Every significant word of the phrase must
//      actually appear in the headlines the model was shown. This is
//      llm.js's own numbersAreGrounded idea applied to words instead of
//      digits: a subject assembled out of nothing is rejected without
//      spending a request on it.
//   2. MEASUREMENT, one real GDELT call. `articleCount()` has to come back
//      with articles in it. This is the check that makes a discovery a
//      discovery rather than a guess.
//   3. THE DATABASE FLOOR, schema_v75's discovered_topic_min_articles().
//      Belt and braces, and the reason the claimed count is stored next to
//      the topic publicly: auditable rather than unforgeable, since
//      Postgres cannot call GDELT itself.
//
// If the model is unreachable -- OLLAMA_URL unset, droplet down, tailnet
// not joined -- extractField returns its fallback and this returns an empty
// list. news-factory then proceeds on its curated topics exactly as before.
// Discovery is additive; it is never load-bearing.

const { bettingLanguage } = require('./guardrail');
const { articleList, articleCount } = require('./gdelt');
const { pointInTime } = require('./safeguards');
const llm = require('./llm');

// Broad enough to return a mixed front page rather than one beat. These are
// seeds for FINDING subjects, never subjects themselves -- a candidate that
// comes back as one of these is rejected below, because echoing the prompt
// is not a discovery.
const DEFAULT_SEEDS = ['breaking news', 'announced today'];

// Words too common to be evidence that a phrase came from the text.
const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'will', 'has', 'have',
  'after', 'over', 'into', 'about', 'says', 'said', 'new', 'more', 'than',
  'amid', 'ahead', 'their', 'they', 'its', 'his', 'her', 'was', 'were',
  'but', 'not', 'are', 'you', 'all', 'can', 'may', 'his', 'out', 'who',
]);

function significantWords(phrase) {
  return String(phrase || '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 4 && !STOPWORDS.has(w));
}

// Did this phrase come out of that text, or out of the model? Every
// significant word has to appear. Deliberately not a substring match on the
// whole phrase: a real subject is often assembled from words spread across
// a headline ("UN General Assembly" out of "Leaders arrive for the UN
// assembly's general debate"), and demanding an exact run would reject the
// true cases along with the invented ones.
function phraseIsGrounded(phrase, sourceText) {
  const words = significantWords(phrase);
  if (!words.length) return false;
  const haystack = String(sourceText || '').toLowerCase();
  return words.every((w) => haystack.includes(w));
}

// A topic is a GDELT query that also has to read sensibly inside a question,
// and it has to satisfy schema_v75's own constraint -- checked here too so a
// bad candidate costs nothing rather than costing a round trip that raises.
function topicIsWellFormed(phrase, seeds) {
  const t = String(phrase || '').trim();
  if (t.length < 4 || t.length > 80) return false;
  if (/["\n\r]/.test(t)) return false;                      // breaks the query and the question
  if (!/[a-z]/i.test(t)) return false;                      // digits alone are not a subject
  if (significantWords(t).length < 1) return false;
  const lower = t.toLowerCase();
  if (seeds.some((s) => s.toLowerCase() === lower)) return false;   // echoing the prompt
  return true;
}

// Split the headlines so each model call sees different material. One call
// per chunk, one subject per call: extractField returns a single field, and
// asking for a list would mean parsing one and validating each item of it
// against a shape the model chose.
function chunk(items, parts) {
  if (parts <= 1 || items.length <= 1) return [items];
  const size = Math.ceil(items.length / parts);
  const out = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out.slice(0, parts);
}

const MIN_OUTLETS = 2;

// Reads the news, proposes subjects, and returns only the ones a real
// article count stands behind. Records nothing and creates nothing -- the
// caller decides what to do with them, which keeps this testable without a
// database.
async function discoverTopics({ windowHours = 12, seeds = DEFAULT_SEEDS, maxCandidates = 3, knownTopics = [],
  // The caller holds the database; without one every dated story is fresh.
  unused = async (items) => items } = {}) {
  const result = { candidates: [], rejected: [], errors: [] };
  if (!llm.available()) {
    result.rejected.push({ reason: 'no model configured -- discovery is additive, the curated list still runs' });
    return result;
  }

  let articles = [];
  for (const seed of seeds) {
    try {
      const got = await articleList(seed, windowHours, 25);
      articles = articles.concat(pointInTime(got).filter((a) => a.title));
    } catch (e) {
      result.errors.push(`articleList(${seed}): ${e.message}`);
    }
  }
  if (!articles.length) {
    result.rejected.push({ reason: 'no headlines came back to read' });
    return result;
  }
  articles = await unused(articles);
  if (!articles.length) {
    result.rejected.push({ reason: 'every story read has already been used once' });
    return result;
  }

  const known = new Set(knownTopics.map((t) => String(t).toLowerCase()));
  const seen = new Set();

  for (const group of chunk(articles, maxCandidates)) {
    const headlines = group.map((a) => `- ${a.title}`).join('\n');

    const phrase = await llm.extractField({
      prompt: 'These are real news headlines. Name the single specific subject that appears '
        + 'most often across them -- an organisation, event, place or person, as it is written '
        + 'in the headlines. Two to five words. Not a summary, not a sentence.',
      untrusted: { headlines: group.map((a) => a.title) },
      source: headlines,
      field: 'subject',
      // The grounding check runs here, inside the validator, so a phrase the
      // model assembled out of nothing is recorded as a rejected model call
      // in model_calls rather than silently dropped.
      validate: (v) => typeof v === 'string'
        && topicIsWellFormed(v, seeds)
        && !bettingLanguage(v)
        && phraseIsGrounded(v, headlines),
      fallback: null,
      context: { agent_slug: 'news-factory' },
    });

    if (!phrase) { result.rejected.push({ reason: 'the model named nothing the headlines support' }); continue; }

    const topic = phrase.trim();
    const lower = topic.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    if (known.has(lower)) { result.rejected.push({ topic, reason: 'already a topic we ask about' }); continue; }

    // GATE 2: the measurement. Everything above this line is the model's
    // word for it; this is the first thing that is true independently.
    let count = 0;
    let sample = group[0] || null;
    let outlets = null;
    try {
      count = await articleCount(topic, windowHours);
      const own = await articleList(topic, windowHours, 25);
      if (own.length && own[0].title) sample = own[0];
      const domains = own.map((a) => a.domain).filter(Boolean);
      if (domains.length) outlets = new Set(domains.map((d) => d.toLowerCase())).size;
    } catch (e) {
      result.errors.push(`verify "${topic}": ${e.message}`);
      continue;
    }

    // One outlet can publish as many stories as it likes. A subject nobody else
    // is writing about is not yet news, and might have been planted.
    if (outlets !== null && outlets < MIN_OUTLETS) {
      result.rejected.push({ topic, reason: 'only one outlet is writing about it' });
      continue;
    }

    result.candidates.push({
      topic,
      baselineCount: count,
      windowHours,
      sampleHeadline: sample ? sample.title : null,
      sampleUrl: sample ? sample.url : null,
      // The stories that named it, for the caller to claim before acting.
      // Its words may be spread over several headlines, so any that carries one.
      stories: group.filter((a) => significantWords(topic).some((w) => a.title.toLowerCase().includes(w))),
    });
  }

  return result;
}

module.exports = {
  discoverTopics,
  phraseIsGrounded, topicIsWellFormed, significantWords, chunk,
  DEFAULT_SEEDS,
};
