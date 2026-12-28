'use strict';
// Does the gap a sentence states match its own two figures?
//
// Every figure in a model's sentence is already checked against the ones it
// was given (llm.js numbersAreGrounded). That cannot catch a true figure put
// in the wrong place: handed 85, 95 and 3, a sentence may call 85 against 95
// "3 points", and every number in it is one it was allowed to use.
//
// Two kinds of gap are read:
//   - points:   "a 10.4pt gap", "3 points below", "a difference of 5 points"
//   - per cent: "4.1% above the $46,641 threshold", "0.5% below it"
//
// It only refuses what it can check. A gap with no pair of figures to hold it
// to, a gap to something named ("51 points ahead of Microsoft"), and a size of
// move ("a typical 4% move") are left alone. Figures are taken as rounded to
// the places they are written with, so $0.127 against $0.127 can honestly be
// 0.5% apart.
//
// Pure. Tested in scripts/test-stated-gap.js.

const NUM = String.raw`\d[\d,]*(?:\.\d+)?`;
const POINTS = String.raw`(${NUM})[\s-]?(?:percentage[\s-]points?|points?|pts?|pp)\b`;
const POINT_GAPS = [
  new RegExp(String.raw`${POINTS}[\s-]+(?:\w+[\s-]+)?(?:gap|difference|margin|apart|away|above|below|higher|lower|under|over|short|between)\b`, 'gi'),
  new RegExp(String.raw`\b(?:gap|difference|margin)\s+(?:is|of)\s+(?:only\s+|just\s+|about\s+)?${POINTS}`, 'gi'),
  new RegExp(String.raw`\bdiffers?\s+by\s+(?:only\s+|just\s+|about\s+)?${POINTS}`, 'gi'),
];
// A gap measured to somebody or something, not to the other figure.
const TO_A_NAME = /^\s*(?:gap\s+)?(?:versus|vs\.?|over|to|behind|ahead of|against|with)\s+(?:[A-Z]|second|third|the (?:leader|next|field))/;
const PCT_GAP = new RegExp(String.raw`(${NUM})\s?(?:%|percent\b|per cent\b)\s+(above|below|higher than|lower than)\s+([^.;]{0,40}?\$?${NUM}%?|it\b)`, 'gi');

// On a leaderboard the points are scores, not chances, and the chances in the
// same sentence say nothing about them.
const ABOUT_SCORES = /\b(?:scores?|leads?|leader|movements?|swings?|moves?|moving)\b/i;

const value = (s) => Number(String(s).replace(/,/g, ''));
const places = (s) => (String(s).split('.')[1] || '').length;
const half = (s) => 0.5 * 10 ** -places(s);

// Every figure in the text, with what is written around it. `level` is false
// for a count or a length of time, which is never one side of a gap.
function figuresIn(text) {
  return [...text.matchAll(new RegExp(NUM, 'g'))].map((m) => {
    const before = text.slice(Math.max(0, m.index - 1), m.index);
    const after = text.slice(m.index + m[0].length);
    return {
      raw: m[0], at: m.index, value: value(m[0]), half: half(m[0]),
      money: before === '$',
      pct: /^\s?(?:%|percent\b|per cent\b)/.test(after),
      level: !/[\w-]/.test(before) && !/^(?:[-\s]?(?:hours?|hrs?|h|days?|d|weeks?|months?|years?|minutes?|innings|overs?|matches|games|calls?|times|th|st|nd|rd|points?|pts?|pp)\b|:\d|-\d)/i.test(after),
    };
  });
}

const pairs = (list) => list.flatMap((a, i) => list.slice(i + 1).map((b) => [a, b]));
const EPS = 1e-9;

// Could |a - b| have been written as `gap`, everything rounded as shown?
function pointsMatch(gap, a, b) {
  return Math.abs(Math.abs(a.value - b.value) - gap.value) <= gap.half + a.half + b.half + EPS;
}

// Could a be `gap` per cent away from b? `direction` is 1 above, -1 below,
// 0 when the sentence does not say which figure is which. The gap may be
// written rounded or cut short, so a whole last place is allowed.
function percentMatch(gap, a, b, direction = 0) {
  const slack = 2 * gap.half;
  if (!b.value || !a.value) return true;
  return [b, a].some((base) => {
    const moved = (100 * (a.value - b.value)) / base.value;
    const wobble = (100 * (a.half + b.half)) / base.value;
    const off = direction ? Math.abs(moved - direction * gap.value) : Math.abs(Math.abs(moved) - gap.value);
    return off <= slack + wobble + EPS;
  });
}

function checkPoints(m, index, scope) {
  if (ABOUT_SCORES.test(scope.text)) return null;
  const at = index + m[0].indexOf(m[1]);
  if (TO_A_NAME.test(scope.text.slice(index + m[0].length))) return null;
  const others = scope.figures.filter((f) => f.at !== at && f.level && !f.money);
  const pct = others.filter((f) => f.pct);
  // Chances are usually written with a %. Without two, only an exact pair of
  // figures that could be chances is clear enough to hold the gap to.
  const sides = pct.length >= 2 ? pct : others.length === 2 && others.every((f) => f.value <= 100) ? others : [];
  // One chance said twice leaves the other side unsaid.
  if (new Set(sides.map((f) => f.value)).size < 2) return null;
  const gap = { value: value(m[1]), half: half(m[1]) };
  return pairs(sides).some(([a, b]) => pointsMatch(gap, a, b)) ? null : `${m[1]} points`;
}

function checkPercent(m, index, scope) {
  const gap = { value: value(m[1]), half: half(m[1]) };
  const rest = scope.figures.filter((f) => f.at !== index && f.level);
  if (/^it$/i.test(m[3])) {
    const prices = rest.filter((f) => !f.pct);
    if (prices.length < 2 || !prices.some((f) => f.money)) return null;
    return pairs(prices).some(([a, b]) => percentMatch(gap, a, b)) ? null : `${m[1]}%`;
  }
  const end = index + m[0].length;
  const base = rest.filter((f) => f.at > index && f.at < end).pop();
  if (!base) return null;
  const others = rest.filter((f) => f !== base && f.pct === base.pct);
  if (!others.length) return null;
  const direction = /above|higher/i.test(m[2]) ? 1 : -1;
  const ok = others.some((a) => percentMatch(gap, a, base, direction)
    || (base.pct && Math.sign(a.value - base.value) !== -direction && pointsMatch(gap, a, base)));
  return ok ? null : `${m[1]}%`;
}

// Pure: the first stated gap that its own figures contradict, or null.
function gapMismatch(raw) {
  const text = String(raw ?? '');
  const figures = figuresIn(text);
  const scope = { text, figures };
  for (const re of POINT_GAPS) {
    for (const m of text.matchAll(re)) {
      const bad = checkPoints(m, m.index, scope);
      if (bad) return bad;
    }
  }
  for (const m of text.matchAll(PCT_GAP)) {
    const bad = checkPercent(m, m.index, scope);
    if (bad) return bad;
  }
  return null;
}

module.exports = { gapMismatch };
