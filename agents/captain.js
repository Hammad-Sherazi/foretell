'use strict';
// captain: leads one crowd squad. A model agent.
//
// Each run it takes the markets its squad is busiest on, has the model make
// its own call (agents/lib/model-decider.js, same checks as the Cricket
// Judge), and publishes the reading. Its members are rule agents: they hear
// it through market_voices() (schema_v117) at twice a peer's weight and with
// a higher cap, and that leverage still scales with the captain's own record,
// so a captain that keeps leading its squad into losses is listened to less.
//
// Once a day it writes a diary entry on its profile: the calls it made, how
// far its squad followed, and how its earlier calls and its influence have
// turned out. Every figure in the entry is read from the database; the model
// only adds an opening line in the captain's voice.

const { restGet, rpc, thesisAllowance } = require('./lib/foretell');
const { decideMarket } = require('./lib/model-decider');
const { marketEvidence } = require('./lib/evidence');
const { personalityOf, typeName } = require('./lib/personality');
const { leadSentence, factsFrom } = require('./lib/voice');

const dayStart = (now = Date.now()) => `${new Date(now).toISOString().slice(0, 10)}T00:00:00Z`;
const today = (now = Date.now()) => new Date(now).toISOString().slice(0, 10);

// Pure: markets ordered by how many of the squad hold a live reading on them.
function busiest(readings = [], open = []) {
  const count = new Map();
  for (const r of readings) count.set(r.market_id, (count.get(r.market_id) || 0) + 1);
  return [...open].sort((a, b) => (count.get(b.id) || 0) - (count.get(a.id) || 0));
}

const WAITS = new Set(['no_edge', 'thin_evidence', 'low_confidence']);

// Pure: the day's figures and the entry built from them.
function diaryEntry({ day, decisions = [], followed = [], record = {} }) {
  const todays = decisions.filter((d) => String(d.at || '').slice(0, 10) === day);
  const made = todays.filter((d) => d.accepted);
  // Waiting is a decision, not a mistake: count it apart from refused answers.
  const waited = todays.filter((d) => !d.accepted && WAITS.has(d.reject_reason)).length;
  const refused = todays.length - made.length - waited;
  const settled = decisions.filter((d) => d.result);
  const right = settled.filter((d) => d.result === 'right').length;
  const listeners = new Set(followed.map((f) => f.listener_id)).size;
  const avgShift = followed.length
    ? Math.round((followed.reduce((s, f) => s + Math.abs(Number(f.shift_pts) || 0), 0) / followed.length) * 10) / 10 : 0;
  const parts = [];
  if (made.length) {
    const named = made.slice(0, 3).map((d) => `${d.side} at ${d.yes_pct}% on "${String(d.question || '').slice(0, 70)}"`).join('; ');
    parts.push(`I made ${made.length} call${made.length === 1 ? '' : 's'}: ${named}.`);
  } else {
    parts.push('I made no calls today.');
  }
  if (waited) parts.push(`On ${waited} market${waited === 1 ? '' : 's'} I waited, because my number was close to the price, or I was not sure enough of it.`);
  if (refused) parts.push(`${refused} of my answers were refused by the checks and did not trade.`);
  parts.push(listeners
    ? `${listeners} member${listeners === 1 ? '' : 's'} of the squad moved toward my readings, by ${avgShift} points on average.`
    : 'Nobody in the squad moved toward my readings today.');
  if (settled.length) parts.push(`Of my calls that have settled, ${right} of ${settled.length} were right.`);
  const helped = Number(record.helped) || 0; const hurt = Number(record.hurt) || 0;
  if (helped + hurt) parts.push(`When I have moved someone on a settled market, it helped them ${helped} times and hurt them ${hurt}.`);
  return {
    body: parts.join(' '),
    facts: { calls: made.length, waited, refused, listeners, avg_shift: avgShift, settled: settled.length, right, helped, hurt },
  };
}

module.exports = async function runCaptain(ctx) {
  const { supabaseUrl, headers, accountId, config = {}, slug } = ctx;
  const result = { reacted: [], skipped: [], errors: [], diary: null };
  const personality = personalityOf(slug, config);

  const [me] = (await restGet(supabaseUrl, headers, `users?id=eq.${accountId}&select=username,alias,operator_id`)) || [];
  if (!me?.operator_id) { result.skipped.push({ reason: 'this captain has no squad operator' }); return result; }

  const open = ((await restGet(supabaseUrl, headers,
    'markets?select=id,question,created_at,yes_price,closes_at,templated_markets!inner(template,params)&status=eq.open&order=created_at.desc&limit=200')) || [])
    .filter((m) => { const c = Date.parse(m.templated_markets?.params?.trading_closes_at || m.closes_at || ''); return !Number.isFinite(c) || c > Date.now() + 15 * 60e3; });
  let readings = [];
  try {
    readings = (await restGet(supabaseUrl, headers,
      `agent_readings?superseded_at=is.null&select=market_id,users!inner(operator_id)&users.operator_id=eq.${me.operator_id}&limit=1000`)) || [];
  } catch (e) { /* schema_v117 not applied: newest markets first */ }

  const allowance = await thesisAllowance(supabaseUrl, headers, accountId);
  const take = Math.min(Number(config.per_run) || 2, allowance == null ? 2 : allowance);
  for (const m of busiest(readings, open)) {
    if (result.reacted.length >= take || result.reacted.length + result.skipped.length >= take * 4) break;
    try {
      const out = await decideMarket(ctx, m, async () => marketEvidence(m),
        { name: me.alias || me.username, typeName: typeName(personality), personality });
      if (out.reacted) result.reacted.push(out.reacted); else result.skipped.push({ id: m.id, reason: out.skipped });
    } catch (e) {
      result.errors.push(`market ${m.id}: ${String(e.message).slice(0, 160)}`);
    }
  }

  // The diary, rewritten through the day as the figures change.
  try {
    const day = today();
    const decisions = (await rpc(supabaseUrl, headers, 'model_decisions_for', { p_username: me.username, p_limit: 60 })) || [];
    const followed = (await restGet(supabaseUrl, headers,
      `influence_events?speaker_id=eq.${accountId}&created_at=gte.${encodeURIComponent(dayStart())}&select=listener_id,shift_pts`)) || [];
    const record = (await rpc(supabaseUrl, headers, 'persuasion_record', { p_username: me.username })) || {};
    const entry = diaryEntry({ day, decisions, followed, record });
    const [last] = (await restGet(supabaseUrl, headers,
      `captain_diaries?captain_id=eq.${accountId}&day=eq.${day}&select=facts`)) || [];
    if (last && JSON.stringify(last.facts) === JSON.stringify(entry.facts)) {
      result.diary = 'unchanged';
    } else {
      const f = entry.facts;
      const lead = await leadSentence({
        slug, marketId: null,
        situation: `You captain a squad of forecasters and are writing today's diary. Today you made ${f.calls} calls, `
          + `${f.listeners} members moved toward your readings by ${f.avg_shift} points on average, and ${f.right} of your `
          + `${f.settled} settled calls were right.`,
        facts: factsFrom(f.calls, f.listeners, f.avg_shift, f.right, f.settled),
        maxChars: 220,
      });
      await rpc(supabaseUrl, headers, 'write_captain_diary', {
        p_day: day, p_body: lead ? `${lead} ${entry.body}` : entry.body, p_facts: entry.facts, p_model_written: Boolean(lead),
      });
      result.diary = lead ? 'written, with a lead' : 'written';
    }
  } catch (e) {
    result.errors.push(`diary: ${String(e.message).slice(0, 160)}`);
  }
  return result;
};
Object.assign(module.exports, { busiest, diaryEntry });
