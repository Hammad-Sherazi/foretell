// agents/lib/teammatch.js
//
// Map a bookmaker's outcome names onto a fixture's home/away teams.
//
// WHY THIS IS ITS OWN MODULE, AND THE MOST CAREFUL ONE IN THE SPORTS LANE.
// A sports market here asks "Will HOME beat AWAY", so YES is a home win. A
// de-vigged 1X2 book gives P(home)/P(draw)/P(away) -- but only once you know
// WHICH of those outcome names is the home side. Get that backwards and the
// agent does not fail: it bids the opposite side of the market with full
// confidence, publishes a thesis arguing it, and writes the inverted number
// into forecast_scores as its stated probability.
//
// That is the threshold-polarity bug's exact shape -- a direction recoverable
// from data, silently guessed wrong -- so it gets the same treatment: one
// tested module, no caller re-deriving it, and a REFUSAL rather than a guess
// when the mapping is not certain.
//
// The adversarial case is not hypothetical. "Manchester United" and
// "Manchester City" share a token, and most naive matchers (substring,
// token-overlap, longest-common-prefix) will happily pick either. Both play
// in the same league, so a fixture list containing both is ordinary.
//
// REFUSING IS CHEAP. A skipped fixture costs one market's worth of signal
// for one run. A wrong match costs a confidently inverted public forecast,
// scored forever. So every threshold here is set to refuse first.

// Affixes that are never what distinguishes two clubs in the same league.
// "United" and "City" are deliberately NOT here -- they are exactly what
// tells Manchester United from Manchester City.
const NOISE = new Set(['fc', 'afc', 'cf', 'sc', 'ac', 'club', 'the', 'if', 'bk']);

const MIN_PREFIX = 3;     // "man" may stand for "manchester"; "fc" may not.
const MIN_SCORE = 0.6;    // below this, no candidate is credible at all
const MIN_MARGIN = 0.25;  // the winner must beat the runner-up by this much

function normalize(name) {
  return String(name == null ? '' : name)
    .normalize('NFD').replace(/[̀-ͯ]/g, '')  // strip diacritics
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((t) => t && !NOISE.has(t));
}

// Two tokens match when equal, or when one is a prefix of the other and is
// long enough to be a real abbreviation. That is what makes "Man United"
// match "Manchester United" while "FC" matches nothing in particular.
function tokensMatch(a, b) {
  if (a === b) return true;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  return short.length >= MIN_PREFIX && long.startsWith(short);
}

// Symmetric: the fraction of tokens matched, taken against whichever side has
// more. Asymmetric scoring would let a one-token name ("Inter") score 1.0
// against anything beginning with it.
function similarity(aName, bName) {
  const a = normalize(aName);
  const b = normalize(bName);
  if (!a.length || !b.length) return 0;

  const used = new Array(b.length).fill(false);
  let matched = 0;
  for (const t of a) {
    for (let i = 0; i < b.length; i++) {
      if (!used[i] && tokensMatch(t, b[i])) { used[i] = true; matched++; break; }
    }
  }
  return matched / Math.max(a.length, b.length);
}

// Best and runner-up for one team against every candidate outcome.
function rank(team, outcomes) {
  const scored = outcomes
    .map((name, index) => ({ index, name, score: similarity(team, name) }))
    .sort((x, y) => y.score - x.score);
  return { best: scored[0] || null, second: scored[1] || null };
}

// Returns { homeIndex, awayIndex } or { refused: '<why>' }.
//
// NEVER falls back to position. A bookmaker is free to list outcomes in any
// order, and "assume index 0 is home" is precisely the silent inversion this
// module exists to prevent.
function matchOutcomes(home, away, outcomeNames) {
  const outcomes = Array.isArray(outcomeNames) ? outcomeNames.map((n) => String(n == null ? '' : n)) : [];
  if (outcomes.length < 2) return { refused: `only ${outcomes.length} outcome name(s) offered` };
  if (!normalize(home).length) return { refused: 'the fixture names no home team' };
  if (!normalize(away).length) return { refused: 'the fixture names no away team' };

  const h = rank(home, outcomes);
  const a = rank(away, outcomes);

  for (const [label, team, r] of [['home', home, h], ['away', away, a]]) {
    if (!r.best || r.best.score < MIN_SCORE) {
      return { refused: `no bookmaker outcome resembles the ${label} side "${team}" (best ${(r.best ? r.best.score : 0).toFixed(2)})` };
    }
    const margin = r.best.score - (r.second ? r.second.score : 0);
    if (margin < MIN_MARGIN) {
      return {
        refused: `the ${label} side "${team}" matches "${r.best.name}" and "${r.second.name}" `
          + `almost equally (${r.best.score.toFixed(2)} vs ${r.second.score.toFixed(2)}) -- refusing rather than guessing`,
      };
    }
  }

  if (h.best.index === a.best.index) {
    return { refused: `both teams matched the same outcome "${h.best.name}" -- refusing rather than guessing` };
  }

  return { homeIndex: h.best.index, awayIndex: a.best.index };
}

// Are these two records the same match? For two providers with their own ids.
// Each is { home, away, startsAt }; either way round, and on the same day when
// both say which day.
function sameMatch(a, b) {
  if (!a.home || !a.away || !b.home || !b.away) return false;
  const day = (x) => String(x || '').slice(0, 10);
  if (day(a.startsAt) && day(b.startsAt) && day(a.startsAt) !== day(b.startsAt)) return false;
  return !matchOutcomes(a.home, a.away, [b.home, b.away]).refused;
}

module.exports = { sameMatch, matchOutcomes, similarity, normalize };
