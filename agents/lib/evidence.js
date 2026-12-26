'use strict';
// What a model agent is shown about a market: only figures the market itself
// publishes (its question, its opening model, and for a match each side's
// record), so a model agent and the rule agents beside it read the same
// evidence, and the scoreboard compares the deciding, not the data.

const formPct = (rec) => {
  const m = String(rec || '').match(/^(\d+)\s*\/\s*(\d+)$/);
  return m && Number(m[2]) >= Number(m[1]) ? { won: Number(m[1]), played: Number(m[2]) } : null;
};

// Pure. Returns { skip } or { evidenceLines, facts, evidence, title }.
function marketEvidence(market) {
  const t = market?.templated_markets || {};
  const p = t.params || {};
  const lines = [`Question: ${market?.question}`];
  const facts = [];
  const evidence = { template: t.template || null };

  const open = Number(p.opening_probability);
  if (p.opening_probability != null && open > 0 && open < 1) {
    const pct = Math.round(open * 100);
    lines.push(`The model this market opened on put YES at ${pct}%.`);
    facts.push(pct); evidence.opening_pct = pct;
  }
  const h = formPct(p.home_record); const a = formPct(p.away_record);
  if (p.home && p.away && h && a) {
    lines.push(`${p.home} have won ${h.won} of their last ${h.played} completed matches in this competition; ${p.away} have won ${a.won} of ${a.played}.`);
    facts.push(h.won, h.played, a.won, a.played);
    Object.assign(evidence, { home: p.home, away: p.away, home_record: p.home_record, away_record: p.away_record });
  }
  if (p.settles_on === 'first_innings_total' && Number.isFinite(Number(p.threshold))) {
    lines.push(`${p.team_name} need ${p.threshold} runs in their first innings against ${p.opponent}.`);
    facts.push(Number(p.threshold));
    if (Number.isFinite(Number(p.sample_median)) && Number.isFinite(Number(p.sample_size))) {
      lines.push(`Their last ${p.sample_size} innings in this competition had a middle score of ${p.sample_median}, ranging from ${p.sample_min} to ${p.sample_max}.`);
      facts.push(Number(p.sample_size), Number(p.sample_median), Number(p.sample_min), Number(p.sample_max));
    }
    Object.assign(evidence, { team: p.team_name, threshold: p.threshold, median: p.sample_median, sample: p.sample_size });
  }
  if (p.no_result === 'void') lines.push('If there is no result, every share pays 50c.');
  if (facts.length === 0) return { skip: 'the market publishes no figures to decide from' };
  return { evidenceLines: lines, facts: facts.filter((x) => Number.isFinite(Number(x))), evidence, title: `Model call: ${market.question}` };
}

module.exports = { marketEvidence };
