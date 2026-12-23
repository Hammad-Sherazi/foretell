'use strict';
// Offline tests for agents/lib/sports.js and the multi-sport plumbing.
//
// Opens with the case that made this module necessary: a cricket card
// whose two score figures say one thing and whose result says another.
// A score comparison is correct in four of these five sports and flatly
// wrong in the fifth, and being wrong there pays the wrong side and
// writes a permanent forecast_scores row.

const assert = require('assert');
const fs = require('fs');
const sports = require('../agents/lib/sports');
const db = require('../agents/lib/sportsdb');

let pass = 0, attempted = 0;
function check(name, fn) {
  attempted += 1;
  try { fn(); console.log(`  ok  ${name}`); pass += 1; }
  catch (err) { console.log(`  FAIL  ${name}\n        ${err.message}`); process.exitCode = 1; }
}

const ev = (o) => ({ strHomeTeam: 'England', strAwayTeam: 'India', ...o });

// --- the production case this exists for -------------------------------
check('a drawn Test is NOT a home win, however far ahead the scorecard reads', () => {
  // England 420, India 310, and the match is drawn. Comparing the two
  // integers says HOME by a hundred runs. It is a draw, and a home-win
  // market resolves NO.
  const e = ev({ intHomeScore: '420', intAwayScore: '310', strStatus: 'Match Drawn' });
  assert.strictEqual(sports.decideWinner('cricket', e), 'DRAW');
  assert.strictEqual(sports.homeWinOutcome('cricket', e), 'NO');
  // And the comparison the other four sports use would have got it wrong.
  assert.strictEqual(sports.decideWinner('soccer', e), 'HOME');
});
check('a chase won by wickets reads from the text, not the runs', () => {
  const e = ev({ strHomeTeam: 'India', strAwayTeam: 'Australia',
                 intHomeScore: '180', intAwayScore: '181',
                 strResult: 'Australia won by 6 wickets' });
  assert.strictEqual(sports.decideWinner('cricket', e), 'AWAY');
});
check('a cricket card with scores and NO result text refuses rather than guessing', () => {
  // This is the one that matters most. The scores are right there and
  // comparable, and they are not the result. Refusing leaves the market
  // open for a human, which is the correct direction to be wrong in.
  const e = ev({ intHomeScore: '180', intAwayScore: '181' });
  assert.strictEqual(sports.decideWinner('cricket', e), null);
  assert.strictEqual(sports.homeWinOutcome('cricket', e), null);
});
check('a refusal is not a draw, and never becomes NO by accident', () => {
  // null and 'DRAW' both mean "not a home win" in the end, and they must
  // not be collapsed: one settles the market, the other must not.
  assert.strictEqual(sports.homeWinOutcome('cricket', ev({})), null);
  assert.strictEqual(sports.homeWinOutcome('cricket', ev({ strStatus: 'Match Drawn' })), 'NO');
});

// --- abandonment, in every sport ---------------------------------------
check('an abandoned match is a no-result even when stale scores sit on the card', () => {
  for (const sport of ['soccer', 'cricket', 'baseball', 'afl', 'basketball']) {
    const e = ev({ intHomeScore: '2', intAwayScore: '0', strStatus: 'Match Abandoned' });
    assert.strictEqual(sports.decideWinner(sport, e), 'NO_RESULT', sport);
    assert.strictEqual(sports.homeWinOutcome(sport, e), 'NO', sport);
  }
});

// --- the score sports ---------------------------------------------------
check('score sports read the score, both ways and at the bar', () => {
  for (const sport of ['soccer', 'basketball', 'baseball', 'afl']) {
    assert.strictEqual(sports.decideWinner(sport, ev({ intHomeScore: '3', intAwayScore: '1' })), 'HOME', sport);
    assert.strictEqual(sports.decideWinner(sport, ev({ intHomeScore: '1', intAwayScore: '3' })), 'AWAY', sport);
    assert.strictEqual(sports.decideWinner(sport, ev({ intHomeScore: '2', intAwayScore: '2' })), 'DRAW', sport);
  }
});
check('a card with no score posted is null, never a 0-0 draw', () => {
  // Number(null) is 0 and 0 is finite -- the trap persona.js and
  // reentry.js each shipped. A match with no score is not a goalless one.
  for (const v of [null, undefined, '']) {
    assert.strictEqual(sports.decideWinner('soccer', ev({ intHomeScore: v, intAwayScore: v })), null, String(v));
  }
});

// --- team naming, which is teammatch.js's hazard in a new place --------
check('a team is named only when every significant word of it appears', () => {
  // "Manchester" alone must not pick either Manchester club.
  assert.strictEqual(sports.namesTeam('Manchester United won by 2', 'Manchester United'), true);
  assert.strictEqual(sports.namesTeam('Manchester United won by 2', 'Manchester City'), false);
  assert.strictEqual(sports.namesTeam('Manchester won', 'Manchester United'), false);
});
check('a result naming both sides as winner is refused rather than picked between', () => {
  const e = ev({ strHomeTeam: 'India', strAwayTeam: 'India A',
                 strResult: 'India won by 5 wickets' });
  // "India" is contained in "India A", so both read as named. Refusing is
  // the only safe answer when the text cannot be told apart.
  assert.strictEqual(sports.decideWinner('cricket', e), null);
});

// --- priors --------------------------------------------------------------
check('every sport has its own home-win prior, and they genuinely differ', () => {
  const priors = Object.values(sports.SPORTS).map((s) => s.homeWinPrior);
  for (const p of priors) assert.ok(p > 0.3 && p < 0.75, `implausible prior ${p}`);
  assert.ok(new Set(priors).size >= 4, 'the priors are nearly all the same number');
  // Football's 45% is well under even money because a draw resolves NO;
  // basketball has no draws and sits well above it. One borrowed constant
  // across five sports misprices four of them.
  assert.ok(sports.SPORTS.basketball.homeWinPrior - sports.SPORTS.soccer.homeWinPrior > 0.1);
});
check('a sport with no result-reading rule is refused, not defaulted', () => {
  // We can read football and cannot read snooker, and a default would
  // settle snooker markets with football's rules.
  assert.strictEqual(sports.sportKeyFromSportsdb('Snooker'), null);
  assert.strictEqual(sports.sportKeyFromSportsdb('Ice Hockey'), null);
  assert.strictEqual(sports.decideWinner('snooker', ev({ intHomeScore: '3', intAwayScore: '1' })), null);
});

// --- league lookup -------------------------------------------------------
const CATALOGUE = [
  { id: '4328', name: 'English Premier League', alternate: 'EPL, Premiership', sport: 'Soccer' },
  { id: '4387', name: 'NBA', alternate: 'National Basketball Association', sport: 'Basketball' },
  { id: '4904', name: 'WNBA', alternate: "Women's NBA", sport: 'Basketball' },
];
check('a league matches on its exact name or a listed alternate, case-insensitively', () => {
  assert.ok(db.matchesName(CATALOGUE[0], 'English Premier League'));
  assert.ok(db.matchesName(CATALOGUE[0], 'EPL'));
  assert.ok(db.matchesName(CATALOGUE[1], 'nba'));
});
check('NBA does not match WNBA -- a substring test would fill the board with the wrong fixtures', () => {
  assert.strictEqual(db.matchesName(CATALOGUE[2], 'NBA'), false);
  assert.strictEqual(db.matchesName(CATALOGUE[1], 'WNBA'), false);
});
check('a partial name is refused rather than fuzzily matched', () => {
  // A league chosen by near-match is a season of markets about a
  // competition nobody asked for, and nothing errors.
  assert.strictEqual(CATALOGUE.some((r) => db.matchesName(r, 'Premier League')), false);
  assert.strictEqual(CATALOGUE.some((r) => db.matchesName(r, 'Basketball')), false);
});

// --- the plumbing, read from source --------------------------------------
const FACTORY = fs.readFileSync(`${__dirname}/../agents/sports-factory.js`, 'utf8');
const SIGNAL = fs.readFileSync(`${__dirname}/../agents/sports-signal.js`, 'utf8');

check('the factory stores the sport in params rather than leaving it in prose', () => {
  // Resolution has to know HOW to read this sport's result, and nothing
  // else in the row says. A fact recoverable only from the question text
  // is the threshold-polarity bug.
  assert.match(FACTORY, /sport:\s*league\.sportKey/);
});
check('both agents default a sport-less market to soccer, so live markets keep resolving', () => {
  // Markets are open right now with no `sport` in params. Reading
  // undefined would refuse every one of them.
  assert.match(FACTORY, /params\.sport \|\| 'soccer'/);
  assert.match(SIGNAL, /params\.sport \|\| 'soccer'/);
});
check('the factory refuses to settle on a null decision rather than defaulting to NO', () => {
  assert.match(FACTORY, /outcome === null/);
  assert.ok(!/homeScore > .*awayScore/.test(FACTORY),
    'the factory still compares two integers somewhere -- that is wrong for cricket');
});
check('no league id is hardcoded for the new sports', () => {
  // A table of ids nobody here can verify, where a wrong one does not
  // error but quietly returns another competition.
  const ids = (FACTORY.match(/\b4\d{3}\b/g) || []).filter((n) => n !== '4328');
  assert.deepStrictEqual(ids, [], `hardcoded league ids: ${ids.join(', ')}`);
});
check('every sport has at least one league listed, and the busiest has several', () => {
  // A league is seasonal and a sport is not. On 23 December, MLB, the AFL
  // and the IPL were all out of season -- a one-league-per-sport list would
  // have produced a board of soccer and basketball while three sports
  // looked broken. They were not broken; nobody was playing.
  const m = FACTORY.match(/const DEFAULT_LEAGUES = \{([\s\S]*?)\n\};/);
  assert.ok(m, 'DEFAULT_LEAGUES is no longer a per-sport map');
  for (const key of Object.keys(sports.SPORTS)) {
    assert.ok(new RegExp(`\\b${key}:\\s*\\[`).test(m[1]), `${key} has no leagues listed`);
  }
  // The IPL runs about two months and the AFL about six; a sport whose
  // only listed league has a short season is dark for most of the year.
  // Counting the TOTAL was the first version of this assertion and it did
  // not fire when cricket's alternate was removed, because the total
  // stayed above any floor. The count that matters is per sport.
  const leaguesIn = (key) => {
    const block = m[1].match(new RegExp(`${key}:\\s*\\[([^\\]]*)\\]`));
    return block ? (block[1].match(/'/g) || []).length / 2 : 0;
  };
  for (const key of ['cricket', 'soccer', 'basketball', 'baseball']) {
    assert.ok(leaguesIn(key) >= 2,
      `${key} lists only ${leaguesIn(key)} league, so it goes dark out of season`);
  }
});
check('the board is balanced by sport, not by league', () => {
  // Balancing on leagues hands soccer four slots to cricket's two purely
  // because soccer has more competitions listed -- a fact about the
  // catalogue rather than about what the board should look like.
  assert.match(FACTORY, /openBySport/);
  assert.ok(!/openByLeague/.test(FACTORY), 'still round-robins by league');
});
check('out of season is reported separately from misconfigured', () => {
  // An empty fixture list in December is a sport nobody is playing, not a
  // fault. Lumping the two together is how a working agent reads as broken.
  assert.match(FACTORY, /outOfSeason/);
  assert.match(FACTORY, /nothing scheduled in/);
});
check('the signal agent refuses a sample too thin to be a form read', () => {
  assert.match(SIGNAL, /too thin to call/);
});

if (attempted < 21) {
  console.log(`  FAIL  only ${attempted} checks attempted -- the suite was cut short`);
  process.exitCode = 1;
}
console.log(`\n  ${pass} passed${process.exitCode ? ', SOME FAILED' : ', all green'}`);
