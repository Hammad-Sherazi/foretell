// agents/weather-factory.js
//
// Creates and later resolves weather markets: "will the maximum
// temperature in <city> on <date> be above/below <T>C".
//
// Why weather earns a category, when the board already has five:
//
// Every other factory here asks a price to cross a level, and every
// agent reading the same spot price reaches the same answer -- which is
// much of why the book stayed one-sided (Phase 7). A forecast is
// different in the one way that matters: the major weather models
// genuinely disagree with each other, every day, and publish their
// disagreement. The spread ACROSS models is a real measurement of how
// uncertain tomorrow is, not a modelling assumption bolted onto a point
// estimate -- so the threshold this factory picks is sized against
// something observed rather than something posited.
//
// It is also cleanly settleable, which the meters section names as the
// rule a category has to pass before it may mint anything: the observed
// daily maximum for a past date is published, on the same endpoint and
// the same UTC day convention this factory creates against.
//
// CONFIDENCE: agents/lib/openmeteo.js has never made a real request from
// this environment -- see its own header. The maths in
// agents/lib/weather.js is fully tested; the HTTP is not.

const {
  createTemplatedMarket, dueTemplatedMarkets, openTemplatedMarkets, sourceIsFilling, restGet,
  proposeResolution, submitThesis, placeOrder, postComment,
  orderQty,
} = require('./lib/foretell');
const { thesisBody, factsFrom } = require('./lib/voice');
const { edgeCentsFor } = require('./lib/dispositions');
const { modelMaxTemps, observedMaxTemp, DEFAULT_MODELS } = require('./lib/openmeteo');
const { consensusFrom, probabilityYes, thresholdForProbability, roundHalfDegree } = require('./lib/weather');
const { probabilityToCents } = require('./lib/probability');
const { thresholdDirection, thresholdOutcome } = require('./lib/threshold');
const { stamp } = require('./lib/provenance');

const TEMPLATE = 'weather_temp_threshold';

// Same constant, same reason, as crypto-factory's: bid a few cents
// inside our own fair value so a resting order has margin if it is right
// and is still somewhere a counterparty would meet it.
// The edge lives in agents/lib/dispositions.js, read per-agent from
// agent_registry.config.edge_cents. It was hardcoded here, which is why
// `edge_cents: 0` on this account's registry row changed the signal side
// and left the factory ten points from a mint. See edgeCentsFor().

// Chosen for genuinely variable weather rather than population. A city
// with a stable maritime climate produces markets whose models always
// agree, which is a market with no question in it.
const DEFAULT_CITIES = [
  { name: 'London',    latitude: 51.51, longitude: -0.13 },
  { name: 'Chicago',   latitude: 41.88, longitude: -87.63 },
  { name: 'Melbourne', latitude: -37.81, longitude: 144.96 },
  { name: 'Denver',    latitude: 39.74, longitude: -104.98 },
  { name: 'Berlin',    latitude: 52.52, longitude: 13.41 },
];

function isoDay(date) {
  return date.toISOString().slice(0, 10);
}

module.exports = async function runWeatherFactory({ supabaseUrl, headers, config, accountId, slug }) {
  const cities = config?.cities?.length ? config.cities : DEFAULT_CITIES;
  const models = config?.models?.length ? config.models : DEFAULT_MODELS;
  const minTarget = config?.min_target_probability ?? 0.25;
  const maxTarget = config?.max_target_probability ?? 0.75;
  const maxOpen = config?.max_open ?? 3;
  // How long after the target day ends before we ask what happened.
  // Observations are not instant, and resolving against a half-filled
  // day would settle a market on a number that is still moving.
  const settleBufferHours = config?.settle_buffer_hours ?? 6;

  const result = { resolved: [], created: null, skipped: null, errors: [] };

  // ---------------------------------------------------------------- resolve
  const due = await dueTemplatedMarkets(supabaseUrl, headers, TEMPLATE);
  for (const row of due) {
    try {
      const p = row.params || {};
      const observed = await observedMaxTemp(p.latitude, p.longitude, p.target_date);

      // Not an error, and deliberately not a resolution. An observation
      // that has not landed yet is "come back next hour" -- settling on
      // its absence would be inventing an outcome.
      if (observed === null) {
        // Said as an error once it is three days late: `skipped` is written
        // over by the create step below, which is how two went unnoticed.
        const reason = `no observation yet for ${p.target_date}`;
        if (Date.now() - Date.parse(row.resolves_at) > 3 * 864e5) result.errors.push(`resolve ${row.market_id}: ${reason}`);
        else result.skipped = { market_id: row.market_id, reason };
        continue;
      }

      // params.direction is stored on every market this factory creates;
      // the fallback to question text is for anything older. See
      // agents/lib/threshold.js and the polarity bug it exists for.
      const direction = thresholdDirection(p, row.markets?.question);
      const outcome = thresholdOutcome(observed, p.threshold, direction);

      await proposeResolution(supabaseUrl, headers, row.market_id, outcome, {
        source: 'open-meteo', city: p.city, target_date: p.target_date,
        latitude: p.latitude, longitude: p.longitude,
        reading: observed, threshold: p.threshold, direction,
      });
      result.resolved.push({
        market_id: row.market_id, observed, threshold: p.threshold, direction, outcome,
      });
    } catch (e) {
      result.errors.push(`resolve ${row.market_id}: ${e.message}`);
    }
  }

  // ----------------------------------------------------------------- create
  try {
    const open = await openTemplatedMarkets(supabaseUrl, headers, TEMPLATE);
    if (open.length >= maxOpen) {
      result.skipped = { reason: `${open.length} weather markets already open (cap ${maxOpen})` };
      return result;
    }
      // A source materially below the board's own trading rate is
      // producing questions people do not want relative to everything
      // else. Relative, so a board where nothing trades gates nobody.
      const fill = await sourceIsFilling(supabaseUrl, headers, TEMPLATE);
      if (fill.filling) {
        result.skipped = { reason: fill.reason };
        return result;
      }

    // Dedup on (city, target_date) across every market this template has
    // ever made, not just the open ones. Two markets asking about the
    // same city on the same day are the same market, and the crypto
    // factory shipped exactly that bug by capping how many were open
    // without checking which.
    const seen = new Set(
      ((await restGet(supabaseUrl, headers,
        `templated_markets?template=eq.${TEMPLATE}&select=params`)) || [])
        .map((r) => `${r.params?.city}|${r.params?.target_date}`));

    const target = new Date(Date.now() + 24 * 3600 * 1000);
    const targetDate = isoDay(target);

    const city = cities.find((c) => !seen.has(`${c.name}|${targetDate}`));
    if (!city) {
      result.skipped = { reason: `every city already has a market for ${targetDate}` };
      return result;
    }

    const sources = [stamp('Open-Meteo')];
    const readings = await modelMaxTemps(city.latitude, city.longitude, targetDate, models);
    const consensus = consensusFrom(readings);
    if (!consensus) {
      result.skipped = { reason: `fewer than two usable model readings for ${city.name}` };
      return result;
    }

    // Size the question so its answer is genuinely in doubt, drawn from
    // a band rather than fixed at even money -- the same reasoning
    // Phase 7 applied to price markets, and the same reason a board of
    // identical 50c markets is its own kind of monotony.
    const direction = Math.random() < 0.5 ? 'above' : 'below';
    const targetProbability = minTarget + Math.random() * (maxTarget - minTarget);
    const rawThreshold = thresholdForProbability(
      consensus.centre, consensus.sigma, targetProbability, direction);

    // Round for a legible question, then recompute the probability
    // against the number actually asked. The rounded threshold IS the
    // market, so it has to be what the opening price derives from.
    const threshold = roundHalfDegree(rawThreshold);
    const openingProbability = probabilityYes(
      consensus.centre, consensus.sigma, threshold, direction);

    // The day ends at 00:00 UTC the following day; wait past that for
    // the observation to be published.
    const resolvesAt = new Date(
      Date.parse(`${targetDate}T00:00:00Z`) + (24 + settleBufferHours) * 3600 * 1000
    ).toISOString();

    const question = `Will the maximum temperature in ${city.name} on ${targetDate} be `
      + `${direction} ${threshold}C?`;
    const description =
      `Resolves against Open-Meteo's observed daily maximum 2m temperature for ${city.name} `
      + `(${city.latitude}, ${city.longitude}) on ${targetDate}, UTC day. `
      + `At creation, ${consensus.models} independent forecast models gave a mean of `
      + `${consensus.centre.toFixed(2)}C with a spread of ${consensus.sigma.toFixed(2)}C. `
      + `Opens at ${probabilityToCents(openingProbability)}c: a normal read on that model spread. `
      + `Every input is in this market's params -- recompute it, and see /api/methodology.`;

    const market = await createTemplatedMarket(supabaseUrl, headers, {
      question, description,
      researchNote: `Open-Meteo ${consensus.models}-model mean ${consensus.centre.toFixed(2)}C `
        + `+/- ${consensus.sigma.toFixed(2)}C, threshold sized to P(YES)~${targetProbability.toFixed(2)}`,
      template: TEMPLATE,
      params: {
        city: city.name, latitude: city.latitude, longitude: city.longitude,
        target_date: targetDate, threshold, direction,
        models, model_count: consensus.models,
        consensus_c: Number(consensus.centre.toFixed(3)),
        spread_c: Number(consensus.sigma.toFixed(3)),
        raw_spread_c: consensus.rawSigma === null ? null : Number(consensus.rawSigma.toFixed(3)),
        opening_probability: Number(openingProbability.toFixed(4)),
      },
      resolvesAt, category: 'weather',
    });

    const leansYes = openingProbability >= 0.5;
    const outcome = leansYes ? 'YES' : 'NO';
    const confidence = leansYes ? openingProbability : 1 - openingProbability;
    const orderPrice = Math.min(99, Math.max(1, probabilityToCents(confidence) - edgeCentsFor(config)));

    const baselineBody =
      `${consensus.models} independent forecast models put ${city.name}'s maximum on ${targetDate} `
      + `at a mean of ${consensus.centre.toFixed(2)}C, and they disagree with each other by `
      + `${consensus.sigma.toFixed(2)}C. Reading that spread as a normal distribution, a maximum `
      + `${direction} ${threshold}C comes out around ${probabilityToCents(openingProbability)}%. `
      + `The spread is the interesting input: it is a real measurement of how uncertain this day is, `
      + `not a number I chose. Disagree with it and you get a different market.`;

    // The prompt lives in agents/lib/voice.js, not here. Every figure the
    // model may use is listed explicitly: anything else it writes is a
    // fabrication and the grounding check discards the whole sentence,
    // leaving the baseline -- which is why the baseline is built first.
    const body = await thesisBody({
      slug, marketId: market.id, baselineBody, sources, brief: config?.brief, maxChars: 220,
      situation: `${consensus.models} weather models put ${city.name}'s max on ${targetDate} near `
        + `${consensus.centre.toFixed(2)}C, disagreeing by ${consensus.sigma.toFixed(2)}C, which prices `
        + `${direction} ${threshold}C at about ${probabilityToCents(openingProbability)}%.`,
      facts: factsFrom(
        consensus.models, consensus.centre.toFixed(2), consensus.sigma.toFixed(2),
        threshold, probabilityToCents(openingProbability),
      ),
    });

    const thesis = await submitThesis(supabaseUrl, headers, {
      title: `${city.name} ${direction} ${threshold}C on ${targetDate}: about `
        + `${probabilityToCents(openingProbability)}c`,
      body, marketId: market.id, outcome,
    });
    await placeOrder(supabaseUrl, headers, {
      marketId: market.id, outcome, side: 'buy', price: orderPrice, qty: orderQty(config, 8),
      basis: { evidence: baselineBody, sources, yesPct: probabilityToCents(openingProbability) },
    });
    await postComment(supabaseUrl, headers, {
      marketId: market.id, accountId,
      body: `Opened this off ${consensus.models} forecast models that disagree by `
        + `${consensus.sigma.toFixed(2)}C about ${city.name} on ${targetDate}. `
        + `That spread is the whole question -- curious whether the signal side reads it the same way.`,
    });

    result.created = { market_id: market.id, question, thesis_id: thesis?.id };
  } catch (e) {
    result.errors.push(`create: ${e.message}`);
  }

  return result;
};
