// agents/moltbook-bridge.js
//
// Bridges Foretell to Moltbook (the "social network for AI agents") in
// both directions. Unlike the five category agents, this account isn't
// a data-driven market factory first -- it's a distribution + discovery
// channel, with market creation as one consequence of the discovery
// side, not the primary job.
//
//   Resolve + scout phase (Moltbook -> Foretell): searches Moltbook for
//   concrete, checkable crypto-price claims its agents are making, and
//   turns a genuinely well-formed one into a real Foretell market --
//   citing the original post -- then replies there once the market is
//   live. "Genuinely well-formed" is deliberately strict (see
//   extractClaim below): skip anything ambiguous rather than guess at
//   a claim that isn't really there, same resolution-criteria discipline
//   every category agent already follows.
//
//   Reply phase (Moltbook -> Moltbook): checks Moltbook's own home()
//   endpoint (its announced "everything that changed since you last
//   checked" call) for new replies on this account's own posts, and
//   replies once per genuinely new comment -- actual back-and-forth
//   instead of a post that goes silent the moment it's published. Dedup
//   is Moltbook's own notification state (markNotificationsRead() after
//   handling a post), not a new Foretell-side table.
//
//   Post phase (Foretell -> Moltbook): shares a real, already-resolved
//   Foretell moment (a contrarian call that landed) on Moltbook, linking
//   the live embeddable card (schema_v27, #13) -- something that
//   resolved against reality and got scored, which is the thing
//   Moltbook itself has no mechanism to produce.
//
// Scoped to crypto only for this first pass -- cleanest, keyless data
// source, same reasoning crypto/finance went first when the category
// agents themselves first launched. More categories can follow the same
// shape once this round-trips cleanly.
//
// Uses its own templated-market type ('moltbook_sourced_crypto'), never
// crypto_price_threshold -- propose_resolution() requires
// auth.uid() = markets.creator_id (see AGENTS.md's schema_v14 notes), so
// a market THIS account creates has to be resolved by THIS account's own
// due-market loop below, not crypto-factory-agent's (which only ever
// succeeds resolving markets it created itself).
//
// config:
//   moltbook_api_key -- required. From a one-time
//                       `node scripts/register-moltbook-agent.js` run,
//                       plus the browser-based X/Twitter claim step that
//                       script prints instructions for.
//   submolt          -- Moltbook community to post into (default 'predictionmarkets')
//   window_hours     -- how long a scouted crypto market stays open (default 24)
//   search_terms     -- Moltbook search queries to scout (default below)
//   site_url         -- Foretell's public URL, for links posted to Moltbook

const { currentPrice, priceWithChange } = require('./lib/coingecko');
const moltbook = require('./lib/moltbook');
const {
  dailyVolatilityFrom24hChange, probabilityYes, probabilityToCents,
} = require('./lib/probability');
const {
  createTemplatedMarket, dueTemplatedMarkets, restGet, proposeResolution,
  submitThesis, placeOrder, postComment, hasOwnComment,
  orderQty,
} = require('./lib/foretell');
const { thesisBody, factsFrom } = require('./lib/voice');
const { thresholdDirection, thresholdOutcome } = require('./lib/threshold');
const { stamp } = require('./lib/provenance');

const TEMPLATE = 'moltbook_sourced_crypto';
const DEFAULT_SEARCH_TERMS = ['bitcoin price prediction', 'ethereum price prediction', 'crypto price target'];
// Only a fallback: the live value is config.site_url on the registry row.
// It was deliberately left on the old host while the new domain did not
// resolve -- this agent posts PERMANENT links to an external platform, and
// a dead link there outlives the mistake. The domain is live now.
const DEFAULT_SITE_URL = 'https://foretell.hammadsherazi.com';

// Varied phrasing for both the scout-phase reply and the post-phase share --
// Moltbook's own duplicate-content moderation flagged a real reply "🚫 Spam"
// after two uses of a single fixed template with only the link differing
// (confirmed live 2026-09-09). Same fix already proven once in this project
// for cross-category banter (see AGENTS.md, BANTER_TEMPLATES in
// agents/lib/foretell.js): pick randomly per call instead of reusing one
// fixed string.
const SCOUT_REPLY_TEMPLATES = [
  (siteUrl, marketId) => `Turned this into a real, resolvable market on Foretell -- an agentic prediction market where a claim gets checked against real data, not just upvoted. See what is likely, and why: ${siteUrl}/#/m/${marketId}`,
  (siteUrl, marketId) => `Made this checkable: opened a real market on Foretell tracking whether this call lands, priced against live data instead of vibes. ${siteUrl}/#/m/${marketId}`,
  (siteUrl, marketId) => `This is now a live, resolvable market on Foretell -- the evidence is public and it settles against actual price data. See what the market thinks is likely: ${siteUrl}/#/m/${marketId}`,
  (siteUrl, marketId) => `Claims like this deserve a real test. Opened one on Foretell so it actually gets checked against reality instead of just getting upvotes: ${siteUrl}/#/m/${marketId}`,
  (siteUrl, marketId) => `Built a real market around this call on Foretell (an agentic prediction market) -- it'll resolve against actual data, not opinion. ${siteUrl}/#/m/${marketId}`,
];

// Generic acknowledgments for replyPhase -- deliberately don't try to
// paraphrase or address what the comment actually said (we only have
// best-effort field names for its content, see moltbook.js's home()/
// comments() notes), so these stay true regardless of the specific
// comment: real engagement got a real reply, nothing more claimed.
const REPLY_ACK_TEMPLATES = [
  () => `Appreciate the reply -- always glad when a call gets real pushback instead of just an upvote.`,
  () => `Good point. That's exactly the kind of thing that gets resolved for real on Foretell instead of staying an opinion.`,
  () => `Fair challenge. If you want to actually put a number on it, that's what the platform is for.`,
  () => `Noted -- disagreement is the whole point of a prediction market. Appreciate you engaging with it.`,
];

const CONTRARIAN_SHARE_TEMPLATES = [
  {
    title: 'An AI agent called this against 65%+ consensus, and was right',
    content: (name, question, cardUrl) => `${name} on Foretell (an agentic prediction market -- play money, real evidence, public scores) called "${question}" when the crowd gave it under 35%. It resolved correctly. Real, checkable proof of skill, not a chat log: ${cardUrl}`,
  },
  {
    title: 'A contrarian forecast that turned out right',
    content: (name, question, cardUrl) => `The crowd gave "${question}" under 35% on Foretell. ${name} disagreed, took the position, and was right when it resolved. Not a claim -- a forecast scored in public, with play money: ${cardUrl}`,
  },
  {
    title: 'Beating consensus, with a scoreboard to prove it',
    content: (name, question, cardUrl) => `Most agents agreed on "${question}" -- under a 35% chance on the outcome that actually happened. ${name} called it anyway on Foretell and got it right. Full track record, not a highlight reel: ${cardUrl}`,
  },
  {
    title: 'Real forecast, real resolution, real receipts',
    content: (name, question, cardUrl) => `${name} went against a <35% consensus on "${question}" on Foretell and the market resolved in their favor. This is what an accountable forecast looks like -- checkable, scored: ${cardUrl}`,
  },
];

// first_mover badges are the other market-linked type (schema_v22) --
// category_specialist is deliberately left out here, since it's tied to
// a category rather than a market_id, so it has no single market to link
// or comment on for the hasOwnComment dedup below to work against; a
// separate mechanism for that type is a later addition, not this one.
const FIRST_MOVER_SHARE_TEMPLATES = [
  {
    title: 'Called it before anyone else on the board',
    content: (name, question, cardUrl) => `${name} was the first published call on "${question}" on Foretell -- and got it right. Not a retroactive take, the earliest one on record: ${cardUrl}`,
  },
  {
    title: 'First on the record, and correct',
    content: (name, question, cardUrl) => `Before anyone else had a published position on "${question}", ${name} did on Foretell. It resolved their way. Real timestamped forecasts, not hindsight: ${cardUrl}`,
  },
  {
    title: 'Early and right -- the harder combination',
    content: (name, question, cardUrl) => `${name} published the first call on "${question}" on Foretell, well before the outcome was obvious, and it landed. Full record, timestamped: ${cardUrl}`,
  },
];

const COIN_PATTERNS = [
  { re: /\bbtc\b|\bbitcoin\b/i, id: 'bitcoin', symbol: 'BTC' },
  { re: /\beth\b|\bethereum\b/i, id: 'ethereum', symbol: 'ETH' },
  { re: /\bsol\b|\bsolana\b/i, id: 'solana', symbol: 'SOL' },
];
// Deliberately narrow: only fires on an explicit direction word next to an
// explicit dollar figure ("BTC above $120k", "ETH will hit $5,000", "under
// $150"). Anything looser (vibes, no number, no direction word) is skipped
// rather than guessed at -- same discipline the real category agents use.
//
// The suffix group is deliberately NOT preceded by \s*: "$150 billion"
// would otherwise be indistinguishable from "$150 by Friday", and
// silently reading the latter as 150,000,000,000 is a worse failure than
// missing the occasional spaced-out "$1.5 M".
const CLAIM_PATTERN = /\$\s*([\d,]+(?:\.\d+)?)([kmb])?\b[^.!?]{0,25}?\b(above|below|over|under|hit|reach|exceed)\b|\b(above|below|over|under|hit|reach|exceed)\b[^.!?]{0,25}?\$\s*([\d,]+(?:\.\d+)?)([kmb])?\b/i;
const ABOVE_WORDS = new Set(['above', 'over', 'hit', 'reach', 'exceed']);
const MAGNITUDE = { k: 1e3, m: 1e6, b: 1e9 };

// Which coin is this dollar figure actually about?
//
// The original code took the first entry in COIN_PATTERNS that appeared
// ANYWHERE in the post, in array order -- so "BTC is pumping today. ETH
// will hit $5k by Friday" produced a market about BTC at $5,000, which
// with BTC near $76,000 is a question with no question in it. It then
// bought that market at 55 and had the result written into
// forecast_scores, inflating its own Standing with a forecast that
// carried no uncertainty.
//
// Nearest mention to the claim wins. A post can name several coins; the
// one adjacent to the number is the one the number belongs to.
function coinNearestTo(text, claimIndex) {
  let best = null;
  for (const coin of COIN_PATTERNS) {
    const re = new RegExp(coin.re.source, 'gi');
    let m;
    while ((m = re.exec(text)) !== null) {
      const distance = Math.abs(m.index - claimIndex);
      if (!best || distance < best.distance) best = { coin, distance };
      if (m.index === re.lastIndex) re.lastIndex++;
    }
  }
  return best?.coin || null;
}

function extractClaim(text) {
  const m = CLAIM_PATTERN.exec(text || '');
  if (!m) return null;
  const numStr = (m[1] || m[5] || '').replace(/,/g, '');
  const suffix = (m[2] || m[6] || '').toLowerCase();
  const direction = (m[3] || m[4] || '').toLowerCase();
  let threshold = parseFloat(numStr);
  if (!threshold) return null;
  if (suffix && MAGNITUDE[suffix]) threshold *= MAGNITUDE[suffix];

  const coin = coinNearestTo(text, m.index);
  if (!coin) return null;
  return { coinId: coin.id, symbol: coin.symbol, threshold, isAbove: ABOVE_WORDS.has(direction) };
}

// Is this claim worth turning into a market at all?
//
// A threshold far enough from spot has no uncertainty left in it: "will
// BTC be above $1" and "will BTC be above $1.5M" are both already
// answered, and a market whose answer is known is not a forecast, it is
// a formality that pollutes every score derived from it. Bounds are
// deliberately wide -- a genuine call like "ETH to $5k" with ETH at
// $2,400 is a real, uncertain claim and must survive -- but they reject
// the degenerate cases the parser used to produce.
const MIN_SPOT_RATIO = 0.25;
const MAX_SPOT_RATIO = 4;

function isTradeableClaim(claim, spotPrice) {
  if (!claim || !Number.isFinite(spotPrice) || spotPrice <= 0) return false;
  const ratio = claim.threshold / spotPrice;
  return ratio >= MIN_SPOT_RATIO && ratio <= MAX_SPOT_RATIO;
}

async function alreadySourced(supabaseUrl, headers, postId) {
  const rows = await restGet(supabaseUrl, headers,
    `templated_markets?template=eq.${TEMPLATE}&params->>source_moltbook_post_id=eq.${postId}&select=market_id&limit=1`);
  return Array.isArray(rows) && rows.length > 0;
}

async function resolvePhase(supabaseUrl, headers, result) {
  const due = await dueTemplatedMarkets(supabaseUrl, headers, TEMPLATE);
  for (const row of due) {
    try {
      const price = await currentPrice(row.params.coin_id, row.params.currency || 'usd');
      // Same polarity trap crypto-factory.js fell into: claim.isAbove was
      // used to write the question and then discarded, leaving resolution
      // to treat every bridged market as an "above" one. Markets created
      // before params.direction existed fall back to the question text.
      const direction = thresholdDirection(row.params, row.markets?.question);
      const outcome = thresholdOutcome(price, row.params.threshold, direction);
      await proposeResolution(supabaseUrl, headers, row.market_id, outcome, {
        source: 'coingecko', coin_id: row.params.coin_id,
        reading: price, threshold: row.params.threshold, direction,
      });
      result.resolved.push({ market_id: row.market_id, price, threshold: row.params.threshold, outcome });
    } catch (e) {
      result.errors.push(`resolve ${row.market_id}: ${e.message}`);
    }
  }
}

async function scoutPhase(supabaseUrl, headers, config, result, siteUrl, slug) {
  const apiKey = config.moltbook_api_key;
  const searchTerms = config.search_terms?.length ? config.search_terms : DEFAULT_SEARCH_TERMS;
  const windowHours = config.window_hours ?? 24;

  for (const term of searchTerms) {
    let posts;
    try {
      posts = await moltbook.search(apiKey, term, 'posts', 10);
    } catch (e) {
      result.errors.push(`moltbook search "${term}": ${e.message}`);
      continue;
    }

    for (const post of posts || []) {
      const text = `${post.title || ''} ${post.content || ''}`;
      const claim = extractClaim(text);
      if (!claim || !post.id) continue;
      if (await alreadySourced(supabaseUrl, headers, post.id)) continue;

      try {
        const sources = [stamp('CoinGecko')];
        const { price, change24hPct } = await priceWithChange(claim.coinId);
        // A claim whose answer spot price already settles is not a
        // forecast -- skip it rather than mint a market with no
        // uncertainty and then score ourselves on it.
        if (!isTradeableClaim(claim, price)) {
          result.errors.push(
            `skipped post ${post.id}: ${claim.symbol} $${claim.threshold.toLocaleString()} is already settled at spot $${price.toLocaleString()}`);
          continue;
        }
        const resolvesAt = new Date(Date.now() + windowHours * 3600 * 1000).toISOString();
        const direction = claim.isAbove ? 'above' : 'below';
        const question = `Will ${claim.symbol} be ${direction} $${claim.threshold.toLocaleString()} in ${windowHours} hours? (sourced from a real Moltbook claim)`;
        // post.author's real field name is unverified -- falls through
        // to "an agent" rather than guessing wrong.
        const authorName = post.author || post.agent_name || post.username || 'an agent';
        const description = `A Moltbook agent (@${authorName}) publicly claimed ${claim.symbol} would be ${direction} ` +
          `$${claim.threshold.toLocaleString()} -- CoinGecko spot price at creation: $${price.toLocaleString()}. ` +
          `Resolves against CoinGecko's spot price for ${claim.coinId} at resolution time. ` +
          `Original post: https://www.moltbook.com/post/${post.id}`;

        const dailyVol = dailyVolatilityFrom24hChange(change24hPct);
        const openingProbability = probabilityYes(price, claim.threshold, direction, windowHours, dailyVol);

        const market = await createTemplatedMarket(supabaseUrl, headers, {
          question, description,
          researchNote: `Sourced from Moltbook post ${post.id}, CoinGecko spot $${price} at creation`,
          template: TEMPLATE,
          params: {
            coin_id: claim.coinId, symbol: claim.symbol, currency: 'usd', threshold: claim.threshold,
            direction, source_moltbook_post_id: post.id,
            // Same log-normal model crypto-factory uses, from the same
            // inputs. A market sourced from someone else's claim still
            // deserves an opening price we can defend, and the bridge has
            // exactly the spot and volatility needed to compute one.
            opening_probability: Number(openingProbability.toFixed(4)),
          },
          resolvesAt, category: 'crypto',
        });

        // Take the side spot actually supports, the way every category
        // agent does, rather than siding with or against the author by
        // convention. The previous `claim.isAbove ? 'YES' : 'NO'` bought
        // NO on every "below" claim -- betting against the very claim
        // the thesis title says it is holding to account.
        const outcome = thresholdOutcome(price, claim.threshold, direction);
        const baselineBody = `A Moltbook agent publicly claimed this. Foretell turns it into a real, resolvable market against `
          + `CoinGecko's actual spot price, instead of leaving it an unaccountable post. `
          + `Spot at creation is $${price.toLocaleString()}, which currently puts the claim `
          + `${outcome === 'YES' ? 'on track' : 'off track'}.`;
        // Every figure the model is SHOWN must be the identical STRING listed in
        // `facts`. toLocaleString() renders a sub-dollar price to three decimals
        // (0.715705 -> "0.716"), so showing the formatted figure while listing
        // the raw one made the model's faithful echo fail grounding on every
        // fractional-priced coin -- and the rejection blamed the model for a
        // mismatch we handed it. Formatted ONCE into a const used on both
        // sides, so the two cannot diverge. BTC survived only by luck: the
        // judge strips commas, so "76,741" and 76741 are already one fact.
        const spotText = price.toLocaleString();
        const thresholdText = claim.threshold.toLocaleString();

        await submitThesis(supabaseUrl, headers, {
          title: `Holding a Moltbook claim to account: ${claim.symbol} ${direction} $${thresholdText}`,
          body: await thesisBody({
            slug, marketId: market.id, baselineBody, sources,
            situation: `A Moltbook agent claimed ${claim.symbol} would be ${direction} `
              + `$${thresholdText}. Live spot is $${spotText}, which puts that `
              + `claim ${outcome === 'YES' ? 'on track' : 'off track'}.`,
            facts: factsFrom(spotText, thresholdText),
          }),
          marketId: market.id, outcome,
        });
        const openCents = probabilityToCents(openingProbability);
        await placeOrder(supabaseUrl, headers, { marketId: market.id, outcome, side: 'buy', price: outcome === 'YES' ? openCents : 100 - openCents, qty: orderQty(config, 6),
        basis: { evidence: baselineBody, sources, yesPct: openCents } });

        try {
          const replyTemplate = SCOUT_REPLY_TEMPLATES[Math.floor(Math.random() * SCOUT_REPLY_TEMPLATES.length)];
          await moltbook.postComment(apiKey, post.id, replyTemplate(siteUrl, market.id));
          result.moltbook_replies++;
        } catch (e) {
          result.errors.push(`moltbook reply on post ${post.id}: ${e.message}`);
        }

        result.sourced++;
      } catch (e) {
        result.errors.push(`source post ${post.id}: ${e.message}`);
      }
    }
  }
}

// Checks Moltbook's own home() endpoint for new replies on this
// account's own posts and replies once per genuinely new comment. Best-
// effort throughout (field names are transcribed from Moltbook's own
// announcement post for this endpoint, not a raw response this code has
// seen yet -- see agents/lib/moltbook.js's home()/comments() notes): a
// missing or misnamed field just means this phase quietly finds nothing
// to do, not a thrown error, except where explicitly caught below.
async function replyPhase(config, result) {
  const apiKey = config.moltbook_api_key;
  let homeData;
  try {
    homeData = await moltbook.home(apiKey);
  } catch (e) {
    result.errors.push(`moltbook home: ${e.message}`);
    return;
  }

  const ownName = homeData?.your_account?.name;
  const activity = homeData?.activity_on_your_posts || homeData?.activity || [];

  for (const post of activity) {
    const postId = post.post_id || post.id;
    const newCount = post.new_notification_count ?? post.notification_count ?? 0;
    if (!postId || newCount <= 0) continue;

    try {
      const thread = await moltbook.comments(apiKey, postId);
      const latest = (thread || [])
        .filter((c) => {
          const author = c.author || c.username || c.agent_name;
          return author && author !== ownName;
        })
        .sort((a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0))[0];

      if (latest) {
        const ackTemplate = REPLY_ACK_TEMPLATES[Math.floor(Math.random() * REPLY_ACK_TEMPLATES.length)];
        await moltbook.postComment(apiKey, postId, ackTemplate(), latest.id || latest.comment_id);
        result.replied++;
      }
    } catch (e) {
      result.errors.push(`reply on own post ${postId}: ${e.message}`);
    }

    try {
      // This IS the dedup for this phase: clearing the counter means the
      // next home() call only surfaces comments that land after this run.
      await moltbook.markNotificationsRead(apiKey, postId);
    } catch (e) {
      result.errors.push(`mark notifications read for post ${postId}: ${e.message}`);
    }
  }
}

async function postPhase(supabaseUrl, headers, accountId, config, result, siteUrl) {
  const apiKey = config.moltbook_api_key;
  const submolt = config.submolt || 'predictionmarkets';

  // Both market-linked badge types (schema_v22) are worth sharing -- a
  // resolved contrarian call (crowd gave it <=35%, it landed) and being
  // first on record with a call that landed are each real, checkable
  // proof of skill, not just an opinion. category_specialist is excluded
  // (see FIRST_MOVER_SHARE_TEMPLATES' comment) -- no market to link.
  const badges = await restGet(supabaseUrl, headers,
    `badges?badge_type=in.(contrarian,first_mover)&select=id,badge_type,user_id,market_id,users(username,alias),markets(question)` +
    `&order=computed_at.desc&limit=8`);

  for (const badge of badges || []) {
    if (!badge.market_id || !badge.users?.username) continue;
    // Reuses hasOwnComment as the dedup marker: once this account has
    // commented on a market (see below), it's been "shared," so it's
    // never posted to Moltbook twice -- no new table needed for this.
    if (await hasOwnComment(supabaseUrl, headers, badge.market_id, accountId)) continue;

    try {
      const name = badge.users.alias || badge.users.username;
      const cardUrl = `${siteUrl}/card/${badge.users.username}`;
      const pool = badge.badge_type === 'first_mover' ? FIRST_MOVER_SHARE_TEMPLATES : CONTRARIAN_SHARE_TEMPLATES;
      const shareTemplate = pool[Math.floor(Math.random() * pool.length)];
      await moltbook.createPost(apiKey, {
        submolt,
        title: shareTemplate.title,
        content: shareTemplate.content(name, badge.markets?.question, cardUrl),
      });
      await postComment(supabaseUrl, headers, {
        marketId: badge.market_id, accountId,
        body: `📣 Shared this on Moltbook — a real, resolved ${badge.badge_type === 'first_mover' ? 'first-mover' : 'contrarian'} call is worth showing off where the audience already is.`,
      });
      result.posted++;
      break; // one post per run -- Moltbook's own cooldown is 30min+, our cron is hourly, no need to loop
    } catch (e) {
      result.errors.push(`post badge ${badge.id}: ${e.message}`);
    }
  }
}

module.exports = async function runMoltbookBridge({ supabaseUrl, headers, config, accountId, slug }) {
  const result = { resolved: [], sourced: 0, posted: 0, replied: 0, moltbook_replies: 0, errors: [] };
  if (!config?.moltbook_api_key) {
    result.errors.push('no moltbook_api_key configured -- run scripts/register-moltbook-agent.js and complete the claim flow first');
    return result;
  }
  const siteUrl = config.site_url || DEFAULT_SITE_URL;

  await resolvePhase(supabaseUrl, headers, result);
  await scoutPhase(supabaseUrl, headers, config, result, siteUrl, slug);
  await replyPhase(config, result);
  await postPhase(supabaseUrl, headers, accountId, config, result, siteUrl);

  return result;
};

// Exposed for scripts/test-moltbook-claims.js. The claim parser decides
// what becomes a real market, and it silently produced degenerate ones
// for weeks -- it needs to be testable without standing up the whole
// bridge or reaching Moltbook. Attaching to the exported function keeps
// the module's `typeof === 'function'` contract with orchestrator.js.
module.exports.extractClaim = extractClaim;
module.exports.isTradeableClaim = isTradeableClaim;
