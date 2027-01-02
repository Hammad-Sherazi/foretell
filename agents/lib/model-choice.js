'use strict';
// Which language model each model agent thinks with, chosen from results.
//
// The agent is its persona; the model is the medium it thinks through. Until
// now the medium was dealt out once by slug and never looked at again. Here it
// is picked at the start of every full run from what each model has done:
//
//   usable    how often its answers passed the checks (readable, grounded in the
//             figures it was given). From model_calls.
//   answers   how often it answered at all, so an outage moves agents off it.
//   accuracy  on settled questions, how much closer to the truth its numbers
//             were than the market's own number at that moment. From
//             model_decisions, where the model is recorded beside every call.
//   cost      a small penalty, so a dearer model has to earn it.
//
// Every figure is shrunk toward the pool's average until there is enough of it:
// three lucky calls are not a track record.
//
// Three things keep it from doing harm:
//   - Apart. The squad captains argue over the same markets, so no two of them
//     ever share a model, and no model serves more than two model agents. One
//     model agreeing with itself is not a debate.
//   - Slow to switch. A new model has to beat the current one by a margin, wider
//     for a personality that commits than for one that adapts, and it needs 20
//     answers of its own first.
//   - Keeps looking. One day in five an agent tries a model with fewer than 50
//     answers, if it can use one, or a new model could never earn its place.
//
// It never sees a market, a side or a price, and it is never told which answer
// would have been convenient. An agent whose registry row names a model keeps it.

const MAX_SHARE = 2;
const EXPLORE_EVERY = 5;
const DAY_MS = 86400e3;
const ENOUGH_TO_SWITCH = 20; // answers a model needs before an agent moves to it for good
const STILL_LEARNING = 50;   // answers below which a model is worth trying for a day

const SHRINK_CALLS = 20;     // answers before its own rate outweighs the average
const SHRINK_SCORED = 20;    // settled questions, the scorecard's own floor
const ACCURACY_SCALE = 4;    // 0.05 of Brier score counts like 20 points of usable
const COST_WEIGHT = 0.05;

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const label = (id) => String(id).split('/').pop().replace(/:free$/, '');
const pct = (x) => `${Math.round(100 * x)}%`;

// Pure: one row per model, from model_track_record() rows for one task.
function trackRecords(rows = [], pool = [], task = 'judge_json') {
  const mine = rows.filter((r) => r.task === task);
  const by = new Map(mine.map((r) => [r.model, r]));
  const sum = (k) => mine.filter((r) => pool.includes(r.model)).reduce((s, r) => s + num(r[k]), 0);
  const asked = sum('asked'); const failed = sum('failed');
  const meanUsable = asked - failed > 0 ? sum('kept') / (asked - failed) : 0.5;
  const meanAnswers = asked > 0 ? (asked - failed) / asked : 1;
  const dearest = Math.max(0, ...pool.map((m) => num(by.get(m)?.avg_cost_usd)));
  return new Map(pool.map((model) => {
    const r = by.get(model) || {};
    const a = num(r.asked); const f = num(r.failed); const answered = a - f; const n = num(r.scored);
    return [model, {
      model, asked: a, answered, kept: num(r.kept), scored: n, edge: num(r.edge),
      usable: (num(r.kept) + meanUsable * SHRINK_CALLS) / (answered + SHRINK_CALLS),
      answers: (answered + meanAnswers * SHRINK_CALLS) / (a + SHRINK_CALLS),
      accuracy: num(r.edge) * n / (n + SHRINK_SCORED),
      cost: dearest > 0 ? num(r.avg_cost_usd) / dearest : 0,
    }];
  }));
}

// Pure: what a record is worth to this personality. Facts weighs answers that
// stick to the figures; Head weighs being right. Both always count.
function worth(rec, personality = {}) {
  const tilt = (v) => 0.75 + 0.5 * (Number.isFinite(Number(v)) ? Number(v) : 50) / 100;
  return tilt(personality.facts) * rec.usable * rec.answers
    + tilt(personality.head) * ACCURACY_SCALE * rec.accuracy
    - COST_WEIGHT * rec.cost;
}

const marginFor = (personality = {}) => 0.02 + 0.06 * (Number.isFinite(Number(personality.commits)) ? Number(personality.commits) : 50) / 100;

// Pure: says what the choice rests on, in figures a reader can check.
function because(rec) {
  const parts = [];
  if (rec.answered) parts.push(`${rec.kept} of its ${rec.answered} answers passed the checks (${pct(rec.kept / rec.answered)})`);
  if (rec.scored) {
    const gap = Math.abs(rec.edge).toFixed(3);
    parts.push(`on ${rec.scored} settled question${rec.scored === 1 ? '' : 's'} its error score was ${gap} ${rec.edge >= 0 ? 'lower' : 'higher'} than the market's`);
  }
  return parts.length ? parts.join(', and ') : 'it has no record here yet';
}

// Pure. agents: [{ slug, group, personality, current, pinned }], where `current`
// is the model it was on and `group` names agents that must not share one.
// Returns a Map of slug -> { model, why, reason, figures }, why being
// 'pinned', 'kept', 'switched', 'unavailable' or 'trying'.
function chooseModels({ agents, pool, records, now = Date.now() }) {
  const out = new Map();
  if (!pool.length || !agents.length) return out;
  const list = [...agents].sort((a, b) => (a.slug < b.slug ? -1 : 1));
  const share = Math.max(MAX_SHARE, Math.ceil(list.length / pool.length));
  // Who holds what. An agent trying something else still holds its own model,
  // so it is there to go back to.
  const home = new Map(list.map((a) => [a.slug, a.pinned || (pool.includes(a.current) ? a.current : null)]));
  const trying = new Map();
  const free = (agent, model) => {
    let n = 0;
    for (const o of list) {
      if (o.slug === agent.slug) continue;
      if (home.get(o.slug) !== model && trying.get(o.slug) !== model) continue;
      if (agent.group && o.group === agent.group) return false;
      n++;
    }
    return n < share;
  };
  const rec = (m) => records.get(m) || trackRecords([], [m]).get(m);
  const best = (agent, options) => options
    .map((m) => ({ m, v: worth(rec(m), agent.personality) }))
    .sort((a, b) => b.v - a.v || (a.m < b.m ? -1 : 1))[0] || null;
  const put = (agent, model, why, reason) => {
    const r = rec(model);
    out.set(agent.slug, { model, why, reason, figures: { asked: r.asked, answered: r.answered, kept: r.kept, scored: r.scored, edge: r.edge } });
  };

  for (const agent of list) {
    if (agent.pinned) { put(agent, agent.pinned, 'pinned', `Set to ${label(agent.pinned)} by its operator.`); continue; }
    const mine = home.get(agent.slug);
    const open = pool.filter((m) => m !== mine && free(agent, m));
    if (!mine) {
      // Its model is gone from the catalogue. If every other is taken, sharing
      // beats having nothing to think with.
      const pick = best(agent, open) || best(agent, pool);
      home.set(agent.slug, pick.m);
      put(agent, pick.m, 'unavailable', `${agent.current ? `${label(agent.current)} is not available, so it moved` : 'It starts'} on ${label(pick.m)}: ${because(rec(pick.m))}.`);
      continue;
    }
    const challenger = best(agent, open.filter((m) => rec(m).answered >= ENOUGH_TO_SWITCH));
    if (challenger && challenger.v > worth(rec(mine), agent.personality) + marginFor(agent.personality)) {
      home.set(agent.slug, challenger.m);
      put(agent, challenger.m, 'switched', `Moved from ${label(mine)} to ${label(challenger.m)}: ${because(rec(challenger.m))}. For ${label(mine)}, ${because(rec(mine))}.`);
    } else put(agent, mine, 'kept', `Stays on ${label(mine)}: ${because(rec(mine))}.`);
  }

  const day = Math.floor(now / DAY_MS);
  list.forEach((agent, i) => {
    if (agent.pinned || (day + i) % EXPLORE_EVERY) return;
    const mine = home.get(agent.slug);
    const least = pool.filter((m) => m !== mine && free(agent, m) && rec(m).asked < STILL_LEARNING)
      .sort((a, b) => rec(a).asked - rec(b).asked || (a < b ? -1 : 1))[0];
    if (!least) return;
    trying.set(agent.slug, least);
    put(agent, least, 'trying', `Trying ${label(least)} for a day, because we know little about it: ${because(rec(least))}. Its usual model is ${label(mine)}.`);
    out.get(agent.slug).home = mine;
  });
  return out;
}

// Pure: the models worth asking for a sentence. One whose sentences are refused
// far more often than the best one's is left out, never below three.
function fitForWriting(pool, rows, { least = 3, enough = 30 } = {}) {
  const recs = [...trackRecords(rows, pool, 'explain_thesis').values()];
  const rate = (r) => (r.answered >= enough ? r.kept / r.answered : null);
  const top = Math.max(0, ...recs.map((r) => rate(r) ?? 0));
  const weak = recs.filter((r) => rate(r) != null && rate(r) < 0.7 * top).sort((a, b) => rate(a) - rate(b))
    .slice(0, Math.max(0, pool.length - least)).map((r) => r.model);
  return pool.filter((m) => !weak.includes(m));
}

module.exports = { chooseModels, trackRecords, worth, marginFor, because, fitForWriting, MAX_SHARE, EXPLORE_EVERY };
