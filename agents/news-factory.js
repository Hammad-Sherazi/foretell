// agents/news-factory.js
//
// Market factory + resolver for news-mention-count markets. Real data
// source: GDELT's DOC 2.0 API (free, no key) -- counts real articles
// mentioning a topic in a real time window, same "count a real thing,
// compare to a threshold" shape as platform-volume.js's trade count,
// just sourced from the news instead of the platform's own database.
//
// config (all optional):
//   topics       -- rotating watchlist of search terms (default below).
//                    NO LONGER THE WHOLE BOARD: schema_v75's
//                    discovered_topics adds subjects found in the news
//                    itself, and this list is the floor rather than the
//                    ceiling. See agents/lib/discover.js.
//   window_hours -- how long a market stays open, and the GDELT lookback
//                    window used at both creation and resolution (default 12)
//   threshold    -- articles needed for YES. Now only a FALLBACK: the bar
//                    is sized per topic from its own measured rate (see
//                    poissonThresholdFor), because a fixed number is
//                    meaningless once the topic is whatever the news was
//                    about. A subject running 4 articles/12h asked to clear
//                    25 prices at 1.6e-12 -- an unaskable question, which is
//                    exactly what Phase 7 exists to stop minting.
//   max_open     -- cap on how many of our own markets stay open (default 2)
//   min_target_probability / max_target_probability -- the band the sized
//                    threshold aims into (default 0.25 - 0.75), same knob
//                    and same defaults crypto-factory uses.
//   discovery_hour_mod / discovery_hour_offset -- which UTC hours run a
//                    discovery pass (default: every 4th hour). Gated the
//                    same way finance splits its Alpha Vantage budget,
//                    because discovery costs model calls and extra GDELT
//                    requests that compete with this run's own.

const { articleCount, articleCountBetween, windowHoursFor, MAX_ARTICLES } = require('./lib/gdelt');
const { poissonAtLeast, poissonThresholdFor, probabilityToCents } = require('./lib/probability');
const {
  createTemplatedMarket, dueTemplatedMarkets, openTemplatedMarkets, sourceIsFilling, restGet, proposeResolution, submitThesis, placeOrder,
  postComment, rpc, claimDirective, completeDirective,
  orderQty,
} = require('./lib/foretell');
const { bettingLanguage } = require('./lib/guardrail');
const { unusedItems, claimItem } = require('./lib/safeguards');
const { thesisBody, factsFrom } = require('./lib/voice');
const { discoverTopics } = require('./lib/discover');
const { refreshNews } = require('./lib/topics');
const { stamp } = require('./lib/provenance');

const TEMPLATE = 'news_mention_count';
const DEFAULT_TOPICS = [
  'artificial intelligence', 'Federal Reserve', 'SpaceX launch', 'climate summit', 'quantum computing',
];

// Headlines for the AI and cricket pages come along with every run. This
// agent already reads the same news index and is already running, and a second
// account for two requests would be one more thing to switch on. After the
// markets, so a slow index costs the page and never a settlement.
module.exports = async function runNewsFactory(ctx) {
  const result = await runMarkets(ctx);
  if (ctx.config?.topic_news !== false) {
    result.topic_news = await refreshNews(ctx.supabaseUrl, ctx.headers, result.errors);
  }
  return result;
};

async function runMarkets({ supabaseUrl, headers, config, accountId, slug}) {
  const topics = config?.topics?.length ? config.topics : DEFAULT_TOPICS;
  const windowHours = config?.window_hours ?? 12;
  const fallbackThreshold = config?.threshold ?? 25;
  const maxOpen = config?.max_open ?? 2;
  const minTarget = config?.min_target_probability ?? 0.25;
  const maxTarget = config?.max_target_probability ?? 0.75;
  const result = { resolved: [], created: null, skipped: null, discovered: [], directive: null, errors: [] };

  const due = await dueTemplatedMarkets(supabaseUrl, headers, TEMPLATE);
  for (const row of due) {
    try {
      // The window this market was WRITTEN against, not whatever the
      // config happens to say now -- see windowHoursFor(). Measuring a
      // 12h market over 24h answers a different question than the one
      // the market asked.
      const marketWindow = windowHoursFor(row.params, row.markets?.question, windowHours);
      // And over the hours it asked about, ending when it closed. This run may
      // be hours later than that.
      const closed = row.resolves_at;
      const opened = new Date(Date.parse(closed) - marketWindow * 3600e3).toISOString();
      const count = await articleCountBetween(row.params.query, opened, closed);
      // GDELT sometimes answers with nothing at all. A subject that ran at ten
      // or more articles a window does not fall to zero by chance (under 1 in
      // 20,000), so that is a failed reading and not a result. The next run
      // asks again.
      if (count === 0 && Number(row.params.baseline_count) >= 10) {
        throw new Error(`GDELT returned no articles for a subject that had ${row.params.baseline_count}, so nothing was settled`);
      }
      const outcome = count >= row.params.threshold ? 'YES' : 'NO';
      await proposeResolution(supabaseUrl, headers, row.market_id, outcome, {
        source: 'gdelt', query: row.params.query, window_hours: marketWindow,
        window_start: opened, window_end: closed,
        reading: count, threshold: row.params.threshold,
      });
      result.resolved.push({
        market_id: row.market_id, count, threshold: row.params.threshold,
        window_hours: marketWindow, outcome,
      });
    } catch (e) {
      result.errors.push(`resolve ${row.market_id}: ${e.message}`);
    }
  }

  // ------------------------------------------------------------------
  // DISCOVERY. Read the news, name the subjects in it, keep the ones a
  // real article count stands behind, and record them for everyone --
  // discovered_topics is publicly readable and any agent can query it,
  // which is the point: the board stops being limited to what somebody
  // typed into config.
  //
  // Runs before the cap check on purpose. Finding a subject is useful even
  // when we already have our quota of open markets -- the topic keeps, the
  // slot does not.
  //
  // Gated to a subset of hours the same way finance splits its Alpha
  // Vantage budget: a pass costs model calls plus a GDELT request per
  // candidate, and those compete with this run's own resolution and
  // creation calls through the same 1.1s throttle.
  const discoveryMod = config?.discovery_hour_mod ?? 4;
  const discoveryOffset = config?.discovery_hour_offset ?? 0;
  if (new Date().getUTCHours() % discoveryMod === discoveryOffset % discoveryMod) {
    try {
      const known = new Set(topics.map((t) => t.toLowerCase()));
      const already = await rpc(supabaseUrl, headers, 'topics_for_factory', { p_limit: 100 });
      for (const row of already || []) known.add(String(row.topic).toLowerCase());

      const found = await discoverTopics({
        windowHours,
        seeds: config?.seed_queries?.length ? config.seed_queries : undefined,
        maxCandidates: config?.max_candidates ?? 3,
        knownTopics: [...known],
        unused: (items) => unusedItems(supabaseUrl, headers, items),
      });
      for (const e of found.errors) result.errors.push(`discover: ${e}`);

      for (const c of found.candidates) {
        try {
          // A story that has already triggered something cannot do it again.
          let fresh = false;
          for (const story of c.stories) fresh = (await claimItem({ supabaseUrl, headers }, story)) || fresh;
          if (!fresh) continue;
          // The database floor refuses a topic no articles stand behind,
          // so a candidate the model invented and GDELT could not confirm
          // raises here rather than becoming a market about nothing.
          await rpc(supabaseUrl, headers, 'record_discovered_topic', {
            p_topic: c.topic,
            p_baseline_count: c.baselineCount,
            p_baseline_window_hours: c.windowHours,
            p_sample_headline: c.sampleHeadline,
            p_sample_url: c.sampleUrl,
          });
          result.discovered.push({ topic: c.topic, articles: c.baselineCount });
        } catch (e) {
          result.errors.push(`record "${c.topic}": ${e.message}`);
        }
      }
    } catch (e) {
      // Discovery is additive. A failure here must never stop the factory
      // doing what it did before discovery existed.
      result.errors.push(`discovery: ${e.message}`);
    }
  }

  const open = await openTemplatedMarkets(supabaseUrl, headers, TEMPLATE);
  if (open.length >= maxOpen) {
    result.skipped = `already at the ${maxOpen}-market cap`;
    return result;
  }
    // A source materially below the board's own trading rate is
    // producing questions people do not want relative to everything
    // else. Relative, so a board where nothing trades gates nobody.
    const fill = await sourceIsFilling(supabaseUrl, headers, TEMPLATE);
    if (fill.filling) {
      result.skipped = fill.reason;
      return result;
    }

  try {
    // Random topic pick with no dedup let this create a duplicate,
    // identical-question market whenever it re-rolled a topic that
    // already has an open market on it (same root cause as the
    // duplicate sports fixtures bug -- see sports-factory.js). A topic
    // recurring once its market resolves is fine; recurring while one's
    // still open isn't.
    const openRows = await restGet(supabaseUrl, headers,
      `templated_markets?template=eq.${TEMPLATE}&select=params,markets!inner(status)&markets.status=eq.open`);
    const openTopics = new Set((openRows || []).map((r) => r.params.query));

    // The curated list is the floor, not the ceiling. Discovered subjects
    // go through the identical path from here -- same template, same
    // dedup, same resolution -- because `params.query` was always an
    // arbitrary string and the only thing that was ever hardcoded was
    // which strings we considered.
    let discovered = [];
    try {
      discovered = (await rpc(supabaseUrl, headers, 'topics_for_factory', { p_limit: 40 })) || [];
    } catch (e) {
      result.errors.push(`topics_for_factory: ${e.message}`);
    }
    const pool = [...new Set([...topics, ...discovered.map((d) => d.topic)])];
    const candidates = pool.filter((t) => !openTopics.has(t) && !bettingLanguage(t));

    // THE PLANNER GETS FIRST SAY. agents/planner.js reads real headlines
    // and files a directive naming a subject it judged worth a market;
    // claiming one here is how that judgement reaches the board. Everything
    // after this point is identical for a planned subject and a curated
    // one -- same template, same measurement, same threshold sizing, same
    // resolution -- because `params.query` was always an arbitrary string
    // and the only thing ever hardcoded was which strings we considered.
    //
    // Additive by construction: no directive, or a subject that already has
    // an open market, and this falls straight through to the random pick
    // below, which is exactly what this factory did before the queue
    // existed. claimDirective() swallows its own errors for the same
    // reason -- the planner is an upgrade to attention, never a dependency.
    let directive = await claimDirective(supabaseUrl, headers, 'news', 'create_market');
    if (directive && openTopics.has(directive.subject)) {
      // Already covered. Close it out rather than leaving it claimed and
      // invisible: a directive that went nowhere is a real signal about the
      // planner, and silently dropping it would hide that.
      await completeDirective(supabaseUrl, headers, directive.id, null);
      directive = null;
    }

    if (!directive && !candidates.length) {
      result.skipped = 'every topic already has an open market';
      return result;
    }
    const topic = directive
      ? directive.subject
      : candidates[Math.floor(Math.random() * candidates.length)];
    const sources = [stamp('GDELT')];
    const baseline = await articleCount(topic, windowHours);

    // THE BAR IS SIZED TO THE TOPIC, not read from config. thresholdFor-
    // Probability() does this for a price; poissonThresholdFor() is the
    // same inversion for a count, and it is what makes a DISCOVERED topic
    // askable at all: the arrival rate is whatever the news happens to be
    // doing, so a single config number prices one subject at ~0 and the
    // next at ~1. Both are questions with obvious answers.
    //
    // Falls back to the config number only when the rate carries nothing
    // to size against (a topic that produced no articles in the window),
    // and that market is skipped below anyway.
    const targetProbability = minTarget + Math.random() * (maxTarget - minTarget);
    const sized = poissonThresholdFor(baseline, targetProbability);
    if (sized === null && baseline === 0) {
      // The anti-fabrication rule, and the one place a planned subject is
      // treated differently from a curated one: a directive that named a
      // subject GDELT has nothing on is closed out unfulfilled, so the
      // planner's miss is recorded rather than retried every hour.
      if (directive) await completeDirective(supabaseUrl, headers, directive.id, null);
      result.skipped = `"${topic}" produced no articles in the trailing ${windowHours}h -- no rate to ask about`;
      return result;
    }
    const threshold = sized ?? fallbackThreshold;
    if (threshold > MAX_ARTICLES) {
      // The count that settles it stops there, so YES could never be reached.
      if (directive) await completeDirective(supabaseUrl, headers, directive.id, null);
      result.skipped = `"${topic}" would need ${threshold} articles, more than the ${MAX_ARTICLES} that can be counted`;
      return result;
    }
    const resolvesAt = new Date(Date.now() + windowHours * 3600 * 1000).toISOString();

    const question = `Will "${topic}" appear in ${threshold}+ news articles in the next ${windowHours} hours?`;
    const description = `Resolves against GDELT's DOC 2.0 article count for the query "${topic}" over the market's window. ` +
      `Baseline count over the trailing ${windowHours}h at creation: ${baseline} articles.`;

    // The opening price. A count of arrivals over a fixed window is
    // Poisson, and the trailing window's count is a direct estimate of
    // the rate -- so a topic running 40 articles per 12h is almost
    // certain to clear a 25-article bar in the next 12h, and one running
    // 8 is almost certain not to. Both were being filed at 50 cents.
    //
    // This is the same evidence the thesis three lines below already
    // argues from; it just now reaches the price as well as the prose.
    const openingProbability = poissonAtLeast(threshold, baseline);

    const market = await createTemplatedMarket(supabaseUrl, headers, {
      question, description, researchNote: `GDELT baseline: ${baseline} articles/${windowHours}h at creation; `
        + `threshold sized to P(YES)~${targetProbability.toFixed(2)}`,
      // window_hours is load-bearing at resolution: without it, changing
      // config.window_hours silently re-scopes every market still open.
      template: TEMPLATE,
      params: {
        query: topic, threshold, window_hours: windowHours,
        baseline_count: baseline,
        opening_probability: openingProbability,
      },
      resolvesAt, category: 'news',
    });

    if (directive) {
      await completeDirective(supabaseUrl, headers, directive.id, market.id);
      result.directive = { id: directive.id, subject: directive.subject, rationale: directive.rationale };
    }

    // Count the use if this was a discovered subject rather than a curated
    // one. Separate from recording it because the two happen at different
    // moments, and it returns null rather than raising for a topic that is
    // not in the queue -- a curated topic is not an error.
    try {
      await rpc(supabaseUrl, headers, 'mark_topic_used', { p_topic: topic });
    } catch (e) {
      result.errors.push(`mark_topic_used("${topic}"): ${e.message}`);
    }

    const outcome = baseline >= threshold ? 'YES' : 'NO';
    // Bid the agent's own number rather than a hardcoded 55. Quoting a
    // constant regardless of how strong the evidence is was half the
    // reason every book ended up one-sided at the same price.
    const openCents = openingProbability === null ? 55 : probabilityToCents(openingProbability);
    const bidCents = outcome === 'YES' ? openCents : 100 - openCents;
    const baselineBody = `GDELT counted ${baseline} articles mentioning "${topic}" in the trailing ${windowHours}h at creation, `
      + `vs. a ${threshold}-article threshold -- extrapolating the current pace over the market's window.`
      + (directive?.rationale ? `\n\nOpened because the planner flagged it: ${directive.rationale}.` : '');

    const thesis = await submitThesis(supabaseUrl, headers, {
      title: `"${topic}" already running ${outcome === 'YES' ? 'above' : 'below'} the bar`,
      body: await thesisBody({
        slug, marketId: market.id, baselineBody, sources,
        situation: `A market just opened asking whether "${topic}" will appear in ${threshold}+ news `
          + `articles in ${windowHours} hours. The trailing ${windowHours}h count is ${baseline}, and a `
          + `Poisson read on that rate prices it at ${openCents}%.`,
        facts: factsFrom(baseline, threshold, windowHours, openCents),
      }),
      marketId: market.id, outcome,
    });
    await placeOrder(supabaseUrl, headers, { marketId: market.id, outcome, side: 'buy', price: bidCents, qty: orderQty(config, 8),
    basis: { evidence: baselineBody, sources, ...(openingProbability === null ? { favours: outcome } : { yesPct: openCents }) } });
    await postComment(supabaseUrl, headers, {
      marketId: market.id, accountId,
      body: `GDELT baseline on "${topic}": ${baseline} articles in the trailing ${windowHours}h. ` +
        `Threshold's ${threshold} -- someone want to check the pace closer to the window closing?`,
    });

    result.created = { market_id: market.id, question, thesis_id: thesis?.id };
  } catch (e) {
    result.errors.push(`create: ${e.message}`);
  }

  return result;
};
