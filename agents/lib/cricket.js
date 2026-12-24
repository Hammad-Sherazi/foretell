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

async function get(pathAndQuery, apiKey) {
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
    return body.data;
  });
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
  return NO_RESULT_RE.test(text);
}

function isFinished(fixture) {
  const s = matchStatusOf(fixture).toLowerCase();
  return /finished|complete|result/.test(s);
}

// Upcoming fixtures. Returns [] only when the feed really says so -- a
// shape we cannot read throws instead.
async function upcomingFixtures({ apiKey, leagueIds = [], limit = 50 } = {}) {
  const filter = leagueIds.length ? `&filter[league_id]=${leagueIds.join(',')}` : '';
  const rows = await get(`/fixtures?include=localteam,visitorteam,league&sort=starting_at${filter}`, apiKey);
  if (!Array.isArray(rows)) {
    throw new Error(`fixtures: expected an array, got ${typeof rows}`);
  }
  const now = Date.now();
  return rows
    .map((f) => ({
      id: pick(f, ['id']),
      startsAt: pick(f, ['starting_at', 'startingAt']),
      leagueId: pick(f, ['league_id', 'leagueId']),
      leagueName: pick(f.league || {}, ['name']),
      home: pick(f.localteam || {}, ['name', 'code']),
      away: pick(f.visitorteam || {}, ['name', 'code']),
      homeId: pick(f, ['localteam_id', 'localteamId']),
      awayId: pick(f, ['visitorteam_id', 'visitorteamId']),
      status: matchStatusOf(f),
      raw: f,
    }))
    .filter((f) => f.id && f.home && f.away)
    .filter((f) => {
      const t = Date.parse(f.startsAt);
      return Number.isFinite(t) && t > now;
    })
    .slice(0, limit);
}

// One fixture, with its scorecard. This is what settles a totals market.
async function fixtureWithScores({ apiKey, fixtureId } = {}) {
  if (!fixtureId) throw new Error('a fixture id is required');
  const f = await get(`/fixtures/${encodeURIComponent(fixtureId)}?include=localteam,visitorteam,runs`, apiKey);
  if (!f || typeof f !== 'object') {
    throw new Error(`fixture ${fixtureId}: response is not an object`);
  }
  return {
    id: pick(f, ['id']) || fixtureId,
    status: matchStatusOf(f),
    finished: isFinished(f),
    noResult: isNoResult(f),
    home: pick(f.localteam || {}, ['name', 'code']),
    away: pick(f.visitorteam || {}, ['name', 'code']),
    homeId: pick(f, ['localteam_id', 'localteamId']),
    awayId: pick(f, ['visitorteam_id', 'visitorteamId']),
    innings: Array.isArray(f.runs) ? f.runs.map((r) => ({
      teamId: pick(r, ['team_id', 'teamId']),
      inning: numOrNull(pick(r, ['inning'])),
      score: numOrNull(pick(r, ['score', 'runs'])),
      wickets: numOrNull(pick(r, ['wickets'])),
      overs: numOrNull(pick(r, ['overs'])),
    })) : [],
    raw: f,
  };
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
  upcomingFixtures, fixtureWithScores,
  firstInningsTotal, producedAResult,
  isNoResult, isFinished, MIN_GAP_MS, NO_RESULT_RE,
};
