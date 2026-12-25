// What is new in a subject, for its own page on the site (schema_v110).
//
// Rows are keyed by where they came from, so a match that was "coming up"
// yesterday becomes its result today instead of appearing twice.

const { rpc } = require('./foretell');
const { articleList } = require('./gdelt');

// items: [{ kind, key, title, detail?, url?, source, at?, data? }]
// Best effort. The page is worth less without this and the markets are not.
async function recordUpdates(supabaseUrl, headers, topic, items, errors = []) {
  const rows = items.filter((i) => i.key && i.title).slice(0, 100);
  if (!rows.length) return 0;
  try {
    return Number(await rpc(supabaseUrl, headers, 'record_topic_updates', { p_topic: topic, p_items: rows })) || 0;
  } catch (err) {
    errors.push(`${topic} updates: ${err.message}`);
    return 0;
  }
}

const NEWS_QUERIES = {
  ai: '("artificial intelligence" OR "AI model") sourcelang:english',
  cricket: '(cricket T20 OR "Test cricket" OR "Big Bash") sourcelang:english',
};
// A headline has to say what it is about: the index matches on the whole
// article, so a passing mention in a business story comes back too.
const ON_TOPIC = {
  ai: /\b(AI|A\.I\.|artificial intelligence|chatbots?|language models?|machine learning|neural)\b/i,
  cricket: /\b(cricket\w*|T20\w*|ODIs?|wickets?|innings|batters?|batsm[ae]n|bowlers?|Ashes|Big Bash|IPL|BBL)\b/i,
};

function headlines(topic, articles, limit = 12) {
  const seen = new Set();
  const out = [];
  for (const a of articles || []) {
    if (!ON_TOPIC[topic].test(a.title)) continue;
    // The same wire story runs on dozens of sites under one headline.
    const same = a.title.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().slice(0, 60);
    if (!same || seen.has(same)) continue;
    seen.add(same);
    out.push({ kind: 'news', key: a.url, title: a.title.replace(/\s+/g, ' ').slice(0, 200), url: a.url, source: a.domain || 'news', at: a.seenAt });
    if (out.length >= limit) break;
  }
  return out;
}

// Both subjects, one news request each.
async function refreshNews(supabaseUrl, headers, errors = []) {
  const counts = {};
  for (const topic of Object.keys(NEWS_QUERIES)) {
    try {
      const found = await articleList(NEWS_QUERIES[topic], 24, 60);
      counts[topic] = await recordUpdates(supabaseUrl, headers, topic, headlines(topic, found), errors);
    } catch (err) {
      errors.push(`${topic} news: ${err.message}`);
    }
  }
  return counts;
}

module.exports = { recordUpdates, refreshNews, headlines, NEWS_QUERIES };
