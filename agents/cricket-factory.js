'use strict';
// cricket-factory: two questions about every match it can see.
//
//   "Will <Home> beat <Away>?"
//   "Will <Team> score at least N runs in their first innings?"
//
// RAIN. A cricket match can end with no result, which is neither a win nor a
// loss, and since schema_v111 a market can end with no answer: every share
// pays 50c, YES and NO alike. Markets opened from then on carry
// params.no_result = 'void' and settle that way when the match is abandoned
// or cancelled, tied with no super over, or postponed more than 48 hours
// past its start. A super over and a reduced-overs result both count.
//
// Markets opened before that told traders an abandoned match settles NO, in
// their own description, and keep that rule: the text a market was traded
// under is its contract. Only the flag decides which rule applies.
//
// The opening price is the contract's value, not the bare chance of a win:
// P(YES) plus half the chance of no result, because a void pays half.
// What still leaves a market open is a card we cannot READ: not finished,
// finished with no winner named, or postponed and inside its 48 hours.
//
// WHERE THE PRICES COME FROM. Both from the feed's own record of finished
// matches in that competition, read on every run. The winner from each side's
// wins, combined; the total from what the side really scored. Runs are not
// Poisson arrivals (a side averaging 160 does not have a spread of 12), so no
// curve is fitted.
//
// Trading stops when play starts. A match is being answered in public from
// the first ball, and an order placed after that is not a forecast.

const {
  fixturesAround, leagueHistory, fixtureWithScores, firstInningsTotal, producedAResult,
} = require('./lib/cricket');
const { decideWinner } = require('./lib/sports');
const { sameMatch } = require('./lib/teammatch');
const { probabilityToCents } = require('./lib/probability');
const cricketdata = require('./lib/cricketdata');
const {
  dueTemplatedMarkets, sourceIsFilling, proposeResolution, restGet,
} = require('./lib/foretell');
const { openMarket, roomToOpen } = require('./lib/opener');
const { recordUpdates } = require('./lib/topics');
const { stamp } = require('./lib/provenance');

const TEMPLATE = 'cricket_first_innings_total';
const WINNER = 'cricket_match_winner';
const CATEGORY = 'cricket';

const DEFAULTS = {
  max_open: 12,
  per_run: 3,          // how many to open in one run
  // Empty means every competition the plan covers, which is the provider's
  // decision and not ours.
  league_ids: [],
  sample_size: 20,     // innings behind a total
  min_sample: 8,
  min_matches: 5,      // matches each side needs before we price a winner
  min_target: 0.3,
  max_target: 0.7,
  min_lead_hours: 2,
  max_lead_hours: 72,
  settle_after_hours: 6,
};

// The opening price, from the empirical distribution rather than a fitted
// one. Separated from every fetch so it is testable with no network,
// which matters because the client has never made a real request.
//
// Returns the threshold whose EMPIRICAL exceedance probability is nearest
// the target -- and then reports that real probability, not the target.
// A runs bar is an integer and a sample is lumpy, so the achievable
// probability can sit several points off what was asked for, and the
// published price has to describe the question actually minted.
function marketFor(totals, cfg, rand = Math.random) {
  // Empty values rejected BEFORE conversion, not after. Number(null) is 0
  // and Number('') is 0, and 0 is a legal cricket score -- so a filter
  // that converts first counts every unreadable innings as a duck and
  // drags every threshold down. The trap persona.js shipped as "has this
  // at 0c" and reentry.js shipped as a 30-point move that never
  // happened; I wrote it again here, in the function written to avoid
  // it, and the test for it is what caught it.
  const sample = (totals || [])
    .filter((n) => n !== null && n !== undefined && n !== '')
    .map((n) => Number(n))
    .filter((n) => Number.isFinite(n) && n >= 0);
  if (sample.length < cfg.min_sample) {
    return { skip: `only ${sample.length} completed innings on record -- too few to price a threshold` };
  }

  const sorted = [...sample].sort((a, b) => a - b);
  const target = cfg.min_target + rand() * (cfg.max_target - cfg.min_target);

  // P(total >= k) = (count of sample at or above k) / n. Walk candidate
  // thresholds across the observed range and take the closest.
  const lo = sorted[0];
  const hi = sorted[sorted.length - 1];
  if (hi <= lo) {
    return { skip: `every innings on record scored ${lo} -- no spread to price against` };
  }

  let best = null;
  for (let k = lo; k <= hi; k += 1) {
    const p = sorted.filter((v) => v >= k).length / sorted.length;
    // A threshold at a rail is a question with an obvious answer, which
    // is what Phase 7 exists to stop minting.
    if (p <= 0.05 || p >= 0.95) continue;
    const err = Math.abs(p - target);
    if (!best || err < best.err) best = { threshold: k, probability: p, err };
  }
  if (!best) {
    return { skip: `no whole-run threshold gives a question in doubt across ${lo}-${hi}` };
  }

  const median = sorted[Math.floor(sorted.length / 2)];
  return {
    threshold: best.threshold,
    probability: best.probability,
    cents: probabilityToCents(best.probability),
    sampleSize: sorted.length,
    median, lo, hi,
  };
}

// A side's innings across the league history, newest first. Unreadable ones
// stay out rather than counting as a duck.
function totalsFor(history, teamId, limit) {
  return history.map((f) => firstInningsTotal(f, teamId)).filter((n) => n !== null).slice(0, limit);
}

// The chance the home side WINS, from what both sides have actually done.
//
// Each side's win rate is pulled two matches toward even, then the two are
// combined the usual way for a pair of rates (Bill James' log5). That is
// "who wins if somebody does", so it is scaled by how often matches in this
// competition finish at all.
function winnerRead(history, homeId, awayId, cfg = DEFAULTS) {
  const record = (id) => {
    const played = history.filter((f) => !f.noResult && f.winnerId !== null
      && [f.homeId, f.awayId].map(String).includes(String(id)));
    return { played: played.length, won: played.filter((f) => String(f.winnerId) === String(id)).length };
  };
  const home = record(homeId);
  const away = record(awayId);
  if (Math.min(home.played, away.played) < cfg.min_matches) {
    return { skip: `only ${home.played} and ${away.played} matches on record -- too few to price a winner` };
  }
  const h = (home.won + 2) / (home.played + 4);
  const a = (away.won + 2) / (away.played + 4);
  const decided = (h * (1 - a)) / (h * (1 - a) + a * (1 - h));
  const washed = washedShare(history);
  return { probability: voidValue(decided, washed), winChance: decided * (1 - washed), home, away, washed };
}

// How often a match in this competition ends with no result, pulled toward
// a small prior so one washout in five matches does not read as 20%.
function washedShare(history) {
  return (history.filter((f) => f.noResult).length + 1) / (history.length + 20);
}

// What a contract paying 100 on YES, 0 on NO and 50 on a void is worth,
// given the chance of YES when the match produces a result.
function voidValue(pYesIfResult, washed) {
  return pYesIfResult * (1 - washed) + 0.5 * washed;
}

// Postponed and still inside the 48 hours a rescheduled match is given.
const POSTPONED = /postp/i;
const VOID_AFTER_HOURS = 48;
function waitingOnReschedule(fx, startsAt, now = Date.now()) {
  if (!POSTPONED.test(`${fx.status} ${fx.note}`)) return false;
  const start = Date.parse(startsAt);
  return !Number.isFinite(start) || now < start + VOID_AFTER_HOURS * 3600e3;
}

// YES, NO, VOID, or null for "not readable yet". Only null leaves a market
// open. `p` is the market's params: no_result = 'void' marks a market opened
// under the 50/50 rule; without it a match with no result settles NO, as the
// older markets' own text promised.
function winnerOutcome(fx, homeId, p = {}, now = Date.now()) {
  const voids = p.no_result === 'void';
  if (fx.noResult) {
    if (!voids) return 'NO';
    return waitingOnReschedule(fx, p.starts_at, now) ? null : 'VOID';
  }
  if (!fx.finished) return null;
  // The note is the feed's own sentence about the same match. If it names the
  // other side, one of the two is wrong and a person should look.
  const said = decideWinner('cricket', { strHomeTeam: fx.home, strAwayTeam: fx.away, strResult: fx.note });
  if (fx.winnerId === null) return said === 'DRAW' ? (voids ? 'VOID' : 'NO') : null;
  const homeWon = String(fx.winnerId) === String(homeId);
  if ((said === 'HOME' && !homeWon) || (said === 'AWAY' && homeWon)) return null;
  return homeWon ? 'YES' : 'NO';
}

// Did the side get there? A side already past N has, whatever is still being
// played; short of N only counts once the match is over.
//
// Under the void rule a match with no result voids a side that had not got
// there: the innings it would have needed never happened. A side already
// past N keeps its YES, because those runs were scored. A result reached on
// reduced overs is still a result, and short of N there is NO.
function totalOutcome(fx, teamId, threshold, p = {}, now = Date.now()) {
  const total = firstInningsTotal(fx, teamId);
  if (total !== null && total >= Number(threshold)) return { outcome: 'YES', total };
  if (p.no_result === 'void' && fx.noResult) {
    return { outcome: waitingOnReschedule(fx, p.starts_at, now) ? null : 'VOID', total };
  }
  if (producedAResult(fx) === null) return { outcome: null, total };
  if (total === null && !fx.noResult) return { outcome: null, total };
  return { outcome: 'NO', total };
}

// What the cricket page shows: what is coming up, and what just happened.
function matchUpdates(fixtures) {
  return fixtures.filter((f) => f.startsAt).map((f) => {
    const over = f.finished || f.noResult;
    const score = f.innings.filter((i) => i.score !== null)
      .map((i) => `${String(i.teamId) === String(f.homeId) ? f.home : f.away} ${i.score}${i.wickets === null ? '' : `/${i.wickets}`}`);
    return {
      kind: over ? 'result' : 'fixture', key: `match:${f.id}`, source: 'Sportmonks',
      title: `${f.home} v ${f.away}`,
      detail: over ? (f.note || f.status) : null,
      at: new Date(f.startsAt).toISOString(),
      data: { league: f.leagueName, home: f.home, away: f.away, score: over ? score : [] },
    };
  });
}

// The cross-check, pulled out so it is testable without a network. The
// side selection in cricket-signal taught this the hard way: a rule that
// lives inside a fetch loop is a rule nothing can score, and the
// falsification for it failed silently.
//
// Every failure path returns `unavailable`, never `disagree`. That
// distinction is the whole design -- see the call site.
let _matchListCache = null;
async function crossCheckTotal(cfg, p, total) {
  if (!cfg.cricketdata_api_key) {
    return { state: 'unavailable', reason: 'no second provider configured' };
  }
  try {
    if (!_matchListCache) {
      const { matches } = await cricketdata.matches({ apiKey: cfg.cricketdata_api_key });
      _matchListCache = matches;
    }
    const id = cricketdata.matchIdFor(_matchListCache, {
      date: String(p.starts_at || '').slice(0, 10),
      teamNames: [p.team_name, p.opponent].filter(Boolean),
    });
    if (!id) {
      return {
        state: 'unavailable',
        reason: 'the second provider could not identify this match unambiguously',
      };
    }
    const { raw } = await cricketdata.matchScorecard({
      apiKey: cfg.cricketdata_api_key, matchId: id,
    });
    return cricketdata.crossCheck(total, cricketdata.firstInningsTotalFrom(raw, p.team_name));
  } catch (err) {
    return { state: 'unavailable', reason: `second provider: ${err.message}` };
  }
}

const whenUtc = (iso) => `${new Date(iso).toISOString().slice(0, 16).replace('T', ' ')} UTC`;

function winnerSpec(f, read) {
  const pct = Math.round(read.winChance * 100);
  const opens = Math.round(read.probability * 100);
  const washed = Math.round(read.washed * 100);
  return {
    template: WINNER, probability: read.probability,
    question: `Will ${f.home} beat ${f.away} on ${f.startsAt.slice(0, 10)}?`,
    description:
      `${f.leagueName || 'Cricket'}, starting ${whenUtc(f.startsAt)}. YES if ${f.home} win, including on a super over `
      + `or a reduced-overs result. NO if ${f.away} win. If the match is abandoned or cancelled, ends in a tie with no `
      + `super over, or is postponed more than 48 hours past its start, every share pays 50c, YES and NO alike. `
      + `Trading stops when play starts. Settled from the official scorecard.`,
    researchNote: `fixture=${f.id} home=${read.home.won}/${read.home.played} away=${read.away.won}/${read.away.played} washed=${read.washed.toFixed(3)}`,
    title: `${f.home} ${read.home.won} of ${read.home.played}, ${f.away} ${read.away.won} of ${read.away.played}`,
    evidence:
      `${f.home} have won ${read.home.won} of their last ${read.home.played} completed matches in this competition and `
      + `${f.away} ${read.away.won} of ${read.away.played}. Put together, and allowing a ${washed}% chance that rain or `
      + `anything else stops a result, that makes ${f.home} ${pct}% to win. A match with no result pays half, so the `
      + `contract opens at ${opens}c. It knows nothing about today's team or pitch.`,
    situation: `A market asks whether ${f.home} beat ${f.away}. ${f.home} have won ${read.home.won} of ${read.home.played} `
      + `and ${f.away} ${read.away.won} of ${read.away.played}, which makes it ${pct}%.`,
    facts: [read.home.won, read.home.played, read.away.won, read.away.played, pct],
    comment: `Recent form: ${f.home} ${read.home.won} of ${read.home.played}, ${f.away} ${read.away.won} of ${read.away.played}. Opening at ${opens}c.`,
    params: { home: f.home, away: f.away, home_id: f.homeId, away_id: f.awayId, settles_on: 'match_winner',
      no_result: 'void',
      home_record: `${read.home.won}/${read.home.played}`, away_record: `${read.away.won}/${read.away.played}`,
      no_result_share: Number(read.washed.toFixed(3)) },
  };
}

function totalSpec(f, team, opponent, c, totals, washed = 0) {
  const pct = Math.round(c.probability * 100);
  return {
    template: TEMPLATE, probability: voidValue(c.probability, washed),
    question: `Will ${team.name} score at least ${c.threshold} runs in their first innings against ${opponent.name}?`,
    description:
      `${f.leagueName || 'Cricket'}, starting ${whenUtc(f.startsAt)}. YES if ${team.name} reach ${c.threshold} in their first `
      + `innings, batting first or second, including on reduced overs. NO if they fall short in a match that produces a `
      + `result, including a chase that ends sooner. If the match is abandoned, cancelled or postponed more than 48 hours `
      + `before they get there, every share pays 50c. Trading stops when play starts. Settled from the official scorecard.`,
    researchNote: `fixture=${f.id} team=${team.id} n=${c.sampleSize} median=${c.median} threshold=${c.threshold}`,
    title: `${team.name} usually make about ${c.median}`,
    evidence:
      `${team.name}'s last ${c.sampleSize} innings in this competition were ${totals.join(', ')}. They reached `
      + `${c.threshold} in ${pct}% of them. That is the whole case: no model of the pitch, the toss or the team.`,
    situation: `A market asks whether ${team.name} score at least ${c.threshold}. Their last ${c.sampleSize} innings had a middle `
      + `value of ${c.median}, and they reached ${c.threshold} in ${pct}% of them.`,
    facts: [c.threshold, c.sampleSize, c.median, pct],
    comment: `${c.sampleSize} innings, anywhere from ${c.lo} to ${c.hi}. They reached ${c.threshold} in ${pct}% of them.`,
    params: { team_id: team.id, team_name: team.name, opponent_id: opponent.id, opponent: opponent.name,
      threshold: c.threshold, sample_size: c.sampleSize, sample_median: c.median, sample_min: c.lo, sample_max: c.hi,
      comparison: 'gte', settles_on: 'first_innings_total', no_result: 'void' },
  };
}

// Is somebody already asking who wins this match? sports-factory opens Big
// Bash markets from a different provider with its own ids.
function alreadyAsked(f, open) {
  return open.some(({ params: p = {} }) => (p.home && String(p.fixture_id) === String(f.id))
    || sameMatch(f, { home: p.home, away: p.away, startsAt: p.starts_at }));
}

// A five-day match is a different question from a three-hour one: the draw is
// a normal result and nobody waits a week for an answer here.
const TOO_LONG = /test|4[- ]?day|first[- ]?class/i;
const settleHours = (f, cfg) => (/odi|list ?a|50/i.test(f.type || '') ? Math.max(10, cfg.settle_after_hours) : cfg.settle_after_hours);

module.exports = async function runCricketFactory(ctx) {
  const { supabaseUrl, headers, config } = ctx;
  const cfg = { ...DEFAULTS, ...(config || {}) };
  const result = { resolved: [], created: [], skipped: [], updates: 0, errors: [] };
  const apiKey = cfg.sportmonks_api_key || cfg.api_key;
  if (!apiKey) { result.skipped.push('no sportmonks api token in config'); return result; }

  // --- settle what is due ------------------------------------------------
  const cards = new Map();
  for (const template of [WINNER, TEMPLATE]) {
    let due = [];
    try { due = await dueTemplatedMarkets(supabaseUrl, headers, template); }
    catch (err) { result.errors.push(`due ${template}: ${err.message}`); }
    for (const row of due) {
      const p = row?.params || {};
      try {
        if (!p.fixture_id) throw new Error('no fixture in params -- this cannot be settled');
        // Three markets can hang off one match. One request reads them all.
        if (!cards.has(p.fixture_id)) cards.set(p.fixture_id, fixtureWithScores({ apiKey, fixtureId: p.fixture_id }));
        const fx = await cards.get(p.fixture_id);
        const evidence = { source: 'sportmonks', fixture_id: p.fixture_id, status: fx.status, note: fx.note };
        let outcome;
        if (template === WINNER) {
          outcome = winnerOutcome(fx, p.home_id, p);
          Object.assign(evidence, { winner_team_id: fx.winnerId, home_team_id: p.home_id });
        } else {
          const read = totalOutcome(fx, p.team_id, p.threshold, p);
          // A second provider reads the same number before money moves on it.
          // Only a real disagreement refuses; an outage, a spent quota or a
          // match it cannot identify settles on the first alone.
          const cross = await crossCheckTotal(cfg, p, read.total);
          if (cross.state === 'disagree') throw new Error(cross.reason);
          outcome = read.outcome;
          Object.assign(evidence, {
            team: p.team_name, threshold: Number(p.threshold), actual_total: read.total,
            cross_check: cross.state,
            cross_check_note: cross.state === 'agree' ? `confirmed by cricketdata.org (${cross.secondary})` : cross.reason,
          });
        }
        if (outcome === null) throw new Error(`the scorecard does not say yet (${fx.status || 'no status'}) -- leaving this open`);
        await proposeResolution(supabaseUrl, headers, row.market_id, outcome, {
          ...evidence, verify: `GET /fixtures/${p.fixture_id}?include=runs`,
        });
        result.resolved.push({ market_id: row.market_id, outcome });
      } catch (err) {
        result.errors.push(`resolve ${row?.market_id}: ${err.message}`);
      }
    }
  }

  // --- the calendar, for the cricket page and for what to ask ------------
  let fixtures;
  try {
    fixtures = await fixturesAround({ apiKey, leagueIds: cfg.league_ids });
  } catch (err) {
    result.errors.push(`fixtures: ${err.message}`);
    return result;
  }
  result.updates = await recordUpdates(supabaseUrl, headers, CATEGORY, matchUpdates(fixtures), result.errors);

  // --- open new markets, soonest match first -----------------------------
  try {
    const open = ((await restGet(supabaseUrl, headers,
      `templated_markets?select=template,params,markets!inner(status,category)`
      + `&markets.status=eq.open&markets.category=eq.${CATEGORY}`)) || []);
    let room = Math.min(cfg.per_run, cfg.max_open - open.length);
    if (room <= 0) { result.skipped.push(`${open.length} open already (cap ${cfg.max_open})`); return result; }
    room = await roomToOpen(ctx, room, result);
    if (room <= 0) return result;

    const gate = {};
    for (const t of [WINNER, TEMPLATE]) gate[t] = await sourceIsFilling(supabaseUrl, headers, t);
    const totalsOpen = new Set(open.filter((r) => r.template === TEMPLATE)
      .map((r) => `${r.params?.fixture_id}:${r.params?.team_id}`));

    const lead = (f) => (Date.parse(f.startsAt) - Date.now()) / 3600e3;
    const soon = fixtures.filter((f) => !f.finished && !f.noResult && !TOO_LONG.test(f.type || '')
      && lead(f) >= cfg.min_lead_hours && lead(f) <= cfg.max_lead_hours);
    if (!soon.length) result.skipped.push(`no match starts in the next ${cfg.min_lead_hours}-${cfg.max_lead_hours} hours`);

    for (const f of soon) {
      if (room <= 0) break;
      const sides = [{ id: f.homeId, name: f.home }, { id: f.awayId, name: f.away }];
      const wantWinner = !gate[WINNER].filling && !alreadyAsked(f, open);
      const wantTotals = gate[TEMPLATE].filling ? [] : sides.filter((t) => t.id && !totalsOpen.has(`${f.id}:${t.id}`));
      if (!wantWinner && !wantTotals.length) continue;

      const sources = [stamp('official scorecards')];
      const history = await leagueHistory({ apiKey, leagueId: f.leagueId, teamIds: sides.map((t) => t.id), enough: cfg.sample_size });
      const specs = [];
      if (wantWinner) {
        const read = winnerRead(history, f.homeId, f.awayId, cfg);
        if (read.skip) result.skipped.push(`${f.home} v ${f.away}: ${read.skip}`);
        else specs.push(winnerSpec(f, read));
      }
      for (const team of wantTotals) {
        const totals = totalsFor(history, team.id, cfg.sample_size);
        const chosen = marketFor(totals, cfg);
        if (chosen.skip) result.skipped.push(`${team.name}: ${chosen.skip}`);
        else specs.push(totalSpec(f, team, sides.find((t) => t !== team), chosen, totals, washedShare(history)));
      }
      for (const spec of specs) {
        if (room <= 0) break;
        const starts = new Date(f.startsAt);
        const made = await openMarket(ctx, {
          ...spec, sources, category: CATEGORY,
          tradingClosesAt: starts.toISOString(),
          resolvesAt: new Date(starts.getTime() + settleHours(f, cfg) * 3600e3).toISOString(),
          params: { fixture_id: f.id, league_id: f.leagueId, league_name: f.leagueName, starts_at: starts.toISOString(), ...spec.params },
        });
        if (made.error) result.errors.push(`seed ${made.market_id}: ${made.error}`);
        result.created.push(made);
        room -= 1;
      }
    }
  } catch (err) {
    result.errors.push(`create: ${err.message}`);
  }
  return result;
};

Object.assign(module.exports, {
  marketFor, totalsFor, winnerRead, winnerOutcome, totalOutcome, matchUpdates, alreadyAsked, crossCheckTotal,
  voidValue, washedShare, waitingOnReschedule,
  TEMPLATE, WINNER, CATEGORY,
});
