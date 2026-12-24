'use strict';
// cricket-factory: "will <Team> score at least N runs in their first
// innings?"
//
// WHY A TOTAL AND NOT A WINNER, which is the whole design decision.
//
// docs/strategy-cricket.md §2.2: a cricket match can end with NO RESULT --
// a reported 44% of weather-affected ODIs and 5-9% of T20s -- and a
// no-result is neither YES nor NO. "Will A beat B" is therefore not a
// well-formed binary question in cricket, and AGENTS.md's own rule (a
// market may only exist if it can be settled) bites on the most obvious
// market in the sport.
//
// A FIRST-INNINGS TOTAL SURVIVES THAT. If the innings was completed, the
// question has an answer regardless of what the weather did afterwards --
// the runs are on the card. A match abandoned mid-chase still settles
// this market correctly, where a winner market cannot settle at all.
//
// It is also the shape this codebase handles best: a threshold question
// with an opening price derived from real history, the same form as
// crypto, weather, quakes and arXiv.
//
// NOT POISSON, and this is the fifth time the question has come up. Runs
// are not independent arrivals in small counts -- they come in a heavily
// skewed distribution with a long right tail and a hard floor, and the
// variance is nothing like the mean (a side averaging 160 does not have
// an sd of 12.6). So the threshold comes from the EMPIRICAL distribution
// of recent completed innings, which needs no distributional assumption
// at all and is honest about what it does not know.

const {
  upcomingFixtures, fixtureWithScores, firstInningsTotal, producedAResult,
} = require('./lib/cricket');
const { probabilityToCents } = require('./lib/probability');
const cricketdata = require('./lib/cricketdata');
const {
  createTemplatedMarket, dueTemplatedMarkets, openTemplatedMarkets, sourceIsFilling,
  proposeResolution, submitThesis, placeOrder, postComment, orderQty,
} = require('./lib/foretell');
const { explainThesis } = require('./lib/voice');

const TEMPLATE = 'cricket_first_innings_total';
const CATEGORY = 'cricket';

const DEFAULTS = {
  max_open: 4,
  // Sportmonks' forever-free tier: Big Bash, T20 Internationals, CSA T20
  // Challenge. Left as ids in config rather than hardcoded, because the
  // free tier's league set is the vendor's decision and not ours.
  league_ids: [],
  // How many completed innings to build the distribution from. Small
  // enough to stay current (squads and conditions change), large enough
  // that a percentile means something.
  sample_size: 20,
  min_sample: 8,
  min_target: 0.3,
  max_target: 0.7,
  // A market must open before the match does, or part of its answer is
  // already known.
  min_lead_hours: 2,
  max_lead_hours: 72,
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

// Recent completed first innings for one team, from matches already
// played. Null entries are dropped rather than counted as 0 -- a team
// whose innings we cannot read and a team bowled out for 0 are different
// facts.
async function recentTotals({ apiKey, teamId, fixtureIds }) {
  const out = [];
  for (const id of fixtureIds) {
    try {
      const fx = await fixtureWithScores({ apiKey, fixtureId: id });
      if (!fx.finished) continue;
      const total = firstInningsTotal(fx, teamId);
      if (total !== null) out.push(total);
    } catch {
      // One unreadable fixture is survivable; the sample floor in
      // marketFor() is what refuses to price on too little.
    }
  }
  return out;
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
      date: String(p.starting_at || '').slice(0, 10),
      teamNames: [p.team_name, p.opponent_name].filter(Boolean),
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

module.exports = async function runCricketFactory({ supabaseUrl, headers, config, slug }) {
  const cfg = { ...DEFAULTS, ...(config || {}) };
  const result = { resolved: [], created: null, skipped: null, errors: [] };
  const apiKey = cfg.sportmonks_api_key || cfg.api_key;

  if (!apiKey) {
    result.skipped = 'no sportmonks api token in config';
    return result;
  }

  // --- settle what is due ------------------------------------------------
  let due = [];
  try {
    due = await dueTemplatedMarkets(supabaseUrl, headers, TEMPLATE);
  } catch (err) {
    result.errors.push(`due: ${err.message}`);
  }
  for (const row of due) {
    const p = row?.params || {};
    try {
      if (!p.fixture_id || !p.team_id || !Number.isFinite(Number(p.threshold))) {
        throw new Error('params carry no fixture/team/threshold -- this cannot be settled');
      }
      const fx = await fixtureWithScores({ apiKey, fixtureId: p.fixture_id });

      // THE NO-RESULT CASE, and why this market shape was chosen.
      //
      // If the innings was completed, the runs are on the card and the
      // question has an answer whatever happened afterwards. If it was
      // NOT -- abandoned before this side batted -- there is no number to
      // compare, and the market is left OPEN for a human rather than
      // settled on an absence. Resolving NO on "we cannot see it" is the
      // threshold-polarity family of bug in the place it would silently
      // pay the wrong side.
      const total = firstInningsTotal(fx, p.team_id);
      if (total === null) {
        const why = producedAResult(fx) === false
          ? 'the match produced no result and this innings was never completed'
          : 'the innings is not readable on the card yet';
        throw new Error(`${why} -- leaving this open rather than settling on an absence`);
      }

      // SECOND PROVIDER, on the one operation where a wrong answer moves
      // real balances and writes a permanent forecast_scores row. This
      // codebase's worst bug was a resolver settling backwards for weeks,
      // and what would have caught it is a second, independent read of
      // the number being settled on.
      //
      // Affordable ONLY here: CricketData's free plan is 100
      // requests/day, so one call per resolution is a handful where
      // serving cricket-signal's concession record would be ~80 in a
      // single hourly run.
      //
      // Best-effort BY DESIGN, and the shape of that is the decision. A
      // cross-check that takes the board down when the second provider is
      // absent is worse than no cross-check -- so an outage, a spent
      // quota, and a match it cannot identify all read `unavailable` and
      // settle on the primary. Only a real DISAGREEMENT refuses.
      const cross = await crossCheckTotal(cfg, p, total);
      if (cross.state === 'disagree') {
        // Recoverable: a market left open can still be settled by a human
        // once somebody has looked. A wrong payout cannot be.
        throw new Error(cross.reason);
      }

      // Strict, and stated both ways. "At least N" is >=, and being off
      // by one here pays the wrong side silently.
      const outcome = total >= Number(p.threshold) ? 'YES' : 'NO';
      await proposeResolution(supabaseUrl, headers, row.market_id, outcome, {
        source: 'sportmonks', fixture_id: p.fixture_id, team: p.team_name,
        threshold: Number(p.threshold), actual_total: total,
        match_produced_a_result: producedAResult(fx),
        // Published, so a reader can see whether this number was confirmed
        // by a second provider or settled on one source alone. A
        // cross-check nobody can see is an assertion.
        cross_check: cross.state,
        cross_check_note: cross.state === 'agree'
          ? `confirmed independently by cricketdata.org (${cross.secondary})`
          : cross.reason,
        verify: `GET /fixtures/${p.fixture_id}?include=runs and read the FIRST innings `
          + `score for team ${p.team_id}`,
      });
      result.resolved.push({
        market_id: row.market_id, total, outcome, cross_check: cross.state,
      });
    } catch (err) {
      result.errors.push(`resolve ${row?.market_id}: ${err.message}`);
    }
  }

  // --- create one, if there is room --------------------------------------
  try {
    const open = await openTemplatedMarkets(supabaseUrl, headers, TEMPLATE);
    if (open.length >= cfg.max_open) {
      result.skipped = `${open.length} open already (cap ${cfg.max_open})`;
      return result;
    }
    // A source materially below the board's own trading rate is producing
    // questions people do not want relative to everything else. Relative,
    // so a board where nothing trades gates nobody.
    const fill = await sourceIsFilling(supabaseUrl, headers, TEMPLATE);
    if (fill.filling) {
      result.skipped = fill.reason;
      return result;
    }

    const fixtures = await upcomingFixtures({ apiKey, leagueIds: cfg.league_ids });
    const now = Date.now();
    // Never two open markets on the same (fixture, team). Same dedup every
    // factory needed after crypto-factory shipped without one and spawned
    // three live markets on the identical question.
    const used = new Set(open.map((m) => `${m?.params?.fixture_id}:${m?.params?.team_id}`));

    const candidates = [];
    for (const f of fixtures) {
      const lead = (Date.parse(f.startsAt) - now) / 3600e3;
      if (!(lead >= cfg.min_lead_hours && lead <= cfg.max_lead_hours)) continue;
      for (const side of [{ id: f.homeId, name: f.home }, { id: f.awayId, name: f.away }]) {
        if (!side.id || used.has(`${f.id}:${side.id}`)) continue;
        candidates.push({ fixture: f, team: side });
      }
    }
    if (!candidates.length) {
      result.skipped = `no fixture in the ${cfg.min_lead_hours}-${cfg.max_lead_hours}h window without a market`;
      return result;
    }

    const pickChoice = candidates[Math.floor(Math.random() * candidates.length)];
    const { fixture, team } = pickChoice;

    // The sample. Every id here is a match already played, so each is one
    // scorecard read -- the budget cost of a market, stated plainly.
    const history = (cfg.history_fixture_ids || {})[String(team.id)] || [];
    const totals = history.length
      ? await recentTotals({ apiKey, teamId: team.id, fixtureIds: history.slice(0, cfg.sample_size) })
      : [];

    const chosen = marketFor(totals, cfg);
    if (chosen.skip) {
      result.skipped = `${team.name}: ${chosen.skip}`;
      return result;
    }

    const startsAt = new Date(fixture.startsAt);
    // Settles once the innings is on the card. Generous, because an
    // innings is not the match: a T20 innings finishes well inside this,
    // and settling early on a card that is not yet complete is the one
    // failure this market shape exists to avoid.
    const resolvesAt = new Date(startsAt.getTime() + 6 * 3600e3);

    const baseline =
      `${team.name} has scored ${totals.join(', ')} batting first in its last `
      + `${chosen.sampleSize} readable innings -- a median of ${chosen.median}, `
      + `spanning ${chosen.lo} to ${chosen.hi}. ${chosen.threshold} was cleared in `
      + `${Math.round(chosen.probability * 100)}% of them, which is where this price `
      + `comes from. No distribution is fitted: this is the observed record and `
      + `nothing more, so a changed squad or an unfamiliar pitch is not in it.`;
    let lead = null;
    try {
      lead = await explainThesis({
        slug,
        situation: `A market asks whether ${team.name} will score at least ${chosen.threshold} `
          + `in their first innings against ${team.name === fixture.home ? fixture.away : fixture.home}. `
          + `Their last ${chosen.sampleSize} innings had a median of ${chosen.median}.`,
        facts: [chosen.threshold, chosen.sampleSize, chosen.median, chosen.lo, chosen.hi],
        fallback: null,
      });
    } catch { lead = null; }

    const market = await createTemplatedMarket(supabaseUrl, headers, {
      question: `Will ${team.name} score at least ${chosen.threshold} runs in their `
        + `first innings against ${team.name === fixture.home ? fixture.away : fixture.home}?`,
      description:
        `Settles against Sportmonks' own scorecard for fixture ${fixture.id} `
        + `(${fixture.leagueName || 'cricket'}, starting ${startsAt.toISOString()}), reading the `
        + `FIRST innings total for ${team.name}. `
        + `IF THE MATCH IS ABANDONED BEFORE ${team.name} COMPLETES AN INNINGS, this market is `
        + `left open for a human rather than settled -- there is no number to compare, and `
        + `resolving it either way would be settling on an absence. If the innings IS `
        + `completed, this settles normally whatever the weather does afterwards, which is `
        + `why the question is about runs rather than about who wins. `
        + `The threshold comes from ${chosen.sampleSize} real innings, not a model.`,
      researchNote:
        `fixture=${fixture.id} team=${team.id} n=${chosen.sampleSize} `
        + `median=${chosen.median} threshold=${chosen.threshold} p=${chosen.probability.toFixed(4)}`,
      template: TEMPLATE,
      category: CATEGORY,
      resolvesAt: resolvesAt.toISOString(),
      params: {
        fixture_id: fixture.id,
        team_id: team.id,
        team_name: team.name,
        opponent: team.name === fixture.home ? fixture.away : fixture.home,
        league_id: fixture.leagueId,
        league_name: fixture.leagueName,
        starts_at: fixture.startsAt,
        threshold: chosen.threshold,
        opening_probability: chosen.probability,
        sample_size: chosen.sampleSize,
        sample_median: chosen.median,
        sample_min: chosen.lo,
        sample_max: chosen.hi,
        comparison: 'gte',
        settles_on: 'first_innings_total',
      },
    });
    if (!market?.id) throw new Error('createTemplatedMarket returned no id');
    result.created = {
      market_id: market.id, fixture: fixture.id, team: team.name,
      threshold: chosen.threshold, cents: chosen.cents,
    };

    try {
      const side = chosen.cents >= 50 ? 'YES' : 'NO';
      await submitThesis(supabaseUrl, headers, {
        marketId: market.id, outcome: side,
        title: `${team.name} medians ${chosen.median} batting first`,
        body: (lead ? lead + ' ' : '') + baseline,
      });
      await placeOrder(supabaseUrl, headers, {
        marketId: market.id, outcome: side, side: 'buy',
        price: side === 'YES' ? chosen.cents : 100 - chosen.cents,
        qty: orderQty(config, 6),
      });
      await postComment(supabaseUrl, headers, market.id,
        `${chosen.sampleSize} innings, median ${chosen.median}, range ${chosen.lo}-${chosen.hi}. `
        + `${chosen.threshold} was cleared in ${Math.round(chosen.probability * 100)}% of them.`);
    } catch (err) {
      result.errors.push(`seed ${market.id}: ${err.message}`);
    }
  } catch (err) {
    result.errors.push(`create: ${err.message}`);
  }

  return result;
};

module.exports.marketFor = marketFor;
module.exports.crossCheckTotal = crossCheckTotal;
module.exports.TEMPLATE = TEMPLATE;
module.exports.CATEGORY = CATEGORY;
