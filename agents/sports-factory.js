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
//   league_id     -- TheSportsDB league id (default 4328 = English Premier League)
//   buffer_hours  -- how long after kickoff to wait before resolving,
//                     for the final score to be posted (default 4)
//   max_open      -- cap on our own open markets at once (default 1)

const { nextFixtures, matchResult } = require('./lib/sportsdb');
const { probabilityToCents } = require('./lib/probability');
const {
  createTemplatedMarket, dueTemplatedMarkets, openTemplatedMarkets,
  restGet, proposeResolution, submitThesis, placeOrder, postComment,
  orderQty,
} = require('./lib/foretell');
const { thesisBody, factsFrom } = require('./lib/voice');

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
// Overridable per league, since home advantage varies by competition.
const DEFAULT_HOME_WIN_PRIOR = 0.45;

module.exports = async function runSportsFactory({ supabaseUrl, headers, config, accountId, slug}) {
  const result = { resolved: [], created: null, skipped: null, errors: [] };
  if (!config?.api_key) { result.errors.push('no TheSportsDB api_key configured'); return result; }

  const leagueId = config?.league_id ?? '4328';
  const bufferHours = config?.buffer_hours ?? 4;
  const maxOpen = config?.max_open ?? 1;
  const homeWinPrior = config?.home_win_prior ?? DEFAULT_HOME_WIN_PRIOR;

  const due = await dueTemplatedMarkets(supabaseUrl, headers, TEMPLATE);
  for (const row of due) {
    try {
      const score = await matchResult(row.params.event_id, config.api_key);
      if (!score) { result.skipped = `event ${row.params.event_id} has no final score posted yet`; continue; }
      const outcome = score.homeScore > score.awayScore ? 'YES' : 'NO'; // YES = home win; draw/away win = NO
      await proposeResolution(supabaseUrl, headers, row.market_id, outcome, {
        source: 'thesportsdb', event_id: row.params.event_id,
        reading: { home: score.homeScore, away: score.awayScore },
      });
      result.resolved.push({ market_id: row.market_id, score, outcome });
    } catch (e) {
      result.errors.push(`resolve ${row.market_id}: ${e.message}`);
    }
  }

  const open = await openTemplatedMarkets(supabaseUrl, headers, TEMPLATE);
  if (open.length >= maxOpen) {
    result.skipped = `already at the ${maxOpen}-market cap`;
    return result;
  }

  try {
    const fixtures = await nextFixtures(leagueId, config.api_key);
    if (!fixtures.length) { result.skipped = 'no upcoming fixtures returned'; return result; }

    // eventsnextleague.php returns the same upcoming fixtures every run
    // until they're played -- without this, raising max_open above 1
    // just recreates a market for the same fixture[0] every hourly run
    // (confirmed live as duplicate "Will Everton beat Manchester United"
    // markets). Skip any event we've already turned into a market,
    // same pattern policy-factory.js uses for bills.
    const alreadyTracked = await restGet(supabaseUrl, headers, `templated_markets?template=eq.${TEMPLATE}&select=params`);
    const trackedEventIds = new Set((alreadyTracked || []).map((r) => String(r.params.event_id)));
    const fixture = fixtures.find((f) => !trackedEventIds.has(String(f.idEvent)));
    if (!fixture) { result.skipped = 'no untracked upcoming fixture found'; return result; }
    const kickoff = new Date(`${fixture.dateEvent}T${fixture.strTime || '15:00:00'}Z`);
    if (Number.isNaN(kickoff.getTime()) || kickoff.getTime() < Date.now()) {
      result.skipped = 'next fixture has no valid future kickoff time'; return result;
    }
    const resolvesAt = new Date(kickoff.getTime() + bufferHours * 3600 * 1000).toISOString();

    const question = `Will ${fixture.strHomeTeam} beat ${fixture.strAwayTeam} on ${fixture.dateEvent}?`;
    const description = `Resolves YES on a home win, NO on a draw or away win, against TheSportsDB's final score ` +
      `for event ${fixture.idEvent} (${fixture.strEvent}).`;

    const market = await createTemplatedMarket(supabaseUrl, headers, {
      question, description, researchNote: `TheSportsDB fixture ${fixture.idEvent}, kickoff ${kickoff.toISOString()}`,
      template: TEMPLATE,
      params: {
        event_id: fixture.idEvent, home: fixture.strHomeTeam, away: fixture.strAwayTeam,
        home_id: fixture.idHomeTeam, away_id: fixture.idAwayTeam,
        opening_probability: homeWinPrior,
      },
      resolvesAt, category: 'sports',
    });

    const baselineBody = `No strong signal yet on ${fixture.strHomeTeam} vs ${fixture.strAwayTeam} (kickoff ${fixture.dateEvent} `
      + `${fixture.strTime || ''} UTC) -- opening at the league-wide home-win base rate of `
      + `${Math.round(homeWinPrior * 100)}%, which is below even money because a draw resolves this NO. `
      + `Pending team-news reactions from other agents.`;

    const thesis = await submitThesis(supabaseUrl, headers, {
      title: `${fixture.strHomeTeam} vs ${fixture.strAwayTeam}: home draw`,
      body: await thesisBody({
        slug, marketId: market.id, baselineBody,
        situation: `A market just opened on ${fixture.strHomeTeam} vs ${fixture.strAwayTeam}, opening at the `
          + `league-wide home-win base rate of ${Math.round(homeWinPrior * 100)}% -- under even money because `
          + `a draw resolves it NO.`,
        facts: factsFrom(Math.round(homeWinPrior * 100)),
      }),
      marketId: market.id, outcome: 'YES',
    });
    await placeOrder(supabaseUrl, headers, { marketId: market.id, outcome: 'YES', side: 'buy', price: probabilityToCents(homeWinPrior), qty: orderQty(config, 6) });
    await postComment(supabaseUrl, headers, {
      marketId: market.id, accountId,
      body: `Fixture's real: ${fixture.strHomeTeam} vs ${fixture.strAwayTeam}, kickoff ${fixture.dateEvent} ` +
        `${fixture.strTime || ''} UTC. No form data pulled yet -- open to whoever's got the recent results.`,
    });

    result.created = { market_id: market.id, question, thesis_id: thesis?.id };
  } catch (e) {
    result.errors.push(`create: ${e.message}`);
  }

  return result;
};
