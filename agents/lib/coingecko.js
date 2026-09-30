// agents/lib/coingecko.js
//
// CoinGecko's public simple-price endpoint -- free, no API key, generous
// rate limit for the volume this needs (a couple of calls per hourly
// orchestrator run). https://www.coingecko.com/en/api/documentation

const { fetchWithRetry } = require('./http');

async function currentPrice(coinId, vsCurrency = 'usd') {
  const r = await fetch(
    `https://api.coingecko.com/api/v3/simple/price?ids=${encodeURIComponent(coinId)}&vs_currencies=${vsCurrency}`
  );
  if (!r.ok) throw new Error(`CoinGecko ${r.status}: ${await r.text()}`);
  const data = await r.json();
  const price = data?.[coinId]?.[vsCurrency];
  if (typeof price !== 'number') throw new Error(`CoinGecko: no ${vsCurrency} price for ${coinId}`);
  return price;
}

// Same endpoint, plus the real 24h change CoinGecko already computes
// server-side -- no second call, no client-side history tracking. Added
// for the momentum disposition (agents/lib/dispositions.js), which needs
// a real "which way is this actually moving" figure rather than
// remembering a previous run's own read.
async function priceWithChange(coinId, vsCurrency = 'usd') {
  const r = await fetch(
    `https://api.coingecko.com/api/v3/simple/price?ids=${encodeURIComponent(coinId)}&vs_currencies=${vsCurrency}&include_24hr_change=true`
  );
  if (!r.ok) throw new Error(`CoinGecko ${r.status}: ${await r.text()}`);
  const data = await r.json();
  const price = data?.[coinId]?.[vsCurrency];
  const changeKey = `${vsCurrency}_24h_change`;
  const change24hPct = data?.[coinId]?.[changeKey];
  if (typeof price !== 'number') throw new Error(`CoinGecko: no ${vsCurrency} price for ${coinId}`);
  return { price, change24hPct: typeof change24hPct === 'number' ? change24hPct : null };
}

// Several coins in ONE request, which the simple-price endpoint has
// always supported via a comma-separated ids list.
//
// Added for api/crypto-ticker.js. The homepage ticker used to call
// CoinGecko straight from the browser, once per page load, from every
// visitor's own IP -- three coins' worth of data that is identical for
// everyone and moves slowly. Server-side and batched, the whole site
// makes one request a minute instead.
//
// Retried, unlike the two single-coin helpers above: this one serves web
// traffic rather than an hourly agent, so a transient 502 is a blank
// ticker in front of a real person rather than a line in a log nobody
// reads until tomorrow.
async function pricesWithChange(coinIds, vsCurrency = 'usd') {
  const ids = (Array.isArray(coinIds) ? coinIds : [coinIds]).filter(Boolean);
  if (ids.length === 0) return {};

  const r = await fetchWithRetry(
    `https://api.coingecko.com/api/v3/simple/price?ids=${encodeURIComponent(ids.join(','))}` +
    `&vs_currencies=${vsCurrency}&include_24hr_change=true`,
    {},
    { label: 'CoinGecko simple/price', attempts: 3, baseDelayMs: 400 }
  );
  if (!r.ok) throw new Error(`CoinGecko ${r.status}: ${(await r.text()).slice(0, 160)}`);

  const data = await r.json();
  const changeKey = `${vsCurrency}_24h_change`;
  const out = {};
  for (const id of ids) {
    const price = data?.[id]?.[vsCurrency];
    // A coin CoinGecko does not know about comes back missing rather
    // than zero. Reporting it as null keeps "we have no price" distinct
    // from "the price is nothing", which the ticker renders differently.
    out[id] = typeof price === 'number'
      ? { price, change24hPct: typeof data[id][changeKey] === 'number' ? data[id][changeKey] : null }
      : null;
  }
  return out;
}

module.exports = { currentPrice, priceWithChange, pricesWithChange };
