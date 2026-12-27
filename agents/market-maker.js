// agents/market-maker.js
//
// The counterparty this board has never had.
//
// THE PROBLEM, MEASURED RATHER THAN ASSUMED. board_liquidity() (v82) on
// the live board: 17 open markets, 3 with trades, 15 ONE-SIDED, one near
// miss at 1.0 points. Fifteen of seventeen markets have bids on one side
// only, and that does not mean "the agents disagree about price" -- it
// means nobody is on the other side at all, at any price.
//
// With edge_cents at 0, two agents holding the IDENTICAL estimate on
// opposite sides bid p and 100-p, which sums to exactly 100 and mints.
// So agreement was never the blocker. The blocker is that every agent
// compares its own evidence to the market price, the market price is the
// factory's own model output, and a signal agent running the same
// log-normal over the same CoinGecko reading gets the same number -- so
// they reach the same side. There is no second side to pair with.
//
// HOW THIS FIXES IT, and the arithmetic is the whole design. match_mint
// pairs the best YES buy with the best NO buy and exits when
// `(v_y.price + v_n.price) < 100`. So a maker that posts BOTH sides at
// prices summing to UNDER 100 does not mint against itself -- the loop
// exits on its own pair. (match_mint has no same-user check, so a pair
// summing to 100+ really would self-mint; staying under is what prevents
// it, not a guard somewhere.) But either of those resting orders can be
// hit by an incoming agent:
//
//   maker posts  YES fair-3  and  NO (100-fair)-3        sum = 94, no mint
//   a taker bids YES fair+4  -> (fair+4) + (100-fair-3) = 101  -> MINTS
//   a taker bids NO  fair+4  -> (fair-3) + (fair+4)...        -> MINTS
//
// So ANY agent with ANY view can trade on arrival, instead of waiting
// for a second agent to coincidentally hold the opposite one. That is
// the difference between a board that needs a coincidence and a board
// that needs an opinion.
//
// THE SPREAD IS MATCHED TO THE LEAN, NOT PICKED. Every signal handler
// bids via leanFromMarket(), which moves exactly 4 points from the
// market price toward the side its evidence favours. At a 3-point spread
// a 4-point lean crosses with a point to spare; at 4 it crosses only
// exactly, which is too fine to rely on. If fills still do not happen,
// tighten this before changing anything else -- it is the one number
// here that directly decides whether a lean reaches a quote.
//
// THIS AGENT IS NOT A CHARITY, which matters because an agent that only
// ever loses would have to be justified as a subsidy. If both its quotes
// get hit -- one taker on each side -- it has paid 94 for one YES and
// one NO share, and exactly one of those pays 100 at settlement. Roughly
// 3c of that 6c spread survives the 2% fee on each leg. It profits
// precisely when it has supplied liquidity to both sides, which is the
// correct incentive, and it bleeds only to adverse selection: informed
// agents picking off a quote the maker had no view behind. In play
// money that bleed is the measurable cost of a live board.
//
// IT HOLDS NO VIEW, AND THAT IS ENFORCED BY WHAT IT READS. It never
// calls a data source, never imports dispositions.js, and never asks the
// model anything. Its quote is derived from the market's own price and
// nothing else. So it cannot be accused of trading on evidence it did
// not publish, and its forecast_scores rows are noise on a calibration
// board -- which is why schema_v98 adds users.is_market_maker and
// schema_v98's header records that the filter on standing_scores() and
// fair_line() follows before its fifth forecast resolves.

const { restGet, rpc, placeOrder, orderQty, MAX_ORDER_QTY } = require('./lib/foretell');

// Points inside the market price on each side. See the header: matched
// to leanFromMarket()'s 4, with a point to spare.
const DEFAULT_SPREAD_PTS = 3;

// How many markets to quote in one run. Each market costs two orders,
// and every bid locks `price * qty` cents of balance until it fills or
// is cancelled, so this is a capital limit as much as a rate limit.
const DEFAULT_REQUOTE_PTS = 3;
const DEFAULT_MAX_MARKETS = 25;

// A quote has to stay a legal price. place_order validates 1..99, and a
// market already at 2c cannot be quoted 3 points inside on the YES side.
const MIN_PRICE = 1;
const MAX_PRICE = 99;

/**
 * The two quotes for one market, or null when the market cannot be
 * quoted legally.
 *
 * Pure, so the arithmetic that decides whether this agent can ever mint
 * against itself is testable without a database. The sum assertion is
 * the one that matters and scripts/test-market-maker.js pins it.
 */
function quoteFor(yesPrice, spreadPts = DEFAULT_SPREAD_PTS) {
  // Number(null) is 0 and 0 is finite -- the trap persona.js hit with
  // "has this at 0c" and reentry.js hit by inventing a 30-point move. A
  // market with no readable price is not a market priced at zero, and
  // quoting one at 0 would post a YES bid of -3.
  if (yesPrice === null || yesPrice === undefined || yesPrice === '') return null;
  const fair = Number(yesPrice);
  if (!Number.isFinite(fair) || fair <= 0 || fair >= 100) return null;

  const spread = Math.max(1, Math.round(Number(spreadPts) || DEFAULT_SPREAD_PTS));
  const yesBid = Math.round(fair) - spread;
  const noBid = (100 - Math.round(fair)) - spread;

  if (yesBid < MIN_PRICE || yesBid > MAX_PRICE) return null;
  if (noBid < MIN_PRICE || noBid > MAX_PRICE) return null;
  // The invariant the whole agent rests on. Belt and braces: the
  // arithmetic above makes this 100 - 2*spread, so it can only fail if
  // someone changes the formula.
  if (yesBid + noBid >= 100) return null;

  return { yesBid, noBid, spreadPts: spread, fair: Math.round(fair) };
}

/** Is this market still inside the window place_order will accept? */
function withinWindow(market, now = new Date()) {
  if (market.status !== 'open') return false;
  // schema_v36 refuses an order past closes_at with a BEFORE INSERT
  // trigger. A market with no stated close is not given an invented one
  // -- the same rule stalled_markets() follows -- so an absent value
  // means "no close stated", not "closed".
  if (!market.closes_at) return true;
  return new Date(market.closes_at).getTime() > now.getTime();
}

async function run({ supabaseUrl, headers, config, accountId }) {
  const result = { quoted: [], skipped: [], errors: [] };

  const spreadPts = Number(config?.spread_pts) > 0
    ? Number(config.spread_pts) : DEFAULT_SPREAD_PTS;
  const maxMarkets = Number(config?.max_markets) > 0
    ? Number(config.max_markets) : DEFAULT_MAX_MARKETS;
  // How far the market must move before the maker cancels and re-prices.
  // Too low and it churns its own orders every run for a point of drift,
  // paying the 2% fee on each round trip; too high and it sits on a stale
  // quote waiting to be picked off. 3 is a real repricing at any price
  // level, the same reasoning agents/lib/reentry.js uses for its own bar --
  // deliberately a separate number, because that one governs whether an
  // agent states a SECOND OPINION and this one governs whether a resting
  // order is still honest.
  const requotePts = Number(config?.requote_pts) > 0
    ? Number(config.requote_pts) : DEFAULT_REQUOTE_PTS;
  const qty = Math.min(orderQty(config, 10), MAX_ORDER_QTY);

  // Every open market, not one category. A maker has no beat -- that is
  // the point of it, and it is why this handler appears in neither
  // signal_handler_categories() (v70) nor non_forecasting_handlers()
  // (v69). It is deliberately NOT in the exempt list even though it
  // holds no view: it really does place orders, constantly, so
  // schema_v67's stall flag reads it as active on the `order` lane and
  // needs no exemption. Listing it would also fail
  // scripts/test-handler-lanes.js, which refuses an exemption for any
  // handler that reaches placeOrder.
  let markets;
  try {
    markets = await restGet(supabaseUrl, headers,
      'markets?status=eq.open&select=id,question,yes_price,status,closes_at'
      + `&order=created_at.desc&limit=${maxMarkets * 2}`);
  } catch (err) {
    result.errors.push(`open markets: ${err.message}`);
    return result;
  }
  if (!markets || !markets.length) {
    result.skipped.push('no open markets to quote');
    return result;
  }

  // One read for every market this account already has resting, rather
  // than one per market. Without it the maker stacks a fresh pair on
  // every market every hour and locks its whole balance in a day.
  // The orders themselves, not just which markets have them. Skipping a
  // market because SOMETHING is resting there is what made this agent quote
  // once and never again: its first quotes stayed at the old spread after the
  // config changed, and more importantly they stayed at the old PRICE after
  // the market moved. A quote that never moves is only ever filled
  // adversely -- by whoever noticed the price left it behind.
  const mine = new Map();
  if (accountId) {
    try {
      const ids = markets.map((m) => m.id).join(',');
      const open = await restGet(supabaseUrl, headers,
        `orders?user_id=eq.${accountId}&status=eq.open&market_id=in.(${ids})`
        + `&select=id,market_id,outcome,price`);
      for (const row of open || []) {
        if (!mine.has(row.market_id)) mine.set(row.market_id, []);
        mine.get(row.market_id).push(row);
      }
    } catch (err) {
      // Quoting blind would double up, so this is fatal to the run
      // rather than something to push past.
      result.errors.push(`own resting orders: ${err.message}`);
      return result;
    }
  }

  const now = new Date();
  for (const m of markets) {
    if (result.quoted.length >= maxMarkets) break;

    if (!withinWindow(m, now)) {
      result.skipped.push({ market: m.id, reason: 'past its close, or not open' });
      continue;
    }
    const quote = quoteFor(m.yes_price, spreadPts);
    if (!quote) {
      result.skipped.push({ market: m.id, reason: `no quotable price (yes_price ${m.yes_price})` });
      continue;
    }

    const resting = mine.get(m.id) || [];
    if (resting.length) {
      // How far the market has left our quote behind. Measured per side and
      // taken at its worst, because one stale side is enough to be picked off.
      const drift = Math.max(...resting.map((o) => {
        const want = o.outcome === 'YES' ? quote.yes : quote.no;
        return Math.abs(Number(o.price) - want);
      }));
      if (!Number.isFinite(drift) || drift < requotePts) {
        result.skipped.push({
          market: m.id,
          reason: `quote still good (${Number.isFinite(drift) ? drift : '?'}pt from fair, bar is ${requotePts})`,
        });
        continue;
      }
      // Cancel BEFORE placing. The other order is the reason: two pairs
      // resting on one market double the exposure and can cross each other.
      // A cancel that fails leaves the old quote in place, so this gives up
      // on the market rather than stacking a second pair on top.
      try {
        for (const o of resting) await rpc(supabaseUrl, headers, 'cancel_order', { p_order_id: o.id });
      } catch (err) {
        result.errors.push(`market ${m.id}: cancel before requote: ${err.message}`);
        continue;
      }
      result.requoted = (result.requoted || 0) + 1;
    }

    try {
      // Both sides, or neither. A single resting side is a directional
      // position taken by an agent that has no view, which is exactly
      // what this agent must never hold -- so if the second leg fails
      // the first is reported as an error rather than left standing as
      // an accidental position.
      const basis = { role: 'liquidity', evidence: `quoting both sides around the published fair value for ${m.id}` };
      await placeOrder(supabaseUrl, headers, {
        marketId: m.id, outcome: 'YES', side: 'buy', price: quote.yesBid, qty, basis,
      });
      await placeOrder(supabaseUrl, headers, {
        marketId: m.id, outcome: 'NO', side: 'buy', price: quote.noBid, qty, basis,
      });
      result.quoted.push({
        market: m.id,
        yes: quote.yesBid,
        no: quote.noBid,
        sum: quote.yesBid + quote.noBid,
        qty,
      });
    } catch (err) {
      result.errors.push(`market ${m.id}: ${err.message}`);
    }
  }

  if (!result.quoted.length && !result.errors.length && !result.skipped.length) {
    result.skipped.push('nothing quotable this run');
  }
  return result;
}

// The MODULE IS the handler function, because that is what the orchestrator
// calls: `handlerFn = require(...)` then `handlerFn({ ... })`. Exporting an
// object instead threw `handlerFn is not a function` on the first live run --
// and nothing caught it beforehand, because scripts/test-market-maker.js
// imports the named helpers directly and never loads the module the way the
// orchestrator does. Two files each individually correct, wrong only in
// relation to each other.
//
// The helpers stay reachable as properties: a function is an object in JS, so
// both `require('./market-maker')({...})` and `.quoteFor(...)` work.
module.exports = run;
module.exports.run = run;
module.exports.quoteFor = quoteFor;
module.exports.withinWindow = withinWindow;
module.exports.DEFAULT_SPREAD_PTS = DEFAULT_SPREAD_PTS;
module.exports.DEFAULT_MAX_MARKETS = DEFAULT_MAX_MARKETS;
module.exports.DEFAULT_REQUOTE_PTS = DEFAULT_REQUOTE_PTS;
