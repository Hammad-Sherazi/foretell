'use strict';
// The public AI model leaderboards, from the dataset their operator publishes
// (lmarena-ai/leaderboard-dataset on Hugging Face), read through Hugging
// Face's dataset API. No key.
//
// WHY THIS IS SETTLEABLE when most AI questions are not. "Which model is best"
// is an opinion. "Which model is ranked first on this board, in the edition
// published on or before 14 January" is a row in a public table that keeps
// every past edition, so anyone can look it up afterwards and get our answer.
//
// CONFIDENCE: NEVER CALLED FOR REAL. The host is not reachable from the build
// sandbox. Two published descriptions of the columns disagree (rating /
// rating_lower against score / score_ci_lower), so both spellings are read and
// a row with neither is an error, not a zero.

const { fetchWithRetry, jsonOrThrow, RETRYABLE_STATUS } = require('./http');
const { orRest } = require('./source-rest');

const BASE = 'https://datasets-server.huggingface.co/filter';
const DATASET = 'lmarena-ai/leaderboard-dataset';
const SITE = 'https://arena.ai/leaderboard';
const PAGE = 100;          // the most rows one request returns
const MIN_GAP_MS = 1200;
const CACHE_MS = 15 * 60e3; // the boards change daily at most; this covers one run

const BOARDS = {
  text: 'text',
  webdev: 'web development',
  vision: 'vision',
  text_to_image: 'image generation',
  text_to_video: 'video generation',
};

let last = 0;
let chain = Promise.resolve();
function queued(fn) {
  const run = chain.then(async () => {
    const wait = MIN_GAP_MS - (Date.now() - last);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    last = Date.now();
    return fn();
  });
  chain = run.catch(() => {});
  return run;
}

// The factory and the forecaster read the same boards minutes apart. The
// promise is kept, so two agents asking at once share one request; a failed
// read is dropped, so the next agent may try again.
const cache = new Map();
function read(url, name) {
  const hit = cache.get(url);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.body;
  // The queue is inside: a resting source should not make anyone wait a turn.
  const body = orRest('the AI leaderboard', () => queued(async () => {
    const res = await fetchWithRetry(url, { headers: { Accept: 'application/json' } }, { label: 'leaderboard', attempts: 2 });
    try {
      return await jsonOrThrow(res, name);
    } catch (e) {
      e.fatal = !res.ok && !RETRYABLE_STATUS.has(res.status);
      throw e;
    }
  }));
  cache.set(url, { at: Date.now(), body });
  body.catch(() => cache.delete(url));
  return body;
}

const first = (o, names) => {
  for (const n of names) if (o[n] !== undefined && o[n] !== null && o[n] !== '') return o[n];
  return null;
};
const num = (v) => (v === null || !Number.isFinite(Number(v)) ? null : Number(v));

function readRow(r) {
  const date = first(r, ['leaderboard_publish_date', 'publish_date', 'date']);
  return {
    date: date === null ? null : String(date).slice(0, 10),
    rank: num(first(r, ['rank'])),
    model: first(r, ['model_name', 'model']),
    org: first(r, ['organization', 'org']),
    score: num(first(r, ['rating', 'score'])),
    lower: num(first(r, ['rating_lower', 'score_ci_lower'])),
    upper: num(first(r, ['rating_upper', 'score_ci_upper'])),
  };
}

async function query({ board, split, where, orderby, offset = 0 }) {
  if (!BOARDS[board]) throw new Error(`unknown leaderboard "${board}"`);
  const url = `${BASE}?dataset=${encodeURIComponent(DATASET)}&config=${board}&split=${split}`
    + `&where=${encodeURIComponent(where)}&orderby=${encodeURIComponent(orderby)}&offset=${offset}&length=${PAGE}`;
  const body = await read(url, `leaderboard ${board}/${split}`);
  if (!Array.isArray(body?.rows)) {
    throw new Error(`leaderboard ${board}: no rows key (keys: ${Object.keys(body || {}).join(', ')})`);
  }
  const rows = body.rows.map((x) => readRow(x.row || x));
  const bad = rows.find((r) => !r.date || r.rank === null || r.score === null || !r.org || !r.model);
  if (bad) {
    throw new Error(`leaderboard ${board}: a row is missing its date, rank, score, model or company `
      + `(columns: ${Object.keys(body.rows[0].row || body.rows[0]).join(', ')})`);
  }
  return { rows, total: num(body.num_rows_total) };
}

// Today's board, best first.
async function latestBoard(board) {
  const { rows } = await query({ board, split: 'latest', where: `"category"='overall'`, orderby: '"rank" ASC' });
  if (!rows.length) throw new Error(`leaderboard ${board}: the overall board came back empty`);
  return rows.sort((a, b) => a.rank - b.rank || b.score - a.score);
}

// Who was first in every edition, oldest first:
//   [{ date, orgs: [every company tied for first], score }]
async function leaders(board, { maxPages = 6 } = {}) {
  const seen = [];
  for (let page = 0; page < maxPages; page += 1) {
    const { rows } = await query({
      board, split: 'full', where: `"category"='overall' AND "rank"=1`,
      orderby: '"leaderboard_publish_date" DESC', offset: page * PAGE,
    });
    seen.push(...rows);
    if (rows.length < PAGE) break;
  }
  return editions(seen);
}

function editions(rows) {
  const by = new Map();
  for (const r of rows) {
    const e = by.get(r.date) || { date: r.date, orgs: [], models: [], score: -Infinity };
    if (!e.orgs.includes(r.org)) e.orgs.push(r.org);
    e.models.push(r.model);
    e.score = Math.max(e.score, r.score);
    by.set(r.date, e);
  }
  return [...by.values()].sort((a, b) => a.date.localeCompare(b.date));
}

// The edition in force on a day: the newest one dated on or before it.
function editionOn(list, date) {
  let hit = null;
  for (const e of list) if (e.date <= date) hit = e;
  return hit;
}

const addDays = (date, n) => new Date(Date.parse(`${date}T00:00:00Z`) + n * 86400e3).toISOString().slice(0, 10);

// Every past "today and `days` later" pair, one per day so a board that
// publishes daily for a month and weekly for a year is not weighted to the
// month. Overlapping, so this is fewer independent looks than its count.
function pairs(list, days, lookback = 365) {
  if (!list.length) return [];
  const end = list[list.length - 1].date;
  const start = [list[0].date, addDays(end, -lookback)].sort()[1];
  const out = [];
  for (let d = start; addDays(d, days) <= end; d = addDays(d, 1)) {
    out.push({ from: editionOn(list, d), to: editionOn(list, addDays(d, days)) });
  }
  return out;
}

// For people to read. The dataset spells some companies entirely in lower
// case, which reads as a typo in a question. The raw name is what every
// comparison and every settlement uses; this is only ever shown.
function displayName(org) {
  const s = String(org || '');
  return /[A-Z]/.test(s) ? s : s.replace(/(^|[\s-])([a-z])/g, (m, a, b) => a + b.toUpperCase());
}

module.exports = { displayName, latestBoard, leaders, editions, editionOn, pairs, addDays, readRow, BOARDS, SITE, DATASET, _resetCache: () => cache.clear() };
