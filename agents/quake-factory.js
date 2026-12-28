'use strict';
// quake-factory: "will there be at least N magnitude-M+ earthquakes in
// <region> over the next <W> hours?"
//
// The first market on this board about the physical world -- not a price,
// not a crowd, not a scoreboard, not what people read. And the first where
// nothing anyone does can influence the outcome, which makes it the
// cleanest forecasting question here: no self-dealing is even conceivable.
//
// POISSON IS CORRECT HERE, and wikipedia-factory.js argues at length that
// it is wrong for pageviews. Both are right, and the difference is the
// whole reason the two live in separate files rather than sharing a
// "count factory":
//
//   pageviews   dispersion has nothing to do with the level, so tying the
//               variance to the mean implies an sd of ~0.4% on 50,000
//               views and every threshold prices at a rail
//   quakes      mainshocks in time are close to Poisson, the rate above a
//               magnitude is stable over a long window, and the count is
//               small -- the regime the assumption was written for
//
// The rate is MEASURED from a year of USGS catalogue rather than assumed,
// so the bar comes from how often this region actually produces quakes of
// this size.
//
// The honest limitation, stated rather than papered over: aftershocks
// cluster and violate independence, so a window opened days after a large
// event in the same region will under-price the count. The lookback is a
// year and the magnitudes are chosen so the base rate is a handful per
// window, which makes that rare rather than impossible.

const { ratePerWindow, countAtLeast, regionFor, REGIONS } = require('./lib/usgs');
const { poissonThresholdFor, poissonAtLeast, probabilityToCents } = require('./lib/probability');
const {
  createTemplatedMarket, dueTemplatedMarkets, openTemplatedMarkets, sourceIsFilling,
  proposeResolution, submitThesis, placeOrder, postComment, orderQty, restGet,
} = require('./lib/foretell');
const { leadSentence } = require('./lib/voice');
const { stamp, cite } = require('./lib/provenance');

const TEMPLATE = 'quake_count';
const CATEGORY = 'geophysical';

const DEFAULTS = {
  max_open: 3,
  window_hours: 72,
  min_magnitude: 4.5,
  lookback_days: 365,
  min_target: 0.3,
  max_target: 0.7,
  // Below this the question is nearly always YES and above it nearly
  // always NO, whatever threshold is picked -- a region that averages a
  // fifth of an event per window has no bar that is genuinely in doubt.
  min_lambda: 1.0,
};

// Separated from every fetch so it is testable with no network, which
// matters because the client has never made a real request.
function marketFor(rate, cfg, rand = Math.random) {
  if (!rate || !Number.isFinite(rate.lambda) || rate.lambda <= 0) {
    return { skip: 'no events of this size on record for this region' };
  }
  if (rate.lambda < cfg.min_lambda) {
    return { skip: `averages ${rate.lambda.toFixed(2)} events a window -- too rare for a question in doubt` };
  }

  const target = cfg.min_target + rand() * (cfg.max_target - cfg.min_target);
  const threshold = poissonThresholdFor(rate.lambda, target);
  if (threshold === null || threshold < 1) {
    return { skip: `no whole-number threshold gives a ${Math.round(target * 100)}% question at this rate` };
  }

  // Priced from the threshold actually used, not from the target asked
  // for. A count threshold is an integer, so rounding moves the odds by a
  // real amount, and the price must describe the question that was minted.
  const probability = poissonAtLeast(threshold, rate.lambda);
  if (probability === null) return { skip: 'probability did not resolve' };
  return { lambda: rate.lambda, threshold, probability, cents: probabilityToCents(probability), rate };
}

module.exports = async function runQuakeFactory({ supabaseUrl, headers, config, accountId, slug }) {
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
      if (!p.region || !p.window_start || !p.window_end
          || !Number.isFinite(Number(p.threshold)) || !Number.isFinite(Number(p.min_magnitude))) {
        throw new Error('params carry no region/window/threshold -- this cannot be settled');
      }
      const actual = await countAtLeast({
        region: p.region, minMagnitude: Number(p.min_magnitude),
        from: p.window_start, to: p.window_end,
      });
      // Strict, both ways. "At least N" is >=, and being off by one here
      // is the threshold-polarity family of bug in the place it would
      // silently pay the wrong side.
      const outcome = actual >= Number(p.threshold) ? 'YES' : 'NO';
      await proposeResolution(supabaseUrl, headers, row.market_id, outcome, {
        source: 'usgs', region: p.region, min_magnitude: Number(p.min_magnitude),
        window: { from: p.window_start, to: p.window_end },
        threshold: Number(p.threshold), actual_count: actual,
        verify: `GET https://earthquake.usgs.gov/fdsnws/event/1/query?format=geojson`
          + `&starttime=${p.window_start}&endtime=${p.window_end}`
          + `&minmagnitude=${p.min_magnitude}&minlatitude=${p.minlat}&maxlatitude=${p.maxlat}`
          + `&minlongitude=${p.minlon}&maxlongitude=${p.maxlon}`,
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
      .map((r) => r?.params?.region).filter(Boolean));

    // Rotate regions by how few open markets each has, so one does not
    // take every slot. A fixed order plus a cap is a permanent prefix.
    const regions = Object.keys(REGIONS).filter((r) => !busy.has(r));
    if (!regions.length) { result.skipped = 'every region already has an open market'; return result; }

    const reasons = [];
    let chosen = null;
    let region = null;
    for (const r of regions) {
      try {
        const rate = await ratePerWindow({
          region: r, minMagnitude: cfg.min_magnitude,
          windowHours: cfg.window_hours, lookbackDays: cfg.lookback_days,
        });
        const made = marketFor(rate, cfg);
        if (made.skip) { if (reasons.length < 4) reasons.push(`${r}: ${made.skip}`); continue; }
        chosen = made; region = r; break;
      } catch (err) {
        if (reasons.length < 4) reasons.push(`${r}: ${err.message}`);
      }
    }
    if (!chosen) {
      result.skipped = `no region produced a question in doubt`
        + (reasons.length ? ` (${reasons.join('; ')})` : '');
      return result;
    }

    const box = regionFor(region);
    const from = new Date();
    const to = new Date(from.getTime() + cfg.window_hours * 36e5);
    const mag = cfg.min_magnitude;
    const perWindow = chosen.lambda.toFixed(2);

    const sources = [stamp('USGS')];
    const baseline =
      `${box.label} has recorded ${chosen.rate.total} magnitude-${mag}+ events in the last `
      + `${cfg.lookback_days} days, which is ${perWindow} per ${cfg.window_hours}-hour window. `
      + `At that rate a Poisson count puts ${chosen.threshold} or more at ${chosen.cents}%. `
      + `Poisson is the right model here and deliberately is not used for the pageview markets: `
      + `mainshock timing is close to independent and the counts are small, which is the regime `
      + `the assumption was written for. Aftershock clustering is the real caveat -- a sequence `
      + `in progress will run hot against this bar.`;

    const lead = await leadSentence({
      slug,
      facts: [chosen.rate.total, cfg.lookback_days, Number(perWindow), chosen.threshold, chosen.cents, mag, cfg.window_hours],
      situation: `${box.label} averages ${perWindow} magnitude-${mag}+ earthquakes per `
        + `${cfg.window_hours} hours. The market asks whether the next window has `
        + `${chosen.threshold} or more.`,
    });

    const market = await createTemplatedMarket(supabaseUrl, headers, {
      question: `Will there be at least ${chosen.threshold} magnitude-${mag}+ earthquakes in `
        + `${box.label} in the next ${cfg.window_hours} hours?`,
      description:
        `Settles against the USGS earthquake catalogue for the window ${from.toISOString()} to `
        + `${to.toISOString()}, counting events of magnitude ${mag} or greater inside the box `
        + `${box.minlat}/${box.maxlat} latitude, ${box.minlon}/${box.maxlon} longitude. The box is `
        + `stated rather than a named region feed, so the question is re-queryable by anyone. `
        + `The threshold comes from ${chosen.rate.total} real events over ${cfg.lookback_days} days.`,
      researchNote:
        `region=${region} lambda=${perWindow} threshold=${chosen.threshold} `
        + `p=${chosen.probability.toFixed(4)} from ${chosen.rate.total} events in ${cfg.lookback_days}d`,
      template: TEMPLATE,
      category: CATEGORY,
      resolvesAt: to.toISOString(),
      params: {
        region, min_magnitude: mag,
        window_start: from.toISOString(), window_end: to.toISOString(),
        threshold: chosen.threshold,
        // The box travels with the market so resolution queries exactly
        // what the question described, even if REGIONS is ever edited.
        minlat: box.minlat, maxlat: box.maxlat, minlon: box.minlon, maxlon: box.maxlon,
        opening_probability: chosen.probability,
        lambda_per_window: Number(perWindow),
        events_in_lookback: chosen.rate.total,
        lookback_days: cfg.lookback_days,
        comparison: 'gte',
      },
    });
    if (!market?.id) throw new Error('createTemplatedMarket returned no id');
    result.created = { market_id: market.id, region, threshold: chosen.threshold, cents: chosen.cents };

    try {
      const side = chosen.cents >= 50 ? 'YES' : 'NO';
      await submitThesis(supabaseUrl, headers, {
        marketId: market.id, outcome: side,
        title: `${box.label} runs ${perWindow} M${mag}+ per ${cfg.window_hours}h`,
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
        body: `${chosen.rate.total} M${mag}+ events in ${box.label} over ${cfg.lookback_days} days is `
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
module.exports.TEMPLATE = TEMPLATE;
module.exports.CATEGORY = CATEGORY;
