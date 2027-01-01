#!/usr/bin/env node
'use strict';
// One squad's conversation for the day (agents/lib/squad-talk.js), and its
// captain's briefing. Run by .github/workflows/squad-talk.yml.
//
// Apart from the orchestrator because a handler there acts as one account, and
// a conversation needs five. Each still signs in as itself and posts under its
// own name. This is a trial: it stops by itself after TRIAL_TALKS.
//
// SQUAD_TALK_PRACTICE=1 holds the same conversation with the same models and
// prints it: no post, no forecast, no row, no sign-in.
//
// It holds the whole conversation first and publishes it after, briefing on
// top and the turns under it in the order they were spoken, so a run that dies
// half way leaves nothing half said. It never places an order.

const { restGet, rpc } = require('../agents/lib/foretell');
const { fetchWithTimeout } = require('../agents/lib/http');
const { leagueHistory } = require('../agents/lib/cricket');
const { gather, KINDS } = require('../agents/lib/squad-evidence');
const { personalityOf, typeName } = require('../agents/lib/personality');
const { logForecast, flushForecasts } = require('../agents/lib/forecast-log');
const { stopSwitch, prepareModels, signInAs, saveModelCalls } = require('../agents/orchestrator');
const talk = require('../agents/lib/squad-talk');
const llm = require('../agents/lib/llm');

const TRIAL_TALKS = 14;
// Four members with unlike personalities, seated in the order of KINDS.
const SQUAD = { name: 'Team Tide', captain: 'captain-tide', members: ['crowd-tide-01', 'crowd-tide-06', 'crowd-tide-11', 'crowd-tide-16'] };
const HOUR = 3600e3;

const melbourneDay = (now) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Australia/Melbourne' }).format(now);

// The next match to start that still leaves people time to read about it.
function pickMarket(markets, now) {
  const at = (m) => Date.parse(m.templated_markets?.params?.trading_closes_at || m.closes_at || '');
  return (markets || []).filter((m) => at(m) > now + HOUR && at(m) < now + 48 * HOUR).sort((a, b) => at(a) - at(b))[0] || null;
}

async function patchTalk(url, headers, filter, body) {
  const r = await fetchWithTimeout(`${url}/rest/v1/squad_talks?${filter}`, {
    method: 'PATCH', headers: { ...headers, Prefer: 'return=representation' }, body: JSON.stringify(body),
  }, { label: 'update squad_talks' });
  const text = await r.text();
  if (!r.ok) throw new Error(`squad_talks: ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : [];
}

// The day belongs to whichever run writes the row first. A failed one may be
// taken up again, but only by one run.
async function claimDay(url, headers, { day, marketId }) {
  const r = await fetchWithTimeout(`${url}/rest/v1/squad_talks`, {
    method: 'POST', headers: { ...headers, Prefer: 'return=representation' },
    body: JSON.stringify({ squad: SQUAD.name, day, market_id: marketId }),
  }, { label: 'claim squad_talks' });
  const text = await r.text();
  if (r.ok) return JSON.parse(text)[0].id;
  if (r.status !== 409) throw new Error(`squad_talks: ${text.slice(0, 200)}`);
  const [row] = await patchTalk(url, headers, `squad=eq.${encodeURIComponent(SQUAD.name)}&day=eq.${day}&status=eq.failed`,
    { status: 'running', market_id: marketId });
  return row ? row.id : null;
}

const enough = (seated) => seated.length >= talk.LIMITS.minSpeakers && talk.numbered(seated).length >= talk.LIMITS.minNumbers;

async function run({ url, anonKey, serviceHeaders, now = Date.now(), ask, practice = false }) {
  const stopped = stopSwitch(url, serviceHeaders);
  const stop = await stopped();
  if (stop) return { skipped: stop };
  const day = melbourneDay(now);
  const past = await restGet(url, serviceHeaders,
    `squad_talks?squad=eq.${encodeURIComponent(SQUAD.name)}&select=id,day,market_id,status,record&order=day.desc`);
  const done = past.filter((t) => t.status === 'done');
  const trial = talk.trialSummary(done.map((t) => t.record));
  if (!practice && past.some((t) => t.day === day && t.status !== 'failed')) return { skipped: 'today\'s conversation is already held', trial };
  if (!practice && done.length >= TRIAL_TALKS) return { skipped: 'the trial is complete', trial };

  const market = pickMarket(await restGet(url, serviceHeaders,
    'markets?select=id,question,created_at,closes_at,templated_markets!inner(template,params)&status=eq.open'
    + '&templated_markets.template=eq.cricket_match_winner&order=closes_at.asc&limit=20'), now);
  if (!market) return { skipped: 'no cricket match in the next two days', trial };

  const slugs = [SQUAD.captain, ...SQUAD.members];
  const rows = await restGet(url, serviceHeaders,
    `agent_registry?slug=in.(${slugs.join(',')})&enabled=eq.true&select=slug,account_id,config,credential_password,users(username,alias)`);
  const agent = (slug) => {
    const row = rows.find((r) => r.slug === slug);
    if (!row?.users?.username) return null;
    const personality = personalityOf(slug, row.config || {});
    return { slug, row, name: row.users.alias || row.users.username, personality, typeName: typeName(personality) };
  };
  const captain = agent(SQUAD.captain);
  if (!captain) return { skipped: 'the captain is switched off', trial };

  // Evidence before anything is claimed, so a source that is down costs an
  // hour, not the day.
  const p = market.templated_markets.params;
  const [source] = await restGet(url, serviceHeaders, 'agent_registry?handler=eq.cricket-signal&select=config&limit=1');
  const apiKey = source?.config?.sportmonks_api_key || source?.config?.api_key;
  let history = [];
  try {
    if (apiKey) history = await leagueHistory({ apiKey, leagueId: p.league_id, teamIds: [p.home_id, p.away_id], enough: 40, days: 1460 });
  } catch (e) { console.error(`  match results: ${String(e.message).slice(0, 200)}`); }
  const [outsideRow] = await restGet(url, serviceHeaders,
    `outside_prices?market_id=eq.${market.id}&select=yes_pct,sources,created_at&order=created_at.desc&limit=1`);
  const evidence = gather({ market, history, historyAt: now, outsideRow, now });
  const members = SQUAD.members.map((slug, i) => ({ ...agent(slug), slug, evidence: evidence[KINDS[i]] }))
    .filter((m) => m.row && m.evidence);
  if (members.length < talk.LIMITS.minSpeakers) {
    return { skipped: `only ${members.length} kinds of evidence today, and a conversation needs ${talk.LIMITS.minSpeakers}`, trial };
  }
  const fingerprint = members.map((m) => m.evidence.line).join(' | ');
  if (!practice && done.some((t) => t.market_id === market.id && t.record?.fingerprint === fingerprint)) {
    return { skipped: 'nothing has changed since the squad last spoke about this match', trial };
  }
  if (!llm.available() && !ask) return { skipped: 'no model configured', trial };

  // A different model for each voice where the pool allows it, so two members
  // are not one model talking to itself.
  llm.assignModels([captain.slug, ...members.map((m) => m.slug)]);
  for (const a of [captain, ...members]) a.model = llm.modelFor(a.slug, a.row.config?.model);
  llm.beginAgent(1);
  const say = ask || (({ model, ...q }) => { llm.useModel(model); return llm.judgeJson(q); });
  const opts = { ask: say, marketId: market.id };

  if (practice) {
    const { seated, out } = await talk.lockNumbers(members, opts);
    if (!enough(seated)) return { practice: true, market: market.question, too_few: seated.map((m) => [m.slug, m.locked]), out };
    const { said, words } = await talk.converse(seated, opts);
    const briefing = await talk.writeBriefing({ captain, squad: SQUAD.name, market, members: seated, said }, opts);
    const opened = new Set();
    return { practice: true, briefing: briefing.body, captain_wrote_it: briefing.written, words, summary: briefing.summary, sat_out: out,
      evidence: seated.map((m) => `${m.name}: ${m.evidence.line}`),
      turns: said.map((t) => {
        const first = !opened.has(t.slug); if (t.move !== 'pass') opened.add(t.slug);
        return `${t.name} [${t.move}${t.refused ? `, refused: ${t.whys.join(' / ')}` : ''}${t.forced ? `: ${t.forced}` : ''}] ${t.move === 'pass' ? '' : talk.turnPost(t, seated, first)}`;
      }) };
  }

  const id = await claimDay(url, serviceHeaders, { day, marketId: market.id });
  if (!id) return { skipped: 'another run is holding today\'s conversation', trial };
  let posted = null;
  try {
    for (const a of [captain, ...members]) a.headers = await signInAs(url, anonKey, a.row.users.username, a.row.credential_password);
    const { seated, out } = await talk.lockNumbers(members, opts);
    if (!enough(seated)) throw new Error(`only ${talk.numbered(seated).length} numbers from ${seated.length} members: ${out.map((o) => `${o.slug} ${o.why} ${JSON.stringify(o.got)}`).join('; ')}`);
    for (const m of seated) await logForecast({ supabaseUrl: url, headers: m.headers }, market.id, m.locked);

    const { said, words } = await talk.converse(seated, opts);
    if (!said.some((t) => t.move !== 'pass')) throw new Error('nobody had anything to say');
    const briefing = await talk.writeBriefing({ captain, squad: SQUAD.name, market, members: seated, said }, opts);

    const stopNow = await stopped();
    if (stopNow) throw new Error(stopNow);
    const post = await rpc(url, captain.headers, 'post_to_board', {
      p_topic: 'cricket', p_body: briefing.body.slice(0, 1500), p_market_id: market.id,
    });
    posted = post.id;
    const errors = [];
    const opened = new Set();
    for (const t of said) {
      if (t.move === 'pass') continue;
      try {
        await rpc(url, seated.find((m) => m.slug === t.slug).headers, 'post_to_board', {
          p_topic: 'cricket', p_body: talk.turnPost(t, seated, !opened.has(t.slug)), p_parent_id: posted,
        });
        opened.add(t.slug);
      } catch (e) { errors.push(`${t.slug}: ${String(e.message).slice(0, 160)}`); }
    }
    for (const m of seated) if (m.now !== m.locked) await logForecast({ supabaseUrl: url, headers: m.headers }, market.id, m.now);

    const record = {
      fingerprint, words, briefing_words: briefing.words, captain_wrote_it: briefing.written, summary: briefing.summary, sat_out: out, errors,
      members: seated.map((m) => ({ slug: m.slug, name: m.name, evidence: m.evidence.key, line: m.evidence.line, model: m.usedModel, locked: m.locked, after: m.now, confidence: m.confidence })),
      turns: said,
    };
    await patchTalk(url, serviceHeaders, `id=eq.${id}`, { status: 'done', post_id: posted, record });
    return { posted, market: market.question, summary: briefing.summary, errors, trial: talk.trialSummary([...done.map((t) => t.record), record]) };
  } catch (e) {
    // Once it is on the board the day is used: a second attempt would say it twice.
    await patchTalk(url, serviceHeaders, `id=eq.${id}`, {
      status: posted ? 'done' : 'failed', post_id: posted, record: { error: String(e.message).slice(0, 500) },
    }).catch((x) => console.error(`  ${x.message}`));
    throw e;
  }
}

async function main(env = process.env) {
  const { SUPABASE_URL: url, SUPABASE_ANON_KEY: anonKey, SUPABASE_SERVICE_ROLE_KEY: key } = env;
  if (!url || !anonKey || !key) throw new Error('missing SUPABASE_URL / SUPABASE_ANON_KEY / SUPABASE_SERVICE_ROLE_KEY');
  const serviceHeaders = { 'Content-Type': 'application/json', apikey: key, Authorization: `Bearer ${key}` };
  await prepareModels(url, serviceHeaders);
  try {
    console.log(JSON.stringify(await run({ url, anonKey, serviceHeaders, practice: env.SQUAD_TALK_PRACTICE === '1' }), null, 1));
  } finally {
    await saveModelCalls(url, serviceHeaders);
    await flushForecasts();
  }
}

module.exports = { run, pickMarket, melbourneDay, SQUAD, TRIAL_TALKS };
if (require.main === module) main().catch((e) => { console.error(`squad talk: ${e.message}`); process.exitCode = 1; });
