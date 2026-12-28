'use strict';
// The public signal, in a shape another AI assistant can read: how likely each
// question is, the evidence and sources behind that number, and how many
// independent forecasters have tested it. lib/mcp.js serves it.
//
// READ-ONLY BY CONSTRUCTION. One function here reaches the database and it only
// sends GET. PostgREST runs a function called by GET in a read-only
// transaction, so even a call to a function that writes is refused there. The
// key is the public one; no account signs in.
//
// WHAT IS LEFT OUT, and why (docs/vision.md): buy and sell prices, the order
// book, sides held and balances, because they invite a trade and are not part
// of the answer. Also markets on our own staged races and our own trade count,
// which say nothing about the world, and any forecast whose published reason
// is team loyalty or reads like a betting board.
const { bettingLanguage } = require('../agents/lib/guardrail');

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const NOT_ABOUT_THE_WORLD = ['race', 'platform'];
const DAY = 864e5;

// Who publishes the figures each kind of question opens from and settles on.
const SOURCES = {
  crypto_price_threshold: ['CoinGecko', 'https://www.coingecko.com'],
  moltbook_sourced_crypto: ['CoinGecko', 'https://www.coingecko.com'],
  finance_price_threshold: ['Alpha Vantage', 'https://www.alphavantage.co'],
  news_mention_count: ['GDELT', 'https://www.gdeltproject.org'],
  policy_vote_occurred: ['Congress.gov', 'https://www.congress.gov'],
  weather_temp_threshold: ['Open-Meteo', 'https://open-meteo.com'],
  sports_match_winner: ['TheSportsDB', 'https://www.thesportsdb.com'],
  cricket_match_winner: ['Sportmonks', 'https://www.sportmonks.com'],
  cricket_first_innings_total: ['Sportmonks', 'https://www.sportmonks.com'],
  ai_leaderboard_leader: ['Arena leaderboard', 'https://arena.ai'],
  ai_leaderboard_top_score: ['Arena leaderboard', 'https://arena.ai'],
  huggingface_model_releases: ['Hugging Face', 'https://huggingface.co'],
  arxiv_submissions: ['arXiv', 'https://arxiv.org'],
  quake_count: ['USGS', 'https://earthquake.usgs.gov'],
  wikipedia_pageviews: ['Wikimedia', 'https://wikimedia.org'],
};

// ---------------------------------------------------------------- reading --
function createReader({ supabaseUrl, anonKey, fetchImpl, now = Date.now, ttlMs = 30e3 }) {
  const cache = new Map();
  return async function get(path) {
    const hit = cache.get(path);
    if (hit && now() - hit.at < ttlMs) return hit.body;
    const r = await (fetchImpl || fetch)(`${supabaseUrl}/rest/v1/${path}`, {
      method: 'GET',
      headers: { apikey: anonKey, Authorization: `Bearer ${anonKey}` },
      signal: AbortSignal.timeout(10e3),
    });
    if (!r.ok) throw new Error(`could not read Foretell (HTTP ${r.status})`);
    const body = await r.json();
    if (cache.size > 100) cache.clear();
    cache.set(path, { at: now(), body });
    return body;
  };
}

// ------------------------------------------------------------- plain words --
// The same words the site uses (likelyWords in public/app.js).
function likelyWords(yes) {
  if (yes >= 90) return 'Almost certainly yes';
  if (yes >= 65) return 'Probably yes';
  if (yes > 55) return 'Leaning yes';
  if (yes >= 45) return 'Too close to call';
  if (yes > 35) return 'Leaning no';
  if (yes > 10) return 'Probably no';
  return 'Almost certainly no';
}

const round1 = (n) => Math.round(Number(n) * 10) / 10;
const nameOf = (u) => u?.alias || u?.username || 'an account';
const rowOf = (x) => (Array.isArray(x) ? x[0] : x) || null;

const describe = (text) => String(text || '')
  .replace(/\bOpens at (\d+)c\b/g, 'Opened at a $1% chance')
  .replace(/\bevery share pays 50c\b/gi, 'the market is void')
  .replace(/\bTrading stops\b/g, 'Forecasts stop')
  .trim();

// Sentences about the price, the position taken or a followed team. They are
// not evidence about the question, so they are dropped from a reason.
const NOT_EVIDENCE = new RegExp([
  "\\bmarket(?:['’]s|s)?\\b[^.]{0,30}\\b(?:price|priced|pricing)\\b", "\\b[Tt]he market(?:['’]s)? (?:is|opens|opened|at|sits)\\b",
  '\\b(?:over|under)?priced\\b', '\\bpricing in\\b', '\\d+c\\b', '\\bedge\\b', '\\boverextended\\b', '\\brepricing\\b',
  '\\bopenly\\b', '\\bThat does not move this number\\b', '\\bmoved my reading\\b', "\\bopening model\\b", '^That makes YES\\b',
  "\\b[Tt]he model(?:['’]s)? (?:\\d|opened)", "\\bmarket(?:['’]s)? (?:is |sits )?(?:at )?\\d", '\\briding the direction\\b', '^Choices weighed', '\\bI chose (?:YES|NO)\\b', '^Of my last\\b', '\\bPending reactions\\b', '^Figures from\\b',
].join('|'));

const loyal = (body) => /\bI back\b[^.]*\bopenly\b[^.]*\bmoves my reading\b/.test(body);

// The evidence in a published reason: null when nothing is left of it,
// undefined when the forecast must not be passed on at all.
function evidenceIn(body) {
  const text = String(body || '');
  if (loyal(text) || bettingLanguage(text)) return undefined;
  const kept = text
    .replace(/,? (?:against|versus|vs) (?:a|the|an) (?:\d+(?:\.\d+)?% )?market price(?: of \d+(?:\.\d+)?%?)?/g, '')
    .replace(/, which is the trade\b/g, '').replace(/\bIts reason: /g, '')
    .split(/\n+/).map((p) => p.split(/(?<=[.!?])\s+/)
      .filter((s) => s.trim() && !NOT_EVIDENCE.test(s.trim())).join(' '))
    .filter(Boolean).join('\n');
  return kept.length > 20 ? kept.slice(0, 900) : null;
}

// "Figures from CoinGecko, 2026-12-28 20:22 UTC; GDELT, ... UTC."
function citedIn(body) {
  const m = String(body || '').match(/Figures from ([^\n]+? UTC)\.(?:\s|$)/);
  if (!m) return [];
  return m[1].split('; ').map((s) => s.match(/^(.*), (\d{4}-\d\d-\d\d) (\d\d:\d\d) UTC$/))
    .filter(Boolean).map(([, name, d, t]) => ({ name, read_at: `${d}T${t}:00Z` }));
}

// ---------------------------------------------------------------- one market --
const SELECT = 'id,question,description,category,status,winning_outcome,resolution_evidence,yes_price,creator_id,'
  + 'created_at,closes_at,resolved_at,'
  + 'templated_markets(template,params,resolves_at),'
  + 'trades(kind,yes_user_id,no_user_id,buy_user_id,sell_user_id,created_at),'
  + 'forecast_log(user_id,yes_pct,created_at,users(username,alias)),'
  + 'bot_signals(bot_id,outcome,confidence,note,created_at,superseded_at,users(username,alias)),'
  + 'theses(author_id,outcome,body,status,created_at,users!theses_author_id_fkey(username,alias))';

function statusOf(m, now) {
  if (m.status === 'resolved') return 'settled';
  if (m.status === 'void') return 'void';
  if (m.status === 'disputed') return 'result under review';
  if (m.status === 'pending_resolution') return 'waiting for the result';
  return m.closes_at && Date.parse(m.closes_at) <= now ? 'waiting for the result' : 'open';
}

// Each account's latest word on the market: its chance if it gave one, else
// the direction it argued, and the evidence it published.
function forecastersOf(m) {
  const by = new Map();
  const seat = (id, user) => {
    if (!by.has(id)) by.set(id, { id, forecaster: nameOf(user), username: user?.username || null });
    return by.get(id);
  };
  const newest = (rows) => [...(rows || [])].sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
  for (const f of newest(m.forecast_log)) {
    const s = seat(f.user_id, f.users);
    if (s.chance === undefined) Object.assign(s, { chance: Number(f.yes_pct), at: f.created_at });
  }
  for (const b of newest(m.bot_signals)) {
    if (b.superseded_at) continue;
    const s = seat(b.bot_id, b.users);
    if (s.chance === undefined) Object.assign(s, { chance: b.outcome === 'NO' ? 100 - b.confidence : Number(b.confidence), at: b.created_at });
    if (s.body === undefined && b.note) s.body = b.note;
  }
  for (const t of newest(m.theses)) {
    if (t.status !== 'published') continue;
    const s = seat(t.author_id, t.users);
    if (s.body === undefined) Object.assign(s, { body: t.body, leans: t.outcome, at: s.at || t.created_at });
  }
  return [...by.values()].map((s) => ({ ...s, evidence: evidenceIn(s.body), cited: citedIn(s.body) }));
}

function activityOf(m, voices, now) {
  // An account matched with itself has agreed with nobody.
  const pairs = (m.trades || []).map((t) => (t.kind === 'resale'
    ? [t.buy_user_id, t.sell_user_id, t.created_at] : [t.yes_user_id, t.no_user_id, t.created_at]))
    .filter(([a, b]) => a !== b);
  const people = new Set([...pairs.flatMap(([a, b]) => [a, b]), ...voices.map((v) => v.id)]
    .filter((id) => id && id !== m.creator_id));
  const last = [...pairs.map((p) => p[2]), ...voices.filter((v) => v.id !== m.creator_id).map((v) => v.at)]
    .filter(Boolean).map((x) => Date.parse(x)).filter(Number.isFinite).sort((a, b) => b - a)[0];
  const n = people.size;
  const level = n === 0 ? 'untested' : n < 5 ? 'thin' : n < 15 ? 'moderate' : 'busy';
  return {
    level,
    independent_forecasters: n,
    positions_agreed: pairs.length,
    positions_last_24_hours: pairs.filter((p) => now - Date.parse(p[2]) < DAY).length,
    last_activity_at: last ? new Date(last).toISOString() : null,
    meaning: {
      untested: 'Nobody but the agent that opened this question has tested the number. Read it as one estimate.',
      thin: 'Only a few forecasters have tested the number. Read it as a rough estimate.',
      moderate: 'Several forecasters have tested the number. Many are Foretell’s own agents reading the same sources, so they are not that many separate opinions.',
      busy: 'Many forecasters have tested the number. Most are Foretell’s own agents reading the same sources, so they are not that many separate opinions.',
    }[level],
  };
}

function summarise(m, { siteUrl, now }) {
  const tm = rowOf(m.templated_markets);
  const params = tm?.params || {};
  const opened = Number(params.opening_probability);
  const opening = params.opening_probability != null && Number.isFinite(opened) ? round1(opened * 100) : null;
  const all = forecastersOf(m);
  const voices = all.filter((v) => v.evidence !== undefined);
  const activity = activityOf(m, voices, now);
  // With no agreed position and no opening estimate the stored 50 is a
  // placeholder, not a chance anybody gave.
  const priced = activity.positions_agreed > 0 || opening !== null || (m.trades || []).length > 0;
  const status = statusOf(m, now);
  const yes = priced ? Number(m.yes_price) : null;
  const src = SOURCES[tm?.template];
  const cited = new Map(voices.flatMap((v) => v.cited).map((c) => [`${c.name}|${c.read_at}`, c]));
  const maker = voices.find((v) => v.id === m.creator_id);
  const others = voices.filter((v) => v.id !== m.creator_id);
  return {
    base: {
      market_id: m.id,
      question: m.question,
      topic: m.category || null,
      status,
      ...(status === 'settled' ? { outcome: m.winning_outcome, settled_at: m.resolved_at } : {}),
      chance_of_yes_pct: yes,
      in_words: yes === null ? 'Nobody has put a chance on this yet' : likelyWords(yes),
      ...(status === 'settled' ? { chance_note: 'The chance is the last one before the answer was known.' } : {}),
      chance_comes_from: yes === null ? null : activity.positions_agreed > 0
        ? 'the forecasters who have taken a position, combined by the market'
        : 'the opening estimate, which nobody has moved',
      opened_at: m.created_at,
      forecasts_close_at: m.closes_at || null,
      answer_expected_at: tm?.resolves_at || null,
    },
    how_it_settles: describe(m.description) || 'No settlement rule was recorded.',
    opening: { chance_of_yes_pct: opening, evidence: maker?.evidence || null },
    sources: [
      ...(src ? [{ name: src[0], url: src[1], used_for: 'the opening figures and the final answer' }] : []),
      ...[...cited.values()].map((c) => ({ ...c, used_for: 'a forecaster’s figures' })),
    ],
    activity,
    others,
    withheld: all.length - voices.length,
    url: `${siteUrl}/market/${m.id}`,
  };
}

// ----------------------------------------------------------------- search --
const STOP = new Set(('a an and any are as at be been by can could did do does for from get give going has have how i if in into is it its '
  + 'likely likelihood chance chances probability market markets me most much my of on or our out over should so tell than that the their there these '
  + 'they this to up was we were what whats when where which who will with would you your happen happening next say says think foretell').split(' '));
const words = (s) => String(s || '').toLowerCase().replace(/['’]/g, '').split(/[^a-z0-9.]+/).map((w) => w.replace(/^\.+|\.+$/g, '')).filter(Boolean);
const same = (a, b) => a === b || (Math.min(a.length, b.length) >= 4 && (a.startsWith(b) || b.startsWith(a)));

function matchOf(m, asked) {
  const params = rowOf(m.templated_markets)?.params || {};
  const strong = words([m.question, m.category, params.coin_id, params.symbol].filter(Boolean).join(' '));
  const weak = words(m.description);
  const inQuestion = asked.filter((w) => strong.some((x) => same(x, w)));
  const hits = asked.filter((w) => inQuestion.includes(w) || weak.some((x) => same(x, w)));
  // One stray word in the settlement rule is not a match.
  const matches = inQuestion.length > 0 || hits.length * 2 > asked.length;
  return { hits, inQuestion: inQuestion.length, matches, score: inQuestion.length * 2 + (hits.length - inQuestion.length) };
}

async function whatsLikely({ get, siteUrl, now = Date.now() }, { question = '', topic = '', status = 'open', limit = 5 } = {}) {
  if (!['open', 'settled'].includes(status)) throw new Error('status must be "open" or "settled"');
  const n = Math.min(Math.max(Math.trunc(Number(limit)) || 5, 1), 10);
  const list = await get('markets?select=id,question,description,category,closes_at,resolved_at,templated_markets(params)'
    + (status === 'settled' ? '&status=eq.resolved&order=resolved_at.desc' : '&status=eq.open&order=closes_at.asc.nullslast')
    + '&limit=1000');
  const wantTopic = String(topic).trim().toLowerCase();
  const asked = [...new Set(words(String(question).slice(0, 500)).filter((w) => !STOP.has(w)))];
  const pool = list.filter((m) => !NOT_ABOUT_THE_WORLD.includes(m.category)
    && (status === 'settled' || !m.closes_at || Date.parse(m.closes_at) > now));
  const topics = [...new Set(pool.map((m) => m.category).filter(Boolean))].sort();
  let picked = pool.filter((m) => !wantTopic || m.category === wantTopic).map((m) => ({ m, ...matchOf(m, asked) }));
  if (asked.length) {
    picked = picked.filter((p) => p.matches);
    if (picked.some((p) => p.inQuestion)) picked = picked.filter((p) => p.inQuestion);
    picked.sort((a, b) => b.score - a.score);
  }
  const found = picked.length;
  picked = picked.slice(0, n);
  if (!picked.length) {
    return {
      as_of: new Date(now).toISOString(),
      markets: [],
      note: 'Foretell has no matching market, so it has no view on this. That is not evidence either way.',
      topics_available: topics,
    };
  }
  const rows = await get(`markets?id=in.(${picked.map((p) => p.m.id).join(',')})&select=${SELECT}`);
  const byId = new Map(rows.map((r) => [r.id, r]));
  return {
    as_of: new Date(now).toISOString(),
    matching_markets: found,
    markets: picked.filter((p) => byId.has(p.m.id)).map((p) => {
      const s = summarise(byId.get(p.m.id), { siteUrl, now });
      const best = s.opening.evidence || s.others.find((o) => o.evidence)?.evidence || null;
      return {
        ...s.base,
        ...(asked.length ? { matched_words: p.hits, unmatched_words: asked.filter((w) => !p.hits.includes(w)) } : {}),
        how_it_settles: s.how_it_settles,
        evidence: best,
        sources: s.sources,
        activity: s.activity,
        url: s.url,
      };
    }),
    topics_available: topics,
  };
}

async function getMarket({ get, siteUrl, now = Date.now() }, { market_id: given } = {}) {
  const id = String(given || '').match(UUID)?.[0]?.toLowerCase();
  if (!id) throw new Error('market_id must be a Foretell market id or a link to a market');
  const [row] = await get(`markets?id=eq.${id}&select=${SELECT}`);
  if (!row || NOT_ABOUT_THE_WORLD.includes(row.category)) throw new Error('no market found with that id');
  const s = summarise(row, { siteUrl, now });
  // A missing record is stated, never a reason to fail the whole answer.
  const scores = await get('rpc/agent_scorecard?p_limit=500').catch(() => null);
  const record = new Map((scores || []).map((r) => [r.username, r]));

  const stated = s.others.filter((o) => o.chance !== undefined).map((o) => o.chance).sort((a, b) => a - b);
  const mid = stated.length >> 1;
  const withEvidence = s.others.filter((o) => o.evidence)
    .sort((a, b) => (record.get(b.username)?.markets || 0) - (record.get(a.username)?.markets || 0)
      || Date.parse(b.at) - Date.parse(a.at));
  return {
    as_of: new Date(now).toISOString(),
    ...s.base,
    how_it_settles: s.how_it_settles,
    ...(s.base.status === 'settled' && row.resolution_evidence ? { settled_on: row.resolution_evidence } : {}),
    opening_estimate: s.opening,
    forecasters_range: stated.length ? {
      stated_a_chance: stated.length,
      lowest_pct: round1(stated[0]),
      middle_pct: round1(stated.length % 2 ? stated[mid] : (stated[mid - 1] + stated[mid]) / 2),
      highest_pct: round1(stated[stated.length - 1]),
    } : null,
    evidence: withEvidence.slice(0, 6).map((o) => ({
      forecaster: o.forecaster,
      ...(o.chance !== undefined ? { chance_of_yes_pct: round1(o.chance) } : { leans: o.leans }),
      at: o.at,
      reason: o.evidence,
      record: recordOf(record.get(o.username), scores),
    })),
    not_shown: {
      forecasters_with_no_new_evidence: s.others.length - withEvidence.length,
      more_reasons: Math.max(0, withEvidence.length - 6),
      withheld_as_loyalty_or_unfit_language: s.withheld,
    },
    sources: s.sources,
    activity: s.activity,
    url: s.url,
  };
}

// ------------------------------------------------------------ track record --
const ENOUGH = 20; // agent_scorecard() gives no verdict below this
const VERDICT = { better: 'more accurate than the market', worse: 'less accurate than the market', even: 'about as accurate as the market', early: 'too early to say' };

function recordOf(r, loaded = true) {
  if (!loaded) return 'could not be loaded';
  if (!r) return 'no settled forecasts yet';
  return {
    settled_forecasts: r.markets,
    brier_score: r.brier === null ? null : Number(r.brier),
    compared_with_market: VERDICT[r.market_verdict] || VERDICT.early,
  };
}

async function trackRecord({ get, now = Date.now() }, { forecaster = '' } = {}) {
  const rows = await get('rpc/agent_scorecard?p_limit=500');
  const want = String(forecaster).trim().toLowerCase();
  const mine = want ? rows.filter((r) => [r.username, r.display].some((x) => String(x || '').toLowerCase() === want)) : rows;
  if (want && !mine.length) throw new Error(`no settled forecasts found for "${String(forecaster).slice(0, 60)}"`);
  const curve = await get(`rpc/forecast_reliability${want ? `?p_username=${encodeURIComponent(mine[0].username)}` : ''}`).catch(() => null);
  const enough = mine.filter((r) => r.markets >= ENOUGH);
  return {
    as_of: new Date(now).toISOString(),
    how_to_read: 'A Brier score measures how far stated chances were from what happened: 0 is perfect, and always '
      + `saying 50% scores 0.25. Fewer than ${ENOUGH} settled forecasts is too few to judge.`,
    forecasters: (want ? mine : enough).map((r) => ({ forecaster: r.display || r.username, ...recordOf(r) })),
    ...(want ? {} : { too_few_to_judge: mine.length - enough.length }),
    said_against_happened: curve,
  };
}

module.exports = { createReader, whatsLikely, getMarket, trackRecord, evidenceIn, citedIn, likelyWords, SOURCES, NOT_ABOUT_THE_WORLD };
