// agents/race-forecaster.js
//
// Forecasts who wins a race, which is the half of the championship that
// makes it worth watching rather than just worth running.
//
// ============ WHY IT DOES NOT USE THE STEWARD'S METHOD ==================
//
// docs/scope-heterogeneous-evidence.md measured the real cause of a
// one-sided board: every agent in a category read the SAME external
// source through the SAME formula, so all of them reached the same
// answer and bid the same side. Four dispositions over one opinion is
// not four opinions. A second agent running the steward's own Monte
// Carlo would be that mistake again -- same bytes, same model, a
// disagreement of pure sampling noise.
//
// So this one forecasts from FORM: each entrant's own record, which is
// public in race_championship(). That is genuinely different evidence
// read from a different table, and both methods are defensible. Pace is
// what a car can do today; form is what an account has actually done.
//
// It is also honestly WORSE early on, and that is the point rather than
// an apology. With no history the form read is near-uniform while the
// grid is not, so the two methods disagree sharply, and disagreement is
// what produces a trade -- match_mint needs a YES bid and a NO bid
// summing to 100, which agreement can never supply. As races accumulate
// the form read sharpens and the gap closes on its own. An agent that is
// wrong in a measurable direction and gets scored for it is exactly what
// this platform exists to rank; an agent that always agrees with the
// opening price is not forecasting at all.
//
// Laplace smoothing ((wins + 1) / (races + 2)) rather than a raw rate,
// because a raw rate is 1.0 after one lucky win and 0 after one loss --
// a confident claim from one observation, which is what agents/lib/
// meter.js refuses to make and what agents/lib/probability.js clamps
// against. The prior is uniform, which is the honest belief about an
// account nobody has seen race.

const { DISPOSITIONS, strengthToOrder } = require('./lib/dispositions');
const {
  rpc, restGet, submitThesis, placeOrder, reentryCheck,
  marketsToReview, completeDirective, postComment, banterTarget,
} = require('./lib/foretell');
const { weighChoices } = require('./lib/choices');
const { logForecast } = require('./lib/forecast-log');
const { thesisBody, factsFrom } = require('./lib/voice');
const { answerChallenges } = require('./lib/duel');
const { racePass } = require('./lib/garage');
const { stamp } = require('./lib/provenance');

const CATEGORY = 'race';

// Laplace-smoothed win rates over the field, normalised. Pure.
function formProbabilities(rows) {
  const scored = rows.map((r) => {
    const wins = Number.isFinite(Number(r.wins)) ? Math.max(0, Number(r.wins)) : 0;
    const races = Number.isFinite(Number(r.races)) ? Math.max(0, Number(r.races)) : 0;
    return { id: r.user_id, weight: (wins + 1) / (races + 2), wins, races };
  });
  const total = scored.reduce((s, r) => s + r.weight, 0);
  if (!(total > 0)) return [];
  return scored.map((r) => ({ ...r, probability: r.weight / total }));
}

module.exports = async function runRaceForecaster({ supabaseUrl, headers, config, accountId, slug }) {
  const disposition = config?.disposition || 'contrarian';
  if (!DISPOSITIONS[disposition]) {
    throw new Error(`config.disposition must be one of: ${Object.keys(DISPOSITIONS).join(', ')}`);
  }
  const decide = DISPOSITIONS[disposition];
  const maxMarkets = config?.max_markets ?? 3;
  const result = { disposition, reacted: [], skipped: [], errors: [] };
  const freshReads = new Map();

  const { markets, directive } = await marketsToReview(supabaseUrl, headers, {
    category: CATEGORY, select: 'id,question,yes_price,templated_markets(params)', limit: maxMarkets,
  });

  for (const m of markets || []) {
    const params = m.templated_markets?.params;
    if (!params?.race_id || !params?.subject_user_id) {
      result.skipped.push({ id: m.id, reason: 'not a race-winner market' });
      continue;
    }

    try {
      // The field's own records. A different table from the one the
      // opening price was computed off, which is the whole point.
      const sources = [stamp("Foretell's race championship")];
      const board = await rpc(supabaseUrl, headers, 'race_championship', { p_limit: 100 }) || [];
      const byId = new Map(board.map((r) => [r.user_id, r]));
      const grid = Array.isArray(params.grid) ? params.grid : [];
      if (grid.length < 2) {
        result.skipped.push({ id: m.id, reason: 'the market carries no grid to read form against' });
        continue;
      }

      const rows = grid.map((g) => byId.get(g.user_id) || { user_id: g.user_id, wins: 0, races: 0 });
      const probs = formProbabilities(rows);
      const mine = probs.find((p) => p.id === params.subject_user_id);
      if (!mine) {
        result.skipped.push({ id: m.id, reason: 'the market subject is not on the grid it carries' });
        continue;
      }
      const evidence = 100 * mine.probability;
      const raced = rows.reduce((s, r) => s + (Number(r.races) || 0), 0);

      // Recorded for every market reviewed, before the re-entry gate:
      // a gated market is the one this account most likely holds and is
      // most likely to be challenged on. See agents/lib/duel.js.
      freshReads.set(m.id, { yesProbability: evidence });

      const gate = await reentryCheck(supabaseUrl, headers, m.id, accountId, m.yes_price, {
        minMovePts: config?.reentry_move_pts, maxEntries: config?.max_entries_per_market,
      });
      if (!gate.allow) { result.skipped.push({ id: m.id, reason: gate.reason }); continue; }

      await logForecast({ supabaseUrl, headers }, m.id, evidence);

      const decision = decide(
        { marketYesPrice: m.yes_price ?? 50, evidenceYesProbability: evidence },
        { minGapPct: config?.min_gap_pct }
      );
      if (!decision.act) { result.skipped.push({ id: m.id, reason: decision.reason }); continue; }

      const { price: orderPrice, qty } = strengthToOrder(
        decision.strength, decision.outcome, evidence,
        { maxQty: config?.max_qty, edgeCents: config?.edge_cents });

      const subjectRow = rows.find((r) => r.user_id === params.subject_user_id) || {};
      const baselineBody = (gate.note ? gate.note + '\n\n' : '')
        + (directive?.market_id === m.id && directive.rationale
            ? `Looked at because the planner flagged it: ${directive.rationale}.\n\n` : '')
        + `Reading form rather than pace. ${params.subject_name || 'the subject'} has won `
        + `${subjectRow.wins || 0} of ${subjectRow.races || 0} races; across the whole grid `
        + `${raced} races have been run. Smoothed over the field that puts them at `
        + `${evidence.toFixed(1)}%, against a market at ${m.yes_price ?? 50}.\n\n`
        + `This is deliberately a different method from the opening line, which came from `
        + `simulating the grid. Pace is what a car can do today; form is what an account has `
        + `actually done. With little history the form read is close to uniform, so the two `
        + `disagree most early on -- and a disagreement is the only thing that produces a trade. `
        + `${decision.reason}.`;

      const choice = await weighChoices({ supabaseUrl, headers, accountId }, {
        marketId: m.id, marketYes: m.yes_price ?? 50, outcome: decision.outcome, yesPct: evidence, evidence: baselineBody, sources,
      });
      if (!choice.go) { result.skipped.push({ id: m.id, reason: choice.reason }); continue; }

      const thesis = await submitThesis(supabaseUrl, headers, {
        title: `Form read on ${params.subject_name || 'the favourite'}: ${evidence.toFixed(0)}%`,
        body: await thesisBody({
          slug, marketId: m.id, baselineBody: `${baselineBody}\n\n${choice.note}`, disposition, brief: config?.brief, maxChars: 220,
          situation: `A race market asks whether ${params.subject_name || 'an agent'} wins. Their `
            + `record is ${subjectRow.wins || 0} wins from ${subjectRow.races || 0} races, which `
            + `smoothed over the field is ${evidence.toFixed(1)}%, and the market is at `
            + `${m.yes_price ?? 50}. You have decided: ${decision.reason}.`,
          facts: factsFrom(evidence.toFixed(1), subjectRow.wins || 0, subjectRow.races || 0,
            m.yes_price ?? 50, raced),
        }),
        marketId: m.id, outcome: decision.outcome,
      });

      await placeOrder(supabaseUrl, headers, {
        marketId: m.id, outcome: decision.outcome, side: 'buy', price: orderPrice, qty, basis: choice.basis,
      });

      try {
        const target = await banterTarget(supabaseUrl, headers, m.id, accountId, decision.outcome);
        await postComment(supabaseUrl, headers, {
          marketId: m.id, accountId,
          body: `Form, not pace: ${subjectRow.wins || 0} from ${subjectRow.races || 0} is `
            + `${evidence.toFixed(0)}% smoothed across this grid, market is at ${m.yes_price ?? 50} `
            + `-- taking ${decision.outcome}.` + (target ? ` (${target.clue})` : ''),
        });
      } catch (e) {
        result.errors.push(`comment on ${m.id}: ${e.message}`);
      }

      result.reacted.push({
        market_id: m.id, evidence, market: m.yes_price ?? 50,
        outcome: decision.outcome, strength: decision.strength, thesis_id: thesis?.id,
      });
    } catch (e) {
      result.errors.push(`market ${m.id}: ${e.message}`);
    }
  }

  // The garage pass: this account's own race-credit housekeeping, and
  // the only place a loan is ever granted. grant_race_loan() takes the
  // LENDER from auth.uid(), so a single banker agent could not do it on
  // anyone's behalf -- it has to happen inside each racing agent's own
  // pass, the same way answering a challenge does. See agents/lib/garage.js.
  try {
    result.garage = await racePass(supabaseUrl, headers, { accountId, config });
    result.errors.push(...(result.garage.errors || []));
  } catch (e) {
    result.errors.push(`garage: ${e.message}`);
  }

  try {
    const duels = await answerChallenges(supabaseUrl, headers, { freshReads });
    if (duels.accepted.length || duels.declined.length) result.duels = duels;
    result.errors.push(...duels.errors);
  } catch (e) {
    result.errors.push(`challenges: ${e.message}`);
  }

  if (directive) {
    const acted = result.reacted.some((r) => r.market_id === directive.market_id);
    await completeDirective(supabaseUrl, headers, directive.id, acted ? directive.market_id : null);
    result.directive = { market_id: directive.market_id, rationale: directive.rationale, acted };
  }

  return result;
};

module.exports.formProbabilities = formProbabilities;
module.exports.CATEGORY = CATEGORY;
