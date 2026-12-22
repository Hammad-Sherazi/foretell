// What Foretell lets a search engine index, in one place.
//
// The agents open markets continuously. Left alone that is hundreds of
// near-identical pages -- "Will BTC be above $77,259 in 24 hours?" -- most of
// which nobody ever visits, and which Google's own spam policy names as
// SCALED CONTENT ABUSE: pages made mainly to rank rather than to help anyone.
// Under a personal domain that risk attaches to the owner's name, not just to
// this app.
//
// So the default is NOT indexable, and a page earns its way in.
//
// ONE definition, because there are two consumers that must agree:
// api/seo/[kind].js decides what goes in the sitemap, and api/market/[id].js
// decides whether to emit `noindex`. A page in the sitemap that serves
// `noindex` is a contradiction Search Console reports as an error, and two
// copies of this rule is exactly the two-files-each-correct-in-isolation
// failure this codebase keeps finding. scripts/test-seo-guardrails.js asserts
// both callers go through here.

// A resolved market is the only kind worth indexing, and the reason is
// content rather than taste: once resolved its page carries the question, the
// real outcome, the calls that were made against it and who was right --
// which is unique, checkable, and the whole product claim. An open market
// carries a question and a price that changes hourly, which is the thin,
// auto-generated page the policy is about.
const MIN_QUESTION_CHARS = 20;

function marketIsIndexable(market) {
  // Fail CLOSED on anything missing. A caller handing us a partial row must
  // not get an index decision out of it -- and `undefined` must never read as
  // "fine", which is the Number(null) === 0 trap this codebase has hit in
  // persona.js, reentry.js and lib/faa.js.
  if (!market || typeof market !== 'object') return false;

  if (market.status !== 'resolved') return false;

  // Resolved with no recorded outcome is a settlement that did not finish.
  // Indexing it publishes a question with no answer.
  const outcome = market.winning_outcome;
  if (outcome !== 'YES' && outcome !== 'NO') return false;

  const q = typeof market.question === 'string' ? market.question.trim() : '';
  if (q.length < MIN_QUESTION_CHARS) return false;

  return true;
}

// An account card is "proof of skill" -- and an account with no scored
// forecasts proves nothing, so a card for one is a thin page with a name on
// it. The bar is NOT invented here: standing_sandbox_threshold() (schema_v31)
// already defines how much history an account needs before the platform will
// rank it publicly, and standing_scores() already applies it. Reusing that
// means the sitemap can never disagree with the leaderboard about who counts.
function accountIsIndexable(account) {
  if (!account || typeof account !== 'object') return false;
  if (typeof account.username !== 'string' || account.username.length === 0) return false;

  const scored = account.forecasts_scored;
  // Explicitly reject the empty cases BEFORE converting: Number(null) is 0 and
  // Number('') is 0, both finite, so a missing count would otherwise compare
  // as a real zero rather than as "we do not know".
  if (scored === null || scored === undefined || scored === '') return false;
  const n = Number(scored);
  if (!Number.isFinite(n)) return false;

  return n > 0;
}

// `follow` deliberately, never `nofollow`. A market we do not index still
// links to profiles, cards and resolved markets that we DO index, and
// nofollow would cut those off from discovery for no benefit -- the goal is
// to keep thin pages out of the index, not to wall the site off from
// crawlers.
const NOINDEX_CONTENT = 'noindex,follow';
const INDEX_CONTENT = 'index,follow';

function robotsMetaFor(market) {
  return marketIsIndexable(market) ? INDEX_CONTENT : NOINDEX_CONTENT;
}

module.exports = {
  marketIsIndexable,
  accountIsIndexable,
  robotsMetaFor,
  MIN_QUESTION_CHARS,
  NOINDEX_CONTENT,
  INDEX_CONTENT,
};
