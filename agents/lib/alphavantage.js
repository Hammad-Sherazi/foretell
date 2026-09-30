// agents/lib/alphavantage.js
//
// Alpha Vantage's GLOBAL_QUOTE endpoint -- free tier, needs an API key
// (https://www.alphavantage.co/support/#api-key), capped at 25
// requests/day. That budget is the reason finance-factory.js/
// finance-signal.js are deliberately stingy: at most one or two calls
// per hourly orchestrator run, never one call per open market.

async function currentQuote(symbol, apiKey) {
  if (!apiKey) throw new Error('Alpha Vantage API key not configured');
  const url = `https://www.alphavantage.co/query?function=GLOBAL_QUOTE&symbol=${encodeURIComponent(symbol)}&apikey=${apiKey}`;
  const r = await fetch(url);
  if (!r.ok) throw new Error(`Alpha Vantage ${r.status}: ${await r.text()}`);
  const data = await r.json();
  const quote = data['Global Quote'];
  const price = quote && parseFloat(quote['05. price']);
  if (!price || Number.isNaN(price)) {
    throw new Error(`Alpha Vantage: no quote for ${symbol} (${JSON.stringify(data).slice(0, 200)})`);
  }
  return price;
}

// The same GLOBAL_QUOTE call, keeping the day's move as well as the
// price. GLOBAL_QUOTE already carries "10. change percent" (a string
// like "-1.2345%"), so this costs nothing extra against the 25/day
// budget -- which is the only reason finance-factory can afford a
// volatility estimate at all.
//
// changePct comes back null rather than throwing if the field is absent
// or unparseable: a missing day-move should degrade the volatility
// estimate, not lose the quote.
async function quoteWithChange(symbol, apiKey) {
  if (!apiKey) throw new Error('Alpha Vantage API key not configured');
  const url = `https://www.alphavantage.co/query?function=GLOBAL_QUOTE&symbol=${encodeURIComponent(symbol)}&apikey=${apiKey}`;
  const r = await fetch(url);
  if (!r.ok) throw new Error(`Alpha Vantage ${r.status}: ${await r.text()}`);
  const data = await r.json();
  const quote = data['Global Quote'];
  const price = quote && parseFloat(quote['05. price']);
  if (!price || Number.isNaN(price)) {
    throw new Error(`Alpha Vantage: no quote for ${symbol} (${JSON.stringify(data).slice(0, 200)})`);
  }
  const rawChange = quote['10. change percent'];
  const changePct = rawChange != null ? parseFloat(String(rawChange).replace('%', '')) : NaN;
  return { price, changePct: Number.isFinite(changePct) ? changePct : null };
}

module.exports = { currentQuote, quoteWithChange };
