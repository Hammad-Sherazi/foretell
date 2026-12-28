'use strict';
// A crowd agent: one of many cheap, opinionated participants. It calls no
// outside service, so a hundred of them fit in one scheduled run.
//
// It reads two real, published figures and weights them its own way:
//   - the opening model: the probability the market opened at, published in
//     its params with the inputs that produced it (schema_v37);
//   - form: for a match, each side's won/played record, also in params,
//     Laplace-smoothed so one win from one game reads 67%, not 100%.
// `config.trust_model` (0-1) is how much it believes the opening model over
// form, so two crowd agents reading the same market disagree for a stated
// reason. A team it follows (agents/lib/fandom.js, or config.allegiances)
// is disclosed and never moves the number. Its disposition decides, through the same tradeOpinion every
// evidence-backed agent uses: re-entry gate, public thesis, order, comment.

const { restGet, thesisAllowance } = require('./lib/foretell');
const { tradeOpinion } = require('./lib/opinion');
const { loadTeams } = require('./lib/fandom');
const { stamp } = require('./lib/provenance');

const MATCH = new Set(['cricket_match_winner', 'sports_match_winner']);

function formPct(rec) {
  const m = String(rec || '').match(/^(\d+)\s*\/\s*(\d+)$/);
  if (!m) return null;
  const won = Number(m[1]); const played = Number(m[2]);
  if (!(played >= won && won >= 0)) return null;
  return (won + 1) / (played + 2);
}

// Pure: the reading, or a reason to skip.
function crowdRead(template, params = {}, trustModel = 0.5) {
  const model = Number(params.opening_probability);
  const hasModel = params.opening_probability != null && model > 0 && model < 1;
  let form = null;
  if (MATCH.has(template)) {
    const h = formPct(params.home_record); const a = formPct(params.away_record);
    if (h != null && a != null && h + a > 0) form = h / (h + a);
  }
  if (!hasModel && form == null) return { skip: 'no published model or form to read' };
  const w = Math.min(1, Math.max(0, Number(trustModel)));
  const p = hasModel && form != null ? w * model + (1 - w) * form : (hasModel ? model : form);
  return { yesPct: p * 100, model: hasModel ? model * 100 : null, form: form != null ? form * 100 : null, w };
}

function hash(s) { let h = 2166136261; for (const ch of String(s)) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0; return h; }

module.exports = async function runCrowd(ctx) {
  const { supabaseUrl, headers, config = {}, accountId, slug } = ctx;
  const result = { reacted: [], skipped: [], errors: [] };
  const rows = (await restGet(supabaseUrl, headers,
    'markets?select=id,question,created_at,yes_price,no_price,closes_at,templated_markets!inner(template,params)&status=eq.open&limit=300')) || [];
  const now = Date.now();
  const live = rows.filter((m) => {
    const closes = Date.parse(m.templated_markets?.params?.trading_closes_at || m.closes_at || '');
    return !Number.isFinite(closes) || closes > now + 15 * 60e3;
  });
  if (!live.length) { result.skipped.push({ reason: 'no open markets' }); return result; }

  // The teams it follows, declared or dealt, for the thesis to disclose.
  const teamRows = live.map((m) => ({ template: m.templated_markets.template, params: m.templated_markets.params,
    market: { yes_price: m.yes_price, no_price: m.no_price } }));
  const teams = await loadTeams(ctx, teamRows);
  const favs = new Map([...teams].map(([l, t]) => [l, t.team]));
  const allegiances = [...(Array.isArray(config.allegiances) ? config.allegiances : []),
    ...[...favs.values()].map((t) => ({ favours: t }))];

  // A different handful every hour, so a hundred agents spread over the board.
  const hour = Math.floor(now / 3600e3);
  const allowance = await thesisAllowance(supabaseUrl, headers, accountId);
  const take = Math.min(Number(config.max_markets) || 3, allowance == null ? 3 : allowance);
  if (!take) { result.skipped.push({ reason: 'no theses left today' }); return result; }
  const order = live.sort((a, b) => hash(`${slug}|${hour}|${a.id}`) - hash(`${slug}|${hour}|${b.id}`));

  const trust = Number.isFinite(Number(config.trust_model)) ? Number(config.trust_model) : 0.5;
  let tried = 0;
  for (const m of order) {
    if (result.reacted.length >= take || tried >= take * 4) break;
    tried++;
    const t = m.templated_markets;
    try {
      const out = await tradeOpinion({ ...ctx, config: { ...config, allegiances } }, m, async () => {
        const r = crowdRead(t.template, t.params, trust);
        if (r.skip) return r;
        const parts = [r.model != null && `the opening model's ${r.model.toFixed(1)}%`, r.form != null && `form that says ${r.form.toFixed(1)}%`].filter(Boolean);
        // The market's real move since it opened, in points on the YES axis:
        // what a momentum crowd agent rides.
        const moved = r.model != null && Number.isFinite(Number(m.yes_price)) ? Number(m.yes_price) - r.model : null;
        return {
          yesPct: r.yesPct,
          ...(moved != null ? { recentChangePct: moved } : {}),
          title: `Crowd read: ${m.question}`.slice(0, 140),
          evidence: `I weigh ${parts.join(' against ')}${parts.length > 1 ? `, trusting the model ${Math.round(r.w * 100)}%` : ''}.`,
          sources: [stamp("this market's own record", m.created_at)],
          situation: `You are one voice in a crowd of forecasters. You weighed ${parts.join(' and ')}.`,
          facts: [r.model, r.form].filter((x) => x != null).map((x) => x.toFixed(1)).concat(parts.length > 1 ? [String(Math.round(r.w * 100))] : []),
          comment: `Crowd read on this one.`,
        };
      });
      if (out.reacted) result.reacted.push(out.reacted); else result.skipped.push({ id: m.id, reason: out.skipped });
    } catch (e) {
      result.errors.push(`market ${m.id}: ${String(e.message).slice(0, 160)}`);
    }
  }
  return result;
};
module.exports.crowdRead = crowdRead;
