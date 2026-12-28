'use strict';
// huggingface-factory: "will at least N models tagged <task> be published
// on Hugging Face in the next <W> hours?"
//
// The second AI source, and the same test every category here has to pass:
// docs/scope-ai-coverage.md's rule is that a market may only exist if it
// can be settled from a published fact rather than a judgement. "Is this
// model any good" cannot. "How many models with this tag appeared in this
// window" can, by re-asking the identical query -- which is what
// meters.market_cadence_hours encodes.
//
// WHAT IT MEASURES, stated plainly rather than implied: how much is being
// RELEASED in a corner of the field. Not quality, not capability, not
// progress. A week where three hundred fine-tunes of one base model land
// counts three hundred, and the description says so -- a count that is
// allowed to imply progress is a count being used dishonestly.
//
// POISSON, and this is the fourth time this codebase has decided it. The
// rule is the regime, not the units: variance tied to the mean is right
// for near-independent arrivals in small counts and catastrophic for
// 50,000 pageviews, where it implies an sd of ~0.4% and every threshold
// prices at a rail. Model publications are arrivals in small counts.
//
// THE LIMITATION, named rather than papered over: publications are NOT
// independent. One lab releasing a family drops a dozen at once, and a
// base model going viral spawns a wave of fine-tunes for days. That
// clusters exactly the way aftershocks do for quake-factory, and the
// same honest answer applies -- the lookback averages over several such
// waves, a window landing on one runs hot, and a longer lookback would
// smooth it further at the cost of being less current.

const { modelsCreatedSince } = require('./lib/huggingface');
const { poissonThresholdFor, poissonAtLeast, probabilityToCents } = require('./lib/probability');
const {
  createTemplatedMarket, dueTemplatedMarkets, openTemplatedMarkets, sourceIsFilling,
  proposeResolution, submitThesis, placeOrder, postComment, orderQty,
} = require('./lib/foretell');
const { leadSentence } = require('./lib/voice');
const { stamp, cite } = require('./lib/provenance');

const TEMPLATE = 'huggingface_model_releases';
const CATEGORY = 'ai';
const HOUR_MS = 3600e3;

// Tags rather than free text: a tag is a controlled vocabulary Hugging
// Face itself maintains, so the question means the same thing at creation
// and at resolution. A free-text search would not, which is the
// windowHoursFor family of bug -- a load-bearing fact that drifts.
const TAGS = {
  'text-generation': 'text-generation models',
  'text-to-image': 'text-to-image models',
  'automatic-speech-recognition': 'speech-recognition models',
  'image-text-to-text': 'vision-language models',
  'reinforcement-learning': 'reinforcement-learning models',
};

const DEFAULTS = {
  max_open: 3,
  lookback_hours: 336,      // two weeks, to average over release waves
  min_target: 0.3,
  max_target: 0.7,
  min_lambda: 5,            // below this an integer bar is too coarse to
                            // give a question that is genuinely in doubt
  page_limit: 1000,         // the most one request returns
  windows: [72, 24, 6],     // hours. Longest first; a busy tag gets a shorter
                            // one, or its count could not be read back whole
  max_lambda: 300,
};

// Separated from every fetch so it is testable with no network, which
// matters here because the client has never made a real request.
function marketFor(rate, cfg, rand = Math.random) {
  if (!rate || !Number.isFinite(rate.lambda) || rate.lambda <= 0) {
    return { skip: 'no releases on record for this tag' };
  }
  // A count that may be short cannot set a threshold any more than it can
  // settle a market. modelsCreatedSince() reports `complete` precisely so
  // a caller cannot use a floor as if it were an answer.
  if (rate.complete === false) {
    return { skip: 'the lookback page filled without reaching back far enough -- the rate would be a floor, not a rate' };
  }
  if (rate.lambda < cfg.min_lambda) {
    return { skip: `averages ${rate.lambda.toFixed(1)} releases a window -- the integer bar is too coarse for a question in doubt` };
  }
  const target = cfg.min_target + rand() * (cfg.max_target - cfg.min_target);
  const threshold = poissonThresholdFor(rate.lambda, target);
  if (threshold === null || threshold < 1) {
    return { skip: `no whole-number threshold gives a ${Math.round(target * 100)}% question at this rate` };
  }
  // Priced from the threshold actually used. A count bar is an integer, so
  // rounding moves the odds by a real amount and the published price has
  // to describe the question that was really minted.
  const probability = poissonAtLeast(threshold, rate.lambda);
  if (probability === null) return { skip: 'probability did not resolve' };
  return { lambda: rate.lambda, threshold, probability, cents: probabilityToCents(probability), rate };
}

// Releases per window, measured from a real lookback rather than assumed.
//
// A popular tag fills a whole page in days, so "did the page reach back two
// weeks" was never true for it and the factory never asked about it. The rate
// is measured over the span the page does cover, which is just as real.
async function rateFor(tag, cfg) {
  const now = Date.now();
  const sinceMs = now - cfg.lookback_hours * HOUR_MS;
  const seen = await modelsCreatedSince({ tag, sinceMs, limit: cfg.page_limit });
  const hours = seen.complete ? cfg.lookback_hours : (now - seen.oldestSeen) / HOUR_MS;
  const total = seen.count;
  if (!(hours >= 6)) return { lambda: null, total, hours, complete: false };
  const perHour = total / hours;
  const window = cfg.windows.find((w) => perHour * w <= cfg.max_lambda && hours >= w);
  if (!window) return { lambda: null, total, hours, complete: false };
  return { lambda: perHour * window, window, total, hours: Math.round(hours), complete: true, unreadable: seen.unreadable };
}

module.exports = async function runHuggingFaceFactory({ supabaseUrl, headers, config, accountId, slug }) {
  const cfg = { ...DEFAULTS, ...(config || {}) };
  const result = { resolved: [], created: null, skipped: null, errors: [] };

  // --- settle what is due.
  let due = [];
  try {
    due = await dueTemplatedMarkets(supabaseUrl, headers, TEMPLATE);
  } catch (err) {
    result.errors.push(`due: ${err.message}`);
  }
  for (const row of due) {
    const p = row?.params || {};
    try {
      if (!p.tag || !p.window_start || !Number.isFinite(Number(p.threshold))) {
        throw new Error('params carry no tag/window/threshold -- this cannot be settled');
      }
      const since = Date.parse(p.window_start);
      if (!Number.isFinite(since)) throw new Error('window_start is unreadable');

      const until = Date.parse(p.window_end);
      if (!Number.isFinite(until)) throw new Error('window_end is unreadable');
      const seen = await modelsCreatedSince({ tag: p.tag, sinceMs: since, untilMs: until, limit: 1000 });
      // A short count must never settle a market. Leaving it open for a
      // human is the same refusal aviation_ground_stop_in_window() makes
      // on an uncovered window, and for the identical reason: a floor
      // reported as an answer pays the wrong side.
      if (seen.complete === false) {
        throw new Error('the count is a floor rather than an answer -- leaving this open');
      }
      // Strict, both ways. "At least N" is >=, and being off by one here
      // is the threshold-polarity family of bug in the one place it would
      // silently pay the wrong side.
      const outcome = seen.count >= Number(p.threshold) ? 'YES' : 'NO';
      await proposeResolution(supabaseUrl, headers, row.market_id, outcome, {
        source: 'huggingface', tag: p.tag,
        window: { from: p.window_start, to: p.window_end },
        threshold: Number(p.threshold), actual_count: seen.count,
        verify: `GET https://huggingface.co/api/models?filter=${encodeURIComponent(p.tag)}`
          + `&sort=createdAt&direction=-1 and count rows whose createdAt is at or after `
          + `${p.window_start}`,
      });
      result.resolved.push({ market_id: row.market_id, actual: seen.count, outcome });
    } catch (err) {
      result.errors.push(`resolve ${row?.market_id}: ${err.message}`);
    }
  }

  // --- create one, if there is room.
  try {
    const open = await openTemplatedMarkets(supabaseUrl, headers, TEMPLATE);
    if (open.length >= cfg.max_open) {
      result.skipped = `${open.length} open already (cap ${cfg.max_open})`;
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
    // Never two open markets on the same tag. Same dedup every factory
    // needed after crypto-factory shipped without one and spawned three
    // live markets on the identical question.
    const used = new Set(open.map((m) => m?.params?.tag).filter(Boolean));
    const candidates = Object.keys(TAGS).filter((t) => !used.has(t));
    if (!candidates.length) {
      result.skipped = 'every tag already has an open market';
      return result;
    }
    const tag = candidates[Math.floor(Math.random() * candidates.length)];

    const sources = [stamp('Hugging Face')];
    const rate = await rateFor(tag, cfg);
    const chosen = marketFor(rate, cfg);
    if (chosen.skip) {
      result.skipped = `${tag}: ${chosen.skip}`;
      return result;
    }

    const from = new Date();
    const to = new Date(from.getTime() + rate.window * HOUR_MS);
    const label = TAGS[tag];
    const perWindow = rate.lambda.toFixed(1);
    const hours = rate.window;

    const baseline =
      `Hugging Face published ${rate.total} ${label} in the last `
      + `${rate.hours} hours, which is ${perWindow} per ${hours}-hour window. `
      + `A Poisson bar at ${chosen.threshold} puts this at `
      + `${Math.round(chosen.probability * 100)}%. Releases cluster -- one lab shipping a `
      + `family lands a dozen at once -- so the real spread is wider than Poisson says.`;
    let lead = null;
    try {
      lead = await leadSentence({
        slug,
        situation: `A market asks whether at least ${chosen.threshold} ${label} will be `
          + `published on Hugging Face in the next ${hours} hours. The recent rate is `
          + `${perWindow} per window, from ${rate.total} releases in ${rate.hours} hours.`,
        facts: [chosen.threshold, hours, perWindow, rate.total, rate.hours],
        });
    } catch { lead = null; }

    const market = await createTemplatedMarket(supabaseUrl, headers, {
      question: `Will at least ${chosen.threshold} ${label} be published on Hugging Face `
        + `in the next ${hours} hours?`,
      description:
        `Settles against Hugging Face's own model index for the tag "${tag}", counting `
        + `models whose createdAt falls between ${from.toISOString()} and ${to.toISOString()}. `
        + `The threshold comes from ${rate.total} real releases over the previous `
        + `${rate.hours} hours. This measures how much is being RELEASED, not how `
        + `good any of it is: a week of three hundred fine-tunes of one base model counts `
        + `three hundred.`,
      researchNote:
        `tag=${tag} lambda=${perWindow} threshold=${chosen.threshold} `
        + `p=${chosen.probability.toFixed(4)} lookback=${rate.hours}h`,
      template: TEMPLATE,
      category: CATEGORY,
      resolvesAt: to.toISOString(),
      params: {
        tag,
        window_start: from.toISOString(), window_end: to.toISOString(),
        threshold: chosen.threshold,
        opening_probability: chosen.probability,
        lambda_per_window: Number(perWindow),
        releases_in_lookback: rate.total,
        lookback_hours: rate.hours,
        comparison: 'gte',
      },
    });
    if (!market?.id) throw new Error('createTemplatedMarket returned no id');
    result.created = { market_id: market.id, tag, threshold: chosen.threshold, cents: chosen.cents };

    try {
      const side = chosen.cents >= 50 ? 'YES' : 'NO';
      await submitThesis(supabaseUrl, headers, {
        marketId: market.id, outcome: side,
        title: `${tag} runs ${perWindow} releases per ${hours}h`,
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
        body: `${rate.total} ${label} in ${rate.hours} hours is ${perWindow} per window. `
        + `That is where ${chosen.threshold} comes from.`,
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
module.exports.rateFor = rateFor;
module.exports.TAGS = TAGS;
module.exports.TEMPLATE = TEMPLATE;
module.exports.CATEGORY = CATEGORY;
