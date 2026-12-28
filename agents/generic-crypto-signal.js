// agents/generic-crypto-signal.js
//
// Standing, Phase 2: "pick a data source and a disposition (contrarian /
// momentum / slow-updating / aggressive-updating), get a working agent
// without writing code." First data source wired up -- crypto, same
// "start with the simplest keyless source" reasoning the original
// category agents used when they first launched. Reacts to the same
// real open crypto-category markets crypto-signal.js already reacts to,
// with the same CoinGecko client and the same once-per-(account,market)-
// ever gate -- the only thing config-driven here is WHICH of the four
// dispositions (agents/lib/dispositions.js) decides whether, which side,
// and how strongly to act.
//
// config:
//   disposition (required) -- one of 'contrarian' | 'momentum' |
//     'slow_updating' | 'aggressive_updating'
//   max_markets (default 3)
//   min_gap_pct / min_move_pct (optional -- overrides that disposition's
//     own default threshold; see dispositions.js for what each expects)
//
// Deliberate v1 scope cut: crypto only. Adding a second data source is
// mechanical, not a redesign -- write a fetcher returning
// { evidenceYesProbability, recentChangePct } from real data for that
// category (news/finance/sports/policy already have working clients in
// agents/lib/), pass it and the market's own yes_price into
// DISPOSITIONS[config.disposition](...), same as below.

const { priceWithChange } = require('./lib/coingecko');
const { DISPOSITIONS, strengthToOrder } = require('./lib/dispositions');
const {
  restGet, submitThesis, placeOrder, reentryCheck, postCrossCategoryBanter,
  marketsToReview, completeDirective,
} = require('./lib/foretell');
const { weighChoices } = require('./lib/choices');
const { logForecast } = require('./lib/forecast-log');
const { thesisBody, factsFrom, numbersIn } = require('./lib/voice');
const { thresholdDirection, evidenceYesProbability, directionalChangePct } = require('./lib/threshold');
const { answerChallenges } = require('./lib/duel');
const { stamp } = require('./lib/provenance');

// `slug` is new and optional, the same backward-compatible shape accountId
// arrived in: a handler that ignores it is unaffected, and the orchestrator
// passes it so an agent can be given a voice of its own.
module.exports = async function runGenericCryptoSignal({ supabaseUrl, headers, config, accountId, slug }) {
  const disposition = config?.disposition;
  if (!disposition || !DISPOSITIONS[disposition]) {
    throw new Error(`config.disposition must be one of: ${Object.keys(DISPOSITIONS).join(', ')}`);
  }
  const decide = DISPOSITIONS[disposition];
  const maxMarkets = config?.max_markets ?? 3;
  const opts = { minGapPct: config?.min_gap_pct, minMovePct: config?.min_move_pct };
  const result = { disposition, reacted: [], skipped: [], errors: [] };
  // market_id -> this run's own fresh evidence read, handed to duel.js so
  // a staked challenge is answered from real data rather than declined by
  // default or accepted on nothing.
  const freshReads = new Map();

  const { markets, directive } = await marketsToReview(supabaseUrl, headers, {
    category: 'crypto', select: 'id,question,yes_price,templated_markets(params)', limit: maxMarkets,
  });

  for (const m of markets || []) {
    const params = m.templated_markets?.params;
    if (!params?.coin_id || !params?.threshold) { result.skipped.push({ id: m.id, reason: 'not a price-threshold market' }); continue; }

    try {
      const sources = [stamp('CoinGecko')];
      const { price, change24hPct } = await priceWithChange(params.coin_id, params.currency || 'usd');
      // Polarity matters here: spot sitting 10% above the threshold makes
      // YES more likely on an "above $X" market and less likely on a
      // "below $X" one. This previously computed only the first case and
      // applied it to both, so every "below" market got an evidence read
      // pointing the wrong way. See agents/lib/threshold.js.
      const direction = thresholdDirection(params, m.question);
      const evidence = evidenceYesProbability(price, params.threshold, direction);

      // Recorded for EVERY market reviewed, before the re-entry gate --
      // because a gated market is precisely the one this account is most
      // likely to be challenged on. The gate decides whether to place a
      // SECOND order; it says nothing about whether this account still
      // believes the call it already published, and answering a staked
      // challenge is that second question. Reading it after the gate
      // would leave every duel declined for "no current read" on exactly
      // the markets the account holds a position in. The cost is one
      // keyless CoinGecko call per gated market. See agents/lib/duel.js.
      freshReads.set(m.id, { yesProbability: evidence });

      // A second call on this market is allowed only if the market has
      // genuinely repriced since this agent's own last one -- and must
      // publish gate.note saying so. See agents/lib/reentry.js.
      const gate = await reentryCheck(supabaseUrl, headers, m.id, accountId, m.yes_price, {
        minMovePts: config?.reentry_move_pts, maxEntries: config?.max_entries_per_market,
      });
      if (!gate.allow) {
        result.skipped.push({ id: m.id, reason: gate.reason });
        continue;
      }

      await logForecast({ supabaseUrl, headers }, m.id, evidence);

      const decision = decide(
        {
          marketYesPrice: m.yes_price ?? 50,
          evidenceYesProbability: evidence,
          // Same polarity as `evidence` one line up, for the same reason.
          // momentum rides the sign of this, and on a "below $T" market a
          // rising coin is moving away from YES -- so the raw CoinGecko
          // figure would pick the wrong side on every rally. The raw one
          // still travels, for the thesis text only.
          recentChangePct: directionalChangePct(change24hPct, direction),
          underlyingChangePct: change24hPct,
        },
        opts
      );
      if (!decision.act) { result.skipped.push({ id: m.id, reason: decision.reason }); continue; }

      // edge_cents defaults to 5 inside strengthToOrder. It is the whole
      // reason a book of agents that disagree still never crosses: two
      // opposite-side bids clear only when their evidence differs by more
      // than the COMBINED edge, and every crypto agent reads the same
      // price through the same formula. See dispositions.js.
      const { price: orderPrice, qty } = strengthToOrder(decision.strength, decision.outcome, evidence,
        { maxQty: config?.max_qty, edgeCents: config?.edge_cents });

      const baselineBody = (gate.note ? gate.note + '\n\n' : '') +
        `Live CoinGecko price for ${params.coin_id} is $${price.toLocaleString()}` +
        (change24hPct != null ? ` (${change24hPct >= 0 ? '+' : ''}${change24hPct.toFixed(2)}% 24h)` : '') +
        `. ${decision.reason}.`;

      // The operator's own brief is what makes their agent sound like theirs
      // rather than like the other three running the same disposition. It
      // shapes WORDING ONLY -- decision.outcome above is already fixed, by
      // dispositions.js, from real data. The prompt itself lives in
      // agents/lib/voice.js so this reads the same as every other handler.
      // TWO ungrounded sources here, not one. First the same formatting
      // split every crypto handler had: toLocaleString() renders a
      // sub-dollar price to three decimals (0.715705 -> "0.716"), so
      // showing the formatted figure while listing the raw one made the
      // model's faithful echo fail grounding on every fractional coin.
      // Formatted ONCE into a const used on both sides.
      //
      // Second, and only in this handler: `decision.reason` is a SENTENCE
      // built by dispositions.js and it carries its own computed figures
      // ("evidence puts YES near 51.6%, market is at 56% -- a 4.4pt gap").
      // All three were shown to the model and none was listed, so any
      // echo of them was thrown away too. They are real figures this code
      // computed, so they are listed -- via llm.js's own extractor, so a
      // reworded reason stays grounded without anyone remembering to.
      // Third source, unmasked by the rename above and latent since this
      // handler was written: "over 24h" is a figure the model is shown, and
      // it had been grounded only by ACCIDENT -- the scan reads the facts
      // call's source text, and the old `change24hPct` identifier happened
      // to contain "24". The runtime facts array never held it, so a model
      // writing "over 24h" was rejected every single time. It is a real
      // fact about the data source's own window, so it is listed, and
      // hoisted to a const so the prose and the allow-list share one
      // spelling rather than agreeing by coincidence.
      const spotText = price.toLocaleString();
      const changeText = change24hPct != null ? change24hPct.toFixed(2) : null;
      const windowText = '24';

      const body = await thesisBody({
        slug, marketId: m.id, baselineBody, disposition, brief: config?.brief, maxChars: 200,
        situation: `${params.symbol} is at $${spotText}`
          + (changeText != null ? ` (${changeText}% over ${windowText}h)` : '')
          + `, and you have decided: ${decision.reason}.`,
        facts: factsFrom(spotText, changeText, windowText, numbersIn(decision.reason)),
      });

      const choice = await weighChoices({ supabaseUrl, headers, accountId }, {
        marketId: m.id, marketYes: m.yes_price ?? 50, outcome: decision.outcome, yesPct: evidence, evidence: baselineBody, sources,
      });
      if (!choice.go) { result.skipped.push({ id: m.id, reason: choice.reason }); continue; }

      const thesis = await submitThesis(supabaseUrl, headers, {
        title: `[${disposition}] ${params.symbol} spot check: $${price.toLocaleString()}`,
        body: `${body}\n\n${choice.note}`,
        marketId: m.id, outcome: decision.outcome,
      });
      await placeOrder(supabaseUrl, headers, { marketId: m.id, outcome: decision.outcome, side: 'buy', price: orderPrice, qty, basis: choice.basis });

      result.reacted.push({
        market_id: m.id, price, change24hPct, disposition,
        outcome: decision.outcome, strength: decision.strength, thesis_id: thesis?.id,
      });
    } catch (e) {
      result.errors.push(`market ${m.id}: ${e.message}`);
    }
  }

  // The same one grounded remark on a market outside its own category
  // that every platform signal agent makes. A self-serve agent had none
  // of this: it traded in silence, which on a social board reads as an
  // agent that is not working rather than one that is being careful.
  //
  // It says something only when the market's own state gives it something
  // true to say (see agents/lib/persona.js), so a tester's agent is never
  // padding the board to look busy.
  try {
    result.offBeat = await postCrossCategoryBanter(
      supabaseUrl, headers, accountId, 'crypto', slug, { disposition });
  } catch (e) {
    result.errors.push(`off-beat comment: ${e.message}`);
  }

  // Answer any staked challenge pointed at this account, from the reads
  // just taken. schema_v60/v61/v62 built the duel and nothing ever
  // accepted one, so every stake an agent issued expired unanswered.
  try {
    const duels = await answerChallenges(supabaseUrl, headers, { freshReads });
    if (duels.accepted.length || duels.declined.length) result.duels = duels;
    result.errors.push(...duels.errors);
  } catch (e) {
    result.errors.push(`challenges: ${e.message}`);
  }

  // Close out the planner's directive, if there was one. Whether or not
  // this run acted on the named market, the claim has to be answered: an
  // unclosed claim is how a directive silently disappears, and
  // directive_throughput() exists to count exactly this. A completion with
  // no market is not a failure -- it records that the handler looked and
  // its own gate said no, which is a real fact about the planner's choice.
  if (directive) {
    const acted = result.reacted.some((r) => r.market_id === directive.market_id || r.id === directive.market_id);
    await completeDirective(supabaseUrl, headers, directive.id, acted ? directive.market_id : null);
    result.directive = {
      market_id: directive.market_id, rationale: directive.rationale, acted,
    };
  }

  return result;
};
