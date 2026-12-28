'use strict';
// Where a figure came from, and when. An agent may cite no other kind.
//
// Every reading is stamped at the call that fetched it: stamp('CoinGecko').
// The stamp travels with the evidence to the order, is published under the
// case it supports, and is required twice: weighChoices() drops a decision
// without one before anything is published, and checkBasis() refuses the order.
//
// A model's own sentence is held to more. Each figure it may repeat carries
// its own stamp, and one that arrives without a stamp is treated like one the
// model invented (model-decider.js).

const iso = (at) => {
  const ms = at instanceof Date ? at.getTime() : typeof at === 'number' ? at : Date.parse(at || '');
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
};

// `at` is when it was read, or when it was recorded if it is being quoted from
// a record. An unreadable time stays null and is refused later; it is never
// replaced by the present.
const stamp = (source, at = Date.now()) => ({ source, at: iso(at) });

// Pure: why a stamp cannot be used, or null. Five minutes of slack is for two
// machines whose clocks differ.
function stampProblem(s, now = Date.now()) {
  if (!s || typeof s.source !== 'string' || s.source.trim().length < 3) return 'a figure has no source';
  const at = Date.parse(s.at || '');
  if (!Number.isFinite(at)) return `a figure from ${s.source} has no time`;
  if (at > now + 5 * 60e3) return `a figure from ${s.source} is dated in the future`;
  return null;
}

function sourceProblem(sources, now = Date.now()) {
  if (!Array.isArray(sources) || !sources.length) return 'its figures have no source';
  for (const s of sources) { const p = stampProblem(s, now); if (p) return p; }
  return null;
}

// Figures for a model, each with the stamp of the reading it came from.
const figures = (values, s) => values.map((value) => ({ value, ...s }));
const usable = (list, now) => (list || []).filter((f) => f && f.value != null && !stampProblem(f, now));

// One stamp per source, the oldest time where they differ.
function sourcesOf(list) {
  const by = new Map();
  for (const { source, at } of list || []) if (!by.has(source) || at < by.get(source).at) by.set(source, { source, at });
  return [...by.values()];
}

// The published line.
const cite = (sources) => `Figures from ${sources.map((s) => `${s.source}, ${s.at.slice(0, 16).replace('T', ' ')} UTC`).join('; ')}.`;

module.exports = { stamp, stampProblem, sourceProblem, figures, usable, sourcesOf, cite };
