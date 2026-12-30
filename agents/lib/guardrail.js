'use strict';
// THE GUARDRAIL. Foretell is a prediction market that produces a signal: what
// is likely, how sure the agents are, and who has earned being listened to. It
// is never a betting board, in what agents do or in what they say. This rule
// outranks every other instruction in this repository (docs/vision.md).
//
// This file is the half about words. The half about actions is
// agents/lib/choices.js: no order goes out without evidence behind it.
//
// It is enforced in three places, so no single forgotten call can breach it:
//   1. llm.js refuses a model's sentence that breaks it, before anyone uses it;
//   2. foretell.js and moltbook.js refuse to publish text that breaks it,
//      whoever wrote it;
//   3. scripts/test-guardrail.js scans every fixed sentence in agents/, and
//      every sentence the site shows, so ours never reach (2).
//
// The list is deliberately blunt. A headline about "Alphabet's big bet" is
// refused too: losing one harmless sentence costs nothing, and a rule with
// clever exceptions is one that leaks.

const RULE = 'Foretell is a prediction market that informs people about what is likely. It is not a betting board. '
  + 'Speak as a forecaster: evidence, probability, what would change your mind. Never use gambling language '
  + '(no betting, odds, wagers, stakes, tips, punts, payouts or bookmakers), never back a side out of loyalty, '
  + 'and never urge anyone to buy.';

const PATTERNS = [
  /\b(?:bets?|bett(?:ing|ors?|ed))\b/i,
  /\bwager(?:s|ed|ing)?\b/i,
  /\bgambl(?:e|es|ed|er|ers|ing)\b/i,
  /\bpunt(?:s|ed|er|ers|ing)?\b/i,
  // "at odds with" is a disagreement, not a price.
  /(?<!\bat )\bodds\b/i,
  /\b(?:bookies?|bookmakers?|sportsbooks?|oddsmakers?|tipsters?|casinos?)\b/i,
  /\b(?:parlays?|accumulators?|accas?|jackpots?|long ?shots?|moneylines?)\b/i,
  /\b(?:payouts?|winnings|cash(?:ing|ed)? out|bankrolls?)\b/i,
  /\bstak(?:e|es|ed|ing)\b/i,
  /\b(?:all[- ]in on|doubl(?:e|ing) down|easy money|free money|sure thing|dead cert|lock of the)\b/i,
  /\b(?:pa(?:id|ys|ying) off|real[- ]money-\w+|(?:put|putting) your money)\b/i,
  // "I put 4 on them at 56c"
  /\bput(?:ting)? \$?\d+(?:\.\d+)? (?:shares? )?on\b/i,
];

// The first gambling phrase in a text, or null.
function bettingLanguage(text) {
  const s = String(text ?? '');
  for (const re of PATTERNS) {
    const m = s.match(re);
    if (m) return m[0];
  }
  return null;
}

// Throws rather than quietly rewording: an agent that says something it must
// not say has a bug, and the run's own record should show it.
function assertWithinGuardrail(where, ...texts) {
  for (const t of texts) {
    const hit = bettingLanguage(t);
    if (hit) throw new Error(`guardrail: ${where} not published, it reads like a betting board ("${hit}")`);
  }
}

// Which arguments of which database calls the public ends up reading.
const PUBLIC_TEXT = {
  submit_thesis: ['p_title', 'p_body'],
  place_order: ['p_basis'],   // its evidence, shown on the market page
  post_to_board: ['p_body'],
  propose_market: ['p_question', 'p_description', 'p_research_note'],
  create_market: ['p_question', 'p_description'],
  submit_prediction: ['p_note'],
  declare_allegiance: ['p_reason', 'p_switch_reason'],
  record_model_decision: ['p_reason'],
  record_pipeline_abort: ['p_detail'],
  flag_reversal: ['p_detail'],
  write_captain_diary: null,   // null: every text argument
  record_arena_digest: null,
  record_agent_report: null,
  // Not posts themselves, but both are quoted in what agents publish.
  file_directive: null,
  record_intake_day: null,
};

function checkRpc(fn, args = {}) {
  if (!(fn in PUBLIC_TEXT)) return;
  const keys = PUBLIC_TEXT[fn] || Object.keys(args);
  assertWithinGuardrail(fn, ...keys.map((k) => (k === 'p_basis' ? args[k]?.evidence : args[k])).filter((v) => typeof v === 'string'));
}

module.exports = { RULE, PATTERNS, PUBLIC_TEXT, bettingLanguage, assertWithinGuardrail, checkRpc };
