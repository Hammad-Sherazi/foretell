// agents/lib/sportsdb.js
//
// TheSportsDB (https://www.thesportsdb.com/free_sports_api) -- the free
// tier's API key is the literal string "123" (per their docs, that's
// not a placeholder, it's the actual shared free-tier key everyone
// gets). Two real restrictions on that tier that shaped this file:
// searchteams.php only returns results for "Arsenal" on the free key,
// so team IDs are sourced from the fixture data itself (idHomeTeam/
// idAwayTeam on the Event object returned by eventsnextleague.php),
// never via a name search -- see sports-factory.js/sports-signal.js.
// eventslast.php ("free key only shows home event" per the docs) means
// recentForm()'s "last 5 results" is really last-5-home-results on this
// tier -- real data, just a known bias, not worked around here.

async function nextFixtures(leagueId, apiKey) {
  const r = await fetch(`https://www.thesportsdb.com/api/v1/json/${apiKey}/eventsnextleague.php?id=${leagueId}`);
  if (!r.ok) throw new Error(`TheSportsDB ${r.status}: ${await r.text()}`);
  const data = await r.json();
  return Array.isArray(data.events) ? data.events : [];
}

// Returns { homeScore, awayScore } once the match has a final score, or
// null if it hasn't been played (or reported) yet.
async function matchResult(eventId, apiKey) {
  const r = await fetch(`https://www.thesportsdb.com/api/v1/json/${apiKey}/lookupevent.php?id=${eventId}`);
  if (!r.ok) throw new Error(`TheSportsDB ${r.status}: ${await r.text()}`);
  const data = await r.json();
  const event = data.events?.[0];
  if (!event || event.intHomeScore == null || event.intAwayScore == null) return null;
  return { homeScore: parseInt(event.intHomeScore, 10), awayScore: parseInt(event.intAwayScore, 10) };
}

// Last 5 results for a team -> { wins, draws, losses } -- a real,
// if rough, recent-form signal instead of an uninformed guess.
async function recentForm(teamId_, apiKey) {
  const r = await fetch(`https://www.thesportsdb.com/api/v1/json/${apiKey}/eventslast.php?id=${teamId_}`);
  if (!r.ok) throw new Error(`TheSportsDB ${r.status}: ${await r.text()}`);
  const data = await r.json();
  const events = Array.isArray(data.results) ? data.results : [];
  const form = { wins: 0, draws: 0, losses: 0 };
  for (const ev of events) {
    const home = parseInt(ev.intHomeScore, 10), away = parseInt(ev.intAwayScore, 10);
    if (Number.isNaN(home) || Number.isNaN(away)) continue;
    const isHome = ev.idHomeTeam === teamId_;
    const scored = isHome ? home : away, allowed = isHome ? away : home;
    if (scored > allowed) form.wins++; else if (scored === allowed) form.draws++; else form.losses++;
  }
  return form;
}

module.exports = { nextFixtures, matchResult, recentForm };
