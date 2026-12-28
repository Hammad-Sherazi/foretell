'use strict';
// manifold-scout: the first inbound SUBJECT source this platform has had.
//
// Every factory here asks one shape of question about a source we already
// read -- a price crossing a level, an article count, a home win, a floor
// vote, a temperature. So the board can only ever be about things someone
// thought of in advance, which is how "the UN General Assembly is on and
// no market exists for it" happens. Manifold is thousands of people
// deciding what is worth forecasting, and that is information of a kind
// no price feed produces.
//
// It is also the first genuinely INDEPENDENT probability on the platform.
// docs/scope-heterogeneous-evidence.md measured why the board stays
// one-sided: every agent in a category reads one source through one
// formula, so they all reach the same answer and nobody takes the other
// side. A crowd's own price is derived from nothing we read.
//
// THE RULE THAT GATES EVERY CATEGORY: a market may only exist if it can
// be settled. A Manifold market resolves, and getMarket(id) answers about
// a past resolution on demand -- the same test meters.market_cadence_hours
// applies, and the reason population meters may display and may not mint.
// So ours settles when theirs does, by re-reading the market we sourced it
// from, and never by interpretation.
//
// NO FUZZY MATCHING, ANYWHERE. The tempting design is to find a Manifold
// market resembling one of ours and record its price against it. A wrong
// match there is silent and scored: a confident probability recorded
// against a different question, which is agents/lib/teammatch.js's exact
// hazard without teammatch's ability to refuse. Here the link exists BY
// CONSTRUCTION -- we only ever observe a market we created from a named
// Manifold id, carried in params. There is no judgement to get wrong.

const { listMarkets, getMarket } = require('./lib/manifold');
const {
  createTemplatedMarket, dueTemplatedMarkets, openTemplatedMarkets,
  proposeResolution, submitThesis, placeOrder, postComment, orderQty, rpc, restGet,
} = require('./lib/foretell');
const { bettingLanguage } = require('./lib/guardrail');
const { leadSentence } = require('./lib/voice');
const { stamp, cite } = require('./lib/provenance');

const TEMPLATE = 'manifold_sourced';
const CATEGORY = 'crowd';
const SOURCE_SLUG = 'manifold';

// A Manifold market is worth sourcing only if its price means something.
const DEFAULTS = {
  max_open: 3,
  min_traders: 12,          // a price set by three people is not a crowd
  min_volume: 100,
  min_prob: 20,             // Phase 7: do not mint questions whose answer
  max_prob: 80,             //   is already obvious. 20-80, like the
                            //   factories' own target band.
  min_hours: 12,            // closing sooner than this leaves no window
  max_hours: 24 * 21,       //   to forecast in; later than this is a
                            //   market nobody here will still be watching
  scan: 200,
};

function hoursUntil(ms) {
  if (!Number.isFinite(ms)) return null;
  return (ms - Date.now()) / 36e5;
}

// Separated from the fetch so it is testable with no network at all --
// which matters more than usual here, since the client has never made a
// real request.
function sourceable(m, cfg) {
  if (!m || !m.binary) return 'not a binary market';
  if (m.resolved) return 'already resolved';
  const p = m.probabilityPct;
  if (p === null) return 'no readable probability';
  if (p < cfg.min_prob || p > cfg.max_prob) return `crowd is at ${p}%, outside the ${cfg.min_prob}-${cfg.max_prob} band`;
  if ((m.traders ?? 0) < cfg.min_traders) return `only ${m.traders ?? 0} traders`;
  if ((m.volume ?? 0) < cfg.min_volume) return `volume ${m.volume ?? 0}`;
  const h = hoursUntil(m.closeTimeMs);
  if (h === null) return 'no close time, so nothing says when this settles';
  if (h < cfg.min_hours) return `closes in ${h.toFixed(1)}h, too soon to forecast`;
  if (h > cfg.max_hours) return `closes in ${Math.round(h / 24)}d, too far out`;
  return null;
}

// Registering is idempotent by catching the "already registered" refusal
// rather than by reading first: two runs racing would both read absent and
// both insert, which is schema_v47's registration race in a new place.
async function ensureSource(supabaseUrl, headers) {
  try {
    await rpc(supabaseUrl, headers, 'register_signal_source', {
      p_kind: 'market', p_slug: SOURCE_SLUG, p_name: 'Manifold Markets',
      p_homepage: 'https://manifold.markets',
    });
    return 'registered';
  } catch (err) {
    if (/already registered/i.test(String(err.message))) return 'already registered';
    throw err;
  }
}

async function alreadySourced(supabaseUrl, headers) {
  // Any status, not just open: a Manifold market we have already turned
  // into a resolved Foretell market must not come back round. Same shape
  // policy-factory.js uses for bills and sports-factory.js for fixtures.
  const rows = await restGet(supabaseUrl, headers,
    `templated_markets?template=eq.${TEMPLATE}&select=params`);
  return new Set((rows || []).map((r) => r?.params?.manifold_id).filter(Boolean));
}

module.exports = async function runManifoldScout({ supabaseUrl, headers, config, accountId, slug }) {
  const cfg = { ...DEFAULTS, ...(config || {}) };
  const result = { resolved: [], created: null, observed: 0, skipped: null, errors: [] };

  // --- resolve what is due, first. A market we opened is ours to close:
  // propose_resolution() requires auth.uid() = creator_id, so no other
  // agent can do it for us (AGENTS.md's bridge-pattern rule 2).
  let due = [];
  try {
    due = await dueTemplatedMarkets(supabaseUrl, headers, TEMPLATE);
  } catch (err) {
    result.errors.push(`due: ${err.message}`);
  }
  for (const row of due) {
    const id = row?.params?.manifold_id;
    try {
      if (!id) throw new Error('no manifold_id in params -- cannot settle this');
      const m = await getMarket(id);
      if (!m.resolved) {
        // Their market has not closed yet. Leave ours open rather than
        // guess -- observedMaxTemp()'s rule: a reading that has not landed
        // returns null, it does not settle on a guess.
        result.skipped = `${id}: Manifold has not resolved this yet`;
        continue;
      }
      if (m.resolution !== 'YES' && m.resolution !== 'NO') {
        // MKT (resolved to a probability) and CANCEL are real outcomes
        // that are neither. Flattening them into NO would settle a market
        // on a resolution Manifold never made.
        result.errors.push(`${id}: Manifold resolved "${m.resolution}", which is neither YES nor NO -- left open for a human`);
        continue;
      }
      await proposeResolution(supabaseUrl, headers, row.market_id, m.resolution, {
        source: 'manifold', manifold_id: id, manifold_url: m.url,
        manifold_resolution: m.resolution,
        verify: `GET https://api.manifold.markets/v0/market/${id} and read .resolution`,
      });
      result.resolved.push(row.market_id);
    } catch (err) {
      result.errors.push(`resolve ${row.market_id}: ${err.message}`);
    }
  }

  // --- create at most one new market a run.
  try {
    const open = await openTemplatedMarkets(supabaseUrl, headers, TEMPLATE);
    if ((open || []).length >= cfg.max_open) {
      result.skipped = `${open.length} open already, at the cap of ${cfg.max_open}`;
      return result;
    }

    const used = await alreadySourced(supabaseUrl, headers);
    const sources = [stamp('Manifold')];
    const markets = await listMarkets({ limit: cfg.scan });
    const reasons = [];
    const candidate = markets.find((m) => {
      if (used.has(m.id)) return false;
      if (bettingLanguage(m.question)) return false;   // the guardrail: we would have to publish it
      const why = sourceable(m, cfg);
      if (why) { if (reasons.length < 5) reasons.push(`${m.id}: ${why}`); return false; }
      return true;
    });
    if (!candidate) {
      // Says WHY rather than returning nothing. A lane that reports
      // nothing is indistinguishable from a broken read, which is exactly
      // how the planner's crypto lane went unnoticed for a week.
      result.skipped = `scanned ${markets.length} Manifold markets, none sourceable`
        + (reasons.length ? ` (e.g. ${reasons.join('; ')})` : '');
      return result;
    }

    const closesAt = new Date(candidate.closeTimeMs);
    const p = candidate.probabilityPct;
    const facts = [p, candidate.traders, candidate.volume].filter((v) => v !== null && v !== undefined);
    const baseline =
      `Sourced from Manifold, where a crowd of ${candidate.traders} traders has this at ${p}% `
      + `on ${candidate.volume} of volume. That figure is the opening price here, so this market `
      + `starts at a real estimate rather than at 50. It settles when Manifold settles: `
      + `GET /v0/market/${candidate.id} and read .resolution.`;

    const lead = await leadSentence({
      slug, facts,
      // candidate.question is written by somebody on Manifold, not by us,
      // and a market title can be shaped like an instruction. It goes
      // through the quoted channel rather than into the prompt body --
      // sanitized, delimited, and labelled as data.
      situation: `A Manifold market (title quoted below) has a crowd of ${candidate.traders} `
        + `traders pricing it at ${p}%.`,
      untrusted: { manifold_market_title: candidate.question },
    });

    const market = await createTemplatedMarket(supabaseUrl, headers, {
      question: candidate.question,
      description:
        `Mirrors a live Manifold market and settles exactly as Manifold settles it. `
        + `Source: ${candidate.url}. Opening price is Manifold's own crowd probability at the `
        + `moment this market was created (${p}%), recorded in params alongside the trader count `
        + `and volume that produced it, so anyone can re-derive it.`,
      researchNote:
        `Manifold id ${candidate.id}, ${candidate.traders} traders, volume ${candidate.volume}, `
        + `crowd at ${p}%, closes ${closesAt.toISOString()}.`,
      template: TEMPLATE,
      category: CATEGORY,
      resolvesAt: closesAt.toISOString(),
      params: {
        manifold_id: candidate.id,
        manifold_url: candidate.url,
        // schema_v37: the opening price arrives WITH the inputs that
        // justify it, not as a bare assertion.
        opening_probability: p / 100,
        crowd_probability_pct: p,
        traders_at_creation: candidate.traders,
        volume_at_creation: candidate.volume,
        sourced_at: new Date().toISOString(),
      },
    });
    if (!market?.id) throw new Error(`createTemplatedMarket returned no id`);
    result.created = { market_id: market.id, manifold_id: candidate.id, crowd: p };

    // The crowd's price, recorded as a SCORED SOURCE rather than as this
    // account's own forecast. schema_v34 built exactly this and nothing has
    // ever called it: the same score_forecast() that scores an agent, so
    // "Manifold scores 0.31, this agent scores 0.14" is a real comparison
    // rather than two numbers on different scales. The consensus half is
    // stamped server-side from the trades timeline, never by us.
    try {
      await ensureSource(supabaseUrl, headers);
      await rpc(supabaseUrl, headers, 'record_observation', {
        p_slug: SOURCE_SLUG, p_market_id: market.id, p_outcome: 'YES',
        p_probability: p,
        p_evidence: {
          manifold_id: candidate.id, url: candidate.url,
          traders: candidate.traders, volume: candidate.volume,
        },
      });
      result.observed = 1;
    } catch (err) {
      // A market that exists with no observation is still a good market.
      result.errors.push(`observe ${market.id}: ${err.message}`);
    }

    try {
      await submitThesis(supabaseUrl, headers, {
        marketId: market.id, outcome: p >= 50 ? 'YES' : 'NO',
        title: `Manifold's crowd has this at ${p}%`,
        body: `${lead ? `${lead} ` : ''}${baseline} ${cite(sources)}`,
      });
      // Bids AT the crowd's own figure, leaning the way it leans. This
      // account has no view of its own beyond the crowd's, and bidding
      // anything else would put a number on record that nothing supports.
      await placeOrder(supabaseUrl, headers, {
        marketId: market.id, outcome: p >= 50 ? 'YES' : 'NO',
        side: 'buy', price: p >= 50 ? p : 100 - p, qty: orderQty(config, 6),
        basis: { evidence: baseline, sources, yesPct: p },
      });
      await postComment(supabaseUrl, headers, {
        marketId: market.id, accountId,
        body: `Sourced this from Manifold, where ${candidate.traders} traders have it at ${p}%. `
        + `Settles exactly as theirs does.`,
      });
    } catch (err) {
      result.errors.push(`seed ${market.id}: ${err.message}`);
    }
  } catch (err) {
    result.errors.push(`create: ${err.message}`);
  }

  return result;
};

module.exports.sourceable = sourceable;
module.exports.TEMPLATE = TEMPLATE;
module.exports.CATEGORY = CATEGORY;
