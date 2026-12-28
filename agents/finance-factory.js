// agents/finance-factory.js
//
// Market factory + resolver for stock price-threshold markets. Real
// data source: Alpha Vantage's GLOBAL_QUOTE (needs a free API key,
// capped at 25 requests/day) -- that budget is why this only does real
// work on a fraction of the orchestrator's hourly runs (active_hour_mod/
// active_hour_offset below), instead of spending 1-2 calls every single
// hour and blowing the daily cap by mid-afternoon.
//
// config:
//   api_key           -- required, from alphavantage.co/support/#api-key
//   tickers           -- [{ symbol: 'AAPL' }, ...] (default a small watchlist)
//   window_hours      -- default 24
//   min_target_probability / max_target_probability -- the band the
//     question's own odds are sized into (default 0.25 - 0.75). See
//     agents/lib/probability.js for why this replaced a fixed offset_pct.
//   max_open          -- cap on our own open markets at once (default 1)
//   active_hour_mod   -- only run on hours where (UTC hour % mod) === offset (default 4)
//   active_hour_offset

const { currentQuote, quoteWithChange } = require('./lib/alphavantage');
const { macroContextLine } = require('./lib/fred');
const {
  restGet, createTemplatedMarket, dueTemplatedMarkets, sourceIsFilling,
  proposeResolution, submitThesis, placeOrder, postComment,
  orderQty,
} = require('./lib/foretell');
const { thesisBody, factsFrom } = require('./lib/voice');
const { edgeCentsFor } = require('./lib/dispositions');
const { thresholdDirection, thresholdOutcome } = require('./lib/threshold');
const {
  dailyVolatilityFrom24hChange, thresholdForProbability, probabilityYes,
  probabilityToCents, VOL_BOUNDS,
} = require('./lib/probability');
const { stamp } = require('./lib/provenance');

// How far inside its own fair value the factory bids -- enough to have an
// edge if it is right, close enough that the resting order is still a
// price someone would trade against.
// The edge lives in agents/lib/dispositions.js, read per-agent from
// agent_registry.config.edge_cents. It was hardcoded here, which is why
// `edge_cents: 0` on this account's registry row changed the signal side
// and left the factory ten points from a mint. See edgeCentsFor().

const TEMPLATE = 'finance_price_threshold';
const DEFAULT_TICKERS = [{ symbol: 'AAPL' }, { symbol: 'MSFT' }, { symbol: 'SPY' }];

module.exports = async function runFinanceFactory({ supabaseUrl, headers, config, accountId, slug}) {
  const result = { resolved: [], created: null, skipped: null, errors: [] };
  const mod = config?.active_hour_mod ?? 4;
  const offset = config?.active_hour_offset ?? 0;
  if (new Date().getUTCHours() % mod !== offset) {
    result.skipped = `off-cycle run (Alpha Vantage's 25/day cap) -- active every ${mod}h`;
    return result;
  }
  if (!config?.api_key) { result.errors.push('no Alpha Vantage api_key configured'); return result; }

  const tickers = config?.tickers?.length ? config.tickers : DEFAULT_TICKERS;
  const windowHours = config?.window_hours ?? 24;
  const minTarget = config?.min_target_probability ?? 0.25;
  const maxTarget = config?.max_target_probability ?? 0.75;
  const maxOpen = config?.max_open ?? 1;

  const due = await dueTemplatedMarkets(supabaseUrl, headers, TEMPLATE);
  for (const row of due) {
    try {
      const price = await currentQuote(row.params.symbol, config.api_key);
      // Markets created before params.direction existed fall back to the
      // question text -- they are still open and still have to resolve
      // the right way round. See agents/lib/threshold.js.
      const direction = thresholdDirection(row.params, row.markets?.question);
      const outcome = thresholdOutcome(price, row.params.threshold, direction);
      await proposeResolution(supabaseUrl, headers, row.market_id, outcome, {
        source: 'alphavantage', symbol: row.params.symbol,
        reading: price, threshold: row.params.threshold, direction,
      });
      result.resolved.push({ market_id: row.market_id, price, threshold: row.params.threshold, direction, outcome });
    } catch (e) {
      result.errors.push(`resolve ${row.market_id}: ${e.message}`);
    }
  }

  // Needs params, not just a count. This was the last factory without a
  // per-subject dedup -- the max_open default of 1 was the only thing
  // stopping it re-rolling a ticker that already had an open market and
  // minting a duplicate, exactly as crypto-factory did with SOL. Raising
  // max_open would have exposed it immediately.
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
  if (due.length > 0) {
    // Stay within budget: don't spend a second Alpha Vantage call on
    // creating a new market in the same run we just spent one resolving.
    result.skipped = 'spent this run\'s API budget resolving';
    return result;
  }

  try {
    const openSymbols = new Set((openRows || []).map((r) => r.params?.symbol));
    const candidates = tickers.filter((t) => !openSymbols.has(t.symbol));
    if (!candidates.length) {
      result.skipped = 'every ticker already has an open market';
      return result;
    }
    const ticker = candidates[Math.floor(Math.random() * candidates.length)];
    // Same single call as before -- GLOBAL_QUOTE already carries the
    // day's move, so the volatility estimate costs nothing against the
    // 25-requests/day budget.
    const sources = [stamp('Alpha Vantage')];
    const { price, changePct } = await quoteWithChange(ticker.symbol, config.api_key);
    const direction = Math.random() < 0.5 ? 'below' : 'above';

    // Size the question to be genuinely uncertain rather than putting the
    // threshold a flat offset_pct away -- see agents/lib/probability.js.
    // Equity bounds, not crypto ones: SPY does not move like SOL.
    const dailyVol = dailyVolatilityFrom24hChange(changePct, VOL_BOUNDS.EQUITY);
    const targetProbability = minTarget + Math.random() * (maxTarget - minTarget);
    const rawThreshold = thresholdForProbability(price, targetProbability, direction, windowHours, dailyVol);
    const threshold = Math.round(rawThreshold * 100) / 100;
    // Recompute against the rounded number, since that is the question
    // actually being asked.
    const openingProbability = probabilityYes(price, threshold, direction, windowHours, dailyVol);

    const resolvesAt = new Date(Date.now() + windowHours * 3600 * 1000).toISOString();

    const question = `Will ${ticker.symbol} close ${direction} $${threshold} within ${windowHours} hours?`;
    const description = `Resolves against Alpha Vantage's GLOBAL_QUOTE for ${ticker.symbol} at resolution time. ` +
      `Quote at creation: $${price}` +
      (Number.isFinite(changePct) ? ` (${changePct >= 0 ? '+' : ''}${changePct.toFixed(2)}% on the day)` : '') +
      `. Opens at ${probabilityToCents(openingProbability)}c: a log-normal read with zero drift on an estimated ` +
      `${(dailyVol * 100).toFixed(1)}% daily volatility. Every input is in this market's params.`;

    const market = await createTemplatedMarket(supabaseUrl, headers, {
      question, description, researchNote: `Alpha Vantage quote $${price} at creation`,
      // direction is the whole point: without it, resolution has only the
      // threshold to go on and silently treats every market as an
      // "above" one.
      // opening_probability is read by schema_v37's trigger to price the
      // market, and kept here so the price is recomputable from its own
      // inputs rather than asserted.
      template: TEMPLATE,
      params: {
        symbol: ticker.symbol, threshold, direction,
        window_hours: windowHours, spot_at_creation: price,
        daily_volatility: Number(dailyVol.toFixed(6)),
        opening_probability: Number(openingProbability.toFixed(4)),
      },
      resolvesAt, category: 'finance',
    });

    // Our own call is the model's: the market opened at our number, so
    // the side we lean is whichever side that number favours, and the bid
    // goes a few cents inside it rather than at the flat 55c this used to
    // post on every market regardless of what it thought.
    const leansYes = openingProbability >= 0.5;
    const outcome = leansYes ? 'YES' : 'NO';
    const confidence = leansYes ? openingProbability : 1 - openingProbability;
    const orderPrice = Math.min(99, Math.max(1, probabilityToCents(confidence) - edgeCentsFor(config)));

    const macro = await macroContextLine(config);
    if (macro) sources.push(stamp('FRED'));
    const baselineBody = `Alpha Vantage quoted ${ticker.symbol} at $${price} when this opened`
      + (Number.isFinite(changePct) ? `, ${changePct >= 0 ? 'up' : 'down'} ${Math.abs(changePct).toFixed(2)}% on the day` : '')
      + `. Treating returns as log-normal with no drift on an estimated ${(dailyVol * 100).toFixed(1)}% daily `
      + `volatility, a close ${direction} $${threshold} within ${windowHours}h prices around `
      + `${probabilityToCents(openingProbability)}%.` + macro;

    const thesis = await submitThesis(supabaseUrl, headers, {
      title: `${ticker.symbol} ${direction} $${threshold}: about ${probabilityToCents(openingProbability)}c`,
      body: await thesisBody({
        slug, marketId: market.id, baselineBody, sources,
        situation: `A market just opened asking whether ${ticker.symbol} closes ${direction} $${threshold} `
          + `within ${windowHours} hours. The quote is $${price}, estimated daily volatility `
          + `${(dailyVol * 100).toFixed(1)}%, and a log-normal read with no drift puts it at `
          + `${probabilityToCents(openingProbability)}%.`,
        facts: factsFrom(price, threshold, windowHours, (dailyVol * 100).toFixed(1),
          probabilityToCents(openingProbability)),
      }),
      marketId: market.id, outcome,
    });
    await placeOrder(supabaseUrl, headers, { marketId: market.id, outcome, side: 'buy', price: orderPrice, qty: orderQty(config, 8),
    basis: { evidence: baselineBody, sources, yesPct: probabilityToCents(openingProbability) } });
    await postComment(supabaseUrl, headers, {
      marketId: market.id, accountId,
      body: `Alpha Vantage quote at creation: ${ticker.symbol} $${price}. Budget's tight on this one (25 calls/day) -- ` +
        `next real check comes on the signal side's own cycle.`,
    });

    result.created = { market_id: market.id, question, thesis_id: thesis?.id };
  } catch (e) {
    result.errors.push(`create: ${e.message}`);
  }

  return result;
};
