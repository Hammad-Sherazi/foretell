// agents/planner.js
//
// The attention pass. Reads real signals, decides what deserves a market
// and which open markets deserve a second look, and writes what it decided
// into public.agent_directives (schema_v76). Every other handler then takes
// its work off that queue instead of off a constant in its own file.
//
// =====================================================================
// WHY THIS EXISTS
//
// Two problems, and they turned out to be the same problem.
//
// The board could only ever be about subjects somebody typed in advance:
// five news topics, three coin ids, whatever fixture happened to be
// nearest. That is how "the UN General Assembly is happening and no market
// exists for it" happens, and no amount of tuning a config list fixes the
// shape of it.
//
// And the agents were doing almost nothing. A live run showed every
// category signal handler skipping every market it looked at on
// reentry.js's movement bar, and performance-reporter found 12 of 15
// accounts still under the sandbox threshold. Every one of them was
// behaving correctly. Nothing was telling any of them there was work.
//
// A directive is the answer to both: a durable, public row saying "this
// subject is worth a market" or "go and look at this one again".
//
// =====================================================================
// THE BOUNDARY, WHICH THIS FILE DOES NOT MOVE
//
//   the model chooses WHAT to look at   -- which subject, which market
//   the code chooses EVERYTHING ELSE    -- the side, the price, the size,
//                                          the threshold, the window, and
//                                          whether the thing is even real
//
// `agents/lib/dispositions.js` remains the only thing that decides a
// trade, over a live market price and a real external reading. A 0.5B
// model returns {"side":"buy","confidence":0.91} in perfect schema whether
// or not buying is right, and it has no price feed to be right FROM. Every
// trade it decided would land in forecast_scores, feed standing_scores(),
// weight fair_line() and get signed into an attestation -- so Standing,
// which is the entire product, would become a record of what a small model
// guessed, and nobody outside could tell.
//
// This file therefore:
//   - never requires dispositions.js, placeOrder or submitThesis
//   - asks the model only through llm.selectFrom() and llm.extractField().
//     selectFrom answers in INDICES into a list this file assembled, so a
//     fabrication there is structurally impossible rather than merely
//     caught. extractField is the weaker of the two -- it returns text --
//     so its caller grounds the answer against the headline it was read
//     from before anything is filed.
//
//     (An earlier version of this comment claimed llm.classify() was used
//     here. It never was, and nothing in the repo calls it: it is a tested,
//     deliberately-kept entry point with no caller yet. Corrected rather
//     than quietly deleted, because a header describing code that does not
//     exist is the same defect as two files disagreeing.)
//   - writes directives that carry a SUBJECT and a TEMPLATE, because
//     schema_v76 gives them no column to carry anything else
//
// scripts/test-planner.js asserts all of that by reading this source.
//
// =====================================================================
// WHY ONE PASS, AND NOT A MODEL CALL PER AGENT
//
// The droplet is 1 vCPU. Measured: 51ms per generated token, one inference
// at a time, a 1.84s cold load per run, and llm.js holds a 120s whole-run
// budget. That is on the order of a dozen or two real calls per run, for
// nineteen agents. A model call inside every agent's decision loop does
// not fit and never will on this hardware.
//
// So: one planner reads broadly and thinks once, and nineteen handlers
// execute deterministically against what it decided. That is also just a
// better shape -- the expensive judgement happens where it can see
// everything, and the cheap execution happens where the data is.
//
// config (all optional):
//   categories        -- which lanes to plan for (default: the five below)
//   max_per_category  -- directives filed per lane per run (default 2)
//   news_window_hours -- GDELT lookback for headline reading (default 12)
//   coins             -- CoinGecko ids considered (default below)
//   review_move_pts   -- how far a market must have moved from its opening
//                        price before it counts as repriced (default 5,
//                        matching reentry.js's own bar)
//   ttl_hours         -- how long a filed directive stays claimable
//                        (default 6)

const llm = require('./lib/llm');
const { articleList } = require('./lib/gdelt');
const { pricesWithChange } = require('./lib/coingecko');
const { rpc, restGet } = require('./lib/foretell');
const { COIN_IDS } = require('./lib/coins');
const { pointInTime, unusedItems, claimItem } = require('./lib/safeguards');
const { phraseIsGrounded, topicIsWellFormed, significantWords } = require('./lib/discover');

// Which template serves which lane. A directive's template is checked
// against a fixed list in the database too (schema_v76) -- this map is the
// agent-side half of that, and scripts/test-planner.js compares the two so
// a template named here that the constraint refuses cannot ship.
const TEMPLATE_FOR = {
  news: 'news_mention_count',
  crypto: 'crypto_price_threshold',
  finance: 'finance_price_threshold',
  sports: 'sports_fixture_result',
  policy: 'policy_floor_vote',
  weather: 'weather_temperature_threshold',
};

const DEFAULT_CATEGORIES = ['news', 'crypto', 'weather', 'policy', 'sports'];

// WHICH CATEGORIES CAN BE REVIEWED, which is not the same list as which
// can be planned.
//
// DEFAULT_CATEGORIES is the CREATE list, and `finance` is off it for a real
// reason: its subject choice is bound to Alpha Vantage's 25-requests-a-day
// budget, so inventing a ticker from a headline would produce a market
// nothing can settle. None of that has anything to do with REVIEWING a
// finance market that already exists -- a directive naming one costs no
// quota at all, and finance-signal.js is already there to claim it. Reusing
// the create list meant finance markets could never be pointed at.
//
// Every entry here must be a category some signal handler actually reads,
// or the directive is filed for nobody to claim -- the queue-with-no-drain
// failure this repo keeps returning to. scripts/test-planner.js compares
// this list against the categories the handlers really query.
const REVIEW_CATEGORIES = [
  'news', 'crypto', 'weather', 'policy', 'sports', 'finance', 'cricket', 'ai',
];

// The shared list, not a copy of it. A directive naming a coin
// crypto-factory has never heard of would have had to invent a ticker for
// the question text, and the question text is load-bearing at resolution.
// See agents/lib/coins.js.
const DEFAULT_COINS = COIN_IDS;

// Seeds for reading the news. Deliberately generic: a seed that already
// names a subject would put the answer in the question, which is the whole
// thing discovery exists to avoid.
const SEED_QUERIES = [
  'breaking news', 'announced today', 'summit', 'election',
  'central bank', 'court ruling', 'earnings', 'launch',
];

// An identifying fragment of a headline, for a log line about an input we
// did NOT act on. Deliberately short: enough to tell two rows apart and to
// recognise the story later, not enough to be a substitute for reading it.
// The full text is always in `evidence` beside it.
function shortHint(headline) {
  const t = String(headline || '').replace(/\s+/g, ' ').trim();
  return t.length <= 70 ? t : `${t.slice(0, 67)}...`;
}

// ---------------------------------------------------------------------
// THE INTAKE LOG (schema_v77).
//
// Every input this pass actually looked at gets a row, whether or not it was
// chosen. The half that gets thrown away is the interesting half: twelve
// headlines considered and two taken says something real about the filter,
// while a log of only the winners would flatter it.
//
// Two rules the shape of a row enforces:
//
//   `reading` is OURS. Never the source's own sentence -- a page that
//   reproduced headlines would be a worse newspaper instead of a record of
//   what this platform noticed. The original text and every figure go in
//   `evidence`, with a URL, so the reading is checkable against the thing
//   it reads.
//
//   It is recorded from THIS pass, not re-fetched later. A second read of
//   the same sources at a different minute would say something slightly
//   different, and the two files would drift -- which is this codebase's
//   most repeated bug. The log is a byproduct of the work, not a report
//   about it.
//
// Failures are swallowed on purpose. The intake log is a record of the
// planning pass; it must never be able to stop one.
function intakeRecorder(supabaseUrl, headers, result) {
  return async function note({
    category, kind, reading, source, url = null, evidence = {},
    selected = false, why = null, directiveId = null, marketId = null,
  }) {
    if (!reading) return null;
    try {
      const row = await rpc(supabaseUrl, headers, 'record_intake_item', {
        p_category: category, p_kind: kind, p_reading: reading,
        p_source: source, p_source_url: url, p_evidence: evidence,
        p_selected: selected, p_selected_reason: why,
        p_directive_id: directiveId, p_market_id: marketId,
      });
      result.observed++;
      if (selected) result.observedTaken++;
      return Array.isArray(row) ? row[0] : row;
    } catch (e) {
      // Recorded once per run rather than per row: a misconfigured gate
      // would otherwise bury every other error in the run's last_result.
      if (!result.errors.some((x) => x.startsWith('intake:'))) {
        result.errors.push(`intake: ${e.message}`);
      }
      return null;
    }
  };
}

// ---------------------------------------------------------------------
// SIGNAL 1: the news, as headlines.
//
// The model is shown real headlines and asked which subjects in them are
// worth a market. Grounding is checked locally first, so a subject it
// assembled out of nothing never reaches the queue: every significant word
// has to appear in the text it was shown. Same idea as llm.js's own
// numbersAreGrounded, applied to words.
async function newsCandidates({ supabaseUrl, headers, windowHours, maxCandidates, known, errors, note, seedCount, headlineCount }) {
  // HOW WIDE THIS READS IS BOUNDED BY GDELT, NOT BY THE MODEL.
  //
  // agents/lib/gdelt.js throttles to one request per 5 seconds, so N seeds
  // cost (N-1)*5s of waiting before any model call happens. That is the real
  // constraint on reading more of the news -- the model's own share of the
  // work is one selection call plus one extraction per headline it keeps.
  //
  // Eight seeds is ~35s of GDELT waiting, which fits comfortably in a run
  // that is no longer capped at 120s. Raising it further stops being free:
  // the throttle is linear and the returns are not, because the seeds are
  // deliberately generic and their results overlap.
  const read = [];
  for (const seed of SEED_QUERIES.slice(0, Math.max(1, Math.min(seedCount ?? 4, SEED_QUERIES.length)))) {
    try {
      const list = await articleList(seed, windowHours, 25);
      // Dated and not in the future: an undated story cannot be placed in time.
      read.push(...pointInTime(list));
    } catch (e) {
      errors.push(`headlines("${seed}"): ${e.message}`);
    }
  }
  // One story reached through two seeds, or carried by two sites, is one story,
  // and one that has already triggered something is not offered again
  // (agents/lib/safeguards.js).
  const stories = await unusedItems(supabaseUrl, headers, read);
  const headlines = [...new Set(stories.map((a) => a.title))];
  if (headlines.length < 3) {
    // Same rule as the crypto lane below: say it rather than returning []
    // into a result that then reads "nothing on the wires this run". With
    // every seed erroring this is redundant with those errors, which is
    // fine -- the case worth naming is the quiet one, where every request
    // succeeded and the wires really were thin.
    errors.push(`headlines: only ${headlines.length} distinct headline(s) across the seeds -- too few to pick from`);
    return [];
  }

  // How many of them the model is shown. One selection call over the whole
  // list, then one extraction per headline it keeps -- so this sets the
  // model's real share of the work, and the reserve in llm.js is what stops
  // it eating the run.
  const offered = Math.max(4, Math.min(headlineCount ?? 30, headlines.length));

  // Offer the model the headlines themselves and let it pick which ones
  // are about something checkable. Picking a HEADLINE rather than inventing
  // a phrase is the bounded version of this question -- the answer can only
  // be one of the strings we handed over.
  const picked = await llm.selectFrom({
    prompt: 'Below are real news headlines. Pick the ones that are about a specific, '
      + 'named, ongoing subject that will still be in the news over the next day — '
      + 'a named summit, a named company, a named election, a named conflict. '
      + 'Skip opinion pieces, listicles, and anything vague.',
    items: headlines.slice(0, offered),
    itemsAre: 'headlines',
    max: maxCandidates,
    fallback: [],
    context: { agent_slug: 'planner' },
  });

  // One pass over every headline the model was SHOWN, logging each one
  // whether or not it survived. The order matters: the subject is extracted
  // first, because a row's `reading` has to IDENTIFY its own input --
  // schema_v77 dedupes on (day, category, kind, reading), so a generic
  // sentence would collapse fourteen headlines into one row and the log
  // would claim we looked at one thing.
  //
  // Naming the subject is not reproducing the headline. "Coverage of the
  // assembly is heavy enough to price a mention-count question" is our
  // claim about a subject; the wire's own sentence stays in `evidence`.
  const out = [];
  const pickedSet = new Set(picked);
  for (const headline of headlines.slice(0, offered)) {
    if (!pickedSet.has(headline)) {
      await note({
        category: 'news', kind: 'headline', source: 'gdelt',
        reading: `Read and passed over: ${shortHint(headline)}`,
        evidence: { headline, window_hours: windowHours, considered: headlines.length },
        selected: false, why: 'nothing specific and ongoing to build a checkable question on',
      });
      continue;
    }

    const subject = await llm.extractField({
      prompt: `What specific subject is this headline about? Answer with 2 to 5 words `
        + `taken from the headline itself, naming the thing — not a sentence.`,
      untrusted: { headline },
      source: null,   // grounded against the headline below instead
      field: 'subject',
      validate: (v) => typeof v === 'string'
        && topicIsWellFormed(v, SEED_QUERIES)
        && phraseIsGrounded(v, [headline]),
      fallback: null,
      context: { agent_slug: 'planner' },
    });

    if (!subject) {
      await note({
        category: 'news', kind: 'headline', source: 'gdelt',
        reading: `Looked checkable but would not reduce to a subject: ${shortHint(headline)}`,
        evidence: { headline },
        selected: false, why: 'no grounded subject phrase could be extracted from it',
      });
      continue;
    }

    const name = String(subject).trim();
    const key = name.toLowerCase();
    if (known.has(key)) {
      await note({
        category: 'news', kind: 'headline', source: 'gdelt',
        reading: `Already covered, so left alone: ${name}`,
        evidence: { headline, subject: name },
        selected: false, why: 'already has an open market or a queued directive',
      });
      continue;
    }
    // Claimed before anything is filed. Another agent, or an overlapping run,
    // may have taken it since the list was read.
    const story = stories.find((a) => a.title === headline);
    if (!await claimItem({ supabaseUrl, headers }, story)) {
      await note({
        category: 'news', kind: 'headline', source: 'gdelt',
        reading: `Already acted on once, so left alone: ${name}`,
        evidence: { headline, subject: name, item_id: story.id },
        selected: false, why: 'this story has already triggered something',
      });
      continue;
    }
    known.add(key);

    await note({
      category: 'news', kind: 'headline', source: 'gdelt',
      reading: `Worth a mention-count question: ${name}`,
      evidence: { headline, subject: name, window_hours: windowHours },
      selected: true, why: 'a specific, ongoing subject GDELT can be re-asked about',
    });

    out.push({
      subject: name,
      rationale: `read out of a real headline: "${headline.slice(0, 140)}"`,
      evidence: { source: 'gdelt', headline, window_hours: windowHours, item_id: story.id, seen_at: story.seenAt },
    });
  }
  return out;
}

// ---------------------------------------------------------------------
// SIGNAL 2: coins that actually moved.
//
// The old crypto factory rolled three ids from a constant. The real signal
// is which coins are moving right now, because a coin that has moved is a
// coin whose next day is genuinely uncertain -- and volatility is the one
// input the log-normal model is weakest on, which makes it the honest place
// for a market to form.
//
// The ORDERING here is arithmetic, not judgement: the model is asked only
// which of the movers is worth asking about, never which direction it will
// go. Direction is dispositions.js's, from a live price.
async function cryptoCandidates({ coins, maxCandidates, known, errors, note }) {
  let quotes = {};
  try {
    quotes = await pricesWithChange(coins);
  } catch (e) {
    errors.push(`coingecko: ${e.message}`);
    return [];
  }

  // THE FIELD IS `change24hPct`, NOT `changePct`.
  //
  // agents/lib/coingecko.js returns { price, change24hPct }; it is
  // agents/lib/alphavantage.js that returns { price, changePct }. Reading
  // the wrong one here made Number(undefined) -> NaN, which the finite
  // filter below then dropped for EVERY coin -- so `movers` came back empty
  // on a perfectly good response and this lane returned [] silently on
  // every run it ever made. Two files each individually correct, wrong only
  // in relation to each other; scripts/test-planner.js now compares the
  // names rather than trusting this comment.
  const usable = Object.entries(quotes)
    .map(([id, q]) => ({ id, price: q?.price, changePct: Number(q?.change24hPct) }))
    .filter((m) => Number.isFinite(m.price) && m.price > 0 && Number.isFinite(m.changePct));

  const movers = usable
    .sort((a, b) => Math.abs(b.changePct) - Math.abs(a.changePct))
    .slice(0, 6);

  if (!movers.length) {
    // A lane that produces nothing must SAY so. Returning [] quietly is
    // what let the bug above survive: the run reported "nothing on the
    // wires this run", which reads identically to a genuinely quiet
    // market. Quotes that arrived and were all unusable is not quiet, it
    // is broken, and the two must not render the same.
    const got = Object.keys(quotes).length;
    if (got) {
      errors.push(`coingecko: ${got} quote(s) came back and none carried a usable price and 24h change`);
    } else {
      errors.push('coingecko: no quotes came back for any requested coin');
    }
    return [];
  }

  // Offer them as descriptions and take back a subset. The model never sees
  // a market, a price to bid or a side -- only which subject is interesting.
  const labels = movers.map((m) => `${m.id} (moved ${m.changePct.toFixed(1)}% in 24h)`);
  const picked = await llm.selectFrom({
    prompt: 'These assets each moved over the last day. Pick the ones most worth opening a '
      + 'short-dated prediction market about — prefer a genuinely notable move over a '
      + 'tiny one, and prefer well-known assets.',
    items: labels,
    max: maxCandidates,
    fallback: labels.slice(0, maxCandidates),   // arithmetic order is a fine answer
    context: { agent_slug: 'planner' },
  });

  // Every mover is logged with the real figure, including the ones that did
  // not make the shortlist. A coin that barely moved is a genuine
  // observation -- it says a threshold question about it would answer
  // itself, which is why it was left alone.
  const pickedIds = new Set(picked.map((l) => String(l).split(' ')[0]));
  for (const m of movers) {
    const big = Math.abs(m.changePct) >= 2;
    await note({
      category: 'crypto', kind: 'price_move', source: 'coingecko',
      reading: pickedIds.has(m.id)
        ? `${m.id} moved ${m.changePct.toFixed(1)}% overnight, so tomorrow is genuinely open`
        : `${m.id} moved ${m.changePct.toFixed(1)}%, ${big ? 'but other assets moved further' : 'too little for a threshold question to be in doubt'}`,
      evidence: { coin_id: m.id, price: m.price, change_24h_pct: m.changePct },
      selected: pickedIds.has(m.id),
      why: pickedIds.has(m.id) ? 'among the largest real moves' : (big ? 'outranked by a larger mover' : 'move too small to be a question'),
    });
  }

  const out = [];
  for (const label of picked) {
    const m = movers.find((x) => label.startsWith(`${x.id} `));
    if (!m || known.has(m.id)) continue;
    known.add(m.id);
    out.push({
      subject: m.id,
      rationale: `moved ${m.changePct.toFixed(1)}% in the last 24h, so the next day is genuinely uncertain`,
      evidence: { source: 'coingecko', coin_id: m.id, price: m.price, change_24h_pct: m.changePct },
    });
  }
  return out;
}

// ---------------------------------------------------------------------
// SIGNAL 3: the platform's own state, which needs no external API.
//
// This is the half that makes agents act more, and it is the cheapest
// signal available -- markets nobody has forecast on, and markets that have
// been repriced since they opened. Both are facts about our own database.
//
// A review directive names a market. It cannot name a side: schema_v76
// gives it no column to put one in, and the handler that claims it runs its
// own disposition over a live reading exactly as it would have anyway. The
// directive only answers "which market", which is the question the movement
// bar in reentry.js was silently answering with "none".
async function reviewCandidates({ supabaseUrl, headers, categories, movePts, errors, note }) {
  const out = [];
  let markets = [];
  try {
    markets = await restGet(supabaseUrl, headers,
      'markets?status=eq.open&select=id,question,category,yes_price,closes_at,created_at'
      + '&order=created_at.desc&limit=60') || [];
  } catch (e) {
    errors.push(`open markets: ${e.message}`);
    return out;
  }

  const now = Date.now();
  const live = markets.filter((m) => categories.includes(m.category)
    && (!m.closes_at || new Date(m.closes_at).getTime() > now + 30 * 60 * 1000));
  if (!live.length) {
    // Loud, for the same reason the crypto lane is: a run that reports
    // "nothing on the wires" when 60 markets came back and every one was
    // filtered out is reporting a quiet board when what happened was a
    // mismatch. Naming the two numbers makes the next one diagnosable
    // from last_result alone.
    errors.push(`review: ${markets.length} open market(s) came back, none in ${categories.join('/')} and still open for 30+ minutes`);
    return out;
  }

  // How many distinct accounts have a live stance on each. schema_v71's
  // market_participants() already computes exactly this, so asking it is
  // both cheaper and consistent with what the board displays -- deriving it
  // a second way here is the drift this codebase spends its rules avoiding.
  //
  // `outside_creator` (schema_v79), NOT `participants`. Every factory in
  // this repo places one order on the market it has just created, and v71
  // counts a live buy order as a participation -- so `participants` is
  // never 0 for a factory-created market and this trigger could not fire
  // on any of them. The question that was meant is "has anybody other than
  // the house taken a position", which is what an untested price is.
  const outside = new Map();
  try {
    const rows = await rpc(supabaseUrl, headers, 'market_participants', {}) || [];
    for (const r of rows) {
      // A pre-v79 deployment has no such column. Falling back to
      // `participants` keeps the lane working rather than reading
      // undefined as 0 and flagging the entire board as untested -- the
      // Number(null) trap agents/lib/persona.js and reentry.js both hit.
      const v = r.outside_creator ?? r.participants;
      outside.set(r.market_id, Number(v) || 0);
    }
  } catch (e) {
    errors.push(`market_participants: ${e.message}`);
  }

  // Opening price, so "has this been repriced" is answerable. It is the
  // market's own recorded opening probability (schema_v74), not a guess.
  const openings = new Map();
  try {
    const rows = await restGet(supabaseUrl, headers,
      'templated_markets?select=market_id,params&limit=200') || [];
    for (const r of rows) {
      const p = Number(r.params?.opening_probability);
      if (Number.isFinite(p)) openings.set(r.market_id, Math.round(p * 100));
    }
  } catch (e) {
    errors.push(`openings: ${e.message}`);
  }

  const scored = live.map((m) => {
    const participants = outside.get(m.id) ?? 0;
    const opened = openings.get(m.id);
    const yes = Number(m.yes_price);
    const moved = (Number.isFinite(opened) && Number.isFinite(yes)) ? Math.abs(yes - opened) : 0;
    // Two reasons a market deserves another look, and they are different
    // reasons: nobody has said anything about it, or what it says has
    // changed. Neither is a view on the outcome.
    const reasons = [];
    if (participants === 0) reasons.push('nobody but the account that opened it has taken a position');
    if (moved >= movePts) reasons.push(`repriced ${moved} points since it opened at ${opened}c`);
    return { m, participants, moved, reasons };
  }).filter((s) => s.reasons.length)
    // Untouched first, then most repriced. Arithmetic, again.
    .sort((a, b) => (a.participants - b.participants) || (b.moved - a.moved));

  for (const s of scored) {
    await note({
      category: s.m.category,
      kind: s.participants === 0 ? 'untraded_market' : 'repriced_market',
      source: 'foretell',
      reading: s.participants === 0
        ? `Open on our own board with nobody but its author having taken a position: ${s.m.question}`
        : `Our own board repriced ${s.moved} points since this opened: ${s.m.question}`,
      evidence: {
        participants: s.participants, yes_price: Number(s.m.yes_price),
        opening_price: openings.get(s.m.id) ?? null, moved_points: s.moved,
      },
      selected: true, why: s.reasons.join('; '), marketId: s.m.id,
    });
    out.push({
      marketId: s.m.id,
      category: s.m.category,
      rationale: s.reasons.join('; '),
      evidence: {
        participants: s.participants,
        yes_price: Number(s.m.yes_price),
        opening_price: openings.get(s.m.id) ?? null,
        moved_points: s.moved,
      },
    });
  }
  return out;
}

// ---------------------------------------------------------------------
// THE DAY'S OVERVIEW.
//
// One per completed UTC day, written on the first run after that day ends.
// Never for today: a sentence about a third of a day would freeze at 09:00
// and be wrong by evening, and schema_v77's own read refuses to offer today
// for exactly that reason.
//
// The split is schema_v52's and v73's, and it is the only arrangement that
// survives a small model: **SQL computes every figure AND every direction
// word; the model only joins them into prose.** llm.js grounds numbers and
// structurally cannot catch a comparison stated backwards -- handed 12 and 9
// it can write "fewer than yesterday" about the 12 with every number
// grounded. So `volume_phrase` comes out of the database already saying
// which way it went.
//
// The deterministic body is built FIRST and always published. A digest is a
// list of what happened, and that list exists whether or not a 0.5B model on
// a shared vCPU had a good minute -- unlike a verdict, which
// performance-reporter correctly refuses to fake. The model adds one lead
// sentence, and `model_written` records which half a reader is looking at.
async function writeDayOverview({ supabaseUrl, headers, result }) {
  let due = [];
  try {
    due = await rpc(supabaseUrl, headers, 'intake_days_awaiting_overview', { p_max: 1 }) || [];
  } catch (e) {
    result.errors.push(`days awaiting overview: ${e.message}`);
    return null;
  }
  if (!due.length) return null;

  const day = due[0].observed_on;
  const stats = await rpc(supabaseUrl, headers, 'intake_day_inputs', { p_date: day });
  const st = Array.isArray(stats) ? stats[0] : stats;
  if (!st) return null;

  const items = Number(st.items) || 0;
  const taken = Number(st.taken) || 0;
  const byCategory = Array.isArray(st.by_category) ? st.by_category : [];

  // A quiet day is a real day, and saying so is more useful than saying
  // nothing: on a platform whose open problem is liquidity, "nothing came
  // in" is news rather than an absence of it.
  const lines = [];
  if (items === 0) {
    lines.push(`Nothing reached the planner on ${day}. No headlines cleared the filter, `
      + `no asset moved far enough to be worth asking about, and nothing on our own board `
      + `changed enough to look at again.`);
  } else {
    lines.push(`${items} input${items === 1 ? '' : 's'} came in on ${day}, `
      + `${st.volume_phrase}. ${taken} of them turned into something.`);
    for (const c of byCategory) {
      lines.push(`- ${c.category}: ${c.items} seen, ${c.taken} acted on.`);
    }
    if (taken === 0) {
      lines.push(`None of it was acted on. That is the filter working rather than failing `
        + `— a subject with no checkable quantity behind it has no market that could settle.`);
    }
  }
  const baselineBody = lines.join('\n');

  // One sentence of framing in front of the list. `facts` is every number the
  // model may use: anything else it writes is a fabrication and the grounding
  // check discards the whole sentence, leaving the list — which is why the
  // list is built first.
  let flavour = null;
  if (llm.available() && items > 0) {
    flavour = await llm.explainThesis({
      prompt: `You are writing the opening line of a short daily log for the people who `
        + `run a forecasting platform. On ${day} the platform looked at ${items} real `
        + `inputs and acted on ${taken} of them; that was ${st.volume_phrase}. `
        + `The busiest area was ${st.busiest_category || 'none in particular'}.\n\n`
        + `Write ONE plain sentence summarising the day. Do not add any number that is `
        + `not given above, and do not invent any event.`,
      facts: [String(items), String(taken)],
      fallback: null,
      maxChars: 200,
      context: { agent_slug: 'planner' },
    });
  }

  const body = flavour ? `${flavour}\n\n${baselineBody}` : baselineBody;
  try {
    await rpc(supabaseUrl, headers, 'record_intake_day', {
      p_date: day, p_body: body, p_model_written: Boolean(flavour),
    });
  } catch (e) {
    result.errors.push(`record_intake_day(${day}): ${e.message}`);
    return null;
  }
  return { date: day, items, taken, model_written: Boolean(flavour) };
}

// ---------------------------------------------------------------------
module.exports = async function runPlanner({ supabaseUrl, headers, config }) {
  const categories = config?.categories?.length ? config.categories : DEFAULT_CATEGORIES;
  const maxPer = Math.max(1, Math.min(config?.max_per_category ?? 2, 5));
  const windowHours = config?.news_window_hours ?? 12;
  const coins = config?.coins?.length ? config.coins : DEFAULT_COINS;
  const movePts = config?.review_move_pts ?? 5;
  const ttlHours = config?.ttl_hours ?? 6;

  const result = {
    filed: [], reviews: 0, creates: 0,
    // What this pass actually looked at, and how much of it was acted on.
    // The gap between the two is the number worth reading (schema_v77).
    observed: 0, observedTaken: 0, dayWritten: null,
    skipped: null, errors: [],
  };
  const note = intakeRecorder(supabaseUrl, headers, result);

  if (!llm.available()) {
    // Not an error. The model being unconfigured is a supported state
    // everywhere else in this codebase, and here it means no planning pass
    // this run -- every handler falls back to exactly what it did before
    // this file existed. A planner that guessed without the model would be
    // manufacturing work, which is the one thing it must not do.
    result.skipped = 'no model configured (OLLAMA_URL unset or unreachable) -- handlers use their own defaults';

    // The day's overview is still owed, and does not need the model: its
    // body is built from figures SQL computed and the model only ever adds a
    // lead sentence. Returning here without it would leave a completed day
    // permanently blank for no reason -- and every day the droplet was down
    // would silently become a hole in the log.
    try {
      result.dayWritten = await writeDayOverview({ supabaseUrl, headers, result });
    } catch (e) {
      result.errors.push(`day overview: ${e.message}`);
    }
    return result;
  }

  // What is already queued or already open, so the planner refreshes rather
  // than duplicates. schema_v76's unique index enforces this too; doing it
  // here as well saves the round trips.
  const known = new Set();
  try {
    const open = await rpc(supabaseUrl, headers, 'recent_directives', { p_limit: 60 }) || [];
    for (const d of open) if (d.subject && !d.claimed) known.add(String(d.subject).toLowerCase());
  } catch (e) {
    result.errors.push(`recent_directives: ${e.message}`);
  }

  const file = async (args) => {
    try {
      const row = await rpc(supabaseUrl, headers, 'file_directive', args);
      const d = Array.isArray(row) ? row[0] : row;
      result.filed.push({
        kind: args.p_kind, category: args.p_category,
        subject: args.p_subject || null, market_id: args.p_market_id || null,
        id: d?.id,
      });
      if (args.p_kind === 'create_market') result.creates++; else result.reviews++;
      return d;
    } catch (e) {
      result.errors.push(`file ${args.p_kind} ${args.p_subject || args.p_market_id}: ${e.message}`);
      return null;
    }
  };

  // -------------------------------------------------------------------
  // CREATE directives, per lane that has a real signal behind it.
  //
  // A lane with no signal gets no directive, on purpose. policy, sports and
  // finance are not planned here yet: their subject choice is already bound
  // to a real external list (a bill's action history, a fixture calendar, a
  // daily quote budget) and inventing a subject for them from a headline
  // would produce a market nothing can settle -- the rule every category in
  // this codebase is gated on.
  if (categories.includes('news')) {
    try {
      const cands = await newsCandidates({
        supabaseUrl, headers, windowHours, maxCandidates: maxPer, known, errors: result.errors, note,
        seedCount: config?.seed_count, headlineCount: config?.headline_count,
      });
      for (const c of cands) {
        await file({
          p_kind: 'create_market', p_category: 'news', p_template: TEMPLATE_FOR.news,
          p_subject: c.subject, p_rationale: c.rationale, p_evidence: c.evidence,
          p_ttl_hours: ttlHours,
        });
      }
    } catch (e) {
      result.errors.push(`news planning: ${e.message}`);
    }
  }

  if (categories.includes('crypto')) {
    try {
      const cands = await cryptoCandidates({ coins, maxCandidates: maxPer, known, errors: result.errors, note });
      for (const c of cands) {
        await file({
          p_kind: 'create_market', p_category: 'crypto', p_template: TEMPLATE_FOR.crypto,
          p_subject: c.subject, p_rationale: c.rationale, p_evidence: c.evidence,
          p_ttl_hours: ttlHours,
        });
      }
    } catch (e) {
      result.errors.push(`crypto planning: ${e.message}`);
    }
  }

  // -------------------------------------------------------------------
  // REVIEW directives. No model call at all: "nobody has forecast on this"
  // and "this has moved 8 points" are facts, and asking a 0.5B model to
  // rank facts it cannot check would add latency and subtract certainty.
  try {
    const reviews = await reviewCandidates({
      supabaseUrl, headers, movePts, errors: result.errors, note,
      // The review list, not the create list -- see REVIEW_CATEGORIES.
      categories: config?.review_categories?.length
        ? config.review_categories : REVIEW_CATEGORIES,
    });
    const perCategory = new Map();
    for (const r of reviews) {
      const n = perCategory.get(r.category) || 0;
      if (n >= maxPer) continue;
      perCategory.set(r.category, n + 1);
      await file({
        p_kind: 'review_market', p_category: r.category, p_market_id: r.marketId,
        p_rationale: r.rationale, p_evidence: r.evidence, p_ttl_hours: ttlHours,
      });
    }
  } catch (e) {
    result.errors.push(`review planning: ${e.message}`);
  }

  if (!result.filed.length && !result.skipped) {
    // Distinguish "we saw nothing" from "we saw plenty and took none". They
    // are different facts about the same empty outcome, and reporting them
    // as one is how a working filter reads as a broken agent.
    result.skipped = result.observed
      ? `looked at ${result.observed} inputs, none worth a directive this run`
      : 'nothing on the wires this run';
  }

  // The written overview for any day that has completed without one. Last,
  // because it costs a model call and a directive filed matters more than a
  // paragraph about yesterday; and at most one per run, since a day is a
  // day and catching up on three at once would spend the whole budget on
  // prose. See writeDayOverview().
  try {
    result.dayWritten = await writeDayOverview({ supabaseUrl, headers, result });
  } catch (e) {
    result.errors.push(`day overview: ${e.message}`);
  }

  return result;
};

module.exports.TEMPLATE_FOR = TEMPLATE_FOR;
module.exports.DEFAULT_CATEGORIES = DEFAULT_CATEGORIES;
module.exports.SEED_QUERIES = SEED_QUERIES;
module.exports.REVIEW_CATEGORIES = REVIEW_CATEGORIES;

// Exported for scripts/test-planner.js, which drives it against a stubbed
// fetch returning a REAL-shaped CoinGecko body. That test goes through the
// real pricesWithChange() as well, so it pins the PAIRING of the two files
// rather than either file's own idea of the field name -- which is the
// defect it was written for.
module.exports.cryptoCandidates = cryptoCandidates;
module.exports.newsCandidates = newsCandidates;
