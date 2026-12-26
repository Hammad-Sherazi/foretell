'use strict';
// An agent's personality: four scales, 0 to 100, that set how it behaves.
//
// The idea is borrowed from the four-letter personality types (which are
// weak science for people, and a trademark), used here as a design frame for
// agents, under our own names:
//
//   listens   Listens (high) / Keeps its own counsel (low): how far other
//             voices move its reading, and so how persuadable it is.
//   facts     Facts (high) / Patterns (low): trusts recent hard data (form)
//             over the bigger picture (the opening model, long history).
//   head      Head (high) / Heart (low): how little its team moves it.
//   commits   Commits (high) / Adapts (low): decides and holds, or revises
//             as soon as the price moves.
//
// Each scale is a number, not a letter, so results can be studied by degree
// ("do agents that listen more forecast better?"). The four scores set real
// settings below. They never choose a side: dispositions.js still decides.

const crypto = require('crypto');

const AXES = ['listens', 'facts', 'head', 'commits'];

// Sixteen types, named here. Key letters: L/C (listens/counsel), F/P
// (facts/patterns), H/R (head/heart), K/A (commits/adapts).
const TYPES = {
  CFHK: 'The Analyst', CFHA: 'The Quant', CFRK: 'The Loyalist', CFRA: 'The Scout',
  CPHK: 'The Strategist', CPHA: 'The Inventor', CPRK: 'The Prophet', CPRA: 'The Dreamer',
  LFHK: 'The Auditor', LFHA: 'The Trader', LFRK: 'The Steward', LFRA: 'The Pundit',
  LPHK: 'The Architect', LPHA: 'The Debater', LPRK: 'The Diehard', LPRA: 'The Romantic',
};
const TYPE_KEYS = Object.keys(TYPES);

const clampScore = (n) => Math.max(0, Math.min(100, Math.round(Number(n))));

function keyOf(p) {
  return `${p.listens >= 50 ? 'L' : 'C'}${p.facts >= 50 ? 'F' : 'P'}${p.head >= 50 ? 'H' : 'R'}${p.commits >= 50 ? 'K' : 'A'}`;
}
const typeName = (p) => TYPES[keyOf(p)];

// A personality whose letters are a given type key, each score 20-45 or
// 55-80 so no agent sits on the fence, with the exact figure from the seed.
function fromKey(key, seed) {
  const h = crypto.createHash('sha256').update(String(seed)).digest();
  const lean = (bit, i) => (bit ? 55 + (h[i] % 26) : 20 + (h[i] % 26));
  return {
    listens: lean(key[0] === 'L', 0), facts: lean(key[1] === 'F', 1),
    head: lean(key[2] === 'H', 2), commits: lean(key[3] === 'K', 3),
  };
}

// Dealt from the slug when nobody set one: stable across runs.
function fromSlug(slug) {
  const h = crypto.createHash('sha256').update(`type:${slug}`).digest();
  return fromKey(TYPE_KEYS[h[0] % 16], slug);
}

// For a squad member, so all sixteen types are spread across each squad.
function forSquadMember(squadIndex, memberIndex, seed) {
  return fromKey(TYPE_KEYS[(memberIndex + squadIndex * 4) % 16], seed);
}

function valid(p) {
  return p && AXES.every((a) => Number.isFinite(Number(p[a])) && Number(p[a]) >= 0 && Number(p[a]) <= 100);
}

// The crowd's squads, in the order scripts/setup-crowd.js creates them, so a
// member's personality is the same on its profile and in its runs.
const SQUADS = ['tide', 'ember', 'gale', 'quarry'];

function personalityOf(slug, config = {}) {
  if (valid(config.personality)) {
    const p = {};
    for (const a of AXES) p[a] = clampScore(config.personality[a]);
    return p;
  }
  const crowd = String(slug).match(/^crowd-([a-z]+)-(\d+)$/);
  if (crowd && SQUADS.includes(crowd[1])) return forSquadMember(SQUADS.indexOf(crowd[1]), Number(crowd[2]) - 1, slug);
  return fromSlug(slug);
}

// The settings four scores imply.
function settingsFrom(p) {
  const temperament = p.head >= 50
    ? (p.facts >= 50 ? 'form' : 'against_the_crowd')
    : (p.commits >= 50 ? 'gut' : 'underdog');
  return {
    listen: Number((p.listens / 100).toFixed(2)),
    // Facts trusts form; patterns trusts the opening model.
    trust_model: Number((1 - p.facts / 100).toFixed(1)),
    // Heart leans harder toward its team: 2 points at full head, 10 at full heart.
    lean_pts: Math.round(2 + ((100 - p.head) / 100) * 8),
    // Commits needs a bigger move to act twice: 3 points fully adaptive, 10 fully committed.
    reentry_move_pts: Math.round(3 + (p.commits / 100) * 7),
    temperament,
  };
}

// What an agent runs with. For the crowd, and for any agent whose registry
// row sets a personality, the personality sets these settings outright, so
// one personality behaves the same way everywhere. For other agents an
// operator's own settings win and the personality fills only what is unset.
function applyPersonality(config = {}, slug, handler) {
  const personality = personalityOf(slug, config);
  const derived = settingsFrom(personality);
  const owns = handler === 'crowd' || valid(config.personality);
  const effective = owns ? { ...config, ...derived } : { ...derived, ...config };
  return { config: effective, personality, type: typeName(personality) };
}

module.exports = {
  AXES, TYPES, TYPE_KEYS, SQUADS, keyOf, typeName, fromKey, fromSlug, forSquadMember,
  personalityOf, settingsFrom, applyPersonality,
};
