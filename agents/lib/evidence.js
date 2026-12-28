'use strict';
// What a model agent is shown about a market: only figures the market itself
// publishes in its params, so anyone can check them.
//
// Each figure carries where it came from and when (provenance.js): the market's
// own record, at the time it opened, or the clock, now. A market that does not
// say when it was made therefore gives the model nothing it may cite.
//
// The opening probability is left out on purpose. It is the price the market
// opened at, so a model shown it hands it back as its own view. What it was
// worked out FROM is shown instead (a price and its daily movement, a rate, a
// count of past days), and a market that publishes nothing but its opening
// price is skipped: there is nothing there to form a view from.

const { stamp, figures, usable } = require('./provenance');

const formPct = (rec) => {
  const m = String(rec || '').match(/^(\d+)\s*\/\s*(\d+)$/);
  return m && Number(m[2]) >= Number(m[1]) ? { won: Number(m[1]), played: Number(m[2]) } : null;
};

const num = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
const tidy = (v, dp = 1) => Number(Number(v).toFixed(dp));

// Pure: what each kind of market was opened from, as a sentence and its
// figures. Wording matches what each factory stored when it opened.
function openedFrom(template, p) {
  const spot = num(p.spot_at_creation); const vol = num(p.daily_volatility);
  const bar = num(p.threshold); const looks = num(p.looks); const days = num(p.horizon_days);
  if (spot != null && vol != null && bar != null && p.direction) {
    const move = tidy(vol * 100);
    return { line: `The price was ${spot} when the market opened, and it usually moves about ${move}% in a day. YES needs it ${p.direction} ${bar}.`,
      facts: [spot, move, bar], evidence: { price_at_open: spot, daily_move_pct: move, threshold: bar, direction: p.direction } };
  }
  if (num(p.projected_value) != null && num(p.projected_sd) != null && bar != null && p.direction) {
    const mid = tidy(p.projected_value, 2); const sd = tidy(p.projected_sd, 2);
    return { line: `Its recent trend points to ${mid}, give or take ${sd}. YES needs it ${p.direction} ${bar}.`,
      facts: [mid, sd, bar], evidence: { projected: mid, spread: sd, threshold: bar, direction: p.direction } };
  }
  if (num(p.consensus_c) != null && num(p.spread_c) != null && bar != null && p.direction) {
    const mid = tidy(p.consensus_c); const sd = tidy(p.spread_c);
    return { line: `When the market opened, weather models put the maximum at ${mid}C, give or take ${sd}C. YES needs it ${p.direction} ${bar}C.`,
      facts: [mid, sd, bar], evidence: { forecast_c: mid, spread_c: sd, threshold: bar, direction: p.direction } };
  }
  if (num(p.lambda_per_window) != null && bar != null) {
    const rate = tidy(p.lambda_per_window);
    return { line: `The recent average is ${rate} over a period this long. YES needs at least ${bar}.`,
      facts: [rate, bar], evidence: { average: rate, threshold: bar } };
  }
  if (num(p.baseline_count) != null && bar != null) {
    const base = num(p.baseline_count);
    return { line: `There were ${base} articles over a period this long before the market opened. YES needs at least ${bar}.`,
      facts: [base, bar], evidence: { baseline: base, threshold: bar } };
  }
  if (template === 'ai_leaderboard_leader' && num(p.held) != null && looks && days) {
    return { line: `Over the last year, whoever was first was still first ${days} days later on ${p.held} of ${looks} days checked.`,
      facts: [days, Number(p.held), looks], evidence: { held: Number(p.held), looks, days } };
  }
  if (num(p.reached) != null && num(p.target_score) != null && looks && days) {
    const now = Math.floor(Number(p.score_at_open));
    return { line: `The best score was about ${now} when the market opened, and YES needs ${p.target_score}. Over the last year the score rose by that much within ${days} days on ${p.reached} of ${looks} days checked.`,
      facts: [now, Number(p.target_score), days, Number(p.reached), looks],
      evidence: { score_at_open: now, target: Number(p.target_score), reached: Number(p.reached), looks, days } };
  }
  return null;
}

// Pure. Returns { skip } or { evidenceLines, facts, evidence, title }.
function marketEvidence(market) {
  const t = market?.templated_markets || {};
  const p = t.params || {};
  const lines = [`Question: ${market?.question}`];
  const facts = [];
  const evidence = { template: t.template || null };
  const record = stamp("this market's own record", market?.created_at || null);

  const from = openedFrom(t.template, p);
  if (from) { lines.push(from.line); facts.push(...from.facts); Object.assign(evidence, from.evidence); }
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
  let cited = facts.filter((x) => Number.isFinite(Number(x)));
  if (cited.length === 0) return { skip: 'the market publishes nothing but its opening price, so there is nothing to form a view from' };
  // A figure from the opening goes stale, so say how long is left.
  let clock = [];
  const hours = Math.round((Date.parse(market.closes_at || '') - Date.now()) / 3600e3);
  if (from && hours >= 1 && hours <= 72) {
    lines.push(`About ${hours} hour${hours === 1 ? '' : 's'} remain${hours === 1 ? 's' : ''}.`);
    clock = figures([hours], stamp("this market's closing time")); evidence.hours_left = hours;
  }
  // The question is shown to the model too, so its figures ("in 24 hours", a
  // date) may be repeated. They are not evidence: a reason still has to quote a fact.
  cited = usable([...figures(cited, record), ...clock]);
  if (!cited.some((f) => f.source === record.source)) return { skip: 'the market does not say when its figures were recorded, so none may be cited' };
  const quotable = String(market?.question || '').match(/\d[\d,]*(?:\.\d+)?/g) || [];
  return { evidenceLines: lines, facts: cited, quotable, evidence, title: `Model call: ${market.question}` };
}

module.exports = { marketEvidence };
