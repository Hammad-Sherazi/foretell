'use strict';
// What each sport is, and -- the part that matters -- how to read a result
// in it. One place, because the alternative is each caller re-deriving
// "did the home side win" and the five derivations drifting, which is this
// codebase's signature defect.
//
// THE REASON THIS MODULE EXISTS IS CRICKET. Every other sport here is
// settled by comparing two integers: more goals, more points, more runs in
// the innings that counts. Cricket is not. A side chasing 180 wins with
// 181 and six wickets in hand; a Test runs five days and is DRAWN with the
// scores nowhere near each other; a washout is a no-result; a tie is a tie.
// TheSportsDB's intHomeScore for a Test is one innings of one side, so
// `home > away` on a cricket card is not a close approximation of the
// result -- it is an unrelated number that happens to be comparable.
//
// Resolving a market on it would pay the wrong side and write a permanent
// forecast_scores row, which is the threshold-polarity bug's blast radius
// with real balances attached. So cricket reads the result TEXT and
// refuses when the text does not plainly name a winner.
//
// CONFIDENCE: the field names below come from TheSportsDB's published
// documentation and from the fixture shapes agents/lib/sportsdb.js already
// parses in production for soccer. The CRICKET result text has never been
// seen from this codebase, so its parser is written to refuse rather than
// guess, and a refusal leaves the market open for a human. That is the
// correct direction to be wrong in.

// Home advantage, as an opening prior only -- a real number per sport
// rather than one borrowed across all five, because they genuinely differ
// and a shared constant would misprice four of them.
//
// These are approximate long-run rates from general knowledge, NOT measured
// from this platform's own data. They are a starting price that the first
// trade is free to move, in the same spirit as the population meters'
// deliberately generous stderrs -- and the honest fix later is to measure
// them from resolved markets rather than to keep tuning the constants.
const SPORTS = {
  soccer: {
    key: 'soccer',
    label: 'Soccer',
    sportsdb: 'Soccer',
    // Draws are common, which is why a home-win market is well under even
    // money: roughly a quarter of league matches are drawn and a draw is NO.
    drawsCommon: true,
    homeWinPrior: 0.45,
    resultBy: 'score',
    scoreNoun: 'goals',
  },
  basketball: {
    key: 'basketball',
    label: 'Basketball',
    sportsdb: 'Basketball',
    // Overtime means a tie is essentially impossible, so the away side
    // carries nearly all the remaining probability.
    drawsCommon: false,
    homeWinPrior: 0.58,
    resultBy: 'score',
    scoreNoun: 'points',
  },
  baseball: {
    key: 'baseball',
    label: 'Baseball',
    sportsdb: 'Baseball',
    drawsCommon: false,
    homeWinPrior: 0.54,
    resultBy: 'score',
    scoreNoun: 'runs',
  },
  afl: {
    key: 'afl',
    label: 'Australian Rules',
    sportsdb: 'Australian Football',
    // AFL is scored as goals (6) plus behinds (1); the card carries the
    // TOTAL, which is what a comparison needs. Draws happen and are rare.
    drawsCommon: false,
    homeWinPrior: 0.56,
    resultBy: 'score',
    scoreNoun: 'points',
  },
  cricket: {
    key: 'cricket',
    label: 'Cricket',
    sportsdb: 'Cricket',
    // A Test can be drawn, a limited-overs match can be tied or abandoned,
    // and a chase is won with fewer deliveries rather than more runs than
    // the opponent's total across a match. See the header.
    drawsCommon: true,
    homeWinPrior: 0.52,
    resultBy: 'text',
    scoreNoun: 'runs',
  },
};

// TheSportsDB's own strSport string -> our key. The catalogue already
// says what sport a league is, so config carries league NAMES only and the
// sport is derived. A sport in config would be a second claim about the
// same league, free to disagree with the first.
//
// Returns null for a sport we have no result-reading rule for, which is
// the honest answer: we can read football and cannot read snooker, and a
// default would silently settle snooker markets with football's rules.
function sportKeyFromSportsdb(strSport) {
  const want = String(strSport || '').toLowerCase().trim();
  for (const s of Object.values(SPORTS)) {
    if (s.sportsdb.toLowerCase() === want) return s.key;
  }
  return null;
}

function sportFor(key) {
  const s = SPORTS[String(key || '').toLowerCase()];
  return s || null;
}

function num(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function norm(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
}

// Does `text` name this team as the winner? Token-based rather than
// substring, for agents/lib/teammatch.js's reason: "Manchester United" and
// "Manchester City" share a token, so a substring test on "Manchester"
// picks either one happily. A team is named only if EVERY significant word
// of its name appears.
function namesTeam(text, team) {
  const t = norm(text);
  const words = norm(team).split(' ').filter((w) => w.length > 2);
  if (!words.length) return false;
  return words.every((w) => new RegExp(`\\b${w}`).test(t));
}

// Every phrase that means "this match produced no result", checked BEFORE
// any score is read -- an abandoned match can carry a complete-looking
// card, and reading that as a result settles a market on a game that did
// not finish.
//
// `abandon\w*` rather than `\babandoned\b`: the inflections differ by
// feed ("abandoned", "abandonment", "match abandoned"), and a trailing
// word boundary on the stem would miss all but one. The mirror of the
// `balance`/`balanced` trap -- there the boundary was needed, here it is
// too strict.
//
// "called off" was MISSING and is a real phrasing: a match called off
// would have been read as having a result. Found while writing the
// cricket client, which needs the identical rule -- so this is now the
// ONE definition, exported, rather than a second copy that can drift.
const NO_RESULT = /\b(?:no result|abandon\w*|cancell?ed|postponed|washed out|called off|rain stopped play and|match void)\b/i;
const DRAWN = /\b(draw|drawn|tie|tied)\b/i;

// The one function every caller goes through.
//
// Returns 'HOME' | 'AWAY' | 'DRAW' | 'NO_RESULT', or null meaning "this
// cannot be read with confidence" -- which is NOT the same as a draw and
// must never be collapsed into one. A null leaves the market open.
function decideWinner(sportKey, event) {
  const sport = sportFor(sportKey);
  if (!sport || !event) return null;

  const home = event.strHomeTeam || event.home || '';
  const away = event.strAwayTeam || event.away || '';
  const text = [event.strResult, event.strStatus, event.strDescriptionEN]
    .filter(Boolean).join(' | ');

  // Abandonment is checked first and for EVERY sport: a washed-out match
  // can still carry stale scores on the card, and reading those as a result
  // would settle a market on a game that did not finish.
  if (text && NO_RESULT.test(text)) return 'NO_RESULT';

  if (sport.resultBy === 'text') {
    if (!text) return null;
    const homeWon = /\bwon\b|\bbeat\b|\bwin(s)?\b/i.test(text) && namesTeam(text, home);
    const awayWon = /\bwon\b|\bbeat\b|\bwin(s)?\b/i.test(text) && namesTeam(text, away);
    // Both named as winner means the text is being misread, not that both
    // won. Refusing is the only safe answer.
    if (homeWon && awayWon) return null;
    if (homeWon) return 'HOME';
    if (awayWon) return 'AWAY';
    if (DRAWN.test(text)) return 'DRAW';
    return null;
  }

  const h = num(event.intHomeScore ?? event.homeScore);
  const a = num(event.intAwayScore ?? event.awayScore);
  // Null, never 0. Number(null) is 0 and 0 is finite, so a card with no
  // score posted would read as a 0-0 draw -- a confident result where
  // there was no reading at all.
  if (h === null || a === null) return null;
  if (h > a) return 'HOME';
  if (a > h) return 'AWAY';
  return 'DRAW';
}

// A home-win market: YES only when the home side actually won. A draw, a
// tie, an away win and a no-result are all NO -- "beat" means beat.
//
// A null decision returns null rather than NO, so the caller leaves the
// market open instead of settling against the home side because the
// result could not be parsed.
function homeWinOutcome(sportKey, event) {
  const w = decideWinner(sportKey, event);
  if (w === null) return null;
  return w === 'HOME' ? 'YES' : 'NO';
}

module.exports = {
  NO_RESULT, SPORTS, sportFor, sportKeyFromSportsdb, decideWinner, homeWinOutcome, namesTeam, norm };
