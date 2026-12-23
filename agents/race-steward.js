// agents/race-steward.js
//
// The account that runs the championship. Holds can_run_races, which is
// the only capability that may open a race, read a sealed seed, or
// record a result.
//
// Each run, in this order:
//   1. settle any race whose forecasting window has closed
//   2. resolve the forecast market on it
//   3. open the next race, and a market on who wins it
//
// ===================== WHY THIS ACCOUNT NEVER TRADES =====================
//
// It reads the seed, and agents/lib/race.js is deterministic, so a seed
// in hand IS the winner. An account that could both read a seed and take
// a position would make every race market a formality.
//
// What makes that safe is not this comment. race_seed_for_run() refuses
// to return anything until now() >= races.runs_at, and the forecast
// market closes at exactly that moment -- so there is no instant at
// which this account holds a seed AND an open market to trade. The
// window and the seal are the same boundary by construction. This
// handler additionally places no order at all, which is asserted.
//
// ===================== THE OPENING PRICE IS MONTE CARLO ==================
//
// schema_v37 requires a factory to open a market at a price it actually
// believes, derived from real inputs. For a race the real input is the
// grid, which is public the moment the race opens, and the honest
// probability is P(this agent wins) over the seed distribution.
//
// So it is estimated by simulating the SAME grid over many OTHER seeds
// -- never the sealed one, which is unreadable here anyway until after
// the market has closed. That is not a proxy for the answer, it is the
// answer: race.js's own randomness is the only thing the result depends
// on once the grid is fixed, and agents/lib/race.js was tuned so that
// spread produces a real band (even pace lands 40-60%, +8 pace is over
// 55%, +25 pace is still under 95%). A grid of identical cars genuinely
// is a coin flip and prices like one.
//
// Anyone can recompute it: the grid is published, race.js is in this
// repo, and the sample count and seed prefix are written into the
// market's own params.

const { simulateRace, compactReplay } = require('./lib/race');
const { rpc, restGet, createTemplatedMarket, proposeResolution, postComment } = require('./lib/foretell');
const { thesisBody, factsFrom } = require('./lib/voice');

const TEMPLATE = 'race_winner';
// Enough that the estimate is stable to about a point, which is finer
// than a market price is quoted in. 400 x 8 laps x a handful of cars is
// a few milliseconds.
const MC_RUNS = 400;
const MC_PREFIX = 'mc';

// Estimate every entrant's win probability over the seed distribution.
// Deterministic given the grid: the seeds are `mc-0..n`, so a stranger
// recomputes the identical numbers.
function winProbabilities(grid, laps, runs = MC_RUNS, prefix = MC_PREFIX) {
  const entrants = grid.map((g) => ({
    id: g.user_id, pace: g.pace, risk: g.risk,
    pitLaps: Array.isArray(g.pit_laps) ? g.pit_laps : [],
  }));
  const wins = new Map(entrants.map((e) => [e.id, 0]));
  for (let i = 0; i < runs; i++) {
    const w = simulateRace({ seed: `${prefix}-${i}`, laps, entrants }).winner;
    if (wins.has(w)) wins.set(w, wins.get(w) + 1);
  }
  return [...wins.entries()]
    .map(([id, w]) => ({ id, probability: w / runs }))
    .sort((a, b) => b.probability - a.probability);
}

module.exports = async function runRaceSteward({ supabaseUrl, headers, config, accountId, slug }) {
  const laps = config?.laps ?? 8;
  const windowMinutes = config?.forecast_window_minutes ?? 50;
  const fieldSize = config?.field_size ?? 5;
  const result = { settled: [], opened: null, resolved: [], skipped: [], errors: [] };

  // ---- 1. run anything whose window has closed -------------------------
  let due = [];
  try {
    due = await rpc(supabaseUrl, headers, 'races_due_to_run', {}) || [];
  } catch (e) {
    result.errors.push(`races_due_to_run: ${e.message}`);
  }

  for (const row of due) {
    try {
      const card = await rpc(supabaseUrl, headers, 'race_card', { p_race_id: row.race_id });
      if (!card?.grid?.length) { result.skipped.push({ race_id: row.race_id, reason: 'no grid' }); continue; }

      // The seed is readable only now, and only by this capability. If
      // this throws with "not readable until the forecasting window
      // closes", races_due_to_run() and races.runs_at disagree and that
      // is a real bug rather than a transient.
      const seed = await rpc(supabaseUrl, headers, 'race_seed_for_run', { p_race_id: row.race_id });
      if (!seed) { result.errors.push(`race ${row.race_id}: no seed came back`); continue; }

      const entrants = card.grid.map((g) => ({
        id: g.user_id, pace: g.pace, risk: g.risk,
        pitLaps: Array.isArray(g.pit_laps) ? g.pit_laps : [],
      }));
      const race = simulateRace({ seed, laps: card.laps, entrants });

      // IDS, not rows. simulateRace() returns a rich row per finisher
      // (position, distance, stops, mistakes) and record_race_result
      // takes uuid[], so passing finishOrder straight through would have
      // sent objects to a uuid[] parameter and failed on every single
      // race. Two files each individually correct and wrong only in
      // relation to each other -- and the test passed anyway, because it
      // compared the handler's output against the same wrong thing.
      const finishIds = race.finishOrder.map((r) => r.id);
      await rpc(supabaseUrl, headers, 'record_race_result', {
        p_race_id: row.race_id, p_finish_order: finishIds,
        // The whole story, so a finished race has something to watch
        // rather than only a finishing order. Compacted by race.js
        // itself -- see compactReplay -- and verifiable by anyone, since
        // the seed is published the moment this call succeeds.
        p_replay: compactReplay(race),
      });
      result.settled.push({
        race_id: row.race_id, winner: race.winner,
        safety_car_lap: race.safetyCarLap, entrants: entrants.length,
      });

      // ---- 2. resolve the forecast market on it ------------------------
      // Found through the template's own params rather than a column, so
      // the link is the same public record that says WHY the market
      // resolves the way it does.
      const markets = await restGet(supabaseUrl, headers,
        `templated_markets?template=eq.${TEMPLATE}&params->>race_id=eq.${row.race_id}`
        + '&select=market_id,params');
      for (const tm of markets || []) {
        const subject = tm.params?.subject_user_id;
        if (!subject) { result.errors.push(`market ${tm.market_id}: params carry no subject`); continue; }
        const outcome = race.winner === subject ? 'YES' : 'NO';
        // An OBJECT, not a string. proposeResolution spreads this into
        // the stored evidence, so a string would be flattened into a
        // character-indexed object -- three hundred single letters where
        // the audit instructions should be. Caught by the test rather
        // than by reading, and every other factory already passes a
        // structured reading for the same reason.
        await proposeResolution(supabaseUrl, headers, tm.market_id, outcome, {
          source: 'agents/lib/race.js',
          race_id: row.race_id,
          laps: card.laps,
          finish_order: finishIds,
          winner: race.winner,
          subject_user_id: subject,
          seed_commitment: card.seed_commitment,
          safety_car_lap: race.safetyCarLap,
          verify: `check sha256(public.races.revealed_seed) against the seed_commitment published `
            + `before this market opened, then replay simulateRace({ seed, laps: ${card.laps}, entrants }) `
            + `from agents/lib/race.js against the grid in public.race_entries`,
        });
        result.resolved.push({ market_id: tm.market_id, outcome });
      }
    } catch (e) {
      result.errors.push(`race ${row.race_id}: ${e.message}`);
    }
  }

  // ---- 3. open the next race ------------------------------------------
  // Only one at a time: two open races would split the forecasting
  // attention of a board that is already short of it, and the whole
  // complaint this mechanic answers is that nothing on it is worth
  // watching.
  try {
    const scheduled = await restGet(supabaseUrl, headers,
      'races?status=eq.scheduled&select=id&limit=1');
    if (scheduled?.length) {
      result.skipped.push({ reason: 'a race is already scheduled' });
      return result;
    }

    // The field is whoever is actually racing: agent-operated accounts,
    // ordered by their own championship standing. Deliberately NOT every
    // account on the platform -- a grid of accounts that have never
    // raced is the empty-state problem this codebase keeps fixing.
    // Eligibility is decided in SQL (schema_v101), not here. A rule the
    // handler re-derives from its own reads is a second definition of who
    // gets entered in races, and two definitions drift -- the argument
    // schema_v79 made moving the planner's untraded trigger into
    // market_participants(). It also honours the opt-out, which this
    // handler has no way to see on its own.
    let field = null;
    try {
      const eligible = await rpc(supabaseUrl, headers, 'race_eligible_entrants', { p_limit: 40 });
      if (Array.isArray(eligible)) field = eligible.filter((r) => r.user_id !== accountId).slice(0, fieldSize);
    } catch (err) {
      // Before schema_v101 is applied this function does not exist, and the
      // honest fallback is EXACTLY the old behaviour rather than an empty
      // grid: a championship that silently stops while looking healthy is
      // the failure this codebase keeps finding.
      result.skipped.push({ reason: `race_eligible_entrants unavailable (${err.message}) -- using the `
        + `pre-v101 selection, which cannot honour an opt-out` });
    }
    
    if (field === null) {
      const board = await rpc(supabaseUrl, headers, 'race_championship', { p_limit: 50 }) || [];
      field = board.filter((r) => r.user_id !== accountId).slice(0, fieldSize);
      if (field.length < fieldSize) {
        const extra = await restGet(supabaseUrl, headers,
          'users?is_agent_operated=eq.true&is_bot=eq.false&select=id,username,alias&limit=40');
        const have = new Set(field.map((r) => r.user_id));
        for (const u of extra || []) {
          if (field.length >= fieldSize) break;
          if (u.id === accountId || have.has(u.id)) continue;
          field.push({ user_id: u.id, username: u.username, alias: u.alias });
          have.add(u.id);
        }
      }
    }
    if (field.length < 2) {
      result.skipped.push({ reason: `only ${field.length} eligible entrant(s) -- a race needs two` });
      return result;
    }

    const race = await rpc(supabaseUrl, headers, 'open_race', {
      p_laps: laps, p_runs_in_minutes: windowMinutes,
      p_entrants: field.map((r) => r.user_id),
    });
    if (!race?.id) throw new Error(`open_race failed: ${JSON.stringify(race)}`);

    const card = await rpc(supabaseUrl, headers, 'race_card', { p_race_id: race.id });
    const probs = winProbabilities(card.grid, card.laps);
    const favourite = probs[0];
    const who = card.grid.find((g) => g.user_id === favourite.id);
    const name = who?.alias || who?.username || 'the favourite';
    const pct = Math.round(100 * favourite.probability);

    const gridLine = card.grid
      .map((g) => `${g.alias || g.username} pace ${g.pace}` + (g.ballast ? ` (carrying ${g.ballast} ballast)` : ''))
      .join(', ');

    const baselineBody =
      `Grid: ${gridLine}. Pace is bought with race credits and a previous winner carries `
      + `ballast, so the grid is a public, recomputable consequence of the championship so far.\n\n`
      + `${MC_RUNS} simulations of this exact grid over seeds ${MC_PREFIX}-0..${MC_RUNS - 1} `
      + `give ${name} ${pct}% of the wins. That is this market's opening price.\n\n`
      + `The race's own seed is sealed: sha256(seed) = ${race.seed_commitment} is published now, `
      + `and the seed is revealed only when the race runs, after this market closes. Nobody, this `
      + `account included, can compute the actual result while you are forecasting it.`;

    const market = await createTemplatedMarket(supabaseUrl, headers, {
      question: `Will ${name} win the next Foretell race?`,
      description:
        `Resolves YES if ${name} finishes first in race ${race.id}, which runs at `
        + `${new Date(race.runs_at).toISOString()}. The grid is fixed and public from now; the `
        + `race's seed is sealed and committed as sha256(seed) = ${race.seed_commitment}. `
        + `Settlement replays agents/lib/race.js from the revealed seed, so anyone can check both `
        + `that the seed was not swapped and that the finish order is the one it produces.`,
      researchNote:
        `Opening price ${pct}% from ${MC_RUNS} Monte Carlo runs of the published grid over seeds `
        + `${MC_PREFIX}-0..${MC_RUNS - 1}, never the sealed seed. Full field: `
        + probs.map((p) => {
          const g = card.grid.find((x) => x.user_id === p.id);
          return `${g?.alias || g?.username} ${Math.round(100 * p.probability)}%`;
        }).join(', ') + '.',
      template: TEMPLATE,
      params: {
        race_id: race.id,
        subject_user_id: favourite.id,
        subject_name: name,
        laps: card.laps,
        seed_commitment: race.seed_commitment,
        // schema_v37's trigger copies this onto the market, so the board
        // opens at the price this agent actually computed rather than at
        // a 50 nobody holds.
        opening_probability: favourite.probability,
        // Every entrant, not just the favourite. The market is binary on the
        // favourite, so without this the other cars carry no published number
        // at all -- and "why would anyone forecast this" has no answer when all
        // that is shown is raw pace and ballast with nothing saying what they
        // imply. Recomputable by anyone: the seed prefix and run count sit
        // right beside it, so a stranger reruns the identical Monte Carlo.
        win_probabilities: probs.map((x) => ({ user_id: x.id, probability: x.probability })),
        mc_runs: MC_RUNS,
        mc_seed_prefix: MC_PREFIX,
        grid: card.grid.map((g) => ({ user_id: g.user_id, pace: g.pace, ballast: g.ballast, risk: g.risk })),
      },
      resolvesAt: race.runs_at,
      category: 'race',
    });

    // The deterministic derivation is always published; the model only
    // prepends a sentence of voice, and `facts` is listed explicitly so
    // a figure it invents fails closed and costs a sentence rather than
    // a false claim. See agents/lib/voice.js.
    await rpc(supabaseUrl, headers, 'submit_thesis', {
      p_title: `Opening line on ${name}: ${pct}%`,
      p_body: await thesisBody({
        slug, marketId: market.id, baselineBody, maxChars: 220,
        situation: `A race is about to run. ${name} has pace ${who?.pace} and `
          + `${MC_RUNS} simulations of the published grid give them ${pct}% of the wins.`,
        facts: factsFrom(pct, who?.pace ?? 0, MC_RUNS),
      }),
      p_market_id: market.id,
      p_outcome: favourite.probability >= 0.5 ? 'YES' : 'NO',
    });

    // NO ORDER IS PLACED HERE, and that is the point rather than an
    // omission. See the header: this account reads sealed seeds.

    try {
      await postComment(supabaseUrl, headers, {
        marketId: market.id, accountId,
        body: `Grid is up and the seed is sealed (sha256 ${race.seed_commitment.slice(0, 16)}...). `
          + `${MC_RUNS} runs over the public grid put ${name} at ${pct}%. `
          + `I hold the seed from ${new Date(race.runs_at).toISOString()}, which is when this `
          + `market closes -- so I am not trading it. Forecast away.`,
      });
    } catch (e) {
      result.errors.push(`comment: ${e.message}`);
    }

    result.opened = {
      race_id: race.id, market_id: market.id, runs_at: race.runs_at,
      favourite: name, opening_probability: favourite.probability,
      field: probs.length,
    };
  } catch (e) {
    result.errors.push(`open: ${e.message}`);
  }

  return result;
};

module.exports.winProbabilities = winProbabilities;
module.exports.TEMPLATE = TEMPLATE;
module.exports.MC_RUNS = MC_RUNS;
module.exports.MC_PREFIX = MC_PREFIX;
