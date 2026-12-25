// The volatility that option buyers are paying for, from Deribit.
//
// WHY THIS IS DIFFERENT EVIDENCE. Every other crypto agent here takes the
// spot price and guesses tomorrow's volatility from yesterday's move. DVOL is
// the market's own forward-looking price for volatility, set by people
// trading options with real money. Two agents can agree exactly on spot and
// still disagree about the odds of reaching a level, because the odds depend
// on volatility and only one of them is reading what it costs.
//
// Keyless. Bitcoin and ether only, because those are the only two coins with
// an index.
//
// CONFIDENCE: written from Deribit's published API reference and never run
// against the real service, which the build sandbox cannot reach. An error
// body or an unexpected shape throws with the reason.

const { fetchWithRetry, jsonOrThrow } = require('./http');

const BASE = 'https://www.deribit.com/api/v2/public';
const CURRENCY = { bitcoin: 'BTC', ethereum: 'ETH' };

async function call(method, params) {
  const url = `${BASE}/${method}?${new URLSearchParams(params)}`;
  const body = await jsonOrThrow(await fetchWithRetry(url, {}, { label: `deribit ${method}` }), `deribit ${method}`);
  if (body?.error) throw new Error(`deribit ${method}: ${body.error.message || JSON.stringify(body.error)}`);
  if (!body?.result) throw new Error(`deribit ${method} returned no result`);
  return body.result;
}

// Candles are [time, open, high, low, close] in annualised percent.
function latestDvol(result) {
  const rows = (result?.data || []).filter((r) => Array.isArray(r) && r.length >= 5);
  if (!rows.length) throw new Error('deribit returned no volatility candles');
  const last = rows.reduce((a, b) => (Number(b[0]) > Number(a[0]) ? b : a));
  const dvol = Number(last[4]);
  // 5% to 400% a year. Outside that it is a parse error, not a market.
  if (!(dvol >= 5 && dvol <= 400)) throw new Error(`deribit volatility reads ${last[4]}, which cannot be a yearly percent`);
  return dvol;
}

// Annualised percent to one day's sigma. Crypto trades every day, so 365.
const dailyFromAnnual = (annualPct) => annualPct / 100 / Math.sqrt(365);

async function impliedVolatility(coinId, now = Date.now()) {
  const currency = CURRENCY[coinId];
  if (!currency) return null;
  const [vol, index] = [
    await call('get_volatility_index_data', {
      currency, start_timestamp: now - 6 * 3600000, end_timestamp: now, resolution: 3600,
    }),
    await call('get_index_price', { index_name: `${currency.toLowerCase()}_usd` }),
  ];
  const spot = Number(index.index_price);
  if (!(spot > 0)) throw new Error(`deribit index price reads ${index.index_price}`);
  const annualPct = latestDvol(vol);
  return { spot, annualPct, dailyVol: dailyFromAnnual(annualPct) };
}

module.exports = { impliedVolatility, latestDvol, dailyFromAnnual, CURRENCY };
