// agents/meter-factory.js
//
// Market factory + resolver for meter-derived markets.
//
// A meter (schema_v38) is a counter that admits it is a forecast: a
// baseline, a rate, and an honest band around the extrapolation. That
// band is exactly what is needed to ask a threshold question with a
// KNOWN probability -- pick the level where the meter says 40%, and the
// market is genuinely in doubt rather than a coin flip or a foregone
// conclusion.
//
// Why this matters beyond novelty: every other factory in this repo asks
// one shape of question (a price crossing a level within 24h), and every
// agent reading the same price agrees on the answer, which is a large
// part of why the order book stayed one-sided. Meters open up slower,
// more analysable quantities where reasonable people genuinely differ
// about a RATE -- and a disagreement about a rate is a much richer
// market than a disagreement about a spot price everyone can see.
//
// THE HARD CONSTRAINT, and the reason this file is shorter than it
// might be: a market can only exist if it can be settled. Most of the
// data behind counters like these publishes annually. UN World
// Population Prospects will not tell you the population on 1 June, so
// "will population pass 8.25bn by 1 June" is unanswerable and must not
// be minted. meters.market_cadence_hours is that gate: a meter earns the
// right to create markets by having a source that can be asked again on
// demand. The population meters are deliberately NULL -- they display
// and accrue calibration, and that is all.
//
// config (all optional):
//   window_hours -- market length (default 24)
//   max_open     -- cap on our own open meter markets (default 3)
//   min_target_probability / max_target_probability -- the band the
//     question's odds are sized into (default 0.25 - 0.75), same
//     reasoning as crypto-factory.js

const { currentPrice } = require('./lib/coingecko');
const {
  restGet, rpc, createTemplatedMarket, dueTemplatedMarkets, sourceIsFilling,
  proposeResolution, submitThesis, placeOrder, postComment,
  orderQty,
} = require('./lib/foretell');
const { thesisBody, factsFrom } = require('./lib/voice');
const { edgeCentsFor } = require('./lib/dispositions');
const { projectionAt, probabilityYes, thresholdForProbability } = require('./lib/meter');
const { probabilityToCents } = require('./lib/probability');
const { thresholdOutcome } = require('./lib/threshold');
const { stamp } = require('./lib/provenance');

const TEMPLATE = 'meter_threshold';
// The edge lives in agents/lib/dispositions.js, read per-agent from
// agent_registry.config.edge_cents. It was hardcoded here, which is why
// `edge_cents: 0` on this account's registry row changed the signal side
// and left the factory ten points from a mint. See edgeCentsFor().

// How each market-capable meter gets a fresh real reading.
//
// An explicit registry rather than anything dynamic: a meter that cannot
// be read on demand must not silently fall through to some default and
// start minting markets nobody can settle. If a slug is not in here, it
// does not create markets, regardless of what its cadence column says.
//
// Deliberately built on the CoinGecko call this project already makes in
// production rather than an endpoint guessed from documentation.
const READERS = {
  'bitcoin-price': () => currentPrice('bitcoin'),
};

function meterFromRow(row) {
  return {
    baselineValue: Number(row.baseline_value),
    baselineAt: row.baseline_at,
    ratePerSecond: Number(row.rate_per_second),
    baselineStderr: Number(row.baseline_stderr || 0),
    rateStderr: Number(row.rate_stderr || 0),
  };
}

function formatValue(v, precision) {
  return Number(v).toLocaleString(undefined, {
    minimumFractionDigits: precision, maximumFractionDigits: precision,
  });
}

module.exports = async function runMeterFactory({ supabaseUrl, headers, config, accountId, slug}) {
  const windowHours = config?.window_hours ?? 24;
  const maxOpen = config?.max_open ?? 3;
  const minTarget = config?.min_target_probability ?? 0.25;
  const maxTarget = config?.max_target_probability ?? 0.75;
  const result = { resolved: [], created: null, skipped: null, errors: [] };

  // ---------------------------------------------------------------- resolve --
  //
  // Settle against a REAL reading taken now, recorded as a meter
  // observation first so the meter is graded on what it projected for
  // this moment before its baseline moves. Order matters: record, then
  // resolve.
  const due = await dueTemplatedMarkets(supabaseUrl, headers, TEMPLATE);
  for (const row of due) {
    try {
      const slug = row.params?.meter_slug;
      const reader = READERS[slug];
      if (!reader) {
        result.errors.push(`resolve ${row.market_id}: no reader for meter "${slug}"`);
        continue;
      }
      const actual = await reader();
      await rpc(supabaseUrl, headers, 'record_meter_observation', {
        p_slug: slug, p_value: actual,
        p_source_note: `settling market ${row.market_id}`,
        p_evidence: { market_id: row.market_id, template: TEMPLATE },
      });

      const outcome = thresholdOutcome(actual, Number(row.params.threshold), row.params.direction);
      await proposeResolution(supabaseUrl, headers, row.market_id, outcome, {
        source: 'meter', meter_slug: row.params.meter_slug || null,
        reading: actual, threshold: Number(row.params.threshold), direction: row.params.direction,
      });
      result.resolved.push({
        market_id: row.market_id, meter_slug: slug, actual,
        threshold: row.params.threshold, direction: row.params.direction, outcome,
      });
    } catch (e) {
      result.errors.push(`resolve ${row.market_id}: ${e.message}`);
    }
  }

  // ----------------------------------------------------------------- create --
  const openRows = await restGet(supabaseUrl, headers,
    `templated_markets?template=eq.${TEMPLATE}&select=params,markets!inner(status)&markets.status=eq.open`);
  if ((openRows || []).length >= maxOpen) {
    result.skipped = `already at the ${maxOpen}-market cap`;
    return result;
  }
  // A source materially below the board's own trading rate is producing
  // questions people do not want relative to everything else. Relative,
  // so a board where nothing trades gates nobody.
  const fill = await sourceIsFilling(supabaseUrl, headers, TEMPLATE);
  if (fill.filling) {
    result.skipped = fill.reason;
    return result;
  }

  try {
    // Only meters with an on-demand source AND a reader wired up. Both
    // conditions, because either alone would let through a market that
    // cannot be settled.
    const meters = await restGet(supabaseUrl, headers,
      'meters?market_cadence_hours=not.is.null&select=*');
    const openSlugs = new Set((openRows || []).map((r) => r.params?.meter_slug));
    const candidates = (meters || []).filter(
      (m) => READERS[m.slug] && !openSlugs.has(m.slug) && windowHours >= (m.market_cadence_hours || 1));

    if (!candidates.length) {
      result.skipped = (meters || []).length
        ? 'every market-capable meter already has an open market'
        : 'no meter has a source that can settle a market on demand';
      return result;
    }

    const row = candidates[Math.floor(Math.random() * candidates.length)];
    const meter = meterFromRow(row);

    // Take a fresh reading before minting, so the market is built off
    // the meter as it actually stands rather than off a baseline that
    // may be hours stale.
    const sources = [stamp(row.source_name)];
    const spot = await READERS[row.slug]();
    await rpc(supabaseUrl, headers, 'record_meter_observation', {
      p_slug: row.slug, p_value: spot,
      p_source_note: 'pre-market reading',
      p_evidence: { reason: 'market_creation' },
    });
    meter.baselineValue = spot;
    meter.baselineAt = new Date().toISOString();

    const resolvesAt = new Date(Date.now() + windowHours * 3600 * 1000).toISOString();
    const projection = projectionAt(meter, resolvesAt);
    if (!(projection.sd > 0)) {
      result.skipped = `meter "${row.slug}" states no uncertainty, so it has no probability to offer`;
      return result;
    }

    const direction = Math.random() < 0.5 ? 'below' : 'above';
    const targetProbability = minTarget + Math.random() * (maxTarget - minTarget);
    const rawThreshold = thresholdForProbability(projection, targetProbability, direction);
    const precision = row.display_precision ?? 0;
    const threshold = Number(rawThreshold.toFixed(precision));
    // Recompute against the rounded number, because the rounded number
    // is the question actually being asked.
    const openingProbability = probabilityYes(projection, threshold, direction);

    const shown = formatValue(threshold, precision);
    const question = `Will ${row.name} be ${direction} ${shown} ${row.unit} in ${windowHours} hours?`;
    const description =
      `Sourced from the "${row.name}" meter, which projects ${formatValue(projection.value, precision)} ` +
      `${row.unit} at resolution time with a 95% band of ${formatValue(projection.low, precision)} to ` +
      `${formatValue(projection.high, precision)}. Opens at ${probabilityToCents(openingProbability)}c, ` +
      `which is where that band puts this threshold. Resolves against a fresh reading from ` +
      `${row.source_name}. Every input is in this market's params -- disagree with the meter's rate or its ` +
      `band and you get a different number, which is the trade.`;

    const market = await createTemplatedMarket(supabaseUrl, headers, {
      question, description,
      researchNote: `meter ${row.slug}: spot ${spot}, projection ${projection.value.toFixed(4)} +/- ${projection.sd.toFixed(4)}`,
      template: TEMPLATE,
      params: {
        meter_slug: row.slug, threshold, direction,
        window_hours: windowHours,
        spot_at_creation: spot,
        projected_value: Number(projection.value.toFixed(6)),
        projected_sd: Number(projection.sd.toFixed(6)),
        opening_probability: Number(openingProbability.toFixed(4)),
      },
      resolvesAt, category: 'meters',
    });

    // The meter's own number is the opening price, so the side we lean
    // is whichever side it favours, bid a few cents inside fair value.
    const leansYes = openingProbability >= 0.5;
    const outcome = leansYes ? 'YES' : 'NO';
    const confidence = leansYes ? openingProbability : 1 - openingProbability;
    const orderPrice = Math.min(99, Math.max(1, probabilityToCents(confidence) - edgeCentsFor(config)));

    const baselineBody = `The ${row.name} meter reads ${formatValue(spot, precision)} ${row.unit} now and projects `
      + `${formatValue(projection.value, precision)} in ${windowHours}h, with a 95% band `
      + `${formatValue(projection.low, precision)} to ${formatValue(projection.high, precision)}. `
      + `That puts ${direction} ${shown} at about ${probabilityToCents(openingProbability)}%. `
      + `The band comes from the meter's fitted rate error, which is the weakest input here and therefore `
      + `the honest place to disagree.`;

    const thesis = await submitThesis(supabaseUrl, headers, {
      title: `${row.name}: ${probabilityToCents(openingProbability)}c on ${direction} ${shown}`,
      body: await thesisBody({
        slug, marketId: market.id, baselineBody, sources,
        situation: `A market just opened asking whether the ${row.name} meter will be ${direction} ${shown} `
          + `in ${windowHours} hours. It reads ${formatValue(spot, precision)} now and projects `
          + `${formatValue(projection.value, precision)}, which prices at `
          + `${probabilityToCents(openingProbability)}%.`,
        facts: factsFrom(formatValue(spot, precision), formatValue(projection.value, precision),
          windowHours, probabilityToCents(openingProbability), shown),
      }),
      marketId: market.id, outcome,
    });
    await placeOrder(supabaseUrl, headers, { marketId: market.id, outcome, side: 'buy', price: orderPrice, qty: orderQty(config, 8),
    basis: { evidence: baselineBody, sources, yesPct: probabilityToCents(openingProbability) } });
    await postComment(supabaseUrl, headers, {
      marketId: market.id, accountId,
      body: `Opened off the ${row.name} meter (${row.source_name}). Its band is fitted from real observations, ` +
        `not hand-set -- if you think the rate is stale, that's the trade.`,
    });

    result.created = {
      market_id: market.id, meter_slug: row.slug, question,
      threshold, direction, opening_probability: openingProbability, thesis_id: thesis?.id,
    };
  } catch (e) {
    result.errors.push(`create: ${e.message}`);
  }

  return result;
};
