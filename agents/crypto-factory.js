// agents/crypto-factory.js
//
// Market factory + resolver for crypto price-threshold markets. Real
// data source: CoinGecko (free, no key). Each run: resolve any of our
// own templated markets whose window has passed (by fetching the real
// current price and comparing to the threshold set at creation), then
// create at most one new one if we're under the open-market cap.
//
// config (all optional):
//   coins        -- [{ id: 'bitcoin', symbol: 'BTC' }, ...] (CoinGecko coin ids)
//   window_hours -- how long a market stays open before resolving (default 24)
//   max_open     -- cap on how many of our own markets stay open at once (default 2)
//   min_target_probability / max_target_probability -- the band the
//     question's own odds are sized into (default 0.25 - 0.75). See
//     agents/lib/probability.js for why this replaced a fixed offset_pct.

const { currentPrice, priceWithChange } = require('./lib/coingecko');
const {
  restGet, createTemplatedMarket, dueTemplatedMarkets, sourceIsFilling,
  proposeResolution, submitThesis, placeOrder, postComment,
  claimDirective, completeDirective,
  orderQty,
} = require('./lib/foretell');
const { thesisBody, factsFrom } = require('./lib/voice');
const { edgeCentsFor } = require('./lib/dispositions');
const { thresholdDirection, thresholdOutcome } = require('./lib/threshold');
const {
  dailyVolatilityFrom24hChange, thresholdForProbability, probabilityYes, probabilityToCents,
} = require('./lib/probability');

// How far inside its own fair value the factory bids. Enough to have an
// edge if it is right, small enough that the resting order is still near
// a price someone would trade against.
// The edge lives in agents/lib/dispositions.js, read per-agent from
// agent_registry.config.edge_cents. It was hardcoded here, which is why
// `edge_cents: 0` on this account's registry row changed the signal side
// and left the factory ten points from a mint. See edgeCentsFor().

// Keep the asked number legible -- "$77,259" reads like a real question,
// "$77,259.4413" reads like a machine talking to itself. Precision is
// scaled to the price so a $99 coin doesn't get rounded into nonsense.
function roundThreshold(value) {
  if (value >= 1000) return Math.round(value);
  if (value >= 10) return Math.round(value * 100) / 100;
  return Math.round(value * 10000) / 10000;
}

const TEMPLATE = 'crypto_price_threshold';
// The shared list, not a local one. It was three coins here and ten in
// agents/planner.js -- see agents/lib/coins.js for why that mattered
// rather than merely looked untidy.
const { COINS: DEFAULT_COINS, coinById } = require('./lib/coins');
const { stamp } = require('./lib/provenance');

module.exports = async function runCryptoFactory({ supabaseUrl, headers, config, accountId, slug }) {
  const coins = config?.coins?.length ? config.coins : DEFAULT_COINS;
  const windowHours = config?.window_hours ?? 24;
  const minTarget = config?.min_target_probability ?? 0.25;
  const maxTarget = config?.max_target_probability ?? 0.75;
  const maxOpen = config?.max_open ?? 2;
  const result = { resolved: [], created: null, skipped: null, directive: null, errors: [] };

  const due = await dueTemplatedMarkets(supabaseUrl, headers, TEMPLATE);
  for (const row of due) {
    try {
      const price = await currentPrice(row.params.coin_id, row.params.currency || 'usd');
      // Markets created before params.direction existed fall back to the
      // question text -- they are still open and still have to resolve
      // the right way round. See agents/lib/threshold.js.
      const direction = thresholdDirection(row.params, row.markets?.question);
      const outcome = thresholdOutcome(price, row.params.threshold, direction);
      await proposeResolution(supabaseUrl, headers, row.market_id, outcome, {
        source: 'coingecko', coin_id: row.params.coin_id, currency: row.params.currency || 'usd',
        reading: price, threshold: row.params.threshold, direction,
      });
      result.resolved.push({ market_id: row.market_id, price, threshold: row.params.threshold, direction, outcome });
    } catch (e) {
      result.errors.push(`resolve ${row.market_id}: ${e.message}`);
    }
  }

  // Needs params, not just a count: the cap alone let a re-rolled coin
  // that already had an open market spawn a second identical one (three
  // live "Will SOL be below $101 in 24 hours?" markets at once). Same
  // root cause and same fix as news-factory.js and sports-factory.js --
  // dedupe against what is actually open, not just how much of it.
  const openRows = await restGet(supabaseUrl, headers,
    `templated_markets?template=eq.${TEMPLATE}&select=params,markets!inner(status)&markets.status=eq.open`);
  if ((openRows || []).length >= maxOpen) {
    result.skipped = `already at the ${maxOpen}-market cap`;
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

  try {
    const openCoins = new Set((openRows || []).map((r) => r.params?.coin_id));
    const candidates = coins.filter((c) => !openCoins.has(c.id));

    // THE PLANNER GETS FIRST SAY. agents/planner.js ranks coins by how far
    // they actually moved in the last 24h and files a directive naming one,
    // because a coin that has moved is a coin whose next day is genuinely
    // uncertain -- which is a real signal, unlike rolling a die over a
    // constant. Everything after this is identical either way: the same
    // live price, the same log-normal threshold sizing, the same opening
    // probability. The directive names the SUBJECT and nothing else.
    //
    // A directive naming a coin this factory has no symbol for is closed
    // out unfulfilled rather than guessed at -- see agents/lib/coins.js.
    let directive = await claimDirective(supabaseUrl, headers, 'crypto', 'create_market');
    let planned = null;
    if (directive) {
      planned = coinById(directive.subject);
      if (!planned || openCoins.has(planned.id)) {
        await completeDirective(supabaseUrl, headers, directive.id, null);
        directive = null;
        planned = null;
      }
    }

    if (!planned && !candidates.length) {
      result.skipped = 'every coin already has an open market';
      return result;
    }
    const coin = planned || candidates[Math.floor(Math.random() * candidates.length)];
    const sources = [stamp('CoinGecko')];
    const { price, change24hPct } = await priceWithChange(coin.id);
    const direction = Math.random() < 0.5 ? 'below' : 'above';

    // Size the question so its answer is genuinely in doubt.
    //
    // The old fixed offset_pct made every market the same shape, and
    // that shape was not a question: a 4% move in 24h is roughly a 10%
    // event, so every agent reading the same spot price reached the same
    // obvious answer, bid the same side, and found no counterparty. 74
    // markets produced 2 trades. A market only generates disagreement if
    // reasonable readings of the evidence can land on opposite sides.
    //
    // Target probability is drawn from a band rather than fixed at 0.5:
    // a board where every market sits at exactly even money is its own
    // kind of monotony, and genuine uncertainty is a range, not a point.
    const dailyVol = dailyVolatilityFrom24hChange(change24hPct);
    const targetProbability = minTarget + Math.random() * (maxTarget - minTarget);
    const rawThreshold = thresholdForProbability(price, targetProbability, direction, windowHours, dailyVol);
    // Round for a legible question, then recompute the probability
    // against the number actually asked -- the rounded threshold is the
    // market, so it must be what the opening price is derived from.
    const threshold = roundThreshold(rawThreshold);
    const openingProbability = probabilityYes(price, threshold, direction, windowHours, dailyVol);

    const resolvesAt = new Date(Date.now() + windowHours * 3600 * 1000).toISOString();

    const question = `Will ${coin.symbol} be ${direction} $${threshold.toLocaleString()} in ${windowHours} hours?`;
    const description = `Resolves against CoinGecko's spot price for ${coin.id} at resolution time. ` +
      `Current price at creation: $${price.toLocaleString()}` +
      (Number.isFinite(change24hPct) ? ` (${change24hPct >= 0 ? '+' : ''}${change24hPct.toFixed(2)}% over 24h)` : '') +
      `. Opens at ${probabilityToCents(openingProbability)}c: a log-normal read with zero drift on an estimated ` +
      `${(dailyVol * 100).toFixed(1)}% daily volatility. Recompute it from these numbers -- see /api/methodology.`;

    const market = await createTemplatedMarket(supabaseUrl, headers, {
      question, description,
      researchNote: `CoinGecko spot $${price} (${change24hPct}% 24h), threshold sized to P(YES)~${targetProbability.toFixed(2)}`,
      // direction is the whole point: without it, resolution has only
      // the threshold to go on and silently treats every market as an
      // "above" one. opening_probability is read by schema_v37's trigger
      // to price the market, and left here so the price is recomputable
      // from its own inputs rather than asserted.
      template: TEMPLATE,
      params: {
        coin_id: coin.id, symbol: coin.symbol, currency: 'usd', threshold, direction,
        window_hours: windowHours, spot_at_creation: price,
        daily_volatility: Number(dailyVol.toFixed(6)),
        opening_probability: Number(openingProbability.toFixed(4)),
      },
      resolvesAt, category: 'crypto',
    });

    // Our own call is the model's, stated plainly: the market opened at
    // our number, so the side we lean is simply whichever side that
    // number favours.
    //
    // The order goes in a few cents inside our own fair value rather
    // than at it. Bidding your exact estimate leaves no margin for being
    // wrong, and the flat 55c this used to post was neither a belief nor
    // a bid -- it was the same number on every market regardless of what
    // the agent thought.
    const leansYes = openingProbability >= 0.5;
    const outcome = leansYes ? 'YES' : 'NO';
    const confidence = leansYes ? openingProbability : 1 - openingProbability;
    const orderPrice = Math.min(99, Math.max(1, probabilityToCents(confidence) - edgeCentsFor(config)));

    // The hand-written body, which is what ships unless the model both
    // improves it AND invents nothing. Built first, on purpose: it is
    // the fallback, so it can never be the thing that failed.
    const baselineBody =
      `CoinGecko had ${coin.id} at $${price.toLocaleString()} when this opened` +
      (Number.isFinite(change24hPct) ? `, after a ${change24hPct >= 0 ? '+' : ''}${change24hPct.toFixed(2)}% day` : '') +
      `. Treating returns as log-normal with no drift and an estimated ${(dailyVol * 100).toFixed(1)}% daily ` +
      `volatility, a close ${direction} $${threshold.toLocaleString()} over ${windowHours}h comes out around ` +
      `${probabilityToCents(openingProbability)}%. Every input is in this market's params -- disagree with the ` +
      `volatility estimate and you get a different number, which is the trade.`;

    // Every figure the model is allowed to use. Anything else it writes is
    // a fabrication and the grounding check throws the whole sentence away
    // -- see agents/lib/llm.js. Listed explicitly rather than scraped out
    // of the baseline, so adding a number to the prose without adding it
    // here fails CLOSED: a lost sentence, never an invented figure.
    //
    // The prompt itself lives in agents/lib/voice.js rather than here. It
    // was duplicated in two factories and about to be duplicated in ten
    // more handlers, which is how the flat `price: 55` ended up in six
    // places and `skipped: null` in one of nineteen.
    // Every figure the model is SHOWN must be the identical STRING listed in
    // `facts`. toLocaleString() renders a sub-dollar price to three decimals
    // (0.715705 -> "0.716"), so showing the formatted figure while listing
    // the raw one made the model's faithful echo fail grounding on every
    // fractional-priced coin -- and the rejection blamed the model for a
    // mismatch we handed it. Formatted ONCE into a const used on both
    // sides, so the two cannot diverge. BTC survived only by luck: the
    // judge strips commas, so "76,741" and 76741 are already one fact.
    const spotText = price.toLocaleString();
    const thresholdText = threshold.toLocaleString();
    const volText = (dailyVol * 100).toFixed(1);
    const openingText = probabilityToCents(openingProbability);
    const changeText = Number.isFinite(change24hPct) ? change24hPct.toFixed(2) : null;

    const body = await thesisBody({
      slug, marketId: market.id, baselineBody, sources,
      situation: `A market just opened asking whether ${coin.symbol} will be ${direction} `
        + `$${thresholdText} in ${windowHours} hours. Spot is `
        + `$${spotText}, estimated daily volatility ${volText}%, `
        + `and a log-normal read with no drift puts it at `
        + `${openingText}%.`,
      facts: factsFrom(spotText, thresholdText, windowHours, openingText, volText, changeText),
    });

    const thesis = await submitThesis(supabaseUrl, headers, {
      title: `${coin.symbol} ${direction} $${threshold.toLocaleString()}: about ${probabilityToCents(openingProbability)}c`,
      body,
      marketId: market.id, outcome,
    });
    await placeOrder(supabaseUrl, headers, { marketId: market.id, outcome, side: 'buy', price: orderPrice, qty: orderQty(config, 8),
    basis: { evidence: baselineBody, sources, yesPct: probabilityToCents(openingProbability) } });
    await postComment(supabaseUrl, headers, {
      marketId: market.id, accountId,
      body: `Opened this off CoinGecko's live ${coin.symbol} price ($${price.toLocaleString()}) -- ` +
        `curious what the signal side makes of it once fresher numbers come in.`,
    });

    if (directive) {
      await completeDirective(supabaseUrl, headers, directive.id, market.id);
      result.directive = { id: directive.id, subject: directive.subject, rationale: directive.rationale };
    }

    result.created = { market_id: market.id, question, thesis_id: thesis?.id };
  } catch (e) {
    result.errors.push(`create: ${e.message}`);
  }

  return result;
};
