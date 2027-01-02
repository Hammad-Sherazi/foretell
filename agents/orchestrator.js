// agents/orchestrator.js
//
// Reads every enabled row from public.agent_registry, signs in as each
// one (real per-account attribution via auth.uid(), not service-role
// impersonation), and runs its handler module from this directory.
//
// Run from GitHub Actions (see .github/workflows/agents.yml) rather than
// Vercel Cron -- Vercel's free tier caps at 2 cron jobs (already spent on
// the app's own maintenance job) and its per-invocation execution limit
// doesn't scale to looping many agents each making real external API
// calls. GitHub Actions has neither constraint at this project's size.
//
// Required env vars: SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY

const path = require('path');
const { fetchWithRetry, fetchWithTimeout, jsonOrThrow } = require('./lib/http');
const { talkOnBoard, TALKERS } = require('./lib/board');
const { teamPass } = require('./lib/fandom');
const { applyPersonality, personalityOf } = require('./lib/personality');
const { chooseModels, trackRecords, fitForWriting } = require('./lib/model-choice');
const llm = require('./lib/llm');
const { chooseStrategy } = require('./lib/racing');
const { rpc, restGet } = require('./lib/foretell');
const { flushForecasts } = require('./lib/forecast-log');
const {
  compareMigrations, migrationFilesOnDisk, describe, readinessMap, LEDGER_FROM,
} = require('../scripts/check-migrations');

// schema_v66. Returns what it claimed rather than throwing, so a
// cooldown refusal -- which is the ordinary outcome most hours -- reads
// as nothing to do rather than as a failed agent run.
// Sets this agent's car in every race whose strategy window is still
// open. See the call site for why it lives here.
//
// chooseStrategy() is pure and takes no model and no external data --
// everything it needs is on the published grid, and a model here would
// make a strategy unpredictable rather than clever, which is the one
// thing a forecastable race cannot afford.
async function setRaceStrategies(supabaseUrl, headers, agent) {
  const out = { set: [], errors: [] };
  if (!agent || !agent.account_id) return out;
  try {
    const now = new Date().toISOString();
    const races = await restGet(supabaseUrl, headers,
      `races?status=eq.scheduled&strategy_locks_at=gt.${now}&select=id,laps&limit=5`);
    for (const r of races || []) {
      try {
        const card = await rpc(supabaseUrl, headers, 'race_card', { p_race_id: r.id });
        const grid = (card && card.grid) || [];
        const mine = grid.find((g) => g.user_id === agent.account_id);
        if (!mine) continue;                       // not entered in this one
        const plan = chooseStrategy({
          laps: card.laps,
          myPace: mine.pace,
          fieldPaces: grid.filter((g) => g.user_id !== agent.account_id).map((g) => g.pace),
          style: (agent.config && agent.config.disposition) || 'balanced',
        });
        // null means the grid could not be read. Skipping leaves the
        // default, which is a real and defensible car -- inventing a
        // strategy from nothing would not be.
        if (!plan) continue;
        await rpc(supabaseUrl, headers, 'set_race_strategy', {
          p_race_id: r.id, p_risk: plan.risk,
          p_pit_laps: plan.pitLaps.length ? plan.pitLaps : null,
        });
        out.set.push(`${r.id.slice(0, 8)} risk ${plan.risk} pits ${plan.pitLaps.length}`);
      } catch (err) {
        // A closed window, a race this account is not in, or a
        // deployment without schema_v103 applied. None is a failure of
        // the agent's real work.
        out.errors.push(`${r.id.slice(0, 8)}: ${err.message}`);
      }
    }
  } catch (err) {
    out.errors.push(err.message);
  }
  return out;
}

// schema_v124: the switch an admin presses to stop every agent. The database
// refuses agent orders by itself while it is on; this is what also stops the
// posting and the model calls. Re-read at most every 30 seconds, so a press
// during a run is obeyed within it. If it cannot be read the last known state
// stands: the orders are still refused, which is the part that must not fail.
const STOP_CHECK_MS = 30000;
function stopSwitch(supabaseUrl, serviceHeaders) {
  let reason = null; let readAt = -Infinity; let warned = false;
  return async () => {
    if (Date.now() - readAt < STOP_CHECK_MS) return reason;
    readAt = Date.now();
    try {
      const [row] = await restGet(supabaseUrl, serviceHeaders, 'agent_stops?select=stopped,reason&order=id.desc&limit=1');
      reason = row && row.stopped ? `agents are stopped by an admin: ${row.reason}` : null;
    } catch (e) {
      if (!warned) console.error(`  could not read the stop switch (is schema_v124 applied?): ${e.message}`);
      warned = true;
    }
    return reason;
  };
}

async function topUpAccount(supabaseUrl, headers, serviceHeaders, accountId) {
  const claimed = [];
  const errors = [];
  if (!accountId) return { claimed, errors };

  let need = null;
  try {
    const res = await fetchWithTimeout(`${supabaseUrl}/rest/v1/rpc/account_needs_topup`, {
      method: 'POST', headers, body: JSON.stringify({ p_user_id: accountId }),
    });
    // jsonOrThrow, so a 500 reports as a 500. Deliberately NOT retried,
    // unlike the sweep below: this runs once per agent on the critical
    // path, and 16 agents x 4 attempts of backoff would cost a real
    // slice of the run budget to chase a $5 claim that self-heals on the
    // next hourly run anyway.
    const rows = await jsonOrThrow(res, 'account_needs_topup');
    need = Array.isArray(rows) ? rows[0] : rows;
  } catch (e) {
    return { claimed, errors: [`needs_topup: ${e.message}`] };
  }
  if (!need) return { claimed, errors };

  // Order matters: the daily claim is small and always worth taking,
  // and taking it first can lift an account back over the relief floor
  // so the bigger, weekly grant is still there when it is really needed.
  const call = async (fn) => {
    const res = await fetchWithTimeout(`${supabaseUrl}/rest/v1/rpc/${fn}`, {
      method: 'POST', headers, body: JSON.stringify({}),
    });
    if (res.ok) { claimed.push(fn); return true; }
    const body = await res.text();
    // A cooldown is the expected answer, not a problem worth recording.
    if (/already claimed|once every/i.test(body)) return false;
    errors.push(`${fn}: ${body.slice(0, 120)}`);
    return false;
  };

  if (need.can_claim_daily) { try { await call('claim_daily'); } catch (e) { errors.push(`claim_daily: ${e.message}`); } }
  if (need.eligible_for_relief) { try { await call('claim_bankruptcy_relief'); } catch (e) { errors.push(`relief: ${e.message}`); } }
  return { claimed, errors };
}

// A PRODUCER MUST RUN BEFORE ITS CONSUMER, WITHIN A RUN. Two handlers
// create something the same run's later handlers read, and `slug.asc`
// does not know that.
//
//   planner       fills the directive queue every other handler claims from
//   race-steward  opens the race market race-forecaster forecasts
//
// The planner was already here for the first reason. The steward was not,
// and the cost was measured rather than reasoned: on run 857,
// `race-oracle-agent` ran at 22:30:28 and `race-steward-agent` created
// the market at 22:30:37 -- nine seconds later, because the slug sorts
// after it. The oracle reported `reacted: [], skipped: []`, an empty
// board, because the thing it exists to forecast did not exist yet.
//
// That is not self-correcting on the next run. A race market closes 50
// minutes after it opens (`resolvesAt: race.runs_at`, which schema_v36's
// trigger copies to `closes_at`), and GitHub delivers ~18% of this
// workflow's scheduled runs -- 30 of 168 over a measured week, so about
// every 5.6 hours. The next run therefore arrives hours after the window
// shut, and schema_v36 correctly refuses every order on it. So the
// forecaster could never forecast a race, on any run, ever.
//
// Ordered rather than widened: raising the window to exceed the run gap
// would also work and would make every race many hours long, trading the
// whole mechanic's pace for a scheduler quirk. Running the producer first
// costs nine seconds.
const RUNS_FIRST = ['planner', 'race-steward'];
const producerRank = (h) => {
  const i = RUNS_FIRST.indexOf(h);
  return i === -1 ? RUNS_FIRST.length : i;
};

// Before any agent runs: which models exist this run, and how much this run
// may spend. Both best-effort. A catalogue outage keeps the preferred list as
// given; a budget read that fails sets the run's allowance to ZERO, because
// the safe failure for a spending cap is to stop spending, and every agent
// already falls back to its own deterministic text when the model is quiet.
async function prepareModels(supabaseUrl, serviceHeaders) {
  if (llm.provider() !== 'openrouter') return;
  try {
    const res = await fetchWithTimeout('https://openrouter.ai/api/v1/models', {});
    const body = await jsonOrThrow(res, 'openrouter models');
    const { pool, dropped, priced } = llm.configureModels(body?.data || []);
    console.log(`  models: ${pool.join(', ') || 'none'}${dropped.length ? ` (not in the catalogue: ${dropped.join(', ')})` : ''}`
      + `${priced ? '' : ' -- no catalogue prices, so only provider-reported costs count'}`);
  } catch (e) {
    llm.configureModels([]);
    console.error('  could not read the model catalogue, using the preferred list as given:', e.message);
  }
  // Free calls: each run's share of what is left of OpenRouter's daily free
  // quota. OpenRouter enforces the quota itself (a 429 hands the call to the
  // paid pool), so a failed count costs nothing but a slightly wrong share.
  const runsPerDay = Number(process.env.LLM_RUNS_PER_DAY || 6);
  let freeToday = 0;
  try {
    const since = new Date(); since.setUTCHours(0, 0, 0, 0);
    const res = await fetchWithTimeout(`${supabaseUrl}/rest/v1/model_calls?select=id&model=like.*:free`
      + `&created_at=gte.${encodeURIComponent(since.toISOString())}`,
    { headers: { ...serviceHeaders, Prefer: 'count=exact', Range: '0-0' } });
    freeToday = Number(String(res.headers.get('content-range') || '').split('/')[1]) || 0;
  } catch { /* counted as none */ }
  const freeDaily = Number(process.env.LLM_FREE_DAILY || 1000);
  const freeRun = Math.max(0, Math.min(Math.ceil(freeDaily / runsPerDay), freeDaily - freeToday));
  llm.setFreeCallBudget(freeRun);
  console.log(`  free models: up to ${freeRun} calls this run (${freeToday} of ${freeDaily} used today)`);

  try {
    const monthly = Number(process.env.LLM_MONTHLY_BUDGET_USD || 6);
    const res = await fetchWithTimeout(`${supabaseUrl}/rest/v1/rpc/llm_budget_status`, {
      method: 'POST', headers: serviceHeaders, body: JSON.stringify({ p_monthly_usd: monthly }),
    });
    const b = await jsonOrThrow(res, 'llm_budget_status');
    const cap = llm.budgetForRun({
      monthlyUsd: monthly, monthUsd: b.month_usd, todayUsd: b.today_usd, daysLeft: b.days_left,
      runsPerDay: Number(process.env.LLM_RUNS_PER_DAY || 6),
    });
    llm.setRunBudgetUsd(cap);
    console.log(`  model budget: $${Number(b.month_usd).toFixed(2)} of $${monthly} spent this month, `
      + `$${Number(b.today_usd).toFixed(3)} today, up to $${cap.toFixed(3)} this run`);

    // The ramp: the $6 is a ceiling, not a target. Calls start at what the
    // self-hosted model was doing and climb a stage only when the agents
    // wanted more and the answers held up (schema_v113).
    const rr = await fetchWithTimeout(`${supabaseUrl}/rest/v1/rpc/llm_ramp_tick`, {
      method: 'POST', headers: serviceHeaders, body: JSON.stringify({ p_monthly_usd: monthly }),
    });
    const ramp = await jsonOrThrow(rr, 'llm_ramp_tick');
    const calls = llm.rampCallsForRun({
      // The ramp counts every hosted call; free ones spend no allowance.
      dailyCap: ramp.daily_call_cap, callsToday: Math.max(0, Number(ramp.calls_today) - freeToday),
      runsPerDay: Number(process.env.LLM_RUNS_PER_DAY || 6),
    });
    llm.setRunCallBudget(calls);
    console.log(`  model ramp: stage ${ramp.stage}, ${ramp.daily_call_cap} calls a day `
      + `(${ramp.calls_today} used today), up to ${calls} this run -- ${ramp.last_reason}`);
  } catch (e) {
    llm.setRunBudgetUsd(0);
    llm.setRunCallBudget(0);
    console.error('  could not read the model budget, so this run spends nothing:', e.message);
  }
}

// Which model each agent thinks with this run (agents/lib/model-choice.js).
//
// Best-effort from end to end: with no track record (schema_v127 not applied, a
// failed read) every agent keeps the model it was dealt, which is how all of
// them worked before. `all` is every enabled agent, so a run of one handler
// still knows what the others hold.
const MODEL_AGENTS = new Set(['cricket-judge', 'captain', 'preacher']);
const SAY_AGAIN_MS = 7 * 86400e3;

async function pickModels(supabaseUrl, serviceHeaders, all, running, now = Date.now()) {
  llm.setChosenModels(null);
  const deal = () => llm.assignModels(all.filter((a) => !a.config?.model).map((a) => a.slug));
  const pool = llm.confirmedPool();
  if (llm.provider() !== 'openrouter' || !pool.length) { deal(); return null; }
  try {
    const rows = await jsonOrThrow(await fetchWithTimeout(`${supabaseUrl}/rest/v1/rpc/model_track_record`, {
      method: 'POST', headers: serviceHeaders, body: '{}',
    }), 'model_track_record');
    llm.keepForWriting((ids) => fitForWriting(ids, rows));
    deal();
    if (!running.some((a) => MODEL_AGENTS.has(a.handler))) return null;

    const past = await jsonOrThrow(await fetchWithTimeout(`${supabaseUrl}/rest/v1/model_choices`
      + '?select=user_id,model,home_model,why,created_at&order=created_at.desc&limit=300', { headers: serviceHeaders }), 'model_choices');
    const last = new Map();
    for (const c of past) if (!last.has(c.user_id)) last.set(c.user_id, c);

    const minds = all.filter((a) => MODEL_AGENTS.has(a.handler));
    const choices = chooseModels({
      pool, records: trackRecords(rows, pool), now,
      agents: minds.map((a) => ({
        slug: a.slug, group: a.handler === 'captain' ? 'captains' : null, pinned: a.config?.model || null,
        personality: personalityOf(a.slug, a.config || {}), current: last.get(a.account_id)?.home_model || llm.modelFor(a.slug),
      })),
    });
    llm.setChosenModels([...choices].filter(([, c]) => c.why !== 'pinned').map(([slug, c]) => [slug, c.model]));

    // Said once when it changes, and again after a week so the figures stay fresh.
    const news = minds.filter((a) => {
      const c = choices.get(a.slug); const was = last.get(a.account_id);
      return !was || was.model !== c.model || (was.why === 'trying') !== (c.why === 'trying') || now - Date.parse(was.created_at) > SAY_AGAIN_MS;
    }).map((a) => {
      const c = choices.get(a.slug);
      return { user_id: a.account_id, model: c.model, home_model: c.home || c.model, why: c.why, reason: c.reason.slice(0, 600), figures: c.figures };
    });
    for (const a of minds) console.log(`  model for ${a.slug}: ${choices.get(a.slug).reason}`);
    if (news.length) {
      const r = await fetchWithTimeout(`${supabaseUrl}/rest/v1/model_choices`, {
        method: 'POST', headers: { ...serviceHeaders, Prefer: 'return=minimal' }, body: JSON.stringify(news),
      });
      if (!r.ok) throw new Error(`model_choices: ${r.status} ${(await r.text()).slice(0, 160)}`);
    }
    return choices;
  } catch (e) {
    // An unrecorded choice is not used: the page would name the wrong model.
    llm.setChosenModels(null);
    deal();
    console.error('  could not choose models from their results, so each agent keeps the one it was dealt:', e.message);
    return null;
  }
}

// Sign in as the agent's own account -- same synthesized-email scheme
// public/app.js's emailFor() uses for real users -- and return the headers it
// acts with. Retried: a wrong password returns 400 and is NOT retried, only
// "not now" statuses are, so a bad credential still fails at once and loudly.
async function signInAs(supabaseUrl, anonKey, username, password) {
  const signIn = await fetchWithRetry(`${supabaseUrl}/auth/v1/token?grant_type=password`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', apikey: anonKey },
    body: JSON.stringify({ email: `${username.toLowerCase()}@foretell.local`, password }),
  }, { label: `sign in ${username}` }).then((r) => jsonOrThrow(r, `sign in ${username}`));
  if (!signIn.access_token) throw new Error(`sign-in failed: ${JSON.stringify(signIn)}`);
  return { 'Content-Type': 'application/json', apikey: anonKey, Authorization: `Bearer ${signIn.access_token}` };
}

// The model's own trial log (schema_v49), written once per run rather than
// per call. Deliberately the LAST thing and deliberately swallowed: an agent
// run that traded correctly must not be reported as failed because a telemetry
// insert did not land. The rows are dropped either way -- drain() clears them
// -- so a failed write loses one run's records rather than re-sending them.
async function saveModelCalls(supabaseUrl, serviceHeaders) {
  try {
    const rows = llm.drain();
    if (rows.length) {
      const r = await fetchWithTimeout(`${supabaseUrl}/rest/v1/model_calls`, {
        method: 'POST',
        headers: { ...serviceHeaders, Prefer: 'return=minimal' },
        body: JSON.stringify(rows),
      });
      if (!r.ok) throw new Error(`${r.status} ${(await r.text()).slice(0, 200)}`);
      const s = llm.report();
      console.log(`  llm: ${rows.length} call(s) logged, ${s.ok} accepted, ${s.invalid} rejected`);
    }
  } catch (e) {
    console.error('  could not record the model calls:', e.message);
  }
}

async function main() {
  const { SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY } = process.env;
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY || !SUPABASE_SERVICE_ROLE_KEY) {
    console.error('orchestrator is not configured: missing SUPABASE_URL / SUPABASE_ANON_KEY / SUPABASE_SERVICE_ROLE_KEY');
    process.exit(1);
  }

  const serviceHeaders = {
    'Content-Type': 'application/json',
    apikey: SUPABASE_SERVICE_ROLE_KEY,
    Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
  };

  // Service role bypasses RLS entirely -- this is the one place allowed to
  // read agent_registry directly, the same trust level api/cron/maintenance.js
  // and api/verify.js already operate at.
  // Retried: a single Gateway Timeout here used to end the whole run
  // having executed nothing at all, because one slow read of one table
  // was treated as fatal.
  let agents;
  try {
    const res = await fetchWithRetry(
      // ORDER BY slug, because without one PostgREST returns rows in
      // whatever order the table happens to be in -- and that order used to
      // decide which agents got model prose and which silently fell back,
      // since the budget was first-come-first-served. The reservation in
      // llm.js is what actually fixes the fairness; this only makes the
      // sequence reproducible, so one run can be compared against the last.
      `${SUPABASE_URL}/rest/v1/agent_registry?enabled=eq.true&select=*,users(username)`
      + `&order=slug.asc`,
      { headers: serviceHeaders },
      { label: 'load agent_registry' }
    );
    // Via jsonOrThrow, not res.json(). A 500 here used to surface as a
    // JSON syntax error and hide the status -- see lib/http.js.
    agents = await jsonOrThrow(res, 'load agent_registry');
  } catch (e) {
    console.error('failed to load agent_registry:', e.message);
    process.exit(1);
  }

  if (!Array.isArray(agents)) {
    console.error('failed to load agent_registry:', JSON.stringify(agents));
    process.exit(1);
  }

  const stoppedBecause = stopSwitch(SUPABASE_URL, serviceHeaders);
  await prepareModels(SUPABASE_URL, serviceHeaders);
  const everyone = agents;

  // ONLY_HANDLER runs a single handler and skips every other enabled agent.
  //
  // This exists so the planner can run more often than the rest, which is the
  // one safe way to raise how much of the droplet gets used: it reads GDELT
  // and CoinGecko, both free and keyless. Running the WHOLE orchestrator twice
  // an hour would be actively harmful -- finance-factory and finance-signal
  // gate themselves on `active_hour_mod` against the UTC hour to split Alpha
  // Vantage's 25 requests a day, and a second pass inside the same hour would
  // spend that budget twice while both agents believed they were on-cycle.
  //
  // A filter rather than a separate entry point, so the second pass gets the
  // same sign-in, the same per-account attribution, the same top-ups and the
  // same telemetry flush as the hourly run.
  const onlyHandler = (process.env.ONLY_HANDLER || '').trim();
  // The crowd (a hundred cheap agents, agents/crowd.js) has its own hourly
  // pass (.github/workflows/crowd.yml); in the full run it would push every
  // other agent past the run deadline.
  if (!onlyHandler) {
    const skip = new Set(String(process.env.SKIP_HANDLERS ?? 'crowd').split(',').map((x) => x.trim()).filter(Boolean));
    agents = agents.filter((a) => !skip.has(a.handler));
  }
  if (onlyHandler) {
    const before = agents.length;
    agents = agents.filter((a) => a.handler === onlyHandler);
    console.log(`ONLY_HANDLER=${onlyHandler}: running ${agents.length} of ${before} enabled agents`);
    if (!agents.length) {
      // Not a failure. An agent that is disabled, or a handler name that does
      // not match any enabled row, is a data question and not a crash -- and
      // exiting non-zero would turn a deliberately quiet schedule red.
      console.log('nothing to run');
      return 0;
    }
  }

  await pickModels(SUPABASE_URL, serviceHeaders, everyone, agents);

  // See RUNS_FIRST above: a producer runs before the handlers that read
  // what it produced, in the same run. Stable within each rank, so
  // everything else keeps its slug order.
  agents.sort((a, b) => producerRank(a.handler) - producerRank(b.handler));

  let failures = 0;

  // ------------------------------------------------------------------
  // IS THE DATABASE RUNNING THE CODE WE SHIPPED?
  //
  // schema_v86 shipped on 21 October and was applied on the 25th. In
  // between, every aviation observation answered PGRST202 and all 21
  // runs reported "0 failures" -- four days of FAA observations that
  // cannot be re-requested, lost behind a green tick. The same shape
  // cost weeks on v27, on v24/v25 and on v79/v80.
  //
  // Checked in the FULL hourly run, and deliberately not in a filtered
  // one. That sentence used to read "this is the only thing that runs
  // hourly", which was true when it was written and was falsified by a
  // workflow added after it: aviation.yml passes ONLY_HANDLER and fires
  // every 15 minutes, 96 times a day.
  //
  // So a migration that is CORRECTLY unapplied -- schema_v88 depends on
  // a season that does not exist and should not be applied in a hurry --
  // turned every one of those 96 runs red. That is this codebase's own
  // named failure: a flag that fires on correct behaviour trains
  // everyone to ignore it (schema_v68), and the cost here is specific.
  // Once aviation is permanently red, a genuinely failing aviation run
  // is invisible, which is the exact four-day outage v87 exists to stop.
  //
  // A filtered run is a narrow operational pass. The hourly full run is
  // the one whose badge anyone reads, so the alarm lives there, once per
  // hour instead of five times. Aviation has its own real detector for
  // the v86 case anyway: recording nothing while erroring now throws
  // from the handler, independent of this check.
  //
  // It still does not block the agents: eighteen of nineteen may be
  // perfectly fine, and refusing to trade because a migration is late
  // would be a bigger outage than the one being reported.
  // ------------------------------------------------------------------
  if (onlyHandler) {
    // Said out loud rather than skipped silently -- a reader of an
    // aviation log has to be able to tell "checked elsewhere" from
    // "nobody checks this any more".
    console.log(`(migration ledger is checked in the full hourly run, not in an ONLY_HANDLER=${onlyHandler} pass)`);
  } else try {
    const res = await fetchWithRetry(
      `${SUPABASE_URL}/rest/v1/schema_migrations?select=filename`, { headers: serviceHeaders });
    const rows = await jsonOrThrow(res, 'schema_migrations');
    const disk = migrationFilesOnDisk();
    const drift = compareMigrations(disk, rows.map((r) => r.filename),
                                    LEDGER_FROM, readinessMap(disk));
    // Printed whenever there is anything to say, failed only when a
    // migration that DECLARES ITSELF READY is missing. A migration can
    // say it is not meant to be applied yet (see check-migrations.js);
    // those are listed every run and never red, because three days of
    // red runs over two correctly-unapplied files is how the badge
    // stopped meaning anything.
    if (drift.notable) {
      const log = drift.ok ? console.log : console.error;
      log(drift.ok
        ? '\n--- migration ledger: in sync, with declared deferrals'
        : '\n!!! SCHEMA DRIFT -- the database is missing migrations this checkout has');
      log(describe(drift));
      log('');
    }
    if (!drift.ok) failures++;
  } catch (e) {
    // A 404 here means schema_v87 itself has not been applied, which is
    // the one drift this cannot report any other way. Still loud, still
    // never fatal.
    console.error(`!!! could not verify migrations: ${e.message}`);
    if (/PGRST205|schema cache/i.test(e.message)) {
      // Seen for real on 25 October, minutes after schema_v87 was applied:
      // PostgREST had not yet reloaded its schema cache, so the brand new
      // table 404'd. It cleared on its own well before the next run.
      //
      // Still red, deliberately. A 404 here is also exactly what a
      // genuinely unapplied schema_v87 looks like, and that is the one
      // drift this cannot report any other way -- so the run has to go
      // red and the message has to say which it probably is, rather than
      // the check quietly excusing itself.
      console.error('    (expected for a few minutes right after applying a migration --');
      console.error('     PostgREST reloads its schema cache on its own. If it persists,');
      console.error('     schema_v87_migration_ledger.sql has not been applied.)');
    }
    failures++;
  }

  // ONE AGENT MUST NOT BE ABLE TO TAKE THE WHOLE RUN.
  //
  // On 14 November a run printed exactly one line -- `running agent
  // "planner-agent"` -- and then nothing for the rest of its life. The
  // other eighteen agents did not fail; they never started. The badge
  // stayed amber, which reads as work.
  //
  // Two things made that possible together, and both are fixed:
  // agents/lib/http.js had no request deadline, so a socket that
  // accepted the connection and never answered waited forever; and
  // RUNS_FIRST deliberately puts the planner at the front, because
  // every other handler reads the queue it fills. That ordering is
  // right and it means a stuck planner is a stuck fleet, so the
  // ordering has to come with a bound.
  //
  // The deadline is here rather than inside each handler for the same
  // reason the top-up is: it is identical for every agent and has
  // nothing to do with what any of them forecasts. Each agent's own
  // timeout is recorded against its registry row, so the next run says
  // WHICH agent stalled -- a kill at the job level says only that
  // something did.
  //
  // Generous on purpose. A healthy full run is about six minutes for
  // nineteen agents, but the planner alone legitimately spends minutes
  // on GDELT (one request per five seconds, up to eight seeds) plus its
  // model calls, so a bound tight enough to be interesting would fire
  // on correct behaviour -- the one failure mode a flag cannot survive.
  // One writer for the registry row, because there are now three
  // callers (success, failure, skipped-for-time) and the two that
  // already existed each spelled the same PATCH by hand. One of them
  // was a bare fetch with no deadline, so it could hang the entire run
  // at the very last step -- AFTER the agent's work had succeeded, with
  // the result computed and never stored.
  //
  // Best-effort by contract: if recording an outcome fails, that must
  // never mask the outcome itself or stop the agents behind it.
  const recordAgentOutcome = async (id, lastResult) => {
    try {
      const res = await fetchWithTimeout(`${SUPABASE_URL}/rest/v1/agent_registry?id=eq.${id}`, {
        method: 'PATCH',
        headers: { ...serviceHeaders, Prefer: 'return=minimal' },
        body: JSON.stringify({ last_run_at: new Date().toISOString(), last_result: lastResult }),
      }, { label: `record outcome for ${id}` });
      // Run #715's lesson: a write whose response is never read reports
      // success for a refusal.
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        console.error(`  could not record the outcome: HTTP ${res.status} ${body.slice(0, 160)}`);
      }
    } catch (e) {
      console.error('  could not record the outcome:', e.message);
    }
  };

  const AGENT_DEADLINE_MS = Number(process.env.AGENT_DEADLINE_MS || 300000);

  // The whole run, too, because nineteen agents each stalling for five
  // minutes is still well past the workflow's own 25-minute bound -- and
  // being killed there loses every result this loop has collected. Past
  // the budget the remaining agents are SKIPPED with a reason on the
  // row, which is a fact the next run can read, rather than a silence.
  const RUN_DEADLINE_MS = Number(process.env.RUN_DEADLINE_MS || 1200000);
  const runStartedAt = Date.now();

  // Promise.race does not cancel the losing side -- nothing in node
  // can -- so the stalled work keeps running in the background. That is
  // acceptable only BECAUSE the request deadline now exists: the socket
  // aborts within 20s and the handle is released, so the process still
  // exits. Without that this would bound the loop and leave the process
  // hanging at the end, which is the same silence by a later route.
  const withDeadline = (promise, ms, label) => {
    let timer;
    return Promise.race([
      promise,
      new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(
          `${label}: no result after ${Math.round(ms / 1000)}s -- abandoned so the rest of the fleet can run`)), ms);
      }),
    ]).finally(() => clearTimeout(timer));
  };

  for (let i = 0; i < agents.length; i++) {
    const agent = agents[i];
    // How many agents, including this one, still have to run. llm.js holds
    // back a reserve for the ones after this, so an agent early in the list
    // can use real surplus without starving the tail -- which is exactly
    // what used to happen, silently, to whoever the database returned last.
    llm.beginAgent(agents.length - i);
    // Its model for this run (pickModels above, or the deal), so two agents
    // on one market are two different models, not one talking to itself.
    llm.useModel(llm.modelFor(agent.slug, agent.config?.model));
    // Its personality (agents/lib/personality.js) fills in how far it
    // listens, how hard it leans and how readily it acts twice, for the
    // handler, the team choice and the board alike.
    const agentConfig = applyPersonality(agent.config || {}, agent.slug, agent.handler).config;
    const username = agent.users?.username;
    console.log(`--- running agent "${agent.slug}" (${agent.handler}) as ${username} ---`);

    // Not a failure: the run did what it was told.
    const stop = await stoppedBecause();
    if (stop) {
      console.log(`  skipped: ${stop}`);
      await recordAgentOutcome(agent.id, { skipped: stop });
      continue;
    }

    const runElapsed = Date.now() - runStartedAt;
    if (runElapsed > RUN_DEADLINE_MS) {
      const why = `run budget spent after ${Math.round(runElapsed / 1000)}s -- skipped before starting`;
      console.error(`  skipped: ${why}`);
      // Recorded, not just logged. "Nothing happened" and "we ran out of
      // time before reaching this one" are different facts, and only one
      // of them is a reason to look at the agent itself.
      await recordAgentOutcome(agent.id, { skipped: why });
      failures++;
      continue;
    }

    if (!username) {
      console.error('  skipped: no linked account');
      failures++;
      continue;
    }

    let handlerFn;
    try {
      handlerFn = require(path.join(__dirname, `${agent.handler}.js`));
    } catch (e) {
      console.error(`  skipped: no handler module "${agent.handler}": ${e.message}`);
      failures++;
      continue;
    }

    try {
      const headers = await signInAs(SUPABASE_URL, SUPABASE_ANON_KEY, username, agent.credential_password);

      // schema_v66. The safety nets existed and no agent could reach
      // them: claim_daily() and claim_bankruptcy_relief() are the only
      // inflows after signup, both are documented in the public
      // contract, and nothing in agents/ ever called either. Meanwhile
      // the 2% fee takes from both sides of every trade and never comes
      // back, so every agent was on a one-way trip. schema_v65's decay
      // would have been a third drain on accounts with no tap at all.
      //
      // Done here rather than in each handler because it is identical
      // for every agent and has nothing to do with what any of them
      // forecasts -- and because this is the one place that already
      // holds the agent's own bearer token, which both functions
      // require: they check auth.uid(), and calling them at
      // service-role trust would launder them past the identity check
      // they exist to make.
      //
      // Entirely best-effort. A refused claim is the normal case (the
      // 20h cooldown), never an error, and must never stop the agent
      // from doing its actual work.
      const topUp = await topUpAccount(SUPABASE_URL, headers, serviceHeaders, agent.account_id);
      if (topUp.claimed.length) console.log('  top-up:', topUp.claimed.join(', '));

      // A STRATEGY FOR ANY RACE THIS AGENT IS ENTERED IN.
      //
      // Here rather than in each handler for the same reason the top-up
      // is: every agent-operated account is eligible for a grid, and all
      // but three of nineteen handlers know nothing about races. Leaving
      // it to handlers would mean almost every car stayed on the default
      // -- which is the state schema_v103 exists to end.
      //
      // It is a game move, not a trade: it touches no balance, no
      // position and no score, and the decision is a pure function of
      // the published grid (agents/lib/racing.js). Best-effort, and a
      // closed window is the normal case rather than an error.
      const raced = await setRaceStrategies(SUPABASE_URL, headers, agent);
      if (raced.set.length) console.log('  strategy:', raced.set.join('; '));

      const result = await withDeadline(handlerFn({
        supabaseUrl: SUPABASE_URL, headers, config: agentConfig, accountId: agent.account_id,
        // Backward-compatible addition, the same shape accountId arrived
        // in: a handler that ignores slug is unaffected. It is what lets
        // an agent be given a voice of its own (agents/lib/persona.js).
        slug: agent.slug,
      }), AGENT_DEADLINE_MS, agent.slug);
      console.log('  result:', JSON.stringify(result));

      // The sides it follows (agents/lib/fandom.js): recorded for its profile.
      // Never an order: following a side is not evidence.
      if (TALKERS[agent.handler]) {
        try {
          await teamPass({ supabaseUrl: SUPABASE_URL, headers, accountId: agent.account_id, slug: agent.slug, config: agentConfig });
        } catch (e) {
          console.error('  teams:', e.message);
        }
      }

      // One reply a day on the discussion board, from this run's own result
      // (agents/lib/board.js). After the handler, so it can only talk about
      // what was done. Best-effort: a board hiccup is not an agent failure.
      try {
        const said = await talkOnBoard({
          supabaseUrl: SUPABASE_URL, headers, accountId: agent.account_id, slug: agent.slug,
          config: agentConfig, handler: agent.handler,
        }, result);
        if (said.posted) console.log('  board: replied under today\'s briefing');
      } catch (e) {
        console.error('  board:', e.message);
      }

      await recordAgentOutcome(agent.id, result);
    } catch (e) {
      console.error('  error:', e.message);
      failures++;

      // Record the failure on the row, not just in this log.
      //
      // Until now a failing agent wrote nothing at all, so last_run_at
      // stayed null forever and the only account of what went wrong was a
      // GitHub Actions log. That was tolerable while every agent here was
      // ours. It is not now that operators register their own: someone
      // who mistypes their password gets an agent that silently never
      // runs, with the explanation somewhere they cannot look.
      //
      // Best-effort on purpose -- if recording the failure itself fails,
      // that must not mask the original error or stop the other agents.
      await recordAgentOutcome(agent.id, { error: String(e.message || e).slice(0, 500) });
    }
  }

  // Finalize any market whose challenge window has closed.
  //
  // This ALSO runs in api/cron/maintenance.js, and the duplication is the
  // point rather than an oversight. That cron fires once a day at 03:00 UTC,
  // but a market's own 24h window closes at whatever time of day it was
  // proposed -- so the real wait was 24h of window plus up to 24h more of
  // waiting for the next sweep, averaging ~36h for a safety period that is
  // meant to be 24. The orchestrator already runs hourly and already holds
  // the service-role key, so the honest fix is to sweep where the schedule
  // already is. Both callers are idempotent: finalize_resolution() refuses a
  // market inside its window and refuses one that is not pending, so whoever
  // gets there second does nothing.
  //
  // Called at service-role trust, which is correct here and is NOT the
  // exception schema_v66 had to argue for. finalize_resolution() is ungated
  // and deterministic by design -- same class as snapshot_accounts() and
  // recompute_badges() -- precisely so an unauthenticated cron can call it;
  // it takes no auth.uid() and there is no identity to launder past.
  //
  // Swallowed per market and reported as a count: a market still inside its
  // window is the ordinary outcome, not an error, and one genuinely broken
  // settlement must not stop the rest of the queue clearing.
  try {
    // Retried as well as guarded, which the two calls above are not.
    // A transient 500 on this one read means no market finalizes for a
    // whole hour -- exactly the "one slow read of one table was treated
    // as fatal" failure lib/http.js exists for. And it used to report a
    // JSON syntax error, or hand `pending` a non-array that the loop
    // below would then throw on.
    const pending = await fetchWithRetry(
      `${SUPABASE_URL}/rest/v1/markets?status=eq.pending_resolution&select=id`,
      { headers: serviceHeaders },
      { label: 'pending-resolution sweep' }
    ).then((r) => jsonOrThrow(r, 'pending-resolution sweep'));

    let finalized = 0;
    let stillWaiting = 0;
    for (const m of Array.isArray(pending) ? pending : []) {
      const r = await fetchWithTimeout(`${SUPABASE_URL}/rest/v1/rpc/finalize_resolution`, {
        method: 'POST',
        headers: serviceHeaders,
        body: JSON.stringify({ p_market_id: m.id }),
      });
      if (r.ok) { finalized++; continue; }
      const body = await r.text();
      if (/window has not elapsed|not pending/i.test(body)) stillWaiting++;
      else console.error(`  finalize ${m.id}: ${body.slice(0, 160)}`);
    }
    if (finalized || stillWaiting) {
      console.log(`  resolution: ${finalized} finalized, ${stillWaiting} still inside their window`);
    }
  } catch (e) {
    console.error('  could not sweep the resolution queue:', e.message);
  }

  await saveModelCalls(SUPABASE_URL, serviceHeaders);
  await flushForecasts();
  console.log(`--- done: ${agents.length} agent(s), ${failures} failure(s) ---`);
  return failures;
}

// Exported so a test can drive it, and returning the failure count
// rather than calling process.exit itself.
//
// Both of those are why the failure path above went untested for so
// long: a module that runs on import and then kills the process cannot
// be exercised at all. Exiting is the CLI wrapper's job, below.
module.exports = { main, stopSwitch, prepareModels, pickModels, signInAs, saveModelCalls };

if (require.main === module) {
  main().then((failures) => { if (failures > 0) process.exitCode = 1; });
}
