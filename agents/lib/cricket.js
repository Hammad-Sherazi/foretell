'use strict';
// Sportmonks Cricket, on the forever-free tier.
//
// CONFIDENCE: THIS FILE HAS NEVER MADE A REAL REQUEST. cricket.sportmonks.com
// is unreachable from the build sandbox (measured: ENOTFOUND), the same
// egress policy that blocks esm.sh, huggingface.co and api.the-odds-api.com.
// Endpoint paths and field names come from Sportmonks' published API, not
// from a response this code has seen.
//
// Two files shipped at exactly this confidence and went opposite ways:
// openmeteo.js's parser held on the first live call; moltbook.js was right
// about the endpoint and wrong about the shape. So this takes the posture
// both taught -- gdelt's RETRY as well as its throttle, tolerant field
// reads, a THROW rather than an empty list for a shape we do not
// understand, and null rather than 0 for anything unreadable.
//
// WHY THIS FEED. The free plan never expires and covers three leagues --
// Big Bash, T20 Internationals, CSA T20 Challenge -- WITH SCORECARDS. That
// last part is what decides which markets are possible: a team-total or
// top-batsman market settles from a scorecard, and a fixtures-only feed
// cannot settle either. The BBL runs 12 Dec 2026 to 26 Jan 2027, so this
// covers a daily fixture list from today.
//
// THE RULE THIS SOURCE HAS TO RESPECT, from docs/strategy-cricket.md:
// a cricket match can end with NO RESULT -- a reported 5-9% of T20s --
// and a no-result is neither YES nor NO. So every reader here reports
// `noResult` as its own state, never folded into a win or a loss, and
// never inferred from a scoreline. An abandoned match can carry a
// perfectly plausible scorecard.

const { fetchWithRetry, jsonOrThrow } = require('./http');

const BASE = 'https://cricket.sportmonks.com/api/v2.0';

// Our restraint rather than a documented limit. Deliberately not gdelt's
// 5s: that number exists to clear GDELT's own published
// one-request-per-5-seconds window, and copying it would be copying an
// answer to a different question -- the mistake openmeteo.js's header
// already records making.
const MIN_GAP_MS = 1100;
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

// The whole body, for a list that comes in pages; get() is the usual one.
async function getBody(pathAndQuery, apiKey) {
  if (!apiKey) throw new Error('a sportmonks api token is required');
  const sep = pathAndQuery.includes('?') ? '&' : '?';
  const url = `${BASE}${pathAndQuery}${sep}api_token=${encodeURIComponent(apiKey)}`;
  return throttled(async () => {
    const res = await fetchWithRetry(url, { headers: { Accept: 'application/json' } },
      { label: 'sportmonks cricket' });
    // The token is in the query string, so it would travel into any error
    // message built from the URL. Masked before anything is thrown.
    const safe = pathAndQuery;
    const body = await jsonOrThrow(res, `sportmonks ${safe}`).catch((e) => {
      throw new Error(`sportmonks ${safe}: ${String(e.message).replace(/api_token=[^&\s]+/g, 'api_token=***')}`);
    });
    if (!body || typeof body !== 'object') {
      throw new Error(`sportmonks ${safe}: response is not an object`);
    }
    if (!('data' in body)) {
      // Not an empty result -- a shape we do not understand. Reporting it
      // as "no fixtures" would be inventing a fact about the world.
      throw new Error(`sportmonks ${safe}: no data key (keys: ${Object.keys(body).join(',')})`);
    }
    return body;
  });
}

async function get(pathAndQuery, apiKey) {
  return (await getBody(pathAndQuery, apiKey)).data;
}

function pick(obj, names) {
  if (!obj || typeof obj !== 'object') return null;
  for (const n of names) {
    if (obj[n] !== undefined && obj[n] !== null && obj[n] !== '') return obj[n];
  }
  return null;
}

function numOrNull(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

// ONE definition, imported from agents/lib/sports.js rather than copied.
// Two regexes that must agree is this codebase's signature defect, and
// the phrases are identical for every sport -- an abandonment reads the
// same whether it is cricket or soccer. A test asserts they are the same
// object, so a future edit cannot fork them.
const { NO_RESULT: NO_RESULT_RE } = require('./sports');

function matchStatusOf(fixture) {
  return String(pick(fixture, ['status', 'state', 'note']) || '');
}

function isNoResult(fixture) {
  const text = [pick(fixture, ['status']), pick(fixture, ['note']), pick(fixture, ['state'])]
    .filter(Boolean).join(' | ');
  if (!text) return false;
  // This feed also shortens the words: "Aban.", "Cancl.", "Postp.".
  return NO_RESULT_RE.test(text) || /\b(aban|cancl|postp)\b/i.test(text);
}

function isFinished(fixture) {
  const s = matchStatusOf(fixture).toLowerCase();
  return /finished|complete|result/.test(s);
}

function teamOf(f, side) {
  const t = f[`${side}team`] || {};
  return { id: pick(f, [`${side}team_id`, `${side}teamId`]) ?? pick(t, ['id']), name: pick(t, ['name', 'code']) };
}

// One fixture in our words. `innings` is [] when the scores were not asked
// for or not posted; firstInningsTotal() turns that into null, never 0.
function readFixture(f) {
  const home = teamOf(f, 'local');
  const away = teamOf(f, 'visitor');
  return {
    id: pick(f, ['id']),
    startsAt: pick(f, ['starting_at', 'startingAt']),
    leagueId: pick(f, ['league_id', 'leagueId']),
    leagueName: pick(f.league || {}, ['name']),
    type: pick(f, ['type']),
    home: home.name, away: away.name, homeId: home.id, awayId: away.id,
    status: matchStatusOf(f),
    note: String(pick(f, ['note']) || ''),
    finished: isFinished(f),
    noResult: isNoResult(f),
    winnerId: pick(f, ['winner_team_id', 'winnerTeamId']),
    innings: Array.isArray(f.runs) ? f.runs.map((r) => ({
      teamId: pick(r, ['team_id', 'teamId']),
      inning: numOrNull(pick(r, ['inning'])),
      score: numOrNull(pick(r, ['score', 'runs'])),
      wickets: numOrNull(pick(r, ['wickets'])),
      overs: numOrNull(pick(r, ['overs'])),
    })) : [],
  };
}

const DAY_MS = 86400e3;
const ymd = (ms) => new Date(ms).toISOString().slice(0, 10);

// One page of fixtures between two dates.
//
// The dates are the point. Asked for "all fixtures, earliest first", the feed
// answers with page one of its whole history, so every row was years old, the
// future-only filter dropped them all, and the factory reported a quiet
// season for ever. A reply with rows that all fall outside the dates means the
// filter was ignored, and says so instead of reading as an empty calendar.
async function fixturesPage({ apiKey, fromMs, toMs, leagueIds = [], page = 1, newestFirst = false }) {
  const q = `/fixtures?filter[starts_between]=${ymd(fromMs)},${ymd(toMs + DAY_MS)}`
    + (leagueIds.length ? `&filter[league_id]=${leagueIds.join(',')}` : '')
    + `&include=localteam,visitorteam,league,runs&sort=${newestFirst ? '-' : ''}starting_at&page=${page}`;
  const body = await getBody(q, apiKey);
  if (!Array.isArray(body.data)) throw new Error(`fixtures: expected an array, got ${typeof body.data}`);
  const rows = body.data.map(readFixture).filter((f) => f.id && f.home && f.away);
  const inside = rows.filter((f) => {
    const t = Date.parse(f.startsAt);
    return Number.isFinite(t) && t >= fromMs - DAY_MS && t <= toMs + 2 * DAY_MS;
  });
  if (rows.length && !inside.length) {
    throw new Error(`fixtures: ${rows.length} returned and none between ${ymd(fromMs)} and ${ymd(toMs)} -- the date filter was ignored`);
  }
  const last = Number(body.meta?.last_page ?? body.meta?.pagination?.total_pages ?? 1);
  return { rows: inside, more: Number.isFinite(last) && page < last };
}

// Matches from `days_back` ago to `days_ahead` from now, oldest first.
async function fixturesAround({ apiKey, leagueIds, daysBack = 3, daysAhead = 7, maxPages = 5 }) {
  const now = Date.now();
  const out = [];
  for (let page = 1; page <= maxPages; page += 1) {
    const got = await fixturesPage({
      apiKey, leagueIds, page, fromMs: now - daysBack * DAY_MS, toMs: now + daysAhead * DAY_MS,
    });
    out.push(...got.rows);
    if (!got.more) break;
  }
  return out;
}

async function upcomingFixtures({ apiKey, leagueIds = [], limit = 50, daysAhead = 7 } = {}) {
  const now = Date.now();
  return (await fixturesAround({ apiKey, leagueIds, daysBack: 0, daysAhead }))
    .filter((f) => Date.parse(f.startsAt) > now)
    .slice(0, limit);
}

// Finished matches in one league, newest first, until both teams have enough
// on record or the pages run out. Read from the feed on every run: the list
// used to be fixture ids typed into config, and it was always empty.
async function leagueHistory({ apiKey, leagueId, teamIds = [], enough = 20, days = 730, maxPages = 8 }) {
  const now = Date.now();
  const out = [];
  const count = new Map(teamIds.map((t) => [String(t), 0]));
  for (let page = 1; page <= maxPages; page += 1) {
    const got = await fixturesPage({
      apiKey, leagueIds: leagueId ? [leagueId] : [], page, newestFirst: true,
      fromMs: now - days * DAY_MS, toMs: now,
    });
    for (const f of got.rows) {
      if (!f.finished && !f.noResult) continue;
      out.push(f);
      for (const id of [f.homeId, f.awayId]) {
        if (count.has(String(id))) count.set(String(id), count.get(String(id)) + 1);
      }
    }
    if (!got.more || [...count.values()].every((n) => n >= enough)) break;
  }
  return out;
}

// One fixture, with its scorecard. This is what settles a market.
async function fixtureWithScores({ apiKey, fixtureId } = {}) {
  if (!fixtureId) throw new Error('a fixture id is required');
  const f = await get(`/fixtures/${encodeURIComponent(fixtureId)}?include=localteam,visitorteam,league,runs`, apiKey);
  if (!f || typeof f !== 'object') {
    throw new Error(`fixture ${fixtureId}: response is not an object`);
  }
  return { ...readFixture(f), id: pick(f, ['id']) || fixtureId };
}

// A team's first-innings total. NULL, never 0, when it cannot be read --
// a team that was bowled out for 0 and a team whose innings we cannot see
// are different facts, and Number(null) being 0 is the trap persona.js
// and reentry.js each shipped.
function firstInningsTotal(fixture, teamId) {
  if (!fixture || !Array.isArray(fixture.innings) || !teamId) return null;
  const mine = fixture.innings
    .filter((i) => String(i.teamId) === String(teamId))
    .filter((i) => i.score !== null)
    .sort((a, b) => (a.inning ?? 99) - (b.inning ?? 99));
  return mine.length ? mine[0].score : null;
}

// Did the match produce a result at all? Three states, never two:
// true / false / null-for-not-finished-yet. Collapsing the third into
// `false` would settle a market on a match still being played.
function producedAResult(fixture) {
  if (!fixture) return null;
  if (fixture.noResult) return false;
  if (!fixture.finished) return null;
  return true;
}

module.exports = {
  upcomingFixtures, fixtureWithScores, fixturesAround, leagueHistory, readFixture,
  firstInningsTotal, producedAResult,
  isNoResult, isFinished, MIN_GAP_MS, NO_RESULT_RE,
};
