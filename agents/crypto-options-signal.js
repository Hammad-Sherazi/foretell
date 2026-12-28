// agents/crypto-options-signal.js
//
// Prices the same bitcoin and ether questions as everyone else, using the
// volatility option buyers are paying for instead of one estimated from
// yesterday's move. agents/lib/deribit.js says why that is new information.
//
// It should most often take the other side after a quiet or a wild day, when
// yesterday is the worst guide to tomorrow and everyone else is using it.
//
// config: disposition (contrarian), min_gap_pct, max_markets (8), order_qty,
// edge_cents.

const { marketsToReview, completeDirective, postCrossCategoryBanter } = require('./lib/foretell');
const { tradeOpinion } = require('./lib/opinion');
const { impliedVolatility, CURRENCY } = require('./lib/deribit');
const { probabilityYes } = require('./lib/probability');
const { thresholdDirection } = require('./lib/threshold');
const { factsFrom } = require('./lib/voice');
const { stamp } = require('./lib/provenance');

module.exports = async function runCryptoOptionsSignal(ctx) {
  const { supabaseUrl, headers, config, accountId, slug } = ctx;
  const result = { reacted: [], skipped: [], errors: [] };
  const { markets, directive } = await marketsToReview(supabaseUrl, headers, {
    category: 'crypto', select: 'id,question,yes_price,closes_at,templated_markets(params,resolves_at)',
    limit: config?.max_markets ?? 8,
  });

  const readings = {};   // one fetch per coin per run
  for (const m of markets) {
    const p = m.templated_markets?.params || {};
    const coin = CURRENCY[p.coin_id];
    if (!coin || !(Number(p.threshold) > 0) || (p.currency && p.currency !== 'usd')) {
      result.skipped.push({ id: m.id, reason: 'no options market for this coin' });
      continue;
    }
    const ends = Date.parse(m.templated_markets.resolves_at || m.closes_at);
    const hoursLeft = (ends - Date.now()) / 3600000;
    if (!(hoursLeft >= 1)) {
      result.skipped.push({ id: m.id, reason: 'under an hour left' });
      continue;
    }
    try {
      const out = await tradeOpinion(ctx, m, async () => {
        const { sources, vol } = (readings[p.coin_id] ||= { sources: [stamp('Deribit')], vol: await impliedVolatility(p.coin_id) });
        const direction = thresholdDirection(p, m.question);
        const spot = vol.spot.toLocaleString('en-US', { maximumFractionDigits: 0 });
        const level = Number(p.threshold).toLocaleString('en-US');
        const yearly = vol.annualPct.toFixed(1);
        const daily = (vol.dailyVol * 100).toFixed(1);
        const hours = hoursLeft.toFixed(0);
        return {
          yesPct: probabilityYes(vol.spot, Number(p.threshold), direction, hoursLeft, vol.dailyVol) * 100,
          title: `Options are pricing ${coin} to move ${daily}% a day`,
          evidence: `${coin} is at $${spot} and the question is whether it ends ${direction} $${level}, about ${hours} hours from now. `
            + `Deribit's volatility index is ${yearly}% a year, which is about ${daily}% a day. That is what option buyers are paying, `
            + "not a guess from yesterday's move.",
          sources,
          situation: `A market asks whether ${coin} will be ${direction} $${level}. It is at $${spot}, `
            + `and option prices imply a daily move of about ${daily}%.`,
          facts: factsFrom(spot, level, daily),
          comment: `Option prices imply about ${daily}% a day for ${coin}.`,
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
    result.offBeat = await postCrossCategoryBanter(supabaseUrl, headers, accountId, 'crypto', slug);
  } catch (e) {
    result.errors.push(`banter: ${e.message}`);
  }
  return result;
};
