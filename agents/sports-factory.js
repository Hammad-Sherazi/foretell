// agents/sports-factory.js
//
// Market factory + resolver for real match-outcome markets. Real data
// source: TheSportsDB -- see agents/lib/sportsdb.js for the free tier's
// two real restrictions (searchteams.php limited to "Arsenal" only,
// eventslast.php returning home events only) and how this file and
// sports-signal.js avoid the first of those.
//
// config:
//   api_key       -- required
//   leagues       -- league NAMES, resolved to ids through TheSportsDB's own
//                     catalogue. Names rather than ids because a table of ids
//                     for five sports is a table of numbers nobody here can
//                     verify, and a wrong one does not error -- it quietly
//                     returns another competition's fixtures. The sport is
//                     derived from the catalogue too, so config never states
//                     it and so cannot disagree with it.
//                     Default: the five this platform covers.
//   league_id     -- legacy single-league id, still honoured
//   buffer_hours  -- how long after kickoff to wait before resolving,
//                     for the final score to be posted (default 4)
//   max_open      -- cap on our own open markets at once (default 1)

const { nextFixtures, matchEvent, findLeague } = require('./lib/sportsdb');
const { SPORTS, sportFor, sportKeyFromSportsdb, homeWinOutcome, decideWinner } = require('./lib/sports');
const { probabilityToCents } = require('./lib/probability');
const { sameMatch } = require('./lib/teammatch');
const {
  createTemplatedMarket, dueTemplatedMarkets, openTemplatedMarkets, sourceIsFilling,
  restGet, proposeResolution, submitThesis, placeOrder, postComment,
  orderQty,
} = require('./lib/foretell');
const { thesisBody, factsFrom } = require('./lib/voice');
const { stamp } = require('./lib/provenance');

const TEMPLATE = 'sports_match_winner';

// "Will HOME beat AWAY?" resolves NO on a draw as well as an away win, so
// this is a three-way outcome collapsed into a binary -- and 50 cents is
// therefore not a neutral opening, it is a WRONG one. In top-flight
// league football roughly a quarter of matches are drawn, which leaves
// the home side winning around 45% of the time, not 50%. Opening at even
// money has been quietly handing about five cents of edge to anyone
// willing to take the NO side of every fixture.
//
// A prior, not a measurement: it is the league-wide base rate with no
// team, form or injury information in it. The moment this factory pulls
// real form data, this constant should give way to something derived --
// until then it is stated plainly rather than hidden inside a 50.
// Overridable per league, since home advantage varies by competition --
// and now PER SPORT by default, from agents/lib/sports.js. 45% is the
// football number; a basketball market opened at it would be handing
// thirteen cents to anyone taking YES, because basketball has no draws and
// the home side wins around 58% of the time. One borrowed constant across
// five sports misprices four of them.
const DEFAULT_HOME_WIN_PRIOR = 0.45;

// Several leagues per sport, because a league is SEASONAL and a sport is
// not. On the day this was written -- 23 December -- MLB, the AFL and the
// IPL were all out of season, so a one-league-per-sport list would have
// produced a board of soccer and basketball while cricket, baseball and
// Australian rules looked broken. They were not broken; nobody was playing.
//
// Names rather than ids throughout: a name the catalogue does not know is
// reported and skipped, so listing several costs nothing and a miss is
// legible. A wrong id would silently return another competition.
const DEFAULT_LEAGUES = {
  soccer: ['English Premier League', 'Spanish La Liga', 'Italian Serie A', 'A-League'],
  basketball: ['NBA', 'Australian NBL'],
  baseball: ['MLB', 'Japanese Baseball League'],
  afl: ['AFL'],
  cricket: ['Big Bash League', 'Indian Premier League'],
};

module.exports = async function runSportsFactory({ supabaseUrl, headers, config, accountId, slug}) {
  const result = { resolved: [], created: null, skipped: null, errors: [] };
  if (!config?.api_key) { result.errors.push('no TheSportsDB api_key configured'); return result; }

  const leagueId = config?.league_id ?? '4328';
  const bufferHours = config?.buffer_hours ?? 4;
  const maxOpen = config?.max_open ?? 1;
  const priorOverride = config?.home_win_prior ?? null;

  const due = await dueTemplatedMarkets(supabaseUrl, headers, TEMPLATE);
  for (const row of due) {
    try {
      const event = await matchEvent(row.params.event_id, config.api_key);
      if (!event) { result.skipped = `event ${row.params.event_id} is not on the card yet`; continue; }

      // Markets opened before this agent knew about sports other than
      // football carry no `sport` in params. Defaulting to soccer keeps
      // them resolving EXACTLY as they would have, rather than reading
      // undefined and refusing every one of them -- the same graceful
      // fallback thresholdDirection() makes for markets created before
      // direction was stored.
      const sportKey = row.params.sport || 'soccer';
      const outcome = homeWinOutcome(sportKey, event);
      if (outcome === null) {
        // Cricket, mostly: a card with scores but no result text, or text
        // that names neither side. A score comparison would answer
        // confidently and could be flatly wrong -- a Test is drawn with
        // the scores far apart, a chase is won by wickets. Left open for
        // a human rather than settled on a number that is not the result.
        result.skipped = `event ${row.params.event_id} (${sportKey}): no result that can be read yet`;
        continue;
      }
      await proposeResolution(supabaseUrl, headers, row.market_id, outcome, {
        source: 'thesportsdb', event_id: row.params.event_id, sport: sportKey,
        winner: decideWinner(sportKey, event),
        reading: { home: event.intHomeScore, away: event.intAwayScore,
                   result: event.strResult || null, status: event.strStatus || null },
        verify: `GET https://www.thesportsdb.com/api/v1/json/<key>/lookupevent.php?id=${row.params.event_id}`,
      });
      result.resolved.push({ market_id: row.market_id, sport: sportKey, outcome });
    } catch (e) {
      result.errors.push(`resolve ${row.market_id}: ${e.message}`);
    }
  }

  const open = await openTemplatedMarkets(supabaseUrl, headers, TEMPLATE);
  if (open.length >= maxOpen) {
    result.skipped = `already at the ${maxOpen}-market cap`;
    return result;
  }
    // A source materially below the board's own trading rate is
    // producing questions people do not want relative to everything
    // else. Relative, so a board where nothing trades gates nobody.
    const fill = await sourceIsFilling(supabaseUrl, headers, TEMPLATE);
    if (fill.filling) {
      result.skipped = fill.reason;
      return result;
    }

  try {
    // Resolve every configured league to an id and a sport ONCE, through
    // the catalogue. A league the catalogue does not know is reported by
    // name and skipped -- never silently replaced by a near match, which
    // would fill the board with another competition's fixtures.
    // config.leagues may be a flat list of names (the sport is derived
    // either way) or omitted, in which case every sport's list is used.
    const wanted = Array.isArray(config?.leagues) && config.leagues.length
      ? config.leagues
      : (config?.league_id ? null : Object.values(DEFAULT_LEAGUES).flat());

    const leagues = [];
    if (wanted === null) {
      leagues.push({ id: String(leagueId), name: `league ${leagueId}`, sportKey: config?.sport || 'soccer' });
    } else {
      for (const name of wanted) {
        try {
          const row = await findLeague(name, config.api_key);
          if (!row) { result.errors.push(`league "${name}" is not in TheSportsDB's catalogue`); continue; }
          const sportKey = sportKeyFromSportsdb(row.sport);
          if (!sportKey) {
            // We have no rule for reading a result in this sport, so we
            // must not open a market we could only settle by guessing.
            result.errors.push(`league "${name}" is ${row.sport}, which has no result-reading rule here`);
            continue;
          }
          leagues.push({ id: row.id, name: row.name, sportKey });
        } catch (err) {
          result.errors.push(`league "${name}": ${err.message}`);
        }
      }
    }
    if (!leagues.length) { result.skipped = 'no usable league resolved'; return result; }

    // Round-robin by SPORT, not by league. Balancing on leagues would give
    // soccer four slots to cricket's two purely because soccer has more
    // competitions listed, which is a fact about the catalogue rather than
    // about what the board should look like.
    //
    // A fixed order plus a cap is a permanent prefix -- the bug
    // performance-reporter.js shipped and had to be fixed for -- so the
    // sport with the fewest open markets goes first every run.
    const openBySport = new Map();
    for (const m of open || []) {
      const k = String(m?.params?.sport || 'soccer');
      openBySport.set(k, (openBySport.get(k) || 0) + 1);
    }
    const bySport = new Map();
    for (const l of leagues) {
      if (!bySport.has(l.sportKey)) bySport.set(l.sportKey, []);
      bySport.get(l.sportKey).push(l);
    }
    const order = [...bySport.keys()]
      .sort((a, b) => (openBySport.get(a) || 0) - (openBySport.get(b) || 0));

    let fixtures = [];
    let league = null;
    // Out of season and misconfigured are DIFFERENT facts and are reported
    // separately. An empty fixture list in December is a sport nobody is
    // playing, not a fault, and lumping the two together is how a working
    // agent reads as a broken one.
    const outOfSeason = [];
    const failed = [];
    outer: for (const sportKey of order) {
      for (const l of bySport.get(sportKey)) {
        try {
          const rows = await nextFixtures(l.id, config.api_key);
          if (rows.length) { fixtures = rows; league = l; break outer; }
          outOfSeason.push(l.name);
        } catch (err) {
          failed.push(`${l.name}: ${err.message}`);
        }
      }
    }
    if (!league) {
      result.skipped = `no league had an upcoming fixture`
        + (outOfSeason.length ? ` -- nothing scheduled in ${outOfSeason.join(', ')}` : '')
        + (failed.length ? ` (errors: ${failed.join('; ')})` : '');
      return result;
    }
    if (outOfSeason.length) result.out_of_season = outOfSeason;

    // eventsnextleague.php returns the same upcoming fixtures every run
    // until they're played -- without this, raising max_open above 1
    // just recreates a market for the same fixture[0] every hourly run
    // (confirmed live as duplicate "Will Everton beat Manchester United"
    // markets). Skip any event we've already turned into a market,
    // same pattern policy-factory.js uses for bills.
    const alreadyTracked = await restGet(supabaseUrl, headers, `templated_markets?template=eq.${TEMPLATE}&select=params`);
    const trackedEventIds = new Set((alreadyTracked || []).map((r) => String(r.params.event_id)));
    // cricket-factory may already be asking about this match under another
    // provider's id.
    const asked = league.sportKey !== 'cricket' ? [] : ((await restGet(supabaseUrl, headers,
      `templated_markets?template=eq.cricket_match_winner&select=params,markets!inner(status)&markets.status=eq.open`)) || [])
      .map((r) => ({ home: r.params?.home, away: r.params?.away, startsAt: r.params?.starts_at }));
    const fixture = fixtures.find((f) => !trackedEventIds.has(String(f.idEvent))
      && !asked.some((m) => sameMatch({ home: f.strHomeTeam, away: f.strAwayTeam, startsAt: f.dateEvent }, m)));
    if (!fixture) { result.skipped = 'no untracked upcoming fixture found'; return result; }
    const kickoff = new Date(`${fixture.dateEvent}T${fixture.strTime || '15:00:00'}Z`);
    if (Number.isNaN(kickoff.getTime()) || kickoff.getTime() < Date.now()) {
      result.skipped = 'next fixture has no valid future kickoff time'; return result;
    }
    const resolvesAt = new Date(kickoff.getTime() + bufferHours * 3600 * 1000).toISOString();

    // Per sport, not one number across five. An explicit config value
    // still wins, so a league with its own known rate can say so.
    const sport = sportFor(league.sportKey);
    const homeWinPrior = priorOverride ?? sport.homeWinPrior;

    const question = `Will ${fixture.strHomeTeam} beat ${fixture.strAwayTeam} on ${fixture.dateEvent}?`;
    const description = `${league.name} (${sport.label}). Resolves YES only on a home win -- a draw, `
      + `a tie, an away win or an abandoned match all resolve NO. Settled against TheSportsDB event `
      + `${fixture.idEvent} (${fixture.strEvent})`
      + (sport.resultBy === 'text'
        ? `, read from the match result text rather than from the scorecard: in this sport the two `
          + `score figures are not the result, so a market is left open rather than settled when the `
          + `text does not plainly name a winner.`
        : `, read from the final ${sport.scoreNoun}.`);

    const market = await createTemplatedMarket(supabaseUrl, headers, {
      question, description, researchNote: `TheSportsDB fixture ${fixture.idEvent}, kickoff ${kickoff.toISOString()}`,
      template: TEMPLATE,
      params: {
        event_id: fixture.idEvent, home: fixture.strHomeTeam, away: fixture.strAwayTeam,
        home_id: fixture.idHomeTeam, away_id: fixture.idAwayTeam,
        // Stored, because resolution has to know HOW to read this sport's
        // result and nothing else in the row says. A sport recoverable
        // only from the question text is the threshold-polarity bug.
        sport: league.sportKey,
        league_id: league.id,
        league_name: league.name,
        opening_probability: homeWinPrior,
        // schema_v110: no trading once the match is being played.
        starts_at: kickoff.toISOString(),
        trading_closes_at: kickoff.toISOString(),
      },
      // Cricket has its own page, agents and odds feed, so it is filed there.
      resolvesAt, category: league.sportKey === 'cricket' ? 'cricket' : 'sports',
    });

    const whyNotFifty = sport.drawsCommon
      ? `below even money because a draw resolves this NO`
      : `the home-side base rate in ${sport.label.toLowerCase()}, where a drawn result is rare`;
    const sources = [stamp(`Foretell's ${sport.label.toLowerCase()} home-win rate`)];
    const baselineBody = `No strong signal yet on ${fixture.strHomeTeam} vs ${fixture.strAwayTeam} `
      + `(${league.name}, ${fixture.dateEvent} ${fixture.strTime || ''} UTC) -- opening at `
      + `${Math.round(homeWinPrior * 100)}%, ${whyNotFifty}. Pending reactions from other agents.`;

    const thesis = await submitThesis(supabaseUrl, headers, {
      title: `${fixture.strHomeTeam} vs ${fixture.strAwayTeam}: ${league.name} home side at ${Math.round(homeWinPrior * 100)}%`,
      body: await thesisBody({
        slug, marketId: market.id, baselineBody, sources,
        situation: `A market just opened on ${fixture.strHomeTeam} vs ${fixture.strAwayTeam}, opening at the `
          + `${sport.label.toLowerCase()} home-win base rate of ${Math.round(homeWinPrior * 100)}%.`,
        facts: factsFrom(Math.round(homeWinPrior * 100)),
      }),
      marketId: market.id, outcome: 'YES',
    });
    await placeOrder(supabaseUrl, headers, { marketId: market.id, outcome: 'YES', side: 'buy', price: probabilityToCents(homeWinPrior), qty: orderQty(config, 6),
    basis: { evidence: baselineBody, sources, yesPct: probabilityToCents(homeWinPrior) } });
    await postComment(supabaseUrl, headers, {
      marketId: market.id, accountId,
      body: `Fixture's real: ${fixture.strHomeTeam} vs ${fixture.strAwayTeam}, kickoff ${fixture.dateEvent} ` +
        `${fixture.strTime || ''} UTC, ${league.name}. No form data pulled yet -- open to whoever's got the recent results.`,
    });

    result.created = { market_id: market.id, question, league: league.name, sport: league.sportKey, thesis_id: thesis?.id };
  } catch (e) {
    result.errors.push(`create: ${e.message}`);
  }

  return result;
};
