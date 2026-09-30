// agents/lib/ecosystem.js
//
// Turning a list of headlines into observations worth keeping.
//
// A count is not an insight. "Nine articles mentioned Kalshi this week"
// tells you nothing you can act on; "Kalshi raised a Series D" does. But
// the step from headline to insight is where a capture agent can quietly
// start editorialising, so everything here is deliberately mechanical and
// says so:
//
//   - the summary is the PUBLISHER'S headline, not our paraphrase of it.
//     If it is wrong, it is wrong in someone else's words, next to a link
//     that proves what they said.
//   - the kind is a keyword match, not a judgment. It is a filing label
//     to make the feed filterable, and it is allowed to be wrong in the
//     boring direction: anything unrecognised becomes 'other' rather than
//     a confident guess.
//
// Phase B is where opinions are formed, behind a separate capability and
// a human review step. Nothing in this file forms one.

// Ordered: the first pattern that matches wins, so the more specific
// categories are listed before the vaguer ones. "raises $20M to build
// integrations" is a funding story that happens to mention integrations.
const KIND_PATTERNS = [
  ['funding', /\b(raise[sd]?|raising|funding round|seed round|series\s+[a-f]\b|valuation|valued at|investment|investors|led by|backed by|acquire[sd]?|acquisition|merger|ipo)\b/i],
  ['partnership', /\b(partner(s|ship|ed|ing)?|collaborat(e|es|ed|ion)|teams? up|joint venture|alliance|signs? (a )?deal)\b/i],
  ['integration', /\b(integrat(e|es|ed|ion|ions)|support(s|ed)? for|now works with|connector|plugin|sdk|api support|interoperab)/i],
  ['feature', /\b(launch(es|ed|ing)?|releas(e|es|ed|ing)|introduc(e|es|ed|ing)|unveil(s|ed)?|announc(e|es|ed)|rolls? out|ships?|new (feature|product|version|model)|beta|general availability|\bGA\b)/i],
];

const VALID_KINDS = new Set(['funding', 'integration', 'feature', 'partnership', 'other']);

// Which of the brief's five buckets this headline belongs in.
function classifyObservation(title) {
  if (typeof title !== 'string' || !title.trim()) return 'other';
  for (const [kind, pattern] of KIND_PATTERNS) {
    if (pattern.test(title)) return kind;
  }
  return 'other';
}

// What to ask GDELT for.
//
// The stored query wins when present, because disambiguation belongs next
// to the entity it disambiguates and the operator can tune it without a
// deploy. Falling back to a QUOTED name rather than a bare one: an
// unquoted two-word name is an OR across both words in most news indexes,
// which is how a watchlist entry for "Parallel Web Systems" ends up
// collecting every article containing the word "web".
function queryFor(entity) {
  const stored = typeof entity?.search_query === 'string' ? entity.search_query.trim() : '';
  if (stored) return stored;
  const name = typeof entity?.name === 'string' ? entity.name.trim() : '';
  if (!name) return '';
  return name.includes(' ') ? `"${name}"` : name;
}

// A last line of defence against a query that is broader than it looks.
//
// GDELT matches on full article text, so a story can match on a passing
// mention in a sidebar. Requiring the entity to appear in the HEADLINE is
// a crude proxy for "this article is about them" -- crude, but it is the
// difference between a feed someone reads and a feed someone mutes.
//
// Skipped when the operator has written a custom query with boolean
// syntax, because at that point they have expressed the relevance rule
// themselves and second-guessing it here would silently discard what
// they asked for.
function isPlausiblyRelevant(entity, article) {
  const title = typeof article?.title === 'string' ? article.title : '';
  if (!title) return false;

  const stored = typeof entity?.search_query === 'string' ? entity.search_query : '';
  if (/\b(OR|AND)\b/.test(stored)) return true;

  const needle = (stored.replace(/"/g, '').trim() || entity?.name || '').trim();
  if (!needle) return false;
  return title.toLowerCase().includes(needle.toLowerCase());
}

// The summary stored on the observation.
//
// The headline, trimmed to the column's limit on a word boundary. Not a
// rewrite: a paraphrase generated here would be commentary presented as
// source material, and every later synthesis would treat it as fact.
function summariseArticle(article, maxLength = 500) {
  const title = typeof article?.title === 'string' ? article.title.trim() : '';
  if (!title) return '';
  const clean = title.replace(/\s+/g, ' ');
  if (clean.length <= maxLength) return clean;
  const cut = clean.slice(0, maxLength);
  const lastSpace = cut.lastIndexOf(' ');
  return (lastSpace > maxLength * 0.6 ? cut.slice(0, lastSpace) : cut).trimEnd() + '…';
}

// Is this the run that should do the weekly work?
//
// There is no `schedule` column on agent_registry: the orchestrator runs
// every enabled agent hourly and each agent decides for itself whether
// this is its hour. finance-factory already does exactly this with a UTC
// modulo. Weekly needs a day as well, so it is expressed as a day and an
// hour in the agent's own config.
//
// Deliberately not "have 168 hours passed since last_run_at": that drifts
// forward every week by however long the run took, and a fixed weekday
// slot is easier to reason about when something looks stale.
function weeklyDue(config, now = new Date()) {
  const day = Number.isInteger(config?.day_of_week) ? config.day_of_week : 1;   // Monday
  const hour = Number.isInteger(config?.hour) ? config.hour : 9;                // 09:00 UTC
  return now.getUTCDay() === day && now.getUTCHours() === hour;
}

module.exports = {
  classifyObservation, queryFor, isPlausiblyRelevant, summariseArticle, weeklyDue,
  KIND_PATTERNS, VALID_KINDS,
};
