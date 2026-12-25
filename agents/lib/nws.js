// The US National Weather Service's own point forecast.
//
// WHY THIS IS A SECOND OPINION AND NOT A SECOND URL. weather-signal.js and
// weather-factory.js both read Open-Meteo, which serves raw model output.
// The NWS forecast is issued by its regional offices: forecasters blend many
// models with local observations and then edit the grid by hand. It can
// disagree with the models it was built from, and that edit is the
// information.
//
// Public domain (17 U.S.C. 105) and keyless. US locations only, so a market
// on London has no reading here and the agent says nothing about it.
//
// CONFIDENCE: written from the published API documentation and never run
// against the real service, which the build sandbox cannot reach. Two calls,
// /points/{lat},{lon} and the forecastGridData URL it returns. Every failure
// throws with the URL, and a shape it does not recognise is an error rather
// than "no data", so a wrong guess shows up in the first run's last_result.

const { fetchWithRetry, jsonOrThrow } = require('./http');

const BASE = 'https://api.weather.gov';
// The service rejects requests with no User-Agent. Deliberately generic.
const HEADERS = { 'User-Agent': 'foretell-agents', Accept: 'application/geo+json' };

// A UTC day with fewer known hours than this may be missing its warmest one.
const MIN_HOURS = 20;

async function getJson(url) {
  return jsonOrThrow(await fetchWithRetry(url, { headers: HEADERS }, { label: `nws ${url}` }), `nws ${url}`);
}

// "2026-12-27T06:00:00+00:00/PT3H" -> the hours it covers, as epoch ms.
function hoursOf(validTime) {
  const [start, duration] = String(validTime || '').split('/');
  const t0 = Date.parse(start);
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:\d+M)?)?$/.exec(duration || '');
  if (!Number.isFinite(t0) || !m) return [];
  const n = Number(m[1] || 0) * 24 + Number(m[2] || 0);
  return Array.from({ length: n }, (_, i) => t0 + i * 3600000);
}

// The forecast maximum over one UTC day, which is the day the market settles
// on. The service's own maxTemperature is a LOCAL daytime figure, so it is
// not used: in Denver the two days differ by seven hours.
function maxForUtcDay(temperature, isoDate) {
  if (!Array.isArray(temperature?.values)) throw new Error('nws grid has no temperature series');
  const uom = String(temperature.uom || '');
  if (!/deg[CF]$/.test(uom)) throw new Error(`nws temperature is in "${uom}", expected degC or degF`);
  let max = null;
  const hours = new Set();
  for (const { validTime, value } of temperature.values) {
    // Number(null) is 0, a real temperature. A missing value is dropped.
    if (value === null || value === undefined || !Number.isFinite(Number(value))) continue;
    for (const t of hoursOf(validTime)) {
      if (new Date(t).toISOString().slice(0, 10) !== isoDate) continue;
      hours.add(t);
      if (max === null || Number(value) > max) max = Number(value);
    }
  }
  if (hours.size < MIN_HOURS) return { max: null, hours: hours.size };
  return { max: /F$/.test(uom) ? (max - 32) * 5 / 9 : max, hours: hours.size };
}

async function forecastMaxC(latitude, longitude, isoDate) {
  const point = await getJson(`${BASE}/points/${latitude},${longitude}`);
  const gridUrl = point?.properties?.forecastGridData;
  if (!gridUrl || !String(gridUrl).startsWith(`${BASE}/`)) {
    throw new Error(`nws returned no forecast grid for ${latitude},${longitude}`);
  }
  const grid = await getJson(gridUrl);
  return maxForUtcDay(grid?.properties?.temperature, isoDate);
}

// The contiguous US, roughly. Checked before any request so a market on
// Berlin costs nothing.
const covers = (lat, lon) => lat >= 24 && lat <= 50 && lon >= -125 && lon <= -66;

module.exports = { forecastMaxC, maxForUtcDay, hoursOf, covers, MIN_HOURS };
