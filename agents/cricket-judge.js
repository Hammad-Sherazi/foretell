'use strict';
// cricket-judge: the cricket desk's model agent.
//
// It reads exactly what the cricket markets publish (each side's record, the
// runs needed, the opening model) and a language model makes the call: side,
// chance and reason, checked by agents/lib/model-decider.js before anything
// trades. It sits beside cricket-signal, a rule agent on the same markets,
// and agent_pair_record() (schema_v117) counts how often they disagree and
// who was right. Small positions, labelled on every thesis as a model decision.

const { marketsToReview, completeDirective, thesisAllowance } = require('./lib/foretell');
const { decideMarket } = require('./lib/model-decider');
const { marketEvidence } = require('./lib/evidence');
const { personalityOf, typeName } = require('./lib/personality');

const CATEGORY = 'cricket';

module.exports = async function runCricketJudge(ctx) {
  const { supabaseUrl, headers, accountId, config = {}, slug } = ctx;
  const result = { reacted: [], skipped: [], errors: [] };
  const { markets, directive } = await marketsToReview(supabaseUrl, headers, {
    category: CATEGORY, select: 'id,question,created_at,yes_price,closes_at,templated_markets(template,params,resolves_at)',
    limit: Number(config.max_markets) || 12,
  });
  if (!markets.length) result.skipped.push({ reason: 'no open cricket markets' });

  const allowance = await thesisAllowance(supabaseUrl, headers, accountId);
  const take = Math.min(Number(config.per_run) || 3, allowance == null ? 3 : allowance);
  const personality = personalityOf(slug, config);
  for (const m of markets) {
    if (result.reacted.length >= take) break;
    const closes = Date.parse(m.templated_markets?.params?.trading_closes_at || m.closes_at || '');
    if (Number.isFinite(closes) && closes <= Date.now() + 15 * 60e3) { result.skipped.push({ id: m.id, reason: 'play is about to start' }); continue; }
    try {
      const out = await decideMarket(ctx, m, async () => marketEvidence(m),
        { name: config.display_name || 'the Cricket Judge', typeName: typeName(personality), personality });
      if (out.reacted) result.reacted.push(out.reacted); else result.skipped.push({ id: m.id, reason: out.skipped });
    } catch (e) {
      result.errors.push(`market ${m.id}: ${String(e.message).slice(0, 160)}`);
    }
  }
  if (directive) {
    const acted = result.reacted.some((r) => r.market_id === directive.market_id);
    await completeDirective(supabaseUrl, headers, directive.id, acted ? directive.market_id : null);
  }
  return result;
};
module.exports.CATEGORY = CATEGORY;
