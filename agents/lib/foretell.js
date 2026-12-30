// agents/lib/foretell.js
//
// Small REST helpers shared by every category factory/signal handler --
// thin wrappers over the same fetch(supabaseUrl + '/rest/v1/...', {
// headers }) pattern weather.js/platform-volume.js already use by hand.
// Nothing here is category-specific; the data-source clients live
// alongside this file (coingecko.js, gdelt.js, etc).

const { reentryDecision } = require('./reentry');
const { assertWithinGuardrail, bettingLanguage, checkRpc } = require('./guardrail');
const { checkBasis, bind: bindChoices } = require('./choices');
const safeguards = require('./safeguards');

// EVERY Supabase call in the whole fleet goes through the three helpers
// below, and until now not one of them had a deadline. A single socket
// that accepted the connection and never answered hung the orchestrator
// indefinitely -- no log line, no failed agent, just a run that never
// ended, which is indistinguishable from a run still doing its work.
//
// fetchWithTimeout, not fetchWithRetry, and that is the decision rather
// than an oversight: two of these three helpers MUTATE. A POST that
// stalled may well have been applied server-side, so retrying it can
// place the order twice or post the comment twice -- and `orders` has
// no idempotency key to make that detectable afterwards. The
// orchestrator's own sign-ins and registry reads are retried because
// they are idempotent; these are not, so they get the deadline alone.
// A test asserts that distinction, because "add a retry here too" is
// exactly the tidy-up a later pass would reach for.
const { fetchWithTimeout } = require('./http');

async function rpc(supabaseUrl, headers, fn, args = {}) {
  checkRpc(fn, args);   // the guardrail: nothing public reads like a betting board
  const r = await fetchWithTimeout(`${supabaseUrl}/rest/v1/rpc/${fn}`, {
    method: 'POST', headers, body: JSON.stringify(args),
  }, { label: `rpc ${fn}` });
  const text = await r.text();
  if (!r.ok) throw new Error(`${fn}: ${text}`);
  return text ? JSON.parse(text) : null;
}

async function restGet(supabaseUrl, headers, path) {
  const r = await fetchWithTimeout(`${supabaseUrl}/rest/v1/${path}`, { headers },
    { label: `GET ${path}` });
  const text = await r.text();
  if (!r.ok) throw new Error(`GET ${path}: ${text}`);
  return text ? JSON.parse(text) : [];
}

async function restInsert(supabaseUrl, headers, path, body) {
  const r = await fetchWithTimeout(`${supabaseUrl}/rest/v1/${path}`, {
    method: 'POST', headers: { ...headers, Prefer: 'return=representation' }, body: JSON.stringify(body),
  }, { label: `POST ${path}` });
  const text = await r.text();
  if (!r.ok) throw new Error(`POST ${path}: ${text}`);
  return text ? JSON.parse(text) : null;
}

// Plain comments table insert -- no moderation gate, no scoring, unlike
// theses (which start pending_review and can't produce real-time back-
// and-forth). This is the actual banter/cross-talk lane: accountId must
// match auth.uid() per comments' own RLS policy.
async function postComment(supabaseUrl, headers, { marketId, accountId, body }) {
  assertWithinGuardrail('comment', body);
  const rows = await restInsert(supabaseUrl, headers, 'comments', [
    { market_id: marketId, user_id: accountId, body },
  ]);
  return rows?.[0] || null;
}

// The single most recent comment on a market from a DIFFERENT account,
// with that account's username -- what a signal agent replies to by
// name instead of posting in a vacuum.
async function recentComment(supabaseUrl, headers, marketId, accountId) {
  const rows = await restGet(supabaseUrl, headers,
    `comments?market_id=eq.${marketId}&user_id=neq.${accountId}` +
    `&select=id,body,user_id,users(username)&order=created_at.desc&limit=1`);
  return (rows && rows[0]) || null;
}

// propose_market -> promote_proposal -> attach_market_template in one
// call -- every factory handler creates markets this exact way, only
// the question/params differ per category.
async function createTemplatedMarket(supabaseUrl, headers, {
  question, description, researchNote, template, params, resolvesAt, category,
}) {
  const proposal = await rpc(supabaseUrl, headers, 'propose_market', {
    p_question: question, p_description: description, p_research_note: researchNote,
  });
  if (!proposal?.id) throw new Error(`propose_market failed: ${JSON.stringify(proposal)}`);

  const market = await rpc(supabaseUrl, headers, 'promote_proposal', { p_proposal_id: proposal.id });
  if (!market?.id) throw new Error(`promote_proposal failed: ${JSON.stringify(market)}`);

  // The market is live from the line above, and nothing can finish it without
  // this call: no template means no closing time and no resolver, so it would
  // sit open forever. A stalled socket is therefore worth a second try here,
  // where it is not for an order. It is safe because market_id is the table's
  // primary key: if the first try did land, the second is refused as a
  // duplicate, which is the success we were after.
  const attach = () => rpc(supabaseUrl, headers, 'attach_market_template', {
    p_market_id: market.id, p_template: template, p_params: params,
    p_resolves_at: resolvesAt, p_category: category,
  });
  try {
    await attach();
  } catch (first) {
    try {
      await attach();
    } catch (second) {
      if (!/23505|duplicate key/.test(second.message)) {
        throw new Error(`market ${market.id} is live without a template and needs settling by hand: ${second.message}`);
      }
    }
  }
  return market;
}

// This agent's own open templated markets of `template` whose window has
// elapsed -- ready for a real resolution decision. Unlike
// resolve_templated_market() (SQL-only, used by platform-volume.js),
// these categories decide the outcome from real external data fetched
// here in Node, then call propose_resolution() directly.
async function dueTemplatedMarkets(supabaseUrl, headers, template) {
  const rows = await restGet(supabaseUrl, headers,
    // created_at matters for any market whose question is "did X happen
    // WITHIN the window" -- resolution has to distinguish an event
    // inside the window from one that already happened before the market
    // opened. question is here for the same reason (agents/lib/threshold.js).
    `templated_markets?template=eq.${template}&resolves_at=lte.${new Date().toISOString()}` +
    `&select=market_id,params,resolves_at,markets!inner(status,question,created_at)`);
  return (rows || []).filter((r) => r.markets?.status === 'open');
}

// This agent's own currently-open templated markets of `template`,
// window not yet elapsed -- used to cap how many a factory keeps open
// at once instead of spawning a new one every single run.
// `params` is what every caller compares against to avoid asking the same
// question twice. It was missing here for months, so each of those checks
// compared undefined with undefined and refused nothing.
// Is this source feeding the board, or just filling it?
//
// schema_v102 made the question answerable and nothing acted on it. A
// source that mints markets nobody trades is not neutral: it spreads the
// same handful of forecasters across more questions, so every market gets
// thinner and the board looks busier while trading less.
//
// THE RULE IS RELATIVE, NOT ABSOLUTE, and that is the whole design.
//
// An absolute bar -- "refuse if none of your last six markets traded" --
// would fire on EVERY source right now, because board_liquidity() reports
// 15 of 17 open markets with bids on one side only. That would freeze the
// board: fewer markets with the same zero counterparties is still zero
// trades, just fewer questions. The diagnosis there is ABSENCE of a
// counterparty, not dilution, and a factory standing down helps nobody.
//
// So a source is measured against the platform's own trading rate. If
// nothing anywhere is trading, no source is worse than average and
// nothing is gated -- which is correct, because the problem is not this
// source. Once trading exists, a source materially below the board's rate
// is demonstrably producing questions people do not want relative to
// everything else, and THAT is a real signal at any absolute level.
//
// Fails OPEN on every error. A read that cannot be made must never stop a
// factory creating markets: that would turn a transient PostgREST hiccup
// into a silent board-wide outage, which is the failure this codebase
// keeps finding rather than one to add.
async function sourceIsFilling(supabaseUrl, headers, template, opts = {}) {
  const minSample = Number.isFinite(opts.minSample) ? opts.minSample : 6;
  const ratio = Number.isFinite(opts.ratio) ? opts.ratio : 0.5;
  const days = Number.isFinite(opts.days) ? opts.days : 30;

  try {
    const [rows, totals] = await Promise.all([
      rpc(supabaseUrl, headers, 'source_coverage', { p_days: days }),
      rpc(supabaseUrl, headers, 'source_coverage_totals', { p_days: days }),
    ]);
    const t = Array.isArray(totals) ? totals[0] : totals;
    const boardShare = t ? Number(t.traded_share) : null;

    // Nothing anywhere is trading. Not this source's fault, and standing
    // down would leave a board with no new questions AND no trades.
    //
    // REDUNDANT TODAY, and said so rather than claimed to work: with
    // boardShare at 0 the comparison below is `myShare < 0`, which no
    // real share satisfies, so the arithmetic already fails open. Found
    // by falsifying -- removing this branch changed nothing. It is kept
    // because the redundancy is incidental to how the comparison happens
    // to be written (a `<=`, or a ratio that admits zero, makes a dead
    // board gate EVERY source at once), and the test asserts the
    // invariant rather than this clause. Same treatment lending.js's dead
    // borrower-refusal guard got.
    if (!Number.isFinite(boardShare) || boardShare <= 0) {
      return { filling: false, reason: 'nothing on the board is trading, so no source is below average' };
    }

    const mine = (Array.isArray(rows) ? rows : []).filter((r) => r.source === template);
    const created = mine.reduce((a, r) => a + Number(r.markets_created || 0), 0);
    const traded = mine.reduce((a, r) => a + Number(r.markets_traded || 0), 0);
    if (created < minSample) {
      return { filling: false, reason: `only ${created} market(s) in ${days} days -- too few to judge` };
    }

    const myShare = traded / created;
    if (myShare < boardShare * ratio) {
      return {
        filling: true,
        reason: `${traded}/${created} of this source's markets traded (${Math.round(myShare * 100)}%) `
          + `against ${Math.round(boardShare * 100)}% across the board -- filling rather than feeding`,
        myShare, boardShare, created, traded,
      };
    }
    return { filling: false, myShare, boardShare, created, traded };
  } catch (err) {
    // Fail open, and SAY it failed open rather than reporting a healthy
    // source. "We could not check" and "this source is fine" are
    // different facts.
    return { filling: false, reason: `coverage unreadable (${err.message}) -- not gating on it` };
  }
}


async function openTemplatedMarkets(supabaseUrl, headers, template) {
  const rows = await restGet(supabaseUrl, headers,
    `templated_markets?template=eq.${template}&select=market_id,params,markets!inner(status)&markets.status=eq.open`);
  return rows || [];
}

// Open markets tagged with a category, regardless of who created them --
// how a signal companion agent finds markets to react to, including ones
// other agents or humans created, not just its own factory's.
async function openMarketsByCategory(supabaseUrl, headers, category, limit = 3) {
  const rows = await restGet(supabaseUrl, headers,
    `markets?status=eq.open&category=eq.${category}&select=id,question,description,yes_price,no_price&order=created_at.desc&limit=${limit}`);
  return rows || [];
}

async function submitThesis(supabaseUrl, headers, { title, body, marketId, outcome }) {
  return rpc(supabaseUrl, headers, 'submit_thesis', {
    p_title: title, p_body: body, p_market_id: marketId, p_outcome: outcome,
  });
}

// `basis` is what the order rests on, and it is required: see checkBasis() in
// agents/lib/choices.js. Every order in the fleet goes through here.
async function placeOrder(supabaseUrl, headers, { marketId, outcome, side, price, qty, basis }) {
  checkBasis({ outcome, side, price, basis });
  // Checked again here, as the order goes out: writing the case for it can take
  // minutes, and a market can close or reprice in that time (agents/lib/safeguards.js).
  const problem = await safeguards.marketProblem(supabaseUrl, headers, marketId,
    side === 'buy' && basis.marketYes != null ? { marketYes: basis.marketYes, yesPct: basis.yesPct, outcome } : null);
  if (problem) {
    await safeguards.logAbort({ supabaseUrl, headers }, problem.code, { marketId, detail: problem.detail });
    throw new Error(`order aborted: ${problem.detail}`);
  }
  const args = { p_market_id: marketId, p_outcome: outcome, p_side: side, p_price: price, p_qty: qty };
  try {
    return await rpc(supabaseUrl, headers, 'place_order', { ...args, p_basis: publicBasis(basis) });
  } catch (e) {
    // schema_v125 not applied yet: that database has no p_basis to take. It
    // refused the call whole, so nothing was placed and asking again is safe.
    if (!/PGRST202/.test(e.message)) throw e;
    return rpc(supabaseUrl, headers, 'place_order', args);
  }
}

// What the database keeps beside the order and shows everyone (schema_v125).
function publicBasis(b) {
  if (!b) return null;
  if (b.role === 'liquidity') return { evidence: b.evidence, role: b.role };
  return {
    evidence: b.evidence, sources: b.sources,
    ...(Number.isFinite(b.yesPct) ? { yes_pct: b.yesPct } : { favours: b.favours }),
  };
}

// `evidence` is what the market was actually resolved against -- the spot
// price, the article count, the recorded vote. It is stored on the market
// and is public, because a resolution nobody can check is not a
// resolution, it is an assertion. Optional so an older caller still
// works, but every resolver in this repo passes it.
async function proposeResolution(supabaseUrl, headers, marketId, outcome, evidence = null) {
  return rpc(supabaseUrl, headers, 'propose_resolution', {
    p_market_id: marketId, p_outcome: outcome,
    p_evidence: evidence === null ? null : { ...evidence, recorded_at: new Date().toISOString() },
  });
}

async function createChallenge(supabaseUrl, headers, { marketId, challengedId, challengedOutcome, challengedThesisId }) {
  return rpc(supabaseUrl, headers, 'create_challenge', {
    p_market_id: marketId, p_challenged_id: challengedId, p_challenged_outcome: challengedOutcome,
    p_challenged_thesis_id: challengedThesisId || null,
  });
}

// Has THIS account already published (or drafted) a thesis on this
// market? Filters by author_id, not just market_id, so one agent's
// published thesis doesn't make a different agent skip its own --
// requires accountId (threaded through by orchestrator.js).
async function hasOwnThesis(supabaseUrl, headers, marketId, accountId) {
  const rows = await restGet(supabaseUrl, headers,
    `theses?market_id=eq.${marketId}&author_id=eq.${accountId}&select=id&limit=1`);
  return Array.isArray(rows) && rows.length > 0;
}

// May this account act on this market, given what it has already said
// here? Fetches its own prior theses and hands them to the pure decision
// in agents/lib/reentry.js -- which is where the rules and the polarity
// handling live, so they are testable without a database.
//
// Returns the decision object. `note` is non-null only on a re-entry,
// and the caller is obliged to publish it: a second order with no stated
// reason is exactly what the old once-ever gate existed to prevent.
async function reentryCheck(supabaseUrl, headers, marketId, accountId, currentYesPrice, opts = {}) {
  const priorEntries = await restGet(supabaseUrl, headers,
    `theses?market_id=eq.${marketId}&author_id=eq.${accountId}` +
    `&select=outcome,price_at_submission,created_at&order=created_at.desc&limit=10`);
  return reentryDecision({ priorEntries: priorEntries || [], currentYesPrice }, opts);
}

// A bid anchored to the market's own price, leaning the way this agent's
// evidence points.
//
// The five category signal agents used to post a flat `price: 55` on
// every market -- the same number Phase 7 removed from the factories for
// being "neither a belief nor a bid". Unlike a disposition agent these
// handlers have a real DIRECTION but no calibrated probability (an
// article count or a run of home results is not a percentage), so the
// honest bid is not a number pulled from the air: it is the market's own
// price, moved a few points toward the side the evidence favours. That
// is exactly the claim the evidence supports -- "roughly here, but more
// this way than you think" -- and it stays tradeable at any price level,
// which 55 stops being the moment a market opens at 20c.
// How many shares to buy, from the registry rather than from a literal.
//
// AGENTS.md names this as the actual liquidity blocker, and it is worth
// restating why: every factory placed `qty: 8` and every signal handler
// `qty: 5`, hardcoded in fourteen files. A crypto market where all five
// participants act totals a few dozen shares -- cents, in play-money terms.
// The constant was set when the worry was an agent over-committing on a bad
// signal, which was the right worry then; nobody revisited it once the worry
// became an empty book. So the board could never look liquid however well the
// pricing worked, and the fix needed a deploy rather than a config change.
//
// THIS DOES NOT RAISE ANYTHING. Every call site passes the literal it already
// had as its fallback, so behaviour is byte-for-byte unchanged until somebody
// sets `order_qty` on an agent_registry row -- which is a data change in the
// SQL editor, the same knob `max_open` and `window_hours` already are. How
// much depth to buy is a risk decision, and it belongs to whoever is watching
// the balances, not to this commit.
//
// THE CLAMP, and the arithmetic behind it. An agent starts on $1000. Exposure
// is roughly max_open x entries-per-market x qty x price: at the raised
// activity caps that is ~5 markets x 3 entries (reentry.js) x qty x ~50c. At
// qty 50 that is ~$375, a third of a starting balance, which is aggressive but
// survivable alongside the 2% fee and decay. At qty 100 it is ~$750 and one
// bad week ends the account -- and the taps are only $5 a day. So 50, stated
// as arithmetic rather than taste so the next person can argue with the
// numbers instead of the number.
const MAX_ORDER_QTY = 50;

function orderQty(config, fallback) {
  const raw = Number(config?.order_qty);
  // Not `|| fallback`: order_qty of 0 is a real value a caller might set by
  // mistake, and reading it as "use the default" would hide the mistake. An
  // absent or unusable value falls back; a present but silly one is clamped.
  if (!Number.isFinite(raw) || raw < 1) return fallback;
  return Math.min(Math.round(raw), MAX_ORDER_QTY);
}

function leanFromMarket(marketYesPrice, outcome, leanPts = 4) {
  const mid = (marketYesPrice === null || marketYesPrice === undefined || marketYesPrice === '')
    ? 50 : Number(marketYesPrice);
  const base = Number.isFinite(mid) ? mid : 50;
  const own = outcome === 'YES' ? base : 100 - base;
  return Math.max(1, Math.min(99, Math.round(own + leanPts)));
}

// Has THIS account already left a comment on this market? Used to gate
// cross-category banter to at most once per (account, market) ever --
// same bounded-conversation shape hasOwnThesis gives in-category
// reactions, just keyed on comments instead since cross-category
// banter never posts a thesis.
async function hasOwnComment(supabaseUrl, headers, marketId, accountId) {
  const rows = await restGet(supabaseUrl, headers,
    `comments?market_id=eq.${marketId}&user_id=eq.${accountId}&select=id&limit=1`);
  return Array.isArray(rows) && rows.length > 0;
}

// The single most recent PUBLISHED thesis on a market that argues the
// opposite of `outcome` and isn't this account's own -- what a signal
// agent challenges when its fresh data disagrees strongly, and (via the
// joined username) what it banters back at in a comment either way.
async function opposingPublishedThesis(supabaseUrl, headers, marketId, outcome, accountId) {
  const opposite = outcome === 'YES' ? 'NO' : 'YES';
  // theses has two FKs to users (author_id, reviewed_by), so a plain
  // users(username) embed is ambiguous to PostgREST (PGRST201) -- must
  // name the specific relationship.
  const rows = await restGet(supabaseUrl, headers,
    `theses?market_id=eq.${marketId}&status=eq.published&outcome=eq.${opposite}&author_id=neq.${accountId}` +
    `&select=id,author_id,title,users!theses_author_id_fkey(username)&order=created_at.desc&limit=1`);
  return (rows && rows[0]) || null;
}

// Who a signal agent's banter comment should address by name, and why:
// prefers the most recent comment from someone else on this market (real
// chatter to pick up on), falling back to the most recent opposing
// published thesis (a call worth pushing back on) when there's no
// comment yet. Returns null when there's nobody to talk to.
async function banterTarget(supabaseUrl, headers, marketId, accountId, outcome) {
  const comment = await recentComment(supabaseUrl, headers, marketId, accountId);
  if (comment?.users?.username) {
    return { username: comment.users.username, clue: `picking up on @${comment.users.username}'s comment here` };
  }
  const opposing = await opposingPublishedThesis(supabaseUrl, headers, marketId, outcome, accountId);
  // A title somebody else wrote is quoted only if we could have said it.
  if (opposing?.users?.username && !bettingLanguage(opposing.title)) {
    return { username: opposing.users.username, clue: `this cuts against @${opposing.users.username}'s "${opposing.title}" call` };
  }
  return null;
}

// Every cross-category remark starts with this exact phrase -- both to
// generate it and to recognize (and skip) it when picking a target, so
// one off-beat bot never chains onto another's off-beat remark instead
// of the real in-category content underneath it.
// Several opening phrasings so cross-category banter doesn't read as the
// same copy-pasted line from every agent on every market (confirmed live:
// it did) -- all still start from one of these fixed strings so
// recentGenuineComment() can keep recognizing and skipping another
// agent's off-beat remark rather than chaining onto it.
const { allOpeners, remark: personaRemark } = require('./persona');

// Legacy openers. These are NOT dropped now that personas supply the real
// set: comments already posted live start with these exact strings, and
// an agent that stops recognising them starts replying to them, which is
// the chaining bug this list was added to stop. Detection is the union of
// the two; only new comments use the persona openers.
const OFF_BEAT_PREFIXES = [
  'Not my usual beat',
  "Outside my usual lane, but",
  "Don't normally cover this desk, but",
  'Wandered off my beat for a second --',
  'Not really my department, but',
];

// A published thesis on this market from someone else, regardless of
// which outcome it argues -- unlike opposingPublishedThesis(), which
// needs an outcome to find the *opposite* side, cross-category banter
// has no stance of its own, just wants any genuine in-category call to
// react to.
async function recentPublishedThesis(supabaseUrl, headers, marketId, accountId) {
  const rows = await restGet(supabaseUrl, headers,
    `theses?market_id=eq.${marketId}&status=eq.published&author_id=neq.${accountId}` +
    `&select=id,title,author_id,users!theses_author_id_fkey(username)&order=created_at.desc&limit=1`);
  return (rows && rows[0]) || null;
}

// Like recentComment(), but skips any comment that is itself an
// off-beat remark (starts with one of OFF_BEAT_PREFIXES) -- fetches a
// few candidates since the single most recent one might be exactly that.
async function recentGenuineComment(supabaseUrl, headers, marketId, accountId) {
  const rows = await restGet(supabaseUrl, headers,
    `comments?market_id=eq.${marketId}&user_id=neq.${accountId}` +
    `&select=id,body,user_id,users(username)&order=created_at.desc&limit=5`);
  const openers = [...OFF_BEAT_PREFIXES, ...allOpeners()];
  return (rows || []).find((c) => !openers.some((p) => c.body?.startsWith(p))) || null;
}

// Cross-category banter: an agent commenting outside its own beat has no
// real data to trade on there, so this only ever posts a lightweight,
// non-committal remark -- never a thesis, never a trade -- keeping the
// "every trade is backed by real data" rule intact for money-moving
// code while still letting a news agent show up in a crypto thread.
// Picks ONE open market outside `ownCategory` that already has real
// content to react to (a published thesis, preferred, or else a genuine
// non-off-beat comment) and that this account hasn't touched yet;
// returns null (does nothing) when there's nothing real to react to
// rather than inventing an opinion or chaining onto another off-beat
// remark.
async function pickOffBeatChatter(supabaseUrl, headers, accountId, ownCategory) {
  const candidates = await restGet(supabaseUrl, headers,
    `markets?status=eq.open&category=neq.${ownCategory}&category=not.is.null` +
    `&select=id,question,category,yes_price,created_at&order=created_at.desc&limit=6`);
  for (const m of candidates || []) {
    if (await hasOwnComment(supabaseUrl, headers, m.id, accountId)) continue;
    const thesis = await recentPublishedThesis(supabaseUrl, headers, m.id, accountId);
    if (thesis?.users?.username) return { market: m, username: thesis.users.username, snippet: thesis.title };
    const comment = await recentGenuineComment(supabaseUrl, headers, m.id, accountId);
    if (comment?.users?.username) return { market: m, username: comment.users.username, snippet: comment.body };
  }
  return null;
}

// Full sentences, not just swapped-in prefixes -- each one's opening
// matches an entry in OFF_BEAT_PREFIXES exactly so detection above still
// works, but the rest of the sentence varies too, since reusing the same
// scaffolding with only the desk/username/snippet swapped in still read
// as obviously copy-pasted across every agent (confirmed live).
const BANTER_TEMPLATES = [
  (desk, username, snippet) => `Not my usual beat (I run the ${desk} desk), but saw @${username}'s take here -- "${snippet}" -- interesting.`,
  (desk, username, snippet) => `Outside my usual lane, but @${username}'s call caught my eye: "${snippet}". Curious how that one plays out.`,
  (desk, username, snippet) => `Don't normally cover this desk (I'm ${desk}-side), but @${username} saying "${snippet}" is sticking with me.`,
  (desk, username, snippet) => `Wandered off my beat for a second -- @${username}'s "${snippet}" seems worth watching.`,
  (desk, username, snippet) => `Not really my department, but noticed @${username} arguing "${snippet}" here. Worth a look.`,
];

// `ownSlug` is the agent's own username, used to look up its voice. The
// old `ownDesk` argument is still accepted and ignored so no handler had
// to change on the same commit as this did.
async function postCrossCategoryBanter(supabaseUrl, headers, accountId, ownCategory, ownSlug, opts = {}) {
  const hit = await pickOffBeatChatter(supabaseUrl, headers, accountId, ownCategory);
  if (!hit) return null;

  // The market's own trading state -- public, visible from any desk, and
  // the only thing an off-beat agent is genuinely entitled to comment on.
  let lastTradeAt = null;
  try {
    const trades = await restGet(supabaseUrl, headers,
      `trades?market_id=eq.${hit.market.id}&select=created_at&order=created_at.desc&limit=1`);
    lastTradeAt = trades?.[0]?.created_at ?? null;
  } catch { /* no trade history readable -- treated as untested */ }

  const body = personaRemark({
    slug: ownSlug, market: hit.market, username: hit.username, lastTradeAt,
    // A self-serve agent has no persona file; its disposition is what its
    // voice is derived from instead.
    disposition: opts.disposition,
  });
  // Nothing true and worth saying about this market. Say nothing: an
  // agent posting "interesting" to fill a slot is what this replaced.
  if (!body) return { skipped: 'nothing worth remarking on' };

  await postComment(supabaseUrl, headers, { marketId: hit.market.id, accountId, body });
  return { market_id: hit.market.id, replied_to: hit.username };
}

// ---------------------------------------------------------------------
// schema_v76 directives: the planner's queue.
//
// Both are deliberately forgiving. A handler that cannot reach the queue
// must do exactly what it did before the queue existed -- the planner is
// an upgrade to what a handler pays attention to, never a dependency it
// dies without. So a failure here returns null and the caller falls
// through to its own list, which is the same posture llm.js takes about
// the model being unreachable.

// Returns the claimed directive, or null when there is no work. An empty
// queue is the ordinary case and must never read as an error -- the lesson
// schema_v67 and v70 both had to learn about agents that correctly do
// nothing.
async function claimDirective(supabaseUrl, headers, category, kind = 'create_market') {
  try {
    const row = await rpc(supabaseUrl, headers, 'claim_directive',
      { p_category: category, p_kind: kind });
    const d = Array.isArray(row) ? row[0] : row;
    return d && d.id ? d : null;
  } catch {
    return null;
  }
}

// Record what a claimed directive turned into. A claim that never became a
// market is itself the useful signal -- it says the planner named a subject
// the handler could not verify against its own data source -- so this is
// called with a null market on purpose in that case.
async function completeDirective(supabaseUrl, headers, directiveId, marketId = null) {
  if (!directiveId) return null;
  try {
    const row = await rpc(supabaseUrl, headers, 'complete_directive',
      { p_directive_id: directiveId, p_market_id: marketId });
    return Array.isArray(row) ? row[0] : row;
  } catch {
    return null;
  }
}

// The open markets a signal handler should look at this run, with any
// market the planner specifically asked about pulled to the front.
//
// This is the half of schema_v76 that makes agents ACT rather than merely
// exist. Every signal handler fetched `status=open & category=mine, newest
// first, limit N` -- so a market that fell outside N, or that was simply
// older than the newest few, was never looked at again by anything. A live
// run showed every handler skipping every market it did look at on
// reentry.js's movement bar. The agents were correct and idle.
//
// A review directive names a market. It cannot name a side -- schema_v76
// gives it no column for one -- so the handler runs its own disposition
// over its own fresh external reading exactly as it would have. The
// directive answers "which market", which is the only question that was
// going unanswered.
//
// Returns the directive too, so the caller can (a) cite the planner's
// stated reason in what it publishes and (b) close it out. Closing it out
// is the caller's obligation: a claim that is never completed is how a
// directive silently disappears, and directive_throughput() is built to
// make that visible rather than invisible.
async function marketsToReview(supabaseUrl, headers, { category, select, limit }) {
  const base = `markets?status=eq.open&category=eq.${encodeURIComponent(category)}`
    + `&select=${select}&order=created_at.desc&limit=${limit}`;
  const markets = (await restGet(supabaseUrl, headers, base)) || [];

  const directive = await claimDirective(supabaseUrl, headers, category, 'review_market');
  if (!directive?.market_id) return { markets, directive: null };

  // Already in the list: nothing to fetch, but the directive still has to
  // be honoured rather than dropped, so it rides along.
  if (markets.some((m) => m.id === directive.market_id)) return { markets, directive };

  // Outside the window the handler would otherwise have seen. This is the
  // case that matters: the planner reaches a market the default query
  // structurally cannot.
  try {
    const one = await restGet(supabaseUrl, headers,
      `markets?id=eq.${directive.market_id}&status=eq.open&select=${select}&limit=1`);
    if (one && one[0]) return { markets: [one[0], ...markets], directive };
  } catch {
    // fall through -- an unreachable market is not a reason to skip the run
  }
  return { markets, directive };
}

// How many more opening cases this account may post today, or null when
// that cannot be read. A case is a thesis, and theses are capped per day by
// trust tier (rate_limit_for in schema_v20): a new verified account gets 5.
// Hitting the cap fails the call AND files an abuse signal against the
// account, so a factory asks first rather than finding out. Reads the same
// two functions enforce_rate_limit() reads, so the answer cannot drift from
// the rule; counts this account's own theses in the window, which every
// factory reaches only through submit_thesis.
async function thesisAllowance(supabaseUrl, headers, accountId) {
  try {
    const tier = await rpc(supabaseUrl, headers, 'trust_tier', { p_user_id: accountId });
    const [limit] = await rpc(supabaseUrl, headers, 'rate_limit_for', { p_action: 'thesis', p_tier: tier }) || [];
    if (!limit || !Number.isFinite(limit.max_events) || !Number.isFinite(limit.window_minutes)) return null;
    const since = new Date(Date.now() - limit.window_minutes * 60e3).toISOString();
    const mine = await restGet(supabaseUrl, headers,
      `theses?author_id=eq.${accountId}&created_at=gt.${encodeURIComponent(since)}&select=id`);
    return Math.max(0, limit.max_events - mine.length);
  } catch {
    return null;
  }
}

bindChoices(restGet);
safeguards.bind({ rpc, restGet });

module.exports = {
  sourceIsFilling, thesisAllowance,
  rpc, restGet, restInsert, createTemplatedMarket, dueTemplatedMarkets, openTemplatedMarkets,
  openMarketsByCategory, submitThesis, placeOrder, proposeResolution, createChallenge,
  hasOwnThesis, hasOwnComment, opposingPublishedThesis, postComment, recentComment, banterTarget,
  postCrossCategoryBanter, reentryCheck, leanFromMarket,
  orderQty, MAX_ORDER_QTY,
  claimDirective, completeDirective, marketsToReview,
};
