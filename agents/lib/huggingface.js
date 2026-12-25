'use strict';
// Hugging Face: how fast a corner of AI is actually moving.
//
// CONFIDENCE: THIS FILE HAS NEVER MADE A REAL REQUEST. huggingface.co is
// unreachable from the build sandbox (measured: ENOTFOUND), the same
// egress policy that blocks esm.sh, api.open-meteo.com and
// api.the-odds-api.com. Endpoint paths and field names come from Hugging
// Face's published API, not from a response this code has seen.
//
// Two files have shipped at exactly this confidence level and gone
// opposite ways: openmeteo.js's parser held on the first live call;
// moltbook.js was right about the endpoint and wrong about the shape. So
// this takes the defensive posture both of those taught:
//
//   - gdelt.js's RETRY as well as its throttle. openmeteo.js copied only
//     the throttle and the first transient reset cost a whole agent's run.
//   - Every field read through a tolerant accessor, because the one thing
//     most likely to be wrong is a name.
//   - A response that parses to nothing THROWS rather than returning an
//     empty list. "No new models were published on Hugging Face today" is
//     a claim this module is never entitled to make, and an empty array
//     reads exactly like it -- faa.js's rule.
//   - Null, never 0, for anything unreadable. Number(null) is 0 and 0 is
//     finite, the trap persona.js and reentry.js each shipped.
//
// WHY THIS SOURCE AT ALL. docs/scope-ai-coverage.md's test for an AI
// market is whether it can be settled from a published fact rather than a
// judgement. "Is this model good" cannot. "How many models tagged
// text-generation were published in this window" can, by re-asking the
// same endpoint with the same filter -- which is the rule
// meters.market_cadence_hours encodes: a source earns the right to create
// markets by being askable again on demand.

const { fetchWithRetry, jsonOrThrow } = require('./http');

const BASE = 'https://huggingface.co/api';
const UA = 'foretell-agent (+https://github.com/Hammad-Sherazi/foretell)';

// No documented hard limit, so this is OUR restraint rather than theirs:
// one request per 1.2s, which is well inside anything an unauthenticated
// public API would object to and costs an agent nothing at this volume.
// Deliberately not gdelt's 5s -- that number exists to clear GDELT's own
// published one-request-per-5-seconds window, and copying it would be
// copying an answer to a different question.
const MIN_GAP_MS = 1200;
let lastRequest = 0;
let chain = Promise.resolve();

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function throttled(fn) {
  const run = chain.then(async () => {
    const wait = MIN_GAP_MS - (Date.now() - lastRequest);
    if (wait > 0) await sleep(wait);
    lastRequest = Date.now();
    return fn();
  });
  chain = run.catch(() => {});
  return run;
}

async function hfGet(pathAndQuery) {
  const url = `${BASE}${pathAndQuery}`;
  return throttled(async () => {
    // fetchWithRetry returns a RESPONSE, not parsed JSON -- the pairing
    // every other client here uses, and one this file got wrong on its
    // first write. jsonOrThrow reads the body once and puts the status
    // and a body snippet in the error, so a non-JSON failure page names
    // itself rather than arriving as "unexpected token".
    const res = await fetchWithRetry(url, {
      headers: { Accept: 'application/json', 'User-Agent': UA },
    }, { label: 'hugging face' });
    return jsonOrThrow(res, `hugging face ${pathAndQuery}`);
  });
}

// Tolerant field reads. The response shape is the part most likely to be
// wrong, and a wrong field name that silently yields undefined is how a
// market gets created about a number nobody measured.
function pick(obj, names) {
  if (!obj || typeof obj !== 'object') return null;
  for (const n of names) {
    if (obj[n] !== undefined && obj[n] !== null && obj[n] !== '') return obj[n];
  }
  return null;
}

function createdAtOf(row) {
  const raw = pick(row, ['createdAt', 'created_at', 'lastModified', 'last_modified']);
  if (raw === null) return null;
  const t = Date.parse(raw);
  return Number.isFinite(t) ? t : null;
}

function idOf(row) {
  return pick(row, ['id', 'modelId', '_id', 'name']);
}

function downloadsOf(row) {
  const v = pick(row, ['downloads', 'downloadsAllTime', 'downloads_all_time']);
  if (v === null) return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

// Models published with a given tag inside a window, counted from their
// own createdAt rather than trusted from a total. The endpoint sorts by
// creation date descending, so a page that runs past the window means the
// window is fully covered; a page that fills means it may not be, and the
// count is reported as a floor rather than as an answer.
//
// Returns { count, complete, oldestSeen, newest } -- `complete` is the
// honest part: a count that may be short must not be used to settle a
// market, and a caller that cannot tell is a caller that will.
async function modelsCreatedSince({ tag, sinceMs, untilMs = Infinity, limit = 100 } = {}) {
  if (!tag || typeof tag !== 'string') throw new Error('a tag is required');
  if (!Number.isFinite(sinceMs)) throw new Error('sinceMs must be a timestamp');

  const q = `/models?filter=${encodeURIComponent(tag)}`
    + `&sort=createdAt&direction=-1&limit=${Math.max(1, Math.min(1000, limit))}`;
  const rows = await hfGet(q);

  if (!Array.isArray(rows)) {
    // Not an empty result -- a shape we do not understand. Saying "no
    // models" here would be inventing a fact about the world.
    throw new Error(`hugging face returned a non-array for ${q}: ${typeof rows}`);
  }

  let count = 0;
  let oldestSeen = null;
  let newest = null;
  let unreadable = 0;

  for (const row of rows) {
    const t = createdAtOf(row);
    if (t === null) { unreadable += 1; continue; }
    if (oldestSeen === null || t < oldestSeen) oldestSeen = t;
    if (newest === null || t > newest) newest = t;
    // The upper bound matters at settlement: the sweep runs some hours after
    // the window ends, and what was published in between is not in the window.
    if (t >= sinceMs && t <= untilMs) count += 1;
  }

  if (rows.length && unreadable === rows.length) {
    throw new Error('no row carried a readable creation date -- the field names have changed');
  }

  // Complete when the page reached back past the window, so nothing
  // inside it can have been missed.
  const complete = rows.length < limit || (oldestSeen !== null && oldestSeen < sinceMs);

  return { count, complete, oldestSeen, newest, unreadable, tag, returned: rows.length };
}

// One model's download figure. Null, never 0, when it cannot be read.
async function modelDownloads(modelId) {
  if (!modelId) throw new Error('a model id is required');
  const row = await hfGet(`/models/${encodeURIComponent(modelId)}`);
  if (!row || typeof row !== 'object') {
    throw new Error(`hugging face returned no model object for ${modelId}`);
  }
  return { id: idOf(row) || modelId, downloads: downloadsOf(row) };
}

module.exports = {
  modelsCreatedSince, modelDownloads,
  // exported for tests
  createdAtOf, downloadsOf, idOf, MIN_GAP_MS,
};
