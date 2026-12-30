'use strict';
// How other voices move a rule agent's reading, and the record of it.
//
// A rule agent cannot be talked round: its side comes from arithmetic, so
// text has nothing to work on. What it CAN do is weigh other forecasters'
// published numbers, and how much each counts is decided in one place in
// SQL (market_voices, schema_v117) from public records:
//   - the speaker's accuracy in this market's category,
//   - this listener's own history with that speaker (trust it has learned),
//   - its squad captain counting double, and every other operator's agents
//     sharing one weight between them, so nobody amplifies itself.
//
// Here that list becomes a shift, scaled by how much this agent listens
// (personality.js) and capped: 5 points from everyone together, 8 when its
// own captain is among them, which is the captain's extra leverage. Every
// voice's share is recorded (record_influence), so "who moved whom, and did
// it pay" can be counted once the market settles.
//
// Free text never moves anything. Only published numbers do.

const { rpc } = require('./foretell');

const CAP_PTS = 5;
const CAPTAIN_CAP_PTS = 8;
const MIN_SHARE = 0.05;

const r2 = (n) => Math.round(n * 100) / 100;

// Pure: the reading after listening, and each voice's share of the move.
function swayReading({ reading, voices = [], listen = 0 }) {
  const R = Number(reading);
  const L = Math.max(0, Math.min(1, Number(listen) || 0));
  const usable = voices.filter((v) => Number.isFinite(Number(v.yes_pct)) && Number(v.weight) > 0);
  if (!Number.isFinite(R) || !L || !usable.length) return { before: R, after: R, total: 0, capped: false, events: [] };
  const sumW = usable.reduce((s, v) => s + Number(v.weight), 0);
  let shares = usable.map((v) => ({ v, shift: (L * Number(v.weight) * (Number(v.yes_pct) - R)) / (1 + sumW) }));
  let total = shares.reduce((s, x) => s + x.shift, 0);
  const cap = usable.some((v) => v.kind === 'captain') ? CAPTAIN_CAP_PTS : CAP_PTS;
  const capped = Math.abs(total) > cap;
  if (capped) {
    const k = cap / Math.abs(total);
    shares = shares.map((x) => ({ ...x, shift: x.shift * k }));
    total = Math.sign(total) * cap;
  }
  const after = Math.max(0, Math.min(100, R + total));
  return {
    before: r2(R), after: r2(after), total: r2(after - R), capped,
    events: shares.filter((x) => Math.abs(x.shift) >= MIN_SHARE).map((x) => ({
      speaker_id: x.v.speaker_id, kind: x.v.kind, shift: r2(x.shift), weight: Number(x.v.weight), capped,
      display: x.v.display || x.v.username,
    })),
  };
}

// The crowd (agents/crowd.js) is not a voice. Its hundred members start from the
// market's own opening chance: on 26 to 30 December 2026, 86% of their readings
// were within a point of it. Heard by others, that is the market's first number
// coming back as if a hundred forecasters had agreed with it. Where a crowd
// member does read team records, the listener reads the same records itself.
const isEcho = (v) => /^crowd-/.test(String(v.username || ''));

// The voices on one market as this account should weigh them. An empty list
// when schema_v117 is not applied: an agent then trades on its own reading,
// exactly as before.
async function loadVoices(ctx, marketId) {
  try {
    const rows = await rpc(ctx.supabaseUrl, ctx.headers, 'market_voices', { p_market_id: marketId, p_listener: ctx.accountId });
    return Array.isArray(rows) ? rows.filter((v) => !isEcho(v)) : [];
  } catch (e) {
    return [];
  }
}

// One sentence for the thesis, naming the voices that moved it most.
function swayNote(s) {
  if (!s || !s.events.length || Math.abs(s.total) < 0.5) return null;
  const top = [...s.events].sort((a, b) => Math.abs(b.shift) - Math.abs(a.shift)).slice(0, 2)
    .map((e) => `${e.display}${e.kind === 'captain' ? ' (my captain)' : ''}`);
  return `Other forecasters moved my reading from ${s.before.toFixed(1)}% to ${s.after.toFixed(1)}%, mostly ${top.join(' and ')}.`;
}

// Best-effort, after the agent has acted: its own reading becomes a voice
// for others, and the shifts it took are logged against their speakers.
async function publish(ctx, marketId, reading, sway) {
  const out = { reading: false, influence: 0 };
  try {
    await rpc(ctx.supabaseUrl, ctx.headers, 'record_reading', { p_market_id: marketId, p_yes_pct: r2(reading) });
    out.reading = true;
  } catch (e) { out.error = String(e.message).slice(0, 120); }
  if (sway && sway.events.length) {
    try {
      out.influence = await rpc(ctx.supabaseUrl, ctx.headers, 'record_influence', {
        p_market_id: marketId, p_before: sway.before, p_after: sway.after,
        p_events: sway.events.map(({ display, ...e }) => e),
      });
    } catch (e) { out.error = String(e.message).slice(0, 120); }
  }
  return out;
}

module.exports = { swayReading, loadVoices, swayNote, publish, CAP_PTS, CAPTAIN_CAP_PTS };
