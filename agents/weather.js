// agents/weather.js
//
// weatherbot: the signal-only (is_bot) lane on the weather category.
// Reads the same temperature markets agents/weather-factory.js creates,
// prices them off the same multi-model Open-Meteo consensus
// agents/weather-signal.js uses, and submits a bot signal. It never
// trades -- place_order refuses an is_bot account at the database level.
//
// **This handler used to look for "rain in <City>" in the question text,
// and nothing has created a rain market since api/cron/weather-bot.js
// was removed.** Confirmed by execution, not by reading: the old pattern
// returns null against weather-factory's real question ("Will the
// maximum temperature in London on 2026-09-21 be above 18.4C?"), so
// weatherbot skipped every market on the board with "no recognizable
// city pattern" and could not have signalled on anything. The producer
// was replaced and the consumer never was -- this codebase's most
// repeated bug shape, and the reason schema_v69's stall flag reported it
// stalled while it was behaving exactly as written.
//
// It also **parsed the question and then geocoded the result**, when the
// market's own params already carry latitude, longitude, target_date and
// threshold. That is the threshold-polarity anti-pattern precisely: a
// load-bearing fact read out of prose when it is sitting in data one
// field away. Both the parse and the geocoding round-trip are gone.
//
// Signals once per market, ever: bot_signals has no unique constraint on
// (bot_id, market_id) and this handler once re-signalled the same
// still-open market every hourly run -- confirmed live as 10 identical
// "NO" signals on one market, all reading as wrong the moment it
// resolved the other way. hasOwnSignal() is that guard.
//
// Called by agents/orchestrator.js with { supabaseUrl, headers, config,
// accountId } -- headers already carries this agent's own session.

const { modelMaxTemps } = require('./lib/openmeteo');
const { consensusFrom, probabilityYes } = require('./lib/weather');
const { thresholdDirection } = require('./lib/threshold');

async function hasOwnSignal(supabaseUrl, headers, marketId, accountId) {
  const rows = await fetch(
    `${supabaseUrl}/rest/v1/bot_signals?market_id=eq.${marketId}&bot_id=eq.${accountId}&select=id&limit=1`,
    { headers }
  ).then((r) => r.json());
  return Array.isArray(rows) && rows.length > 0;
}

module.exports = async function runWeatherAgent({ supabaseUrl, headers, config, accountId }) {
  const result = { checked: 0, signaled: 0, skipped: [], errors: [] };
  const models = config?.models;

  // Scoped to its own category, like every other signal handler. Reading
  // every open market is what made "no recognizable city pattern" the
  // answer for thirteen markets it was never meant to judge.
  const markets = await fetch(
    `${supabaseUrl}/rest/v1/markets?status=eq.open&category=eq.weather` +
    `&select=id,question,yes_price,templated_markets(params)`,
    { headers }
  ).then((r) => r.json());

  for (const m of markets || []) {
    result.checked++;
    const params = m.templated_markets?.params;
    if (!params?.latitude || !params?.target_date || params?.threshold === undefined) {
      result.skipped.push({ id: m.id, reason: 'not a resolvable temperature market' });
      continue;
    }

    try {
      if (await hasOwnSignal(supabaseUrl, headers, m.id, accountId)) {
        result.skipped.push({ id: m.id, reason: 'already signaled' });
        continue;
      }

      const readings = await modelMaxTemps(
        params.latitude, params.longitude, params.target_date, models);
      const consensus = consensusFrom(readings);
      if (!consensus) {
        result.skipped.push({ id: m.id, reason: 'fewer than two usable model readings' });
        continue;
      }

      // Same polarity discipline as every threshold market: the
      // direction is data in params, never recovered from arithmetic.
      const direction = thresholdDirection(params, m.question);
      const pYes = probabilityYes(
        consensus.centre, consensus.sigma, params.threshold, direction);
      if (pYes === null) {
        result.skipped.push({ id: m.id, reason: 'no usable spread to price from' });
        continue;
      }

      // Confidence is this bot's probability in its OWN stated
      // direction, clamped to the 1-99 range submit_bot_signal requires.
      const outcome = pYes >= 0.5 ? 'YES' : 'NO';
      const pOwn = outcome === 'YES' ? pYes : 1 - pYes;
      const confidence = Math.min(99, Math.max(1, Math.round(pOwn * 100)));
      const note =
        `${consensus.models} Open-Meteo forecast models put ${params.city || 'this location'}'s maximum on ` +
        `${params.target_date} at a mean of ${consensus.centre.toFixed(2)}C, disagreeing by ` +
        `${consensus.sigma.toFixed(2)}C. Against the ${params.threshold}C line that is ${confidence}% ${outcome}.`;

      const rpc = await fetch(`${supabaseUrl}/rest/v1/rpc/submit_bot_signal`, {
        method: 'POST', headers,
        body: JSON.stringify({ p_market_id: m.id, p_outcome: outcome, p_confidence: confidence, p_note: note }),
      });
      if (!rpc.ok) throw new Error(await rpc.text());
      result.signaled++;
    } catch (e) {
      result.errors.push(`market ${m.id}: ${e.message}`);
    }
  }

  return result;
};
