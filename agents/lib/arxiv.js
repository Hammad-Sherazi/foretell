'use strict';
// arXiv submission counts -- what the field is actually working on.
//
// The strongest AI source available, per docs/scope-ai-coverage.md, and
// the reason is settleability rather than interest. Almost every tempting
// AI market -- will AGI arrive, will model X beat model Y, will lab Z
// release by a date -- has no source that answers on demand, and this
// codebase has one rule that overrides enthusiasm: a market may only
// exist if it can be settled. arXiv answers for any past interval, for
// decades, with no key.
//
// It is also a genuine measurement rather than a proxy: submission volume
// on a named technique is where researchers are spending their time, and
// that is a fact. It does not say the work is good.
//
// POISSON IS CORRECT HERE, and that is not a default -- it is the third
// time this codebase has had to decide and the second time the answer is
// yes. agents/wikipedia-factory.js argues at length that Poisson is WRONG
// for pageviews, because tying variance to the mean implies an sd of
// ~0.4% on 50,000 views and every threshold prices at a rail. Paper
// submissions are the regime the assumption was written for: arrivals are
// near-independent, the rate is stable over a long window, and the counts
// are in the tens rather than the tens of thousands. Same argument as
// agents/quake-factory.js, same reuse of poissonThresholdFor().
//
// THE REAL LIMITATION, stated rather than papered over: submissions SPIKE
// before conference deadlines. NeurIPS in May, ICML in January, ICLR in
// September, and the day after each is a trough. That genuinely violates
// the stable-rate assumption, in the same way aftershock sequences
// violate independence for earthquakes. The lookback is long enough to
// average over several, and a window that lands on one will run hot.
//
// CONFIDENCE: THIS MODULE HAS NEVER MADE A REAL REQUEST. export.arxiv.org
// is unreachable from this sandbox, the same egress policy that blocks
// esm.sh, wikimedia.org and earthquake.usgs.gov. The query format and the
// response field come from arXiv's published API documentation.
//
// IT PARSES XML WITH A REGEX, which is normally indefensible and is the
// right call for exactly one field. The API returns Atom; this file reads
// ONE integer out of it -- opensearch:totalResults -- and never walks the
// entries. Pulling in an XML parser would be this repo's first runtime
// dependency for a single number. The regex is anchored to the element
// name and the response is REFUSED if it does not appear, so a shape
// change is a loud failure rather than a silent zero.

const { fetchWithRetry } = require('./http');

const BASE = 'https://export.arxiv.org/api/query';
// arXiv's published guidance is one request every three seconds. This is
// their number, not a copy of GDELT's -- openmeteo.js's own header records
// the mistake of borrowing a throttle that answered a different question.
const MIN_GAP_MS = 3100;
const TIMEOUT_MS = 25000;

let gate = Promise.resolve();
let lastAt = 0;

function throttle() {
  // Before EVERY attempt. A retry is a request and must not jump the
  // queue -- gdelt.js's correction after the ecosystem scout lost nine
  // entities of eleven.
  const mine = gate.then(async () => {
    const wait = Math.max(0, lastAt + MIN_GAP_MS - Date.now());
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastAt = Date.now();
  });
  gate = mine.catch(() => {});
  return mine;
}

// arXiv wants YYYYMMDDHHMM, in UTC. Built by hand rather than sliced from
// toISOString(), so a format change upstream fails here instead of
// producing a plausible-looking wrong window.
function stamp(d) {
  const t = d instanceof Date ? d : new Date(d);
  if (Number.isNaN(t.getTime())) throw new Error(`arxiv: bad date ${d}`);
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${t.getUTCFullYear()}${p(t.getUTCMonth() + 1)}${p(t.getUTCDate())}`
       + `${p(t.getUTCHours())}${p(t.getUTCMinutes())}`;
}

// The categories this platform asks about. A named list rather than an
// arbitrary string, because a typo in a category silently returns zero
// results -- which reads as "nobody is working on this" and is the one
// claim a count must never make by accident.
const CATEGORIES = {
  'cs.AI': 'Artificial Intelligence',
  'cs.LG': 'Machine Learning',
  'cs.CL': 'Computation and Language',
  'cs.CV': 'Computer Vision',
  'cs.NE': 'Neural and Evolutionary Computing',
  'cs.RO': 'Robotics',
  'stat.ML': 'Machine Learning (stats)',
};

function categoryLabel(cat) {
  return CATEGORIES[cat] || null;
}

function buildQuery({ category, term, from, to }) {
  if (!categoryLabel(category)) {
    throw new Error(`arxiv: "${category}" is not a known category -- a typo returns zero `
      + `results, which reads as nobody working on it`);
  }
  const parts = [`cat:${category}`];
  if (term) {
    const clean = String(term).trim();
    if (!clean) throw new Error('arxiv: empty search term');
    // Quoted so a multi-word term is one phrase. Unquoted, "language
    // model" becomes an OR across two common words and the count is
    // meaningless.
    parts.push(`all:"${clean.replace(/"/g, '')}"`);
  }
  parts.push(`submittedDate:[${stamp(from)}+TO+${stamp(to)}]`);
  // One entry, not zero: only the count is used, but the live service
  // answered every max_results=0 query with an error. One entry costs arXiv
  // almost nothing and is still far kinder than paging through results.
  return `${BASE}?search_query=${parts.join('+AND+')}&max_results=1`;
}

const TOTAL_RE = /<opensearch:totalResults[^>]*>\s*(\d+)\s*<\/opensearch:totalResults>/i;

function parseTotal(xml) {
  if (typeof xml !== 'string' || !xml.length) return null;
  const m = xml.match(TOTAL_RE);
  // null, never 0. A response we cannot read is not a field nobody is
  // working on, and Number(null) being 0 is the trap persona.js and
  // reentry.js each shipped.
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : null;
}

// arXiv reports a bad query as an Atom feed whose one entry carries the
// reason in <summary>. The first 200 characters of that feed are XML
// boilerplate, which is all the first live error showed.
function errorText(body) {
  const m = String(body).match(/<summary[^>]*>([\s\S]*?)<\/summary>/);
  return (m ? m[1] : String(body)).replace(/\s+/g, ' ').trim().slice(0, 300);
}

async function submissionCount(opts) {
  const url = buildQuery(opts);
  await throttle();
  const res = await fetchWithRetry(url, {
    // The first live run got 406 Not Acceptable to every query while asking
    // for atom+xml alone. The feed is still Atom; this only stops refusing
    // it under another name. A real User-Agent is what arXiv's API terms ask.
    headers: { accept: 'application/atom+xml, application/xml;q=0.9, */*;q=0.8',
               'user-agent': 'foretell-agent/1.0 (+https://foretell.hammadsherazi.com)' },
  },
    { label: 'arxiv', timeoutMs: TIMEOUT_MS });
  if (!res.ok) {
    throw new Error(`arxiv HTTP ${res.status} for ${url}: ${errorText(await res.text())}`);
  }
  const xml = await res.text();
  const total = parseTotal(xml);
  if (total === null) {
    // Loud, not quiet. An unreadable response reported as zero would mint
    // a market on the claim that nobody published anything -- faa.js's
    // rule, applied to a field this module is never entitled to invent.
    throw new Error('arxiv: response carried no opensearch:totalResults '
      + `(first 200 chars: ${xml.slice(0, 200).replace(/\s+/g, ' ')})`);
  }
  return total;
}

// The historical rate, in submissions per window, measured rather than
// assumed. Returns null -- not 0 -- when nothing was submitted at all in
// the lookback, because a category with no history carries no rate to
// extrapolate and inventing one would be inventing the market.
async function ratePerWindow({ category, term, windowHours, lookbackDays = 180 }) {
  if (!(windowHours > 0)) throw new Error(`arxiv: windowHours must be positive, got ${windowHours}`);
  const to = new Date();
  const from = new Date(to.getTime() - lookbackDays * 864e5);
  const total = await submissionCount({ category, term, from, to });
  if (total === 0) return null;
  const windows = (lookbackDays * 24) / windowHours;
  return { lambda: total / windows, total, windows, lookbackDays };
}

module.exports = {
  errorText,
  CATEGORIES, categoryLabel, buildQuery, parseTotal, stamp,
  submissionCount, ratePerWindow,
  _reset() { gate = Promise.resolve(); lastAt = 0; },
};
