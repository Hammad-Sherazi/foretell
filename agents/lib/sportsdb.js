// agents/lib/sportsdb.js
//
// TheSportsDB (https://www.thesportsdb.com/free_sports_api) -- the free
// tier's API key is the literal string "123" (per their docs, that's not a
// placeholder, it's the actual shared free-tier key everyone gets). Two
// real restrictions on that tier that shaped this file:
// searchteams.php only returns results for "Arsenal" on the free key, so
// team IDs are sourced from the fixture data itself (idHomeTeam/idAwayTeam
// on the Event object returned by eventsnextleague.php), never via a name
// search -- see sports-factory.js/sports-signal.js. eventslast.php ("free
// key only shows home event" per the docs) means recentForm()'s "last 5
// results" is really last-5-home-results on this tier -- real data, just a
// known bias, not worked around here.
//
// Every call now goes through fetchWithRetry. It used to use a bare fetch
// with no timeout and no retry, which is the divergence agents/lib/http.js
// exists to end: a stalled socket waited forever and a single transient
// 503 cost a whole agent's run. coingecko.js had the same gap and was
// fixed the same way.
//
// LEAGUE IDS ARE LOOKED UP, NOT HARDCODED. A table of ids for five sports
// is a table of numbers nobody here can verify, and a wrong one does not
// error -- it quietly returns another competition's fixtures, so the board
// fills with markets about the wrong league. all_leagues.php publishes the
// mapping, so the catalogue is asked rather than guessed.

const { fetchWithRetry } = require('./http');

const BASE = 'https://www.thesportsdb.com/api/v1/json';

async function get(path, apiKey, label) {
  const res = await fetchWithRetry(`${BASE}/${apiKey}/${path}`, {}, { label, timeoutMs: 20000 });
  if (!res.ok) throw new Error(`TheSportsDB ${res.status} on ${label}: ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

async function nextFixtures(leagueId, apiKey) {
  const data = await get(`eventsnextleague.php?id=${encodeURIComponent(leagueId)}`, apiKey, 'nextFixtures');
  return Array.isArray(data.events) ? data.events : [];
}

// The whole event, not a score pair.
//
// It used to return { homeScore, awayScore } and nothing else, which made
// cricket unresolvable by construction: a Test is drawn with the scores
// far apart and a chase is won by wickets, so the two integers are not the
// result. agents/lib/sports.js needs strResult/strStatus and the team
// names to read those, and it cannot ask for what this never returned.
//
// Returns null when the event is not there at all. A played match with no
// score posted still comes back, because for cricket the TEXT may name a
// winner even when the score fields are empty.
async function matchEvent(eventId, apiKey) {
  const data = await get(`lookupevent.php?id=${encodeURIComponent(eventId)}`, apiKey, 'matchEvent');
  return (data.events && data.events[0]) || null;
}

// Kept for callers that genuinely only want the two numbers, and ONLY
// meaningful for sports where the result is the score comparison. Cricket
// must not use this -- sports.js decides.
async function matchResult(eventId, apiKey) {
  const event = await matchEvent(eventId, apiKey);
  if (!event || event.intHomeScore == null || event.intAwayScore == null) return null;
  return { homeScore: parseInt(event.intHomeScore, 10), awayScore: parseInt(event.intAwayScore, 10), event };
}

// Resolve a league id from its name, so no id is hardcoded. Cached for the
// process: the catalogue is a few hundred rows and does not change within
// an hourly run.
let leagueCache = null;

async function allLeagues(apiKey) {
  if (leagueCache) return leagueCache;
  const data = await get('all_leagues.php', apiKey, 'allLeagues');
  const rows = Array.isArray(data.leagues) ? data.leagues : null;
  if (!rows) {
    // An empty list here reads as "TheSportsDB has no leagues", which this
    // module is never entitled to claim.
    throw new Error('TheSportsDB all_leagues: response carried no leagues list '
      + `(keys: ${data && typeof data === 'object' ? Object.keys(data).join(',') : typeof data})`);
  }
  leagueCache = rows.map((r) => ({
    id: String(r.idLeague || ''),
    name: String(r.strLeague || ''),
    alternate: String(r.strLeagueAlternate || ''),
    sport: String(r.strSport || ''),
  })).filter((r) => r.id && r.name);
  return leagueCache;
}

function matchesName(row, wanted) {
  const w = String(wanted || '').toLowerCase().trim();
  if (!w) return false;
  if (row.name.toLowerCase() === w) return true;
  // The alternate field is a comma-separated list of other names the same
  // league goes by ("EPL", "Premiership"). Split rather than substring:
  // a substring test on "NBA" also matches "WNBA", which is a different
  // competition and would fill the board with the wrong fixtures.
  return row.alternate.split(',').map((s) => s.toLowerCase().trim()).includes(w);
}

// Returns null rather than a guess when nothing matches exactly. A league
// chosen by fuzzy match is a season of markets about a competition nobody
// asked for, and the failure is silent.
async function findLeague(name, apiKey, sportName = null) {
  const rows = await allLeagues(apiKey);
  const pool = sportName
    ? rows.filter((r) => r.sport.toLowerCase() === String(sportName).toLowerCase())
    : rows;
  return pool.find((r) => matchesName(r, name)) || null;
}

// Last 5 results for a team -> { wins, draws, losses }. Sport-aware: a
// cricket card cannot be read by comparing two integers, so the decision
// goes through sports.js like every other result on this platform.
async function recentForm(teamId_, apiKey, sportKey = 'soccer') {
  const { decideWinner } = require('./sports');
  const data = await get(`eventslast.php?id=${encodeURIComponent(teamId_)}`, apiKey, 'recentForm');
  const events = Array.isArray(data.results) ? data.results : [];
  const form = { wins: 0, draws: 0, losses: 0, unreadable: 0 };
  for (const ev of events) {
    const winner = decideWinner(sportKey, ev);
    // A match whose result cannot be read is COUNTED SEPARATELY rather
    // than dropped silently: form of 2-0-0 from five matches means
    // something different from 2-0-0 from two, and a caller that cannot
    // tell them apart will read a thin sample as a strong record.
    if (winner === null || winner === 'NO_RESULT') { form.unreadable += 1; continue; }
    if (winner === 'DRAW') { form.draws += 1; continue; }
    const isHome = ev.idHomeTeam === teamId_;
    const won = (winner === 'HOME') === isHome;
    if (won) form.wins += 1; else form.losses += 1;
  }
  return form;
}

module.exports = {
  nextFixtures, matchEvent, matchResult, recentForm,
  allLeagues, findLeague, matchesName,
  _resetLeagueCache() { leagueCache = null; },
};
