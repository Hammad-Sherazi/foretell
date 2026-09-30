// agents/ecosystem-scout.js
//
// Watches the outside world -- funding rounds, standard adoption,
// competitor product moves -- and records what it finds as factual
// observations. It does not synthesise, recommend, or decide anything;
// that is Phase B, behind a separate capability and a human review step.
//
// This is the GDELT half of a deliberate pair. A second scout reads
// Parallel Web Systems' API and writes to the same table with
// source='parallel'. Same watchlist, same week, same schema, different
// source -- so the two can be compared on our own data rather than on
// anyone's claims about their own product. That is the same reasoning
// schema_v34 applies to external signal sources, which are scored on the
// same axis as our own agents rather than trusted.
//
// GDELT is the "most basic and functional" half on purpose: free, no
// API key, no new secret to manage, and already integrated here for news
// markets. If Parallel's structured excerpts do not beat a keyless news
// index on this job, that is worth finding out, and this is the only
// setup that can tell us.
//
// config (from agent_registry.config, all optional):
//   day_of_week      0=Sunday .. 6 (default 1, Monday)
//   hour             UTC hour to run (default 9)
//   window_hours     how far back to look (default 168, one week)
//   max_per_entity   articles considered per entity (default 25)
//   max_entities     entities per run, so one run cannot take forever (default 20)
//   force            ignore the weekly gate -- for a manual first run

const { articleList } = require('./lib/gdelt');
const {
  queryFor, classifyObservation, isPlausiblyRelevant, summariseArticle, weeklyDue,
} = require('./lib/ecosystem');
const { restGet, rpc } = require('./lib/foretell');

const SOURCE = 'gdelt';

module.exports = async function runEcosystemScout({ supabaseUrl, headers, config }) {
  const result = { checked: 0, recorded: 0, skipped: null, entities: [], errors: [] };

  const windowHours = config?.window_hours ?? 168;
  const maxPerEntity = config?.max_per_entity ?? 25;
  const maxEntities = config?.max_entities ?? 20;

  // The orchestrator runs every enabled agent hourly; weekly is this
  // agent's own business. Running more often would not find more news --
  // it would find the same news again and burn GDELT's rate limit doing
  // it.
  if (!config?.force && !weeklyDue(config)) {
    result.skipped = 'off-cycle run -- the ecosystem scout is weekly';
    return result;
  }

  let entities;
  try {
    entities = await restGet(supabaseUrl, headers,
      'watchlist_entities?enabled=eq.true&select=id,name,kind,search_query&order=name.asc');
  } catch (e) {
    result.errors.push(`load watchlist: ${e.message}`);
    return result;
  }

  for (const entity of (entities || []).slice(0, maxEntities)) {
    const query = queryFor(entity);
    if (!query) { result.errors.push(`${entity.name}: no usable search query`); continue; }

    let articles;
    try {
      // gdelt.js paces itself module-wide to GDELT's one-request-per-5s
      // limit and retries a 429 once, so this loop does not need to.
      articles = await articleList(query, windowHours, maxPerEntity);
    } catch (e) {
      result.errors.push(`${entity.name}: ${e.message}`);
      continue;
    }
    result.checked++;

    const relevant = articles.filter((a) => isPlausiblyRelevant(entity, a));
    let recorded = 0;

    for (const article of relevant) {
      const summary = summariseArticle(article);
      if (!summary) continue;
      try {
        // record_entity_observation is idempotent on
        // (entity, url, source): re-finding last week's article is the
        // normal case for a weekly agent, not an error.
        await rpc(supabaseUrl, headers, 'record_entity_observation', {
          p_entity_id: entity.id,
          p_source: SOURCE,
          p_source_url: article.url,
          p_kind: classifyObservation(article.title),
          p_summary: summary,
          p_observed_at: article.seenAt || new Date().toISOString(),
        });
        recorded++;
      } catch (e) {
        result.errors.push(`${entity.name} <${article.url}>: ${e.message}`);
      }
    }

    result.recorded += recorded;
    result.entities.push({
      entity: entity.name,
      query,
      returned: articles.length,
      // returned-minus-relevant is the honest measure of how noisy an
      // entity's query is. An entity that returns 25 and keeps 1 needs a
      // better search_query, and this is what makes that visible without
      // anyone reading the table.
      relevant: relevant.length,
      recorded,
    });
  }

  return result;
};
