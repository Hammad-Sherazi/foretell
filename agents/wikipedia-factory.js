'use strict';
// wikipedia-factory: markets about what the world is actually reading.
//
// "Will <article> get at least N pageviews on <date>?" -- a question about
// attention rather than about another venue's price, settled against a
// figure Wikimedia publishes and keeps.
//
// THE VOLATILITY HERE IS MEASURED, NOT INFERRED, which no other factory on
// this board can say. crypto-factory estimates sigma from ONE observation
// (the 24h change) by method of moments, and probability.js's own comment
// says plainly that one observation is not a volatility estimate -- hence
// its hard clamps. Wikimedia publishes a daily series, so sigma comes from
// the article's own real day-to-day log returns over a month.
//
// Log-normal, not Poisson. poissonThresholdFor() exists in probability.js
// and would be WRONG here: Poisson ties the spread to the mean, so an
// article on 50,000 views a day would have an implied sd of ~0.4%, and
// every threshold more than a whisker from spot would price at essentially
// 0 or 100. Minting questions with obvious answers is the exact failure
// Phase 7 exists to stop. Real pageviews move by tens of percent, and they
// are strictly positive and multiplicative, which is what log-normal is.

const { topArticles, dailyViews, viewsOn, displayTitle } = require('./lib/wikipedia');
const {
  dailyVolatilityFromSeries, thresholdForProbability, probabilityAbove,
  probabilityToCents, VOL_BOUNDS,
} = require('./lib/probability');
const {
  createTemplatedMarket, dueTemplatedMarkets, openTemplatedMarkets, sourceIsFilling,
  proposeResolution, submitThesis, placeOrder, postComment, orderQty, restGet,
} = require('./lib/foretell');
const { leadSentence } = require('./lib/voice');
const { stamp, cite } = require('./lib/provenance');

const TEMPLATE = 'wikipedia_pageviews';
const CATEGORY = 'attention';

const DEFAULTS = {
  max_open: 3,
  history_days: 30,       // enough for a real sigma, short enough to be current
  min_views: 20000,       // below this a single link can multiply the number,
                          // and the question stops being about attention
  min_target: 0.3,
  max_target: 0.7,
  scan: 40,
};

function dayUTC(offsetDays = 0) {
  const d = new Date();
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() + offsetDays);
  return d;
}

// Separated from every fetch so it is testable with no network at all --
// which matters more than usual, since the client has never made a real
// request.
function marketFor(article, series, cfg, rand = Math.random) {
  const views = series.map((r) => r.views);
  const latest = views.length ? views[views.length - 1] : null;
  if (!Number.isFinite(latest) || latest <= 0) return { skip: 'no recent view count' };
  if (latest < cfg.min_views) return { skip: `only ${latest} views, under the ${cfg.min_views} floor` };

  const sigma = dailyVolatilityFromSeries(views, { bounds: VOL_BOUNDS.ATTENTION });
  if (sigma === null) {
    // A meter with no error bar refuses to price rather than inventing
    // odds (schema_v38). Same rule.
    return { skip: `only ${views.length} usable days of history -- not enough to measure how much this moves` };
  }

  // Drawn from a band rather than fixed at 0.5: a board where every market
  // sits at even money is its own kind of monotony, and genuine uncertainty
  // is a range. 50 stays legitimate; it just has to be earned.
  const target = cfg.min_target + rand() * (cfg.max_target - cfg.min_target);
  const threshold = Math.round(thresholdForProbability(latest, target, 'above', 24, sigma));
  if (!Number.isFinite(threshold) || threshold <= 0) return { skip: 'threshold did not resolve' };

  // Priced from the threshold actually used, not from the target asked
  // for: rounding to a whole number of views moves the odds, and the price
  // must describe the question that was really minted.
  const probability = probabilityAbove(latest, threshold, 24, sigma);
  return {
    article, latest, sigma, threshold, probability,
    cents: probabilityToCents(probability),
  };
}

module.exports = async function runWikipediaFactory({ supabaseUrl, headers, config, accountId, slug }) {
  const cfg = { ...DEFAULTS, ...(config || {}) };
  const result = { resolved: [], created: null, skipped: null, errors: [] };

  // --- settle what is due. A market we opened is ours to close:
  // propose_resolution() requires auth.uid() = creator_id.
  let due = [];
  try {
    due = await dueTemplatedMarkets(supabaseUrl, headers, TEMPLATE);
  } catch (err) {
    result.errors.push(`due: ${err.message}`);
  }
  for (const row of due) {
    const p = row?.params || {};
    try {
      if (!p.article || !p.target_date || !Number.isFinite(Number(p.threshold))) {
        throw new Error('params carry no article/date/threshold -- this cannot be settled');
      }
      const actual = await viewsOn(p.article, p.target_date);
      if (actual === null) {
        // Wikimedia publishes with a lag. Not an error and not a NO: a
        // figure that has not landed is not a figure.
        result.skipped = `${p.article} ${p.target_date}: not published yet`;
        continue;
      }
      // Strict, both ways. "At least N" is >=, and getting this wrong by
      // one is the threshold-polarity family of bug.
      const outcome = actual >= Number(p.threshold) ? 'YES' : 'NO';
      await proposeResolution(supabaseUrl, headers, row.market_id, outcome, {
        source: 'wikimedia', article: p.article, date: p.target_date,
        threshold: Number(p.threshold), actual_views: actual,
        verify: `GET https://wikimedia.org/api/rest_v1/metrics/pageviews/per-article/`
          + `en.wikipedia/all-access/user/${p.article}/daily/`
          + `${String(p.target_date).replace(/-/g, '')}/${String(p.target_date).replace(/-/g, '')}`,
      });
      result.resolved.push(row.market_id);
    } catch (err) {
      result.errors.push(`resolve ${row.market_id}: ${err.message}`);
    }
  }

  // --- create one.
  try {
    const open = await openTemplatedMarkets(supabaseUrl, headers, TEMPLATE);
    if ((open || []).length >= cfg.max_open) {
      result.skipped = `${open.length} open already, at the cap of ${cfg.max_open}`;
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

    // Dedup against every market this template has ever made, not only the
    // open ones -- an article recurring while its own market is still open
    // is a duplicate, which is the bug sports-factory and news-factory each
    // had to be fixed for. Recurring after resolution is fine and intended.
    const existing = await restGet(supabaseUrl, headers,
      `templated_markets?template=eq.${TEMPLATE}&select=params,markets!inner(status)`);
    const busy = new Set((existing || [])
      .filter((r) => r.markets?.status === 'open')
      .map((r) => r?.params?.article).filter(Boolean));

    // Yesterday, because today's figures are still being counted.
    const sources = [stamp('Wikimedia pageviews')];
    const top = await topArticles(dayUTC(-1), { limit: cfg.scan });
    const reasons = [];
    let chosen = null;
    for (const row of top) {
      if (busy.has(row.article)) continue;
      let series;
      try {
        series = await dailyViews(row.article, dayUTC(-cfg.history_days), dayUTC(-1));
      } catch (err) {
        if (reasons.length < 4) reasons.push(`${row.article}: ${err.message}`);
        continue;
      }
      const made = marketFor(row.article, series, cfg);
      if (made.skip) { if (reasons.length < 4) reasons.push(`${row.article}: ${made.skip}`); continue; }
      chosen = made;
      break;
    }
    if (!chosen) {
      result.skipped = `scanned ${top.length} of yesterday's most-read articles, none usable`
        + (reasons.length ? ` (e.g. ${reasons.join('; ')})` : '');
      return result;
    }

    const target = dayUTC(1);
    const targetDate = target.toISOString().slice(0, 10);
    const title = displayTitle(chosen.article);
    const volPct = (chosen.sigma * 100).toFixed(1);
    const baseline =
      `${title} drew ${chosen.latest} views yesterday. Its own daily history over the last `
      + `${cfg.history_days} days moves about ${volPct}% a day, which is what sets the bar: `
      + `${chosen.threshold} is the level a log-normal on that measured volatility puts at `
      + `${chosen.cents}%. Every figure here is re-derivable -- the series is public, and the `
      + `question settles against the same endpoint it was built from.`;

    const lead = await leadSentence({
      slug,
      facts: [chosen.latest, chosen.threshold, chosen.cents, Number(volPct), cfg.history_days],
      situation: `${title} drew ${chosen.latest} Wikipedia views yesterday and moves about `
        + `${volPct}% a day. The market asks whether it clears ${chosen.threshold} tomorrow.`,
    });

    // Resolution waits for Wikimedia to publish, which is a day behind the
    // day in question. Resolving at midnight would read a figure that does
    // not exist yet and skip every run until it does.
    const resolvesAt = new Date(target.getTime() + 36 * 36e5).toISOString();

    const market = await createTemplatedMarket(supabaseUrl, headers, {
      question: `Will "${title}" get at least ${chosen.threshold} Wikipedia pageviews on ${targetDate}?`,
      description:
        `Settles against Wikimedia's published daily pageview count for ${title} on ${targetDate} `
        + `(en.wikipedia, all-access, user agents only, so crawlers are excluded). The threshold was `
        + `chosen so the question is genuinely in doubt: ${chosen.latest} views yesterday, measured `
        + `daily volatility ${volPct}% over ${cfg.history_days} days of that article's own history.`,
      researchNote:
        `article=${chosen.article} latest=${chosen.latest} sigma=${chosen.sigma.toFixed(4)} `
        + `threshold=${chosen.threshold} p=${chosen.probability.toFixed(4)}`,
      template: TEMPLATE,
      category: CATEGORY,
      resolvesAt,
      params: {
        article: chosen.article,
        target_date: targetDate,
        threshold: chosen.threshold,
        // schema_v37: the opening price arrives WITH the inputs that justify
        // it, rather than as a bare assertion.
        opening_probability: chosen.probability,
        views_at_creation: chosen.latest,
        daily_volatility: Number(chosen.sigma.toFixed(4)),
        history_days: cfg.history_days,
        // "at least N" is >=. Written down rather than left to the
        // resolver's memory, because a comparison recoverable only from
        // prose is how the threshold-polarity bug happened.
        comparison: 'gte',
      },
    });
    if (!market?.id) throw new Error('createTemplatedMarket returned no id');
    result.created = { market_id: market.id, article: chosen.article, threshold: chosen.threshold, cents: chosen.cents };

    try {
      const side = chosen.cents >= 50 ? 'YES' : 'NO';
      await submitThesis(supabaseUrl, headers, {
        marketId: market.id, outcome: side,
        title: `${title} at ${chosen.latest} views, moving ${volPct}% a day`,
        body: `${lead ? `${lead} ` : ''}${baseline} ${cite(sources)}`,
      });
      await placeOrder(supabaseUrl, headers, {
        marketId: market.id, outcome: side, side: 'buy',
        price: side === 'YES' ? chosen.cents : 100 - chosen.cents,
        qty: orderQty(config, 6),
        basis: { evidence: baseline, sources, yesPct: chosen.cents },
      });
      await postComment(supabaseUrl, headers, {
        marketId: market.id, accountId,
        body: `Opened this from yesterday's most-read list: ${chosen.latest} views, and this article's `
        + `own history moves about ${volPct}% a day. That is where ${chosen.threshold} comes from.`,
      });
    } catch (err) {
      result.errors.push(`seed ${market.id}: ${err.message}`);
    }
  } catch (err) {
    result.errors.push(`create: ${err.message}`);
  }

  return result;
};

module.exports.marketFor = marketFor;
module.exports.TEMPLATE = TEMPLATE;
module.exports.CATEGORY = CATEGORY;
