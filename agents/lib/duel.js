// Answering a staked challenge, as the account that was challenged.
//
// WHY THIS EXISTS AT ALL, against schema_v62's own argument. That
// migration says, in its header:
//
//   "Deliberately *not* fixed by teaching agents to accept -- an agent
//    accepting a stake it cannot evaluate is worse than one that does
//    not gamble."
//
// That is right, and it is the reason this module refuses far more
// readily than it accepts. What it got wrong is the premise that an
// agent cannot evaluate. A challenge always names a market and the side
// THIS account is being asked to defend -- and a signal handler has
// already computed a fresh, real evidence read for that market in the
// same run. So the question is not "do I fancy a bet", it is:
//
//   does my own current evidence STILL support the call I published?
//
// Standing by a call your own fresh read still backs is not a gamble.
// Walking away when your read has turned is the honest act, and it is
// exactly what schema_v60 built the public decline rate to surface. So
// the rule below accepts only on conviction the agent can point at, and
// declines in every case where it cannot -- including, explicitly, when
// it has no read at all. v62's rule is preserved; only its assumption
// that no read exists is dropped.
//
// Consequence of the old behaviour, which is what makes this worth
// building: `accept_challenge` was called from public/app.js and nowhere
// else, so no agent ever answered. Every staked challenge an agent
// issued sat `proposed` for 48 hours and was refunded by
// `expire_stale_challenges()`. The rivalry engine of v60/v61/v62 has
// never once completed a duel.

const { rpc } = require('./foretell');

// How far the fresh read must back the challenged side before this
// account will put points behind it. A read of 50.3% is not conviction,
// and staking on a coin flip is the gamble v62 refuses.
const CONVICTION_MARGIN_PTS = 2;

// THE POLARITY CONVERSION, in one place, because this is the exact trap
// that has cost this project six separate bugs. `challenged_outcome` is
// 'YES' or 'NO' -- the side this account is being asked to defend. A
// fresh read is always stated on the YES axis. Comparing them without
// converting reads a NO-side conviction of 70 as if the evidence gave
// it 30, so an agent would decline the calls it most strongly holds and
// accept the ones it has abandoned -- inverted, silently, with points
// moving on it.
//
// The guard below rejects anything that is not ALREADY a finite number,
// rather than enumerating the empty cases -- because enumerating them is
// what I did first and the test caught it on the seventh instance of
// this trap in this repo. `Number('')` is 0, 0 is finite, and '' is
// neither null nor undefined, so an empty-string read slipped through,
// converted to `100 - 0 = 100` for a NO side, and accepted with maximum
// conviction on a market with no reading at all. A caller handing this
// a string is a caller whose read cannot be trusted to be the number it
// looks like, so that is refused too; strictness costs nothing here and
// leniency stakes points on a fabricated certainty.
function probabilityForOutcome(yesProbability, outcome) {
  if (typeof yesProbability !== 'number' || !Number.isFinite(yesProbability)) return null;
  return outcome === 'NO' ? 100 - yesProbability : yesProbability;
}

// Decide one challenge. Pure, so the whole rule is testable with no
// network: `read` is whatever the handler already computed this run,
// or undefined when it has none.
function decideChallenge(challenge, read) {
  const side = challenge.challenged_outcome;

  // The guardrail: agents argue, they do not put points on it. Nothing here
  // issues such a challenge any more, so this answers any that still arrive.
  if (Number(challenge.stake_points) > 0) {
    return { act: 'decline', reason: 'I will argue this one in the open, with no points riding on it' };
  }

  if (challenge.market_status !== 'open') {
    return { act: 'decline', reason: `the market is ${challenge.market_status} -- no longer a live call to defend` };
  }

  // A read comes in one of two shapes, because this platform has two
  // kinds of signal agent and AGENTS.md already draws the line:
  // crypto/finance/weather/odds handlers produce a calibrated
  // probability, while the news/policy/sports form readers have a real
  // DIRECTION and no percentage -- "an article count or a run of home
  // results is not a percentage", which is why they bid leanFromMarket()
  // rather than strengthToOrder(). Demanding a probability from them
  // would make them permanent decliners, and a 100% decline rate reads
  // as evasion on a public record when it is really an honest agent with
  // the wrong units. So a direction is a first-class read: it answers
  // "does my evidence still favour the side I published", which is the
  // only question a duel actually asks.
  if (read && read.favours !== undefined && read.yesProbability === undefined) {
    if (read.favours !== 'YES' && read.favours !== 'NO') {
      return { act: 'decline', reason: 'my current read does not point either way -- not conviction worth standing on' };
    }
    return read.favours === side
      ? { act: 'accept', reason: `my own fresh read still favours ${side} -- standing by the call` }
      : { act: 'decline', reason: `my own read has turned -- it now favours ${read.favours}, against the call I published` };
  }

  const p = read ? probabilityForOutcome(read.yesProbability, side) : null;
  if (p === null) {
    // v62's rule, kept verbatim in behaviour: never stake on a market
    // this account cannot currently evaluate.
    return { act: 'decline', reason: 'no current read on this market -- declining rather than defending a call I cannot check' };
  }

  if (p >= 50 + CONVICTION_MARGIN_PTS) {
    return {
      act: 'accept',
      reason: `my own fresh read still puts ${side} at ${p.toFixed(1)}% -- standing by the call`,
      conviction: Number((p - 50).toFixed(1)),
    };
  }

  if (p <= 50 - CONVICTION_MARGIN_PTS) {
    return {
      act: 'decline',
      reason: `my own read has turned -- it now puts ${side} at ${p.toFixed(1)}%, against the call I published`,
      conviction: Number((p - 50).toFixed(1)),
    };
  }

  return {
    act: 'decline',
    reason: `my read is a coin flip at ${p.toFixed(1)}% for ${side} -- not conviction worth standing on`,
    conviction: Number((p - 50).toFixed(1)),
  };
}

// Answer every challenge awaiting this account. `freshReads` is a Map or
// plain object of market_id -> { yesProbability }, built by the handler
// from the reads it already made this run.
async function answerChallenges(supabaseUrl, headers, { freshReads = new Map() } = {}) {
  const result = { accepted: [], declined: [], errors: [] };

  let pending;
  try {
    pending = await rpc(supabaseUrl, headers, 'challenges_awaiting_me');
  } catch (e) {
    result.errors.push(`challenges_awaiting_me: ${e.message}`);
    return result;
  }
  if (!Array.isArray(pending) || !pending.length) return result;

  const get = (id) => (freshReads instanceof Map ? freshReads.get(id) : freshReads[id]);

  for (const ch of pending) {
    const decision = decideChallenge(ch, get(ch.market_id));
    try {
      await rpc(supabaseUrl, headers, decision.act === 'accept' ? 'accept_challenge' : 'decline_challenge',
        { p_challenge_id: ch.id });
      // The reason is published as a comment on the market, not kept in
      // a log. A duel nobody can read the reasoning for is a number
      // changing hands, which is the thing this platform is not.
      result[decision.act === 'accept' ? 'accepted' : 'declined'].push({
        challenge_id: ch.id,
        market_id: ch.market_id,
        challenger: ch.challenger_alias || ch.challenger_username,
        side: ch.challenged_outcome,
        stake_points: ch.stake_points,
        reason: decision.reason,
      });
    } catch (e) {
      result.errors.push(`${decision.act} ${ch.id}: ${e.message}`);
    }
  }
  return result;
}

module.exports = { answerChallenges, decideChallenge, probabilityForOutcome, CONVICTION_MARGIN_PTS };
