// agents/lib/congress.js
//
// congress.gov's official API -- free, needs a key from
// https://api.congress.gov/sign-up/. recentBills() lists the most
// recently-updated bills (a watchlist to pick a fresh one from);
// billLatestAction() re-checks one bill's status, used both to decide
// whether to propose a market and later to resolve it.

async function recentBills(apiKey, limit = 20) {
  const url = `https://api.congress.gov/v3/bill?api_key=${apiKey}&limit=${limit}&sort=updateDate+desc`;
  const r = await fetch(url, { headers: { Accept: 'application/json' } });
  if (!r.ok) throw new Error(`congress.gov ${r.status}: ${await r.text()}`);
  const data = await r.json();
  return Array.isArray(data.bills) ? data.bills : [];
}

// { text, date } describing the bill's most recent recorded action, or
// null if the bill can't be found.
async function billLatestAction(congress, billType, billNumber, apiKey) {
  const url = `https://api.congress.gov/v3/bill/${congress}/${billType.toLowerCase()}/${billNumber}?api_key=${apiKey}`;
  const r = await fetch(url, { headers: { Accept: 'application/json' } });
  if (!r.ok) throw new Error(`congress.gov ${r.status}: ${await r.text()}`);
  const data = await r.json();
  const action = data.bill?.latestAction;
  if (!action) return null;
  return { text: action.text || '', date: action.actionDate || null };
}

// The bill's full action history, oldest-first as congress.gov returns
// it.
//
// This exists because resolving on latestAction alone is wrong, and was
// wrong in production: a bill that passes the House on day 3 gets
// "Received in the Senate and referred to the Committee on..." as its
// latest action on day 4 -- the ordinary next step -- so a market asking
// "will this get a floor vote within 10 days" read the referral on day
// 10 and resolved NO despite the vote having happened. The vote is in
// the history; latestAction is a moving pointer that walks past it.
//
// CONFIDENCE NOTE, in the spirit of agents/lib/moltbook.js's own header:
// the /actions sub-resource and its { actions: [{ actionDate, text,
// type, recordedVotes }] } shape are taken from congress.gov's public
// API documentation and have NOT been exercised against the live API
// from this environment (no outbound network). Every field access below
// is defensive and the caller degrades to latestAction if this returns
// nothing, so a shape mismatch reverts to the old behaviour rather than
// throwing. First live run should be checked.
//
// No pagination: congress.gov defaults to 250 actions per page and a
// bill's entire history is far short of that.
async function billActions(congress, billType, billNumber, apiKey) {
  const url = `https://api.congress.gov/v3/bill/${congress}/${billType.toLowerCase()}/${billNumber}/actions` +
    `?api_key=${apiKey}&limit=250`;
  const r = await fetch(url, { headers: { Accept: 'application/json' } });
  if (!r.ok) throw new Error(`congress.gov ${r.status}: ${await r.text()}`);
  const data = await r.json();
  return Array.isArray(data.actions) ? data.actions : [];
}

// Did this action happen on the floor, and was it a vote on the bill?
//
// Deliberately accepts voice votes and unanimous-consent passage as well
// as roll calls. The market's description promises "a floor vote
// (passage or failure)", which is the reading this matches; the question
// text used to say "recorded floor vote", which reads as roll-call-only
// and contradicted its own description. The question wording was changed
// to match this rather than the other way round, because passage by
// voice vote is genuinely a floor vote and pretending otherwise would
// resolve NO on bills that plainly passed.
//
// recordedVotes is the authoritative signal when present. The text
// patterns are the fallback, with committee actions excluded -- a
// committee "ordered to be reported" or "agreed to seek consideration
// under suspension of the rules" is not the floor acting.
const FLOOR_VOTE_TEXT =
  /\b(passed\/agreed to|passed (the )?(house|senate)|failed of passage|failed to pass|on passage|roll ?call|yea-?nay|agreed to (in|by) the (house|senate))\b/i;
const NOT_A_VOTE = /\bcommittee\b|\bpassed over\b|\bheld at the desk\b/i;

function isFloorVote(action) {
  if (Array.isArray(action?.recordedVotes) && action.recordedVotes.length > 0) return true;
  const text = action?.text || '';
  if (NOT_A_VOTE.test(text)) return false;
  return FLOOR_VOTE_TEXT.test(text);
}

// The first floor vote at or after `sinceISO`, or null.
//
// The date bound is what makes "within the window" mean anything: a bill
// that had its floor vote a month before the market opened must resolve
// NO, and without this the history lookup above would happily count that
// old vote as a YES -- trading one wrong answer for a different one.
function firstFloorVoteSince(actions, sinceISO) {
  const since = sinceISO ? new Date(sinceISO) : null;
  const bound = since && !Number.isNaN(since.getTime()) ? since : null;
  for (const a of actions || []) {
    if (!isFloorVote(a)) continue;
    if (!bound) return a;
    const when = a.actionDate ? new Date(a.actionDate) : null;
    // An action with no usable date can't be shown to fall inside the
    // window, so it doesn't count -- the market says "within N days".
    if (!when || Number.isNaN(when.getTime())) continue;
    if (when >= bound) return a;
  }
  return null;
}

// Kept for the creation-time filter, which only needs a cheap "has this
// bill obviously already voted" check on the single latestAction it
// already has in hand -- no extra API call per candidate bill.
function looksLikeARecordedVote(actionText) {
  return isFloorVote({ text: actionText || '' });
}

// A prior for "will this bill get a floor vote inside the window?"
//
// 50 cents is badly wrong here, and not merely uninformative: the large
// majority of introduced bills never receive a floor vote at all, let
// alone inside ten days. Opening these markets at even money has been
// handing away a systematic edge to anyone who simply always sold YES.
//
// The ladder below is keyed on the bill's latest recorded action,
// because procedural stage is the single strongest observable: a bill
// placed on a calendar is scheduled in a way a bill sitting in
// subcommittee is not.
//
// THESE ARE ESTIMATES, stated as priors rather than measurements, and
// they are deliberately coarse. The platform already records how its own
// policy markets resolve, so the correct long-run source for these
// numbers is our own resolution history -- recalibrate against it once
// there is enough of one, the same way recalibrate_meter() refits a
// meter's rate rather than trusting its seed forever.
const FLOOR_VOTE_PRIORS_10D = [
  [/\b(passed|agreed to|failed of passage)\b/i,            0.60], // already moving on the floor
  [/\b(placed on .*calendar|union calendar|rules committee)\b/i, 0.35],
  [/\b(reported (by|to)|ordered to be reported)\b/i,        0.20],
  [/\b(markup|hearings held|committee consideration)\b/i,   0.08],
  [/\b(referred to|introduced|read twice)\b/i,              0.04],
];
const FLOOR_VOTE_PRIOR_DEFAULT = 0.06;

function floorVotePriorFor(latestActionText) {
  const text = typeof latestActionText === 'string' ? latestActionText : '';
  for (const [pattern, p] of FLOOR_VOTE_PRIORS_10D) {
    if (pattern.test(text)) return p;
  }
  return FLOOR_VOTE_PRIOR_DEFAULT;
}

// Extends a 10-day prior to the market's actual window as a survival
// probability rather than by scaling linearly: if the chance of no vote
// in ten days is (1-p), the chance of no vote in d days is (1-p)^(d/10).
// Linear scaling would push a 60-day window past 1.
function floorVoteProbability(latestActionText, windowDays) {
  const p10 = floorVotePriorFor(latestActionText);
  const d = Number.isFinite(windowDays) && windowDays > 0 ? windowDays : 10;
  const p = 1 - Math.pow(1 - p10, d / 10);
  // Kept off the rails at both ends: a market nobody can lose is not a
  // market, and the schema only accepts 1-99 anyway.
  return Math.min(0.95, Math.max(0.02, p));
}

module.exports = {
  floorVotePriorFor, floorVoteProbability,
  recentBills, billLatestAction, billActions,
  isFloorVote, firstFloorVoteSince, looksLikeARecordedVote,
};
