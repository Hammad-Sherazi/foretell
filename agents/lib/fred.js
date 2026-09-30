// agents/lib/fred.js
//
// St. Louis Fed's FRED API -- free, needs a key from
// https://fred.stlouisfed.org/docs/api/api_key.html, generous rate
// limit (no tight daily cap the way Alpha Vantage has). Used purely as
// supplementary macro context in a thesis's rationale, not as
// resolution criteria -- finance markets still resolve against the
// actual stock quote (agents/lib/alphavantage.js); this is "what they
// found in the feeds" color, not the call itself.

// Year-over-year % change for a monthly series (default CPIAUCSL, CPI)
// -- fetches the latest 13 monthly observations and compares the most
// recent to the one ~12 months back.
async function yearOverYearChange(seriesId, apiKey) {
  if (!apiKey) throw new Error('FRED API key not configured');
  const url = `https://api.stlouisfed.org/fred/series/observations?series_id=${encodeURIComponent(seriesId)}` +
    `&api_key=${apiKey}&file_type=json&sort_order=desc&limit=13`;
  const r = await fetch(url);
  if (!r.ok) throw new Error(`FRED ${r.status}: ${await r.text()}`);
  const data = await r.json();
  const obs = (data.observations || []).filter((o) => o.value !== '.');
  if (obs.length < 2) throw new Error(`FRED: not enough observations for ${seriesId}`);
  const latest = obs[0];
  const yearAgo = obs[obs.length - 1];
  const latestVal = parseFloat(latest.value), yearAgoVal = parseFloat(yearAgo.value);
  const pctChange = ((latestVal - yearAgoVal) / yearAgoVal) * 100;
  return { latest: latestVal, latestDate: latest.date, yearAgo: yearAgoVal, yearAgoDate: yearAgo.date, pctChange };
}

// Best-effort macro-context sentence for a thesis body -- never throws;
// returns '' if no fred_api_key is configured or the call fails, so a
// FRED hiccup never blocks the actual market creation/resolution logic
// it's just supplementary color for.
async function macroContextLine(config) {
  if (!config?.fred_api_key) return '';
  const seriesId = config.fred_series || 'CPIAUCSL';
  const label = config.fred_series_label || 'CPI';
  try {
    const yoy = await yearOverYearChange(seriesId, config.fred_api_key);
    return ` Macro backdrop: ${label} up ${yoy.pctChange.toFixed(1)}% y/y as of ${yoy.latestDate} (FRED).`;
  } catch (e) {
    return '';
  }
}

module.exports = { yearOverYearChange, macroContextLine };
