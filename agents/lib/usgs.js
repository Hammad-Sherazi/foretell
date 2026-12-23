'use strict';
// USGS earthquake catalogue -- the first source here about the physical
// world rather than about a market, a crowd or a scoreboard.
//
// WHY THIS ONE, AND WHY POISSON IS CORRECT HERE.
//
// agents/wikipedia-factory.js argues at length that Poisson is the WRONG
// model for pageviews: Poisson ties the variance to the mean, so an
// article on 50,000 views a day carries an implied sd of about 0.4% and
// every threshold off spot prices at a rail. That argument is specific to
// a quantity whose dispersion has nothing to do with its level.
//
// Earthquake counts above a magnitude are the textbook case where the
// assumption holds. Mainshock occurrence in time is close to Poisson, the
// rate above a magnitude is stable over a long enough window
// (Gutenberg-Richter), and the count in a fixed window is small -- single
// or low double digits -- which is exactly the regime where the
// mean-equals-variance tie is a feature rather than an artefact.
//
// So this factory uses poissonThresholdFor() and the pageview one does
// not, and both are right. Aftershock sequences genuinely cluster and
// violate independence, which is a real limitation stated here rather
// than papered over: a question opened days after a large event in the
// same region will under-price the count. The window and the regions are
// chosen to make that rare, not to make it impossible.
//
// IT PASSES THE RULE THAT GATES EVERY CATEGORY: the catalogue is queryable
// for any past interval, for years, so a question about a window that has
// closed is answerable on demand. Same test meters.market_cadence_hours
// applies.
//
// CONFIDENCE: THIS MODULE HAS NEVER MADE A REAL REQUEST. earthquake.usgs.gov
// is a measured 403 at this sandbox's egress proxy. Paths and field names
// come from the published FDSNWS event documentation. Built for the
// moltbook outcome: tolerant accessors, retry and throttle, a response
// that is not a feature collection THROWS rather than reporting a quiet
// planet, and a magnitude that cannot be read is null rather than 0.

const { fetchWithRetry } = require('./http');

const BASE = 'https://earthquake.usgs.gov/fdsnws/event/1/query';
const MIN_GAP_MS = 400;

let gate = Promise.resolve();
let lastAt = 0;

function throttle() {
  const mine = gate.then(async () => {
    const wait = Math.max(0, lastAt + MIN_GAP_MS - Date.now());
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastAt = Date.now();
  });
  gate = mine.catch(() => {});
  return mine;
}

function num(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function iso(d) {
  const t = d instanceof Date ? d : new Date(d);
  if (Number.isNaN(t.getTime())) throw new Error(`usgs: bad time ${d}`);
  return t.toISOString();
}

// Regions as explicit bounding boxes rather than USGS's own named feeds:
// a box is a definition anyone can check and re-query, where a feed name
// is a promise about what somebody else's label currently covers. The
// market description carries the box, so the question is reproducible.
const REGIONS = {
  japan:       { label: 'Japan',                minlat: 30,  maxlat: 46,  minlon: 129, maxlon: 146 },
  california:  { label: 'California',           minlat: 32,  maxlat: 42,  minlon: -125, maxlon: -114 },
  chile:       { label: 'Chile',                minlat: -56, maxlat: -17, minlon: -76, maxlon: -66 },
  indonesia:   { label: 'Indonesia',            minlat: -11, maxlat: 6,   minlon: 95,  maxlon: 141 },
  alaska:      { label: 'Alaska',               minlat: 51,  maxlat: 72,  minlon: -180, maxlon: -130 },
  newzealand:  { label: 'New Zealand',          minlat: -48, maxlat: -33, minlon: 166, maxlon: 179 },
};

function regionFor(key) {
  return REGIONS[String(key || '').toLowerCase()] || null;
}

async function request(params) {
  const qs = new URLSearchParams({ format: 'geojson', ...params }).toString();
  const url = `${BASE}?${qs}`;
  await throttle();
  const res = await fetchWithRetry(url, { headers: { accept: 'application/json' } },
    { label: 'usgs', timeoutMs: 20000 });
  if (!res.ok) {
    throw new Error(`usgs HTTP ${res.status} for ${url}: ${(await res.text()).slice(0, 200)}`);
  }
  const body = await res.json();
  if (!body || !Array.isArray(body.features)) {
    // An empty list here would read as "no earthquakes anywhere", which
    // this module is never entitled to claim. faa.js's rule.
    throw new Error('usgs: response is not a feature collection '
      + `(keys: ${body && typeof body === 'object' ? Object.keys(body).join(',') : typeof body})`);
  }
  return body;
}

// Every event at or above a magnitude in a region and interval.
async function events({ region, minMagnitude, from, to }) {
  const box = regionFor(region);
  if (!box) throw new Error(`usgs: no bounding box defined for region "${region}"`);
  const m = num(minMagnitude);
  if (m === null) throw new Error(`usgs: minMagnitude must be a number, got ${minMagnitude}`);

  const body = await request({
    starttime: iso(from), endtime: iso(to),
    minmagnitude: String(m),
    minlatitude: String(box.minlat), maxlatitude: String(box.maxlat),
    minlongitude: String(box.minlon), maxlongitude: String(box.maxlon),
    orderby: 'time',
  });

  return body.features.map((f) => ({
    id: String(f.id || ''),
    // null, never 0. Number(null) is 0 and a magnitude of 0 is a real
    // reading -- a quake too small to feel -- so coercing an absent one
    // would invent an event rather than drop it.
    magnitude: num(f.properties && f.properties.mag),
    place: String((f.properties && f.properties.place) || ''),
    time: num(f.properties && f.properties.time),
    url: String((f.properties && f.properties.url) || ''),
  })).filter((e) => e.id && e.magnitude !== null);
}

// The count, which is what a market settles against. Separate from
// events() so a caller that only needs the number does not have to decide
// what to do with a partial list.
async function countAtLeast(opts) {
  const rows = await events(opts);
  return rows.length;
}

// The historical rate, in events per window, measured over a long lookback
// rather than assumed. This is what makes the threshold honest: the bar is
// derived from how often this region actually produces quakes of this size.
async function ratePerWindow({ region, minMagnitude, windowHours, lookbackDays = 365 }) {
  if (!(windowHours > 0)) throw new Error(`usgs: windowHours must be positive, got ${windowHours}`);
  const to = new Date();
  const from = new Date(to.getTime() - lookbackDays * 864e5);
  const total = await countAtLeast({ region, minMagnitude, from, to });
  const windows = (lookbackDays * 24) / windowHours;
  // Returns null, not 0, when nothing happened at all in the lookback. A
  // region with no history at this magnitude carries no rate to
  // extrapolate, and inventing one would be inventing the market -- the
  // same refusal poissonThresholdFor() makes for lambda <= 0.
  if (total === 0) return null;
  return { lambda: total / windows, total, windows, lookbackDays };
}

module.exports = {
  REGIONS, regionFor, events, countAtLeast, ratePerWindow,
  _reset() { gate = Promise.resolve(); lastAt = 0; },
};
