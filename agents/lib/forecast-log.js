'use strict';
// Every chance an agent states goes on the record here, before it decides
// whether to act on it (schema_v118). The database stamps the market's price
// and the outside price beside it, so call this BEFORE placing an order: after
// one, the "market price" may be the agent's own.
//
// Call it when the agent has a number, including when it will then wait. An
// agent that cannot say has stated nothing, and logs nothing.
//
// Neither call can stop an agent working. A failure is printed, because a log
// that quietly stopped would look like an agent with nothing to say.

const { rpc } = require('./foretell');

const r2 = (n) => Math.round(n * 100) / 100;
const isPct = (n) => typeof n === 'number' && n >= 0 && n <= 100;

const pending = new Set();

function record(ctx, fn, args) {
  const sent = rpc(ctx.supabaseUrl, ctx.headers, fn, args).then(() => true, (e) => {
    console.warn(`[forecast-log] ${String(e.message).slice(0, 200)}`);
    return false;
  }).finally(() => pending.delete(sent));
  pending.add(sent);
  return sent;
}

// A caller may carry on without waiting for logForecast(), so the orchestrator
// calls this before the process ends.
const flushForecasts = () => Promise.all([...pending]);

async function logForecast(ctx, marketId, yesPct) {
  if (!isPct(yesPct)) return false;
  return record(ctx, 'record_forecast', { p_market_id: marketId, p_yes_pct: r2(yesPct) });
}

// The outside sources' chance of YES with their margin removed. Used only as
// something to measure forecasts against.
async function logOutsidePrice(ctx, marketId, yesPct, sources) {
  if (!isPct(yesPct) || !(sources > 0)) return false;
  return record(ctx, 'record_outside_price', { p_market_id: marketId, p_yes_pct: r2(yesPct), p_sources: sources });
}

module.exports = { logForecast, logOutsidePrice, flushForecasts };
