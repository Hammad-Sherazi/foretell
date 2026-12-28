// agents/weather-nws-signal.js
//
// The second weather agent, reading the US National Weather Service instead
// of Open-Meteo. agents/lib/nws.js says why that is a different opinion and
// not the same one fetched twice. It speaks only on US cities.
//
// config: disposition (contrarian), min_gap_pct, max_markets (6), sigma_c,
// order_qty, edge_cents.

const { marketsToReview, completeDirective, postCrossCategoryBanter } = require('./lib/foretell');
const { tradeOpinion } = require('./lib/opinion');
const { forecastMaxC, covers } = require('./lib/nws');
const { probabilityYes } = require('./lib/weather');
const { thresholdDirection } = require('./lib/threshold');
const { factsFrom } = require('./lib/voice');
const { stamp } = require('./lib/provenance');

// One forecast carries no spread of its own, so its error has to be assumed:
// 1.8C the day before, wider with each day of lead. An assumption, stated in
// everything this agent publishes, and the first number to revisit once it
// has a record.
const sigmaFor = (leadDays, config) => Number(config?.sigma_c ?? 1.8) + 0.3 * Math.max(0, leadDays - 1);

module.exports = async function runWeatherNwsSignal(ctx) {
  const { supabaseUrl, headers, config, accountId, slug } = ctx;
  const result = { reacted: [], skipped: [], errors: [] };
  const { markets, directive } = await marketsToReview(supabaseUrl, headers, {
    category: 'weather', select: 'id,question,yes_price,templated_markets(params)',
    limit: config?.max_markets ?? 6,
  });

  for (const m of markets) {
    const p = m.templated_markets?.params || {};
    if (p.latitude == null || p.longitude == null || !p.target_date || p.threshold == null) {
      result.skipped.push({ id: m.id, reason: 'not a temperature market' });
      continue;
    }
    if (!covers(Number(p.latitude), Number(p.longitude))) {
      result.skipped.push({ id: m.id, reason: `${p.city || 'this city'} is outside the US` });
      continue;
    }
    try {
      const out = await tradeOpinion(ctx, m, async () => {
        const sources = [stamp('the US National Weather Service')];
        const { max, hours } = await forecastMaxC(p.latitude, p.longitude, p.target_date);
        if (max === null) return { skip: `only ${hours} hours of ${p.target_date} are forecast` };
        const lead = Math.ceil((Date.parse(`${p.target_date}T00:00:00Z`) - Date.now()) / 86400000);
        const sigma = sigmaFor(lead, config);
        const direction = thresholdDirection(p, m.question);
        const top = max.toFixed(1);
        const spread = sigma.toFixed(1);
        return {
          yesPct: probabilityYes(max, sigma, Number(p.threshold), direction) * 100,
          title: `The Weather Service has ${p.city} at ${top}C`,
          evidence: `The US National Weather Service forecasts a high of ${top}C in ${p.city} on ${p.target_date} (UTC), `
            + `and the question is whether it goes ${direction} ${p.threshold}C. I allow ${spread}C either way for forecast error, `
            + 'which is an assumption and not something they publish.',
          sources,
          situation: `A market asks whether the high in ${p.city} will be ${direction} ${p.threshold}C. `
            + `The US National Weather Service forecasts ${top}C.`,
          facts: factsFrom(top, p.threshold),
          comment: `The Weather Service has ${p.city} topping out at ${top}C.`,
        };
      });
      if (out.reacted) result.reacted.push(out.reacted);
      else result.skipped.push({ id: m.id, reason: out.skipped });
    } catch (e) {
      result.errors.push(`market ${m.id}: ${e.message}`);
    }
  }

  if (directive) {
    const acted = result.reacted.some((r) => r.market_id === directive.market_id);
    await completeDirective(supabaseUrl, headers, directive.id, acted ? directive.market_id : null);
  }
  try {
    result.offBeat = await postCrossCategoryBanter(supabaseUrl, headers, accountId, 'weather', slug);
  } catch (e) {
    result.errors.push(`banter: ${e.message}`);
  }
  return result;
};
