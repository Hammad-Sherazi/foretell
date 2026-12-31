'use strict';
// One kind of evidence for each member of a talking squad (squad-talk.js).
//
// Four copies of the same reading agree because they are the same reading.
// So each member is handed one source, and only that one: what it says about
// the others it has to hear from them. Every figure carries where it came from
// and when (provenance.js). A member whose source has nothing usable sits out.
//
// Pure: the caller does the fetching.

const { marketEvidence } = require('./evidence');
const { firstInningsTotal } = require('./cricket');
const { stamp, figures, usable } = require('./provenance');

const FORM_MATCHES = 5;
const MIN_MEETINGS = 3;
const STALE_MS = 48 * 3600e3;

const paramsOf = (market) => market?.templated_markets?.params || {};
const settled = (history) => (history || [])
  .filter((f) => f.finished && !f.noResult && f.winnerId != null && Date.parse(f.startsAt))
  .sort((a, b) => Date.parse(b.startsAt) - Date.parse(a.startsAt));
// Worked out here, because a model handed "8 of 20" may write "40%", and a
// figure nobody gave it is refused.
const pct = (won, of) => Math.round((100 * won) / of);
const played = (f, id) => [f.homeId, f.awayId].some((x) => String(x) === String(id));
const wins = (list, id) => list.filter((f) => String(f.winnerId) === String(id)).length;

function piece(key, label, market, line, values, source) {
  const facts = usable(figures(values, source));
  return facts.length ? { key, label, question: `Question: ${market.question}`, line, facts } : null;
}

function record(market) {
  const p = paramsOf(market);
  const read = marketEvidence(market);
  if (read.skip) return null;
  const own = read.facts.filter((f) => f.source === "this market's own record");
  const line = read.evidenceLines.find((l) => /completed matches/.test(l));
  if (!line || !own.length) return null;
  const rates = [p.home_record, p.away_record].map((r) => pct(...String(r).split('/').map(Number)));
  return { key: 'record', label: 'the long record', question: read.evidenceLines[0], line: `${line} That is ${rates[0]}% and ${rates[1]}%.`,
    facts: [...own, ...figures(rates, { source: own[0].source, at: own[0].at })] };
}

// Runs are here as well as wins: five results alone are little to go on, and
// the first live agent handed only those said so.
function form(market, history, readAt) {
  const p = paramsOf(market);
  const read = (id) => {
    const last = settled(history).filter((f) => played(f, id)).slice(0, FORM_MATCHES);
    const scored = last.map((f) => firstInningsTotal(f, id));
    return { n: last.length, won: wins(last, id), avg: scored.every((x) => x > 0) ? Math.round(scored.reduce((t, x) => t + x, 0) / scored.length) : null };
  };
  const h = read(p.home_id); const a = read(p.away_id);
  if (h.n < FORM_MATCHES || a.n < FORM_MATCHES) return null;
  const runs = h.avg && a.avg;
  return piece('form', 'recent form', market,
    `In their most recent ${FORM_MATCHES} completed matches in this competition, ${p.home} won ${h.won} (${pct(h.won, FORM_MATCHES)}%) and ${p.away} won ${a.won} (${pct(a.won, FORM_MATCHES)}%).`
    + (runs ? ` In those matches ${p.home} averaged ${h.avg} runs and ${p.away} averaged ${a.avg}.` : ''),
    [FORM_MATCHES, h.won, a.won, pct(h.won, FORM_MATCHES), pct(a.won, FORM_MATCHES), ...(runs ? [h.avg, a.avg] : [])],
    stamp('Sportmonks match results', readAt));
}

function meetings(market, history, readAt) {
  const p = paramsOf(market);
  const met = settled(history).filter((f) => played(f, p.home_id) && played(f, p.away_id));
  if (met.length < MIN_MEETINGS) return null;
  const hw = wins(met, p.home_id);
  return piece('meetings', 'past meetings', market,
    `These two sides have met ${met.length} times in this competition in the matches on record. ${p.home} won ${hw} (${pct(hw, met.length)}%) and ${p.away} won ${met.length - hw} (${pct(met.length - hw, met.length)}%).`,
    [met.length, hw, met.length - hw, pct(hw, met.length), pct(met.length - hw, met.length)], stamp('Sportmonks match results', readAt));
}

// The outside sources' chance with their margin already removed (schema_v118).
// HS: "Keep them as signal for now".
function outside(market, row, now = Date.now()) {
  const pct = Number(row?.yes_pct); const at = Date.parse(row?.created_at || '');
  if (!(pct > 0 && pct < 100) || !(Number(row?.sources) > 0) || !(now - at < STALE_MS)) return null;
  return piece('outside', 'outside forecasts', market,
    `${row.sources} outside sources, averaged, put the chance of YES at ${pct}%.`,
    [Number(row.sources), pct, Math.round(pct)], stamp('outside sources, averaged', at));
}

// In the order the members sit.
const KINDS = ['record', 'form', 'meetings', 'outside'];
function gather({ market, history, historyAt, outsideRow, now }) {
  return {
    record: record(market), form: form(market, history, historyAt),
    meetings: meetings(market, history, historyAt), outside: outside(market, outsideRow, now),
  };
}

module.exports = { gather, KINDS };
