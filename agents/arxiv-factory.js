'use strict';
// arxiv-factory: "will at least N papers be submitted to <category> in the
// next <W> hours?"
//
// The AI category, built on the one AI question that is actually
// settleable. docs/scope-ai-coverage.md works through why most are not:
// "will AGI arrive", "will model X beat model Y", "will lab Z release by
// date" have no source that answers on demand, and a market that cannot
// be settled must not be minted.
//
// Submission volume is a real measurement of where the field is spending
// its time. It says nothing about whether the work is good, and the market
// description says so rather than letting a count imply progress.
//
// POISSON, and this is the third time this codebase has had to decide.
// wikipedia-factory says no, quake-factory says yes, this says yes, and
// the rule is the regime rather than the units: variance tied to the mean
// is correct for near-independent arrivals in small counts and
// catastrophic for 50,000 pageviews, where it implies an sd of ~0.4% and
// every threshold prices at a rail.
//
// THE LIMITATION, stated rather than papered over: submissions SPIKE
// before conference deadlines -- ICML in January, NeurIPS in May, ICLR in
// September -- and trough the day after. That genuinely violates the
// stable-rate assumption, the same way aftershocks violate independence.
// The lookback averages over several, and a window landing on one runs
// hot. A longer lookback would smooth it further and would also make the
// rate less current, which is a real trade rather than an oversight.

const { ratePerWindow, submissionCount, categoryLabel, CATEGORIES } = require('./lib/arxiv');
const { poissonThresholdFor, poissonAtLeast, probabilityToCents } = require('./lib/probability');
const {
  createTemplatedMarket, dueTemplatedMarkets, openTemplatedMarkets, sourceIsFilling,
  proposeResolution, submitThesis, placeOrder, postComment, orderQty, restGet,
} = require('./lib/foretell');
const { leadSentence } = require('./lib/voice');
const { stamp, cite } = require('./lib/provenance');

const TEMPLATE = 'arxiv_submissions';
const CATEGORY = 'ai';

const DEFAULTS = {
  max_open: 3,
  window_hours: 168,        // a week: long enough to average over the
                            // weekday/weekend cycle, which is large here
  lookback_days: 180,
  min_target: 0.3,
  max_target: 0.7,
  min_lambda: 5,            // below this the integer bar is too coarse for
                            // a question that is genuinely in doubt
  // Terms are optional. A bare category market is about the field's
  // overall volume; a term market is about one technique, which is the
  // more interesting question and the noisier one.
  terms: [],
};

// Separated from every fetch so it is testable with no network, which
// matters because the client has never made a real request.
function marketFor(rate, cfg, rand = Math.random) {
  if (!rate || !Number.isFinite(rate.lambda) || rate.lambda <= 0) {
    return { skip: 'no submissions on record for this category and term' };
  }
  if (rate.lambda < cfg.min_lambda) {
    return { skip: `averages ${rate.lambda.toFixed(1)} papers a window -- the integer bar is too coarse for a question in doubt` };
  }
  const target = cfg.min_target + rand() * (cfg.max_target - cfg.min_target);
  const threshold = poissonThresholdFor(rate.lambda, target);
  if (threshold === null || threshold < 1) {
    return { skip: `no whole-number threshold gives a ${Math.round(target * 100)}% question at this rate` };
  }
  // Priced from the threshold actually used. A count bar is an integer, so
  // rounding moves the odds by a real amount and the published price must
  // describe the question that was really minted.
  const probability = poissonAtLeast(threshold, rate.lambda);
  if (probability === null) return { skip: 'probability did not resolve' };
  return { lambda: rate.lambda, threshold, probability, cents: probabilityToCents(probability), rate };
}

// Every (category, term) pair this agent may ask about. Built here rather
// than in config so a typo'd category is refused at source.
function subjects(cfg) {
  const out = [];
  for (const cat of Object.keys(CATEGORIES)) {
    out.push({ category: cat, term: null });
    for (const term of (cfg.terms || [])) out.push({ category: cat, term });
  }
  return out;
}

function subjectKey(s) {
  return s.term ? `${s.category}::${s.term}` : s.category;
}

module.exports = async function runArxivFactory({ supabaseUrl, headers, config, accountId, slug }) {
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
      if (!p.arxiv_category || !p.window_start || !p.window_end
          || !Number.isFinite(Number(p.threshold))) {
        throw new Error('params carry no category/window/threshold -- this cannot be settled');
      }
      const actual = await submissionCount({
        category: p.arxiv_category, term: p.term || null,
        from: p.window_start, to: p.window_end,
      });
      // Strict, both ways. "At least N" is >=, and being off by one here
      // is the threshold-polarity family of bug in the place it would
      // silently pay the wrong side.
      const outcome = actual >= Number(p.threshold) ? 'YES' : 'NO';
      await proposeResolution(supabaseUrl, headers, row.market_id, outcome, {
        source: 'arxiv', category: p.arxiv_category, term: p.term || null,
        window: { from: p.window_start, to: p.window_end },
        threshold: Number(p.threshold), actual_count: actual,
        verify: `GET https://export.arxiv.org/api/query?search_query=cat:${p.arxiv_category}`
          + (p.term ? `+AND+all:%22${encodeURIComponent(p.term)}%22` : '')
          + `+AND+submittedDate:[${p.window_stamp_start}+TO+${p.window_stamp_end}]&max_results=1`
          + ` and read opensearch:totalResults`,
      });
      result.resolved.push({ market_id: row.market_id, actual, outcome });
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

    const existing = await restGet(supabaseUrl, headers,
      `templated_markets?template=eq.${TEMPLATE}&select=params,markets!inner(status)`);
    const busy = new Set((existing || [])
      .filter((r) => r.markets?.status === 'open')
      .map((r) => (r?.params?.term
        ? `${r.params.arxiv_category}::${r.params.term}`
        : r?.params?.arxiv_category))
      .filter(Boolean));

    const pool = subjects(cfg).filter((s) => !busy.has(subjectKey(s)));
    if (!pool.length) { result.skipped = 'every category and term already has an open market'; return result; }

    const reasons = [];
    let chosen = null;
    let subject = null;
    for (const s of pool) {
      try {
        const rate = await ratePerWindow({
          category: s.category, term: s.term,
          windowHours: cfg.window_hours, lookbackDays: cfg.lookback_days,
        });
        const made = marketFor(rate, cfg);
        if (made.skip) { if (reasons.length < 4) reasons.push(`${subjectKey(s)}: ${made.skip}`); continue; }
        chosen = made; subject = s; break;
      } catch (err) {
        if (reasons.length < 4) reasons.push(`${subjectKey(s)}: ${err.message}`);
      }
    }
    if (!chosen) {
      result.skipped = `no category produced a question in doubt`
        + (reasons.length ? ` (${reasons.join('; ')})` : '');
      return result;
    }

    const { stamp: arxivTime } = require('./lib/arxiv');
    const from = new Date();
    const to = new Date(from.getTime() + cfg.window_hours * 36e5);
    const label = categoryLabel(subject.category);
    const what = subject.term ? `papers mentioning "${subject.term}"` : 'papers';
    const perWindow = chosen.lambda.toFixed(1);
    const days = Math.round(cfg.window_hours / 24);

    const sources = [stamp('arXiv')];
    const baseline =
      `${subject.category} (${label}) has taken ${chosen.rate.total} ${what} in the last `
      + `${cfg.lookback_days} days, which is ${perWindow} per ${days}-day window. At that rate a `
      + `Poisson count puts ${chosen.threshold} or more at ${chosen.cents}%. Poisson is right here `
      + `and is deliberately not used for the pageview markets: arrivals are near-independent and `
      + `the counts are small, which is the regime the assumption was written for. The real caveat `
      + `is conference deadlines -- ICML in January, NeurIPS in May, ICLR in September -- which `
      + `spike submissions and then trough. This counts volume, not quality.`;

    const lead = await leadSentence({
      slug,
      facts: [chosen.rate.total, cfg.lookback_days, Number(perWindow), chosen.threshold, chosen.cents, days],
      situation: `${subject.category} averages ${perWindow} ${what} per ${days} days. The market asks `
        + `whether the next window has ${chosen.threshold} or more.`,
    });

    const market = await createTemplatedMarket(supabaseUrl, headers, {
      question: `Will at least ${chosen.threshold} ${what} be submitted to arXiv ${subject.category} `
        + `in the next ${days} days?`,
      description:
        `Settles against arXiv's own submission count for ${subject.category} (${label})`
        + (subject.term ? `, restricted to papers matching the phrase "${subject.term}"` : '')
        + `, over the window ${from.toISOString()} to ${to.toISOString()}. The threshold comes from `
        + `${chosen.rate.total} real submissions over ${cfg.lookback_days} days. This measures how `
        + `much is being published, not how good it is.`,
      researchNote:
        `cat=${subject.category} term=${subject.term || '-'} lambda=${perWindow} `
        + `threshold=${chosen.threshold} p=${chosen.probability.toFixed(4)}`,
      template: TEMPLATE,
      category: CATEGORY,
      resolvesAt: to.toISOString(),
      params: {
        arxiv_category: subject.category,
        term: subject.term,
        window_start: from.toISOString(), window_end: to.toISOString(),
        // The exact stamps the query will use, so resolution re-asks the
        // identical question rather than re-deriving it from the ISO
        // strings and risking an off-by-a-minute window.
        window_stamp_start: arxivTime(from), window_stamp_end: arxivTime(to),
        threshold: chosen.threshold,
        opening_probability: chosen.probability,
        lambda_per_window: Number(perWindow),
        submissions_in_lookback: chosen.rate.total,
        lookback_days: cfg.lookback_days,
        comparison: 'gte',
      },
    });
    if (!market?.id) throw new Error('createTemplatedMarket returned no id');
    result.created = { market_id: market.id, subject: subjectKey(subject), threshold: chosen.threshold, cents: chosen.cents };

    try {
      const side = chosen.cents >= 50 ? 'YES' : 'NO';
      await submitThesis(supabaseUrl, headers, {
        marketId: market.id, outcome: side,
        title: `${subject.category} runs ${perWindow} ${what} per ${days} days`,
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
        body: `${chosen.rate.total} ${what} in ${subject.category} over ${cfg.lookback_days} days is `
        + `${perWindow} per window. That is where ${chosen.threshold} comes from.`,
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
module.exports.subjects = subjects;
module.exports.TEMPLATE = TEMPLATE;
module.exports.CATEGORY = CATEGORY;
