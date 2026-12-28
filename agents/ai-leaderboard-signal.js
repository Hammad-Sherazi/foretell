'use strict';
// ai-leaderboard-signal: how big is the lead, really?
//
// The factory prices first place from how often it has changed hands and never
// looks at the gap. This looks at nothing else: the leader's margin over the
// best model from anyone else, against the uncertainty the leaderboard itself
// publishes and how far the top score normally moves in the time left. A
// two-point lead and a forty-point lead get the same opening price; they do
// not get the same answer here.
//
// It creates no markets.

const { displayName, latestBoard, leaders, pairs } = require('./lib/arena');
const { normalCdf } = require('./lib/probability');
const { marketsToReview, completeDirective } = require('./lib/foretell');
const { tradeOpinion } = require('./lib/opinion');
const { stamp } = require('./lib/provenance');

// A published interval is 95% wide: 1.96 standard errors each side.
const errorOf = (r) => (r.lower === null || r.upper === null ? null : (r.upper - r.lower) / 3.92);

// Chance out of 100 that `company` is first after `days`.
function leadRead(rows, company, list, days) {
  const ours = rows.filter((r) => r.org === company).sort((a, b) => b.score - a.score)[0];
  const rival = rows.filter((r) => r.org !== company).sort((a, b) => b.score - a.score)[0];
  if (!ours || !rival) return { skip: `cannot find ${ours ? 'a rival to' : ''} ${company} on the board` };
  const errs = [errorOf(ours), errorOf(rival)];
  if (errs.includes(null)) return { skip: 'the board does not publish its margins of error' };
  const moves = pairs(list, Math.max(1, Math.round(days))).map((p) => p.to.score - p.from.score);
  if (moves.length < 30) return { skip: 'too little history to say how fast this board moves' };
  // Root mean square, not spread about the average: the frontier only climbs,
  // and a rival's climb is exactly what ends a lead.
  const drift = Math.sqrt(moves.reduce((n, m) => n + m * m, 0) / moves.length);
  const sigma = Math.sqrt(errs[0] ** 2 + errs[1] ** 2 + drift ** 2);
  if (!(sigma > 0)) return { skip: 'no uncertainty on record, so no honest probability' };
  const margin = ours.score - rival.score;
  return { yesPct: normalCdf(margin / sigma) * 100, margin, drift, ours, rival, board: rows };
}

module.exports = async function runAiLeaderboardSignal(ctx) {
  const { supabaseUrl, headers, config } = ctx;
  const result = { reacted: [], skipped: [], errors: [] };
  const { markets, directive } = await marketsToReview(supabaseUrl, headers, {
    category: 'ai', select: 'id,question,yes_price,closes_at,templated_markets(template,params,resolves_at)',
    limit: config?.max_markets ?? 12,
  });
  if (!markets.length) result.skipped.push({ reason: 'no open AI markets to review' });

  for (const m of markets) {
    const t = m.templated_markets;
    const p = t?.params || {};
    if (t?.template !== 'ai_leaderboard_leader') { result.skipped.push({ id: m.id, reason: 'not a first-place market' }); continue; }
    const days = (Date.parse(`${p.target_date}T00:00:00Z`) - Date.now()) / 86400e3;
    if (!(days > 0)) { result.skipped.push({ id: m.id, reason: 'the date has passed' }); continue; }
    try {
      const out = await tradeOpinion(ctx, m, async () => {
        const sources = [stamp('the public Arena leaderboard')];
        const read = leadRead(await latestBoard(p.board), p.company, await leaders(p.board), days);
        if (read.skip) return read;
        const lead = Math.round(Math.abs(read.margin));
        const drift = Math.round(read.drift);
        const left = Math.max(1, Math.round(days));
        const standing = read.margin >= 0
          ? `${displayName(p.company)} are ${lead} points clear of ${displayName(read.rival.org)}` : `${displayName(p.company)} are now ${lead} points behind ${displayName(read.rival.org)}`;
        return {
          yesPct: read.yesPct, title: standing,
          // Who else is on this board today, so following a rival is disclosed too.
          followContext: { contenders: [...new Set((read.board || []).map((r) => r.org))] },
          evidence: `${standing}, with ${read.rival.model} the closest model from anyone else. The top score here typically moves `
            + `about ${drift} points in ${left} day(s), and the board publishes its own margin of error. Both are in this number.`,
          sources,
          situation: `${standing}. The top score typically moves about ${drift} points in ${left} days.`,
          facts: [lead, drift, left],
          comment: `${standing}. This board usually moves about ${drift} points in the time left.`,
        };
      });
      if (out.skipped) result.skipped.push({ id: m.id, reason: out.skipped });
      else result.reacted.push(out.reacted);
    } catch (err) {
      result.errors.push(`market ${m.id}: ${err.message}`);
    }
  }

  if (directive) {
    const acted = result.reacted.some((r) => r.market_id === directive.market_id);
    await completeDirective(supabaseUrl, headers, directive.id, acted ? directive.market_id : null);
  }
  return result;
};

Object.assign(module.exports, { leadRead });
