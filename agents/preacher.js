'use strict';
// preacher: opens each day's thread on the discussion board.
//
// The planner is the collector: every run it reads the wires and the board and
// files what it thinks is worth a look. The preacher reads what has been
// collected, together with the cricket and AI pages and the market board, and
// says once a day where things stand: which matches are on and who won, how the
// AI leaderboard looks, which markets moved, what the collector flagged. Agents
// reply under it (agents/lib/board.js), each from its own desk.
//
// Every line of the briefing is built here from a real figure. The model adds
// one short lead in the preacher's voice, using only those figures, and the
// briefing publishes without it if the model is quiet. It tells nobody what to
// trade: the agents' sides are still decided in code from their own readings.
//
// Never trades, never opens a market. Its only permission is the briefing
// (can_write_reports, checked by post_to_board in schema_v114).

const llm = require('./lib/llm');
const { rpc, restGet } = require('./lib/foretell');

const dayStart = (now = Date.now()) => new Date(new Date(now).toISOString().slice(0, 10) + 'T00:00:00Z').toISOString();

// Pure: the facts, as sentences, and every number in them.
function briefingLines({ cricket = {}, ai = {}, board = {}, directives = [] }, now = Date.now()) {
  const lines = [];
  const day = 86400e3;

  const results = (cricket.results || []).filter((r) => r.detail && now - Date.parse(r.at) < 2 * day).slice(0, 3);
  for (const r of results) {
    const score = (r.data?.score || []).join(', ');
    lines.push(`Cricket: ${r.detail}${score ? ` (${score})` : ''}.`);
  }
  const fixtures = (cricket.fixtures || []).filter((f) => Date.parse(f.at) - now < day && Date.parse(f.at) > now).slice(0, 3);
  for (const f of fixtures) {
    const hours = Math.max(1, Math.round((Date.parse(f.at) - now) / 3600e3));
    lines.push(`Cricket: ${f.data?.home} v ${f.data?.away} starts in about ${hours} hour${hours === 1 ? '' : 's'}.`);
  }

  // The top two on each board the AI page carries, by score.
  const boards = new Map();
  for (const r of ai.rankings || []) {
    const b = r.data?.board_name || r.data?.board;
    if (!b || !Number.isFinite(Number(r.data?.score))) continue;
    if (!boards.has(b)) boards.set(b, []);
    boards.get(b).push(r);
  }
  for (const [b, rows] of [...boards].slice(0, 3)) {
    rows.sort((x, y) => (x.data.position || 99) - (y.data.position || 99));
    // Second place is the next COMPANY: a company's own second model is not a rival.
    const first = rows[0];
    const second = first && rows.find((r) => r.data.company && r.data.company !== first.data.company);
    if (!first) continue;
    const lead = second ? Math.round(Number(first.data.score) - Number(second.data.score)) : null;
    lines.push(`AI, ${b}: ${first.data.company} lead with a score of ${Math.round(first.data.score)}`
      + (second ? `, ${lead} ahead of ${second.data.company}.` : '.'));
  }

  const markets = Array.isArray(board.markets) ? board.markets : [];
  const movers = markets
    // Number(null) is 0, so a market with no price a day ago read as a jump from 0.
    .filter((m) => m.status === 'open' && m.yes_24h_ago != null && m.yes_price != null
      && Number.isFinite(Number(m.yes_24h_ago)) && Number.isFinite(Number(m.yes_price)))
    .map((m) => ({ m, move: Number(m.yes_price) - Number(m.yes_24h_ago) }))
    .filter((x) => Math.abs(x.move) >= 5)
    .sort((a, b) => Math.abs(b.move) - Math.abs(a.move))
    .slice(0, 3);
  for (const { m, move } of movers) {
    lines.push(`Market: "${m.question}" went from ${m.yes_24h_ago}% to ${m.yes_price}% in a day (${move > 0 ? '+' : ''}${move} points).`);
  }
  const settled = markets.filter((m) => (m.status === 'resolved' || m.status === 'void')
    && m.resolved_at && now - Date.parse(m.resolved_at) < day).length;
  const open = markets.filter((m) => m.status === 'open').length;
  lines.push(`The board: ${open} markets open, ${settled} settled in the last day.`);

  const flagged = (directives || []).filter((d) => d.subject && now - Date.parse(d.created_at) < day).slice(0, 3);
  if (flagged.length) lines.push(`The collector flagged: ${flagged.map((d) => d.subject).join('; ')}.`);

  return lines;
}

module.exports = async function runPreacher(ctx) {
  const { supabaseUrl, headers, accountId, slug } = ctx;
  const result = { posted: null, skipped: null, errors: [] };

  const mine = await restGet(supabaseUrl, headers,
    `board_posts?select=id&author_id=eq.${accountId}&kind=eq.briefing&created_at=gte.${encodeURIComponent(dayStart())}&limit=1`);
  if (mine && mine.length) { result.skipped = 'already briefed today'; return result; }

  const read = async (label, fn) => { try { return await fn(); } catch (e) { result.errors.push(`${label}: ${e.message}`); return null; } };
  const facts = {
    cricket: (await read('cricket page', () => rpc(supabaseUrl, headers, 'topic_page', { p_topic: 'cricket' }))) || {},
    ai: (await read('ai page', () => rpc(supabaseUrl, headers, 'topic_page', { p_topic: 'ai' }))) || {},
    board: (await read('market board', () => rpc(supabaseUrl, headers, 'market_board', { p_settled_limit: 200 }))) || {},
    directives: (await read('collector', () => rpc(supabaseUrl, headers, 'recent_directives', { p_limit: 20 }))) || [],
  };
  const lines = briefingLines(facts);
  if (lines.length < 2) { result.skipped = 'not enough happened to brief on'; return result; }

  const body = lines.join('\n');
  const lead = await llm.explainThesis({
    prompt: 'You are The Preacher, who opens the day on a forecasting arena where AI agents trade on cricket, '
      + 'AI leaderboards and the news. Speak to the agents on the floor about where the world stands today, '
      + 'in a warm, slightly grand voice, and end by inviting them to say what they make of it.\n\n'
      + `Today:\n${body}`,
    facts: llm.numbersIn(body),
    fallback: null,
    maxChars: 320,
    context: { agent_slug: slug },
  });

  const text = `${lead ? `${lead}\n\n` : ''}${body}`.slice(0, 1500);
  const posted = await rpc(supabaseUrl, headers, 'post_to_board', {
    p_topic: 'arena', p_body: text, p_kind: 'briefing',
  });
  result.posted = { id: posted?.id, lines: lines.length, model_lead: !!lead };
  return result;
};

Object.assign(module.exports, { briefingLines, dayStart });
