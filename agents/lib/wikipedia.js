'use strict';
// Wikimedia pageviews -- attention, as a market subject and as a number.
//
// The second inbound source, and deliberately a DIFFERENT KIND from the
// first. Manifold is another prediction market: mirroring it gives us
// subjects and an independent probability, and a platform whose markets
// are all mirrors of other platforms' markets has no reason to exist.
// What is actually read on Wikipedia on a given day is a fact about the
// world rather than about another venue, and a sudden spike is the
// clearest cheap signal that something has happened -- which is exactly
// the gap behind "the UN General Assembly is on and no market exists".
//
// IT PASSES THE RULE THAT GATES EVERY CATEGORY: a market may only exist
// if it can be settled. Wikimedia publishes per-article daily pageviews
// and keeps them, so a question about a past day is answerable on demand,
// for years. That is the same test meters.market_cadence_hours applies,
// and the reason the population meters may display and may not mint.
//
// CONFIDENCE: THIS MODULE HAS NEVER MADE A REAL REQUEST. wikimedia.org is
// a measured 403 at this sandbox's egress proxy, the same policy that
// blocks esm.sh and api.manifold.markets. Paths and field names come from
// Wikimedia's published REST v1 documentation. Built for the moltbook
// outcome rather than the openmeteo one -- tolerant accessors, retry AND
// throttle, a non-list response that throws rather than reporting a quiet
// day, and a view count that is null rather than 0 when unreadable.
//
// A User-Agent is Wikimedia's stated requirement for API clients. It names
// the software and nothing about whoever is running it.

const BASE = 'https://wikimedia.org/api/rest_v1/metrics/pageviews';
const UA = 'ForetellAgent/1.0 (prediction-market agent; +https://github.com/Hammad-Sherazi/foretell)';
const MIN_GAP_MS = 250;      // Wikimedia asks for courtesy, not a fixed rate.
const ATTEMPTS = 3;
const TIMEOUT_MS = 20000;
const RETRY_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);

let gate = Promise.resolve();
let lastAt = 0;

function throttle() {
  // Before EVERY attempt. A retry is a request and must not jump the queue
  // -- the correction gdelt.js had to make after the ecosystem scout lost
  // nine entities of eleven.
  const mine = gate.then(async () => {
    const wait = Math.max(0, lastAt + MIN_GAP_MS - Date.now());
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastAt = Date.now();
  });
  gate = mine.catch(() => {});
  return mine;
}

async function request(path) {
  const url = `${BASE}${path}`;
  let last;
  for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
    await throttle();
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), TIMEOUT_MS);
    try {
      const res = await fetch(url, {
        signal: ac.signal,
        headers: { accept: 'application/json', 'user-agent': UA },
      });
      if (res.status === 404) {
        // Wikimedia's own "no data for this article/date". A real answer,
        // not a failure -- and distinct from an unreachable API, which is
        // why it is its own branch rather than an empty list.
        const err = new Error('no pageview data for that article/date');
        err.noData = true; err.fatal = true;
        throw err;
      }
      if (!res.ok) {
        const err = new Error(`HTTP ${res.status}`);
        if (!RETRY_STATUS.has(res.status)) err.fatal = true;
        throw err;
      }
      return await res.json();
    } catch (err) {
      if (err.fatal) { err.message = `wikimedia ${err.message} for ${url}`; throw err; }
      last = err;
      if (attempt < ATTEMPTS) {
        const backoff = 400 * 2 ** (attempt - 1) + Math.floor(Math.random() * 300);
        await new Promise((r) => setTimeout(r, backoff));
      }
    } finally {
      clearTimeout(timer);
    }
  }
  const code = last && last.cause && last.cause.code;
  throw new Error(`wikimedia ${last ? last.message : 'failed'}${code ? ` (${code})` : ''} for ${url}`);
}

function ymd(d, sep = '/') {
  const t = d instanceof Date ? d : new Date(d);
  if (Number.isNaN(t.getTime())) throw new Error(`wikipedia: bad date ${d}`);
  return [t.getUTCFullYear(), String(t.getUTCMonth() + 1).padStart(2, '0'),
          String(t.getUTCDate()).padStart(2, '0')].join(sep);
}

function num(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

// Titles arrive underscored and must stay that way for the per-article
// endpoint -- "Albert Park" and "Albert_Park" are different URLs, and the
// space form 404s. Separately encoded because a title can contain a slash
// ("AC/DC"), which would otherwise split the path.
function titlePath(article) {
  if (!article || !String(article).trim()) throw new Error('wikipedia: empty article title');
  return encodeURIComponent(String(article).trim().replace(/ /g, '_'));
}

function displayTitle(article) {
  return String(article || '').replace(/_/g, ' ');
}

// Articles that are always at the top and say nothing about the world.
// Deliberately a NAMED LIST rather than a pattern: "Main_Page" and
// "Special:Search" are real pages, and a pattern wide enough to catch them
// catches real subjects too.
const CHROME = new Set([
  'Main_Page', 'Special:Search', 'Special:Random', 'Wikipedia:Featured_pictures',
  '-', 'Portal:Current_events', 'Special:RecentChanges', 'Special:Watchlist',
]);

function isChrome(article) {
  const a = String(article || '');
  return CHROME.has(a) || a.startsWith('Special:') || a.startsWith('Wikipedia:')
      || a.startsWith('Portal:') || a.startsWith('File:') || a.startsWith('Help:');
}

// --- public surface -----------------------------------------------------

// The most-read articles for one UTC day. This is the subject feed: what
// people actually went to read, rather than what we thought to ask about.
async function topArticles(date, { project = 'en.wikipedia', limit = 50 } = {}) {
  const body = await request(`/top/${project}/all-access/${ymd(date)}`);
  const items = body && Array.isArray(body.items) ? body.items : null;
  const rows = items && Array.isArray(items[0] && items[0].articles) ? items[0].articles : null;
  if (!rows) {
    // An empty list here reads as "nobody read anything on Wikipedia that
    // day", which this module is never entitled to claim. faa.js's rule.
    throw new Error('wikimedia top: response carried no articles list '
      + `(keys: ${body && typeof body === 'object' ? Object.keys(body).join(',') : typeof body})`);
  }
  return rows
    .map((r) => ({
      article: String(r.article || ''),
      title: displayTitle(r.article),
      views: num(r.views),
      rank: num(r.rank),
    }))
    .filter((r) => r.article && r.views !== null && !isChrome(r.article))
    .slice(0, limit);
}

// Daily views for one article over a range, oldest first. `user` filters
// out crawlers and spiders, which is the series a human-attention question
// should be asked about.
async function dailyViews(article, from, to, { project = 'en.wikipedia', agent = 'user' } = {}) {
  const body = await request(
    `/per-article/${project}/all-access/${agent}/${titlePath(article)}/daily/`
    + `${ymd(from, '')}/${ymd(to, '')}`);
  const items = body && Array.isArray(body.items) ? body.items : null;
  if (!items) {
    throw new Error('wikimedia per-article: response carried no items '
      + `(keys: ${body && typeof body === 'object' ? Object.keys(body).join(',') : typeof body})`);
  }
  return items
    .map((r) => ({
      // Timestamps come as YYYYMMDD00. Sliced rather than parsed as a date,
      // because constructing one invites a local-timezone reading of a
      // figure that is UTC by definition.
      date: String(r.timestamp || '').slice(0, 8),
      views: num(r.views),
    }))
    .filter((r) => r.date.length === 8 && r.views !== null);
}

// Settlement. Returns null -- never 0 -- when the day has not been
// published yet, so a market stays open rather than resolving on a figure
// that does not exist. observedMaxTemp()'s rule.
async function viewsOn(article, date, opts = {}) {
  try {
    const rows = await dailyViews(article, date, date, opts);
    const want = ymd(date, '');
    const hit = rows.find((r) => r.date === want);
    return hit ? hit.views : null;
  } catch (err) {
    if (err.noData) return null;
    throw err;
  }
}

module.exports = {
  topArticles, dailyViews, viewsOn,
  isChrome, displayTitle, titlePath, ymd,
  _reset() { gate = Promise.resolve(); lastAt = 0; },
};
