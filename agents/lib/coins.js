// agents/lib/coins.js
//
// The one list of assets this platform knows how to ask about, and the
// symbol each one is called by.
//
// It exists because the list was in two places with different contents:
// crypto-factory.js knew three coins and agents/planner.js offered ten. A
// planner naming `chainlink` to a factory that had never heard of it would
// have had to invent a ticker for the question text -- and the question
// text is load-bearing at resolution (thresholdDirection() and
// windowHoursFor() both parse it as a fallback), so an invented symbol is
// the threshold-polarity bug's territory, not a cosmetic slip.
//
// So: a directive can only ever name a coin from here, and the factory can
// always look up the symbol for anything it is handed.
// scripts/test-planner.js asserts neither file carries its own list.
//
// Widening this list is the intended way to widen the board. Ten rather
// than three is not a tuning decision -- three was a short list nobody
// revisited, the same finding the homepage ticker had.

const COINS = [
  { id: 'bitcoin',     symbol: 'BTC' },
  { id: 'ethereum',    symbol: 'ETH' },
  { id: 'solana',      symbol: 'SOL' },
  { id: 'cardano',     symbol: 'ADA' },
  { id: 'dogecoin',    symbol: 'DOGE' },
  { id: 'chainlink',   symbol: 'LINK' },
  { id: 'avalanche-2', symbol: 'AVAX' },
  { id: 'polkadot',    symbol: 'DOT' },
  { id: 'litecoin',    symbol: 'LTC' },
  { id: 'ripple',      symbol: 'XRP' },
];

const BY_ID = new Map(COINS.map((c) => [c.id, c]));

// Returns null for an unknown id rather than guessing a symbol from the
// id string. `avalanche-2` is AVAX and `ripple` is XRP -- neither is
// recoverable by uppercasing, so a guess here would be a wrong ticker in a
// real question, and a refusal is the only honest answer.
function coinById(id) {
  return BY_ID.get(String(id || '').trim().toLowerCase()) || null;
}

module.exports = { COINS, coinById, COIN_IDS: COINS.map((c) => c.id) };
