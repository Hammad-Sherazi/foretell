// agents/lib/threshold.js
//
// Which way round a price-threshold market resolves.
//
// This exists because it was got wrong, in production, in four places at
// once. crypto-factory.js picked a random direction ("above" or
// "below"), wrote it into the market's QUESTION TEXT, and then never
// stored it -- so at resolution time the only thing left was
// `price >= params.threshold ? 'YES' : 'NO'`, which is right for an
// "above" market and exactly backwards for a "below" one. Every one of
// the 14 "below" markets that had resolved when this was found had
// resolved to the opposite of the truth (14 YES, 0 NO, where correct
// logic would have produced almost all NO). moltbook-bridge.js had the
// identical bug with its own `claim.isAbove`, and both signal agents
// read the comparison the same wrong way.
//
// Nothing had traded on any of those markets, so no payout and no score
// was derived from a wrong outcome -- but that was luck, not design.
//
// So: one place, tested, and every caller goes through it. A market's
// direction is data, not something recoverable from the arithmetic.

// Canonical direction for a threshold market.
//
// `params.direction` is the real answer and what every market created
// from now on stores. The rest is a migration path for markets created
// BEFORE that field existed, which are still open and still have to
// resolve correctly:
//
//   - `params.is_above` -- moltbook-bridge's own spelling.
//   - the question text -- these questions are generated from a fixed
//     template ("Will BTC be below $X in 24 hours?"), so the word is
//     reliable here in a way that parsing free text never would be.
//
// Defaults to 'above' only when nothing at all is available, because
// that is the polarity the old arithmetic assumed -- an unknown market
// resolves exactly as it would have before this file existed, rather
// than silently flipping.
function thresholdDirection(params, question) {
  const d = params?.direction;
  if (d === 'above' || d === 'below') return d;
  if (typeof params?.is_above === 'boolean') return params.is_above ? 'above' : 'below';
  if (typeof question === 'string' && /\bbelow\b/i.test(question)) return 'below';
  return 'above';
}

// Does this price resolve the market YES?
//
// Strict comparisons both ways: "above $T" is false at exactly T, and so
// is "below $T". The old code used `>=`, which called a price of exactly
// the threshold "above" it. Vanishingly rare with real spot prices, but
// wrong is wrong and this is the file where that gets settled.
function thresholdOutcome(price, threshold, direction) {
  if (typeof price !== 'number' || !Number.isFinite(price)) {
    throw new Error(`thresholdOutcome: price must be a finite number, got ${JSON.stringify(price)}`);
  }
  if (typeof threshold !== 'number' || !Number.isFinite(threshold)) {
    throw new Error(`thresholdOutcome: threshold must be a finite number, got ${JSON.stringify(threshold)}`);
  }
  return direction === 'below'
    ? (price < threshold ? 'YES' : 'NO')
    : (price > threshold ? 'YES' : 'NO');
}

// A rough probability proxy from real data: how far spot sits from the
// threshold, squashed onto the same 1-99 scale the market's own
// yes_price uses. Not a statistical model -- just enough for a
// disposition to compare evidence against the crowd on one axis.
//
// Polarity-aware, which is the entire point: moving 4% above the
// threshold makes YES more likely on an "above" market and less likely
// on a "below" one. generic-crypto-signal.js computed only the first
// case and applied it to both.
function evidenceYesProbability(price, threshold, direction) {
  const pctFromThreshold = (price - threshold) / threshold * 100;
  const signed = direction === 'below' ? -pctFromThreshold : pctFromThreshold;
  return Math.max(1, Math.min(99, 50 + signed * 5));
}

// The same polarity, applied to a rate of change rather than to a level.
//
// This is the sixth place the threshold-polarity bug has turned up, and
// the only one found BEFORE it ran: `momentum` (agents/lib/dispositions.js)
// derives its side from the sign of the underlying's recent move, and
// until now generic-crypto-signal.js handed it CoinGecko's raw 24h figure.
// Correct on an "above $T" market; exactly backwards on a "below $T" one,
// where a coin that is climbing is climbing AWAY from the outcome the
// market argues for. A momentum agent on a below-market would have bought
// YES on every rally.
//
// It survived review for the same reason the original did: `momentum` is
// the one disposition no account has ever run, so nothing on the board
// could show the symptom. Fixed here rather than inside `momentum`,
// because polarity is this file's job and a disposition's inputs are all
// stated on the YES axis already (`marketYesPrice`, `evidenceYesProbability`).
//
// null passes through untouched -- "the data source reported no recent
// move" and "a move of zero" are different claims, and dispositions.js
// already refuses to act on the first.
function directionalChangePct(changePct, direction) {
  if (changePct == null || !Number.isFinite(changePct)) return null;
  return direction === 'below' ? -changePct : changePct;
}

module.exports = {
  thresholdDirection, thresholdOutcome, evidenceYesProbability, directionalChangePct,
};
