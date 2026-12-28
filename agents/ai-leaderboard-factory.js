'use strict';
// ai-leaderboard-factory: the AI race, asked two ways.
//
//   "Will <Company> still have the top-ranked AI model for text on 14 January?"
//   "Will the top AI score for text reach N by 14 January?"
//
// These are the AI questions people actually argue about, and the leaderboard
// keeps every past edition, so they settle from a table anybody can check
// (agents/lib/arena.js). It also keeps the AI page's standings up to date.
//
// PRICES ARE COUNTED, NOT MODELLED: over the last year, how often was the
// company in first place still first this many days later, and how much did
// the top score rise? The longest wait whose answer was really in doubt is the
// one that gets asked.

const { displayName, latestBoard, leaders, editionOn, pairs, addDays, BOARDS, SITE, DATASET } = require('./lib/arena');
const { dueTemplatedMarkets, openTemplatedMarkets, sourceIsFilling, proposeResolution } = require('./lib/foretell');
const { openMarket, roomToOpen } = require('./lib/opener');
const { recordUpdates } = require('./lib/topics');
const { stamp } = require('./lib/provenance');

const LEADER = 'ai_leaderboard_leader';
const SCORE = 'ai_leaderboard_top_score';
const CATEGORY = 'ai';

const DEFAULTS = {
  boards: Object.keys(BOARDS),
  max_open: 8,
  per_run: 2,
  horizons: [7, 14, 30],
  min_pairs: 30,          // days of history behind a price
  min_probability: 0.12,
  max_probability: 0.88,
  settle_lag_days: 2,     // an edition can be posted a little after its date
  max_stale_days: 21,     // a board nobody has updated cannot answer
};

const longDate = (d) => new Date(`${d}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
const shares = (a, b) => a.some((x) => b.includes(x));

// How often did first place hold? One extra hold and one extra loss are
// counted, so a year without a change does not read as certainty.
function holdRate(list, days, cfg = DEFAULTS) {
  const all = pairs(list, days);
  if (all.length < cfg.min_pairs) return null;
  const held = all.filter((p) => shares(p.from.orgs, p.to.orgs)).length;
  return { days, looks: all.length, held, probability: (held + 1) / (all.length + 2) };
}

function leaderQuestion(list, cfg = DEFAULTS) {
  const rates = cfg.horizons.map((d) => holdRate(list, d, cfg)).filter(Boolean);
  if (!rates.length) return { skip: 'not enough past editions to price a change at the top' };
  const open = rates.filter((r) => r.probability >= cfg.min_probability && r.probability <= cfg.max_probability);
  if (!open.length) {
    return { skip: `first place has held ${rates.map((r) => `${Math.round(r.probability * 100)}% over ${r.days} days`).join(', ')} -- not in doubt` };
  }
  // The one nearest to even money.
  return open.sort((a, b) => Math.abs(a.probability - 0.5) - Math.abs(b.probability - 0.5))[0];
}

// How far has the top score moved over the same wait? The bar is a rise that
// really happened about half the time.
function scoreQuestion(list, cfg = DEFAULTS) {
  const now = list[list.length - 1];
  for (const days of [...cfg.horizons].reverse()) {
    const rises = pairs(list, days).map((p) => p.to.score - p.from.score).sort((a, b) => a - b);
    if (rises.length < cfg.min_pairs) continue;
    const middle = rises[Math.floor(rises.length / 2)];
    for (const rise of [middle, ...rises.filter((r) => r > middle)]) {
      const target = Math.ceil(now.score + rise);
      if (target <= now.score) continue;   // already there
      const reached = rises.filter((r) => now.score + r >= target).length;
      const probability = (reached + 1) / (rises.length + 2);
      if (probability >= cfg.min_probability && probability <= cfg.max_probability) {
        return { days, target, probability, looks: rises.length, reached, now: now.score };
      }
    }
  }
  return { skip: 'the top score has not moved enough to ask about' };
}

// YES, NO, or null for "the board has not been updated enough to say".
function settle(template, p, list, today, cfg = DEFAULTS) {
  const e = editionOn(list, p.target_date);
  if (!e) return { outcome: null, why: 'no edition on or before the date' };
  const newest = list[list.length - 1].date;
  // Without a later edition, the one we want may simply not be posted yet.
  if (newest <= p.target_date && today < addDays(p.target_date, cfg.max_stale_days)
      && e.date < addDays(p.target_date, -cfg.max_stale_days)) {
    return { outcome: null, why: `the newest edition is ${newest}` };
  }
  const yes = template === LEADER ? e.orgs.includes(p.company) : e.score >= Number(p.target_score);
  return { outcome: yes ? 'YES' : 'NO', edition: e };
}

const boardUpdates = (board, rows) => rows.slice(0, 10).map((r, i) => ({
  kind: 'ranking', key: `${board}:${i + 1}`, title: r.model, source: 'Arena leaderboard', url: SITE,
  at: `${r.date}T00:00:00Z`,
  data: { board, board_name: BOARDS[board], position: i + 1, rank: r.rank, company: displayName(r.org), score: Math.round(r.score) },
}));

// A change at the top is the news on this page, so it gets its own line.
function changeUpdate(board, list) {
  for (let i = list.length - 1; i > 0; i -= 1) {
    const was = list[i - 1];
    const is = list[i];
    if (shares(was.orgs, is.orgs)) continue;
    return [{
      kind: 'milestone', key: `lead:${board}:${is.date}`, source: 'Arena leaderboard', url: SITE,
      title: `${is.orgs.map(displayName).join(' and ')} took first place for ${BOARDS[board]} from ${was.orgs.map(displayName).join(' and ')}`,
      detail: `With ${is.models[0]}.`, at: `${is.date}T00:00:00Z`, data: { board },
    }];
  }
  return [];
}

function leaderSpec(board, company, model, q, target) {
  const raw = company;
  company = displayName(company);
  const name = BOARDS[board];
  const pct = Math.round(q.probability * 100);
  return {
    template: LEADER, probability: q.probability,
    question: `Will ${company} still have the top-ranked AI model for ${name} on ${longDate(target)}?`,
    description:
      `${company} lead the public Arena leaderboard for ${name} today with ${model}. YES if any ${company} model is ranked `
      + `first (ties count) in the newest edition dated ${longDate(target)} or earlier. NO if every first-placed model belongs to `
      + `someone else. Overall ranking, from the dataset the leaderboard publishes.`,
    title: `First place has held ${pct}% of the time`,
    evidence:
      `Over the last year the company in first place was still first ${q.days} days later on ${q.held} of ${q.looks} days `
      + `we could check, about ${pct}%. Those checks overlap, so it is less evidence than it sounds, and it says nothing about `
      + `what anyone is about to release.`,
    situation: `A market asks whether ${company} will still be first in ${q.days} days. First place held on ${q.held} of ${q.looks} past days, about ${pct}%.`,
    facts: [q.days, q.held, q.looks, pct],
    comment: `First place on this board survived ${q.days} days on ${q.held} of ${q.looks} past occasions. Opening at ${pct}%.`,
    params: { company: raw, model_at_open: model, held: q.held },
  };
}

function scoreSpec(board, q, target) {
  const name = BOARDS[board];
  const pct = Math.round(q.probability * 100);
  const now = Math.floor(q.now);
  return {
    template: SCORE, probability: q.probability,
    question: `Will the best AI model for ${name} score ${q.target} or more on ${longDate(target)}?`,
    description:
      `The top score on the public Arena leaderboard for ${name} is about ${now} today. YES if the highest score in the newest `
      + `edition dated ${longDate(target)} or earlier is ${q.target} or more. Overall ranking, from the dataset the leaderboard publishes.`,
    title: `The top score has climbed this fast ${pct}% of the time`,
    evidence:
      `The best score is about ${now}. Over the last year it rose by enough to reach ${q.target} within ${q.days} days on `
      + `${q.reached} of ${q.looks} days we could check, about ${pct}%. Progress comes in jumps when a new model lands, so quiet `
      + `weeks and big weeks are both hiding in that number.`,
    situation: `The best AI score for ${name} is ${now} and a market asks whether it reaches ${q.target} in ${q.days} days. It rose that much on ${q.reached} of ${q.looks} past days, about ${pct}%.`,
    facts: [now, q.target, q.days, q.reached, q.looks, pct],
    comment: `Best score now is about ${now}. A rise big enough to reach ${q.target} happened on ${q.reached} of ${q.looks} past occasions.`,
    params: { target_score: q.target, score_at_open: q.now, reached: q.reached },
  };
}

module.exports = async function runAiLeaderboardFactory(ctx) {
  const { supabaseUrl, headers, config } = ctx;
  const cfg = { ...DEFAULTS, ...(config || {}) };
  const result = { resolved: [], created: [], skipped: [], updates: 0, errors: [] };
  const today = new Date().toISOString().slice(0, 10);
  const history = new Map();
  const historyOf = (board) => {
    if (!history.has(board)) history.set(board, leaders(board));
    return history.get(board);
  };

  for (const template of [LEADER, SCORE]) {
    let due = [];
    try { due = await dueTemplatedMarkets(supabaseUrl, headers, template); }
    catch (err) { result.errors.push(`due ${template}: ${err.message}`); }
    for (const row of due) {
      const p = row.params || {};
      try {
        const got = settle(template, p, await historyOf(p.board), today, cfg);
        if (!got.outcome) throw new Error(`${got.why} -- leaving this open`);
        await proposeResolution(supabaseUrl, headers, row.market_id, got.outcome, {
          source: DATASET, board: p.board, edition: got.edition.date, target_date: p.target_date,
          first_place: got.edition.orgs, top_score: got.edition.score,
          verify: `${DATASET}, subset ${p.board}, split full: rank 1 in the overall category for the newest leaderboard_publish_date on or before ${p.target_date}`,
        });
        result.resolved.push({ market_id: row.market_id, outcome: got.outcome });
      } catch (err) {
        result.errors.push(`resolve ${row.market_id}: ${err.message}`);
      }
    }
  }

  const open = new Set();
  const gate = {};
  for (const template of [LEADER, SCORE]) {
    for (const r of await openTemplatedMarkets(supabaseUrl, headers, template)) open.add(`${template}:${r.params?.board}`);
    gate[template] = await sourceIsFilling(supabaseUrl, headers, template);
  }
  let room = Math.min(cfg.per_run, cfg.max_open - open.size);
  if (room <= 0) result.skipped.push(`${open.size} open already (cap ${cfg.max_open})`);
  room = await roomToOpen(ctx, room, result);

  for (const board of cfg.boards) {
    try {
      const sources = [stamp('the public Arena leaderboard')];
      const rows = await latestBoard(board);
      const list = await historyOf(board);
      result.updates += await recordUpdates(supabaseUrl, headers, CATEGORY,
        [...boardUpdates(board, rows), ...changeUpdate(board, list)], result.errors);
      if (room <= 0) continue;
      if (rows[0].date < addDays(today, -cfg.max_stale_days)) {
        result.skipped.push(`${board}: last updated ${rows[0].date}, too long ago to ask about`);
        continue;
      }
      const specs = [];
      if (!open.has(`${LEADER}:${board}`) && !gate[LEADER].filling) {
        const q = leaderQuestion(list, cfg);
        if (q.skip) result.skipped.push(`${board}: ${q.skip}`);
        else specs.push([q, leaderSpec(board, rows[0].org, rows[0].model, q, addDays(today, q.days))]);
      }
      if (!open.has(`${SCORE}:${board}`) && !gate[SCORE].filling) {
        const q = scoreQuestion(list, cfg);
        if (q.skip) result.skipped.push(`${board}: ${q.skip}`);
        else specs.push([q, scoreSpec(board, q, addDays(today, q.days))]);
      }
      for (const [q, spec] of specs) {
        if (room <= 0) break;
        const target = addDays(today, q.days);
        const made = await openMarket(ctx, {
          ...spec, sources, category: CATEGORY,
          researchNote: `board=${board} days=${q.days} n=${q.looks} p=${q.probability.toFixed(4)}`,
          tradingClosesAt: `${target}T00:00:00Z`,
          resolvesAt: `${addDays(target, cfg.settle_lag_days)}T00:00:00Z`,
          params: { board, board_name: BOARDS[board], target_date: target, horizon_days: q.days, looks: q.looks, ...spec.params },
        });
        if (made.error) result.errors.push(`seed ${made.market_id}: ${made.error}`);
        result.created.push(made);
        room -= 1;
      }
    } catch (err) {
      // One board's subset being renamed must not take the others with it.
      result.errors.push(`${board}: ${err.message}`);
    }
  }
  return result;
};

Object.assign(module.exports, { leaderSpec,
  holdRate, leaderQuestion, scoreQuestion, settle, changeUpdate, boardUpdates, LEADER, SCORE, CATEGORY,
});
