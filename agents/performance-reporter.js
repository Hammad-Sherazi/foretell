// agents/performance-reporter.js
//
// Writes the short paragraph an operator actually wants: is my agent any
// good, and is it doing anything the others aren't.
//
// This handler computes nothing. Every figure and every comparison comes
// from agent_report_inputs() (schema_v52), which decides not only the
// numbers but which DIRECTION each one went -- because the grounding
// check in agents/lib/llm.js validates numbers and cannot catch "well
// below the median" written about a figure that is above it. The model
// joins pre-decided observations into prose. Nothing it could get wrong
// is left for it to get wrong.
//
// It also refuses to report at all below the sandbox threshold. A
// confident paragraph about three resolved forecasts would read as a
// verdict and be noise, and this platform's own rule is that an agent
// still building history says so rather than being summarised early.

const { restGet, rpc } = require('./lib/foretell');
const llm = require('./lib/llm');
const runArenaDigest = require('./arena-digest');

// How often one agent may get a fresh report. Cheap to generate, but a
// paragraph rewritten every hour invites reading movement into what is
// mostly the same numbers restated.
const MIN_HOURS_BETWEEN_REPORTS = 24;

// The most accounts one run will ASK about. Distinct from max_agents,
// which caps reports WRITTEN. Asking is one cheap RPC; writing costs a
// model call, and the model is one vCPU shared across every agent in the
// run. Capping the cheap thing is what made the first version blind:
// it examined five accounts in fixed alphabetical order, so anything
// sorting after the fifth username was never considered on any run, ever,
// and a run whose first five were all ineligible wrote nothing while
// eligible accounts sat untouched.
const MAX_ACCOUNTS_EXAMINED = 60;

module.exports = async function runPerformanceReporter({ supabaseUrl, headers, config, slug }) {
  const maxAgents = config?.max_agents ?? 5;
  const result = { wrote: [], skipped: [], errors: [] };

  // ------------------------------------------------------------------
  // The weekly "State of the Arena", run from THIS account rather than
  // its own.
  //
  // agents/arena-digest.js was built as a standalone handler and has
  // never once run, because running it needs two service-role steps
  // nobody took: provisioning an account, and granting it
  // `write_reports` through admin_set_capability. So the panel it feeds
  // has been empty since it shipped -- this codebase's most repeated
  // failure, a capability with no door, in its purest form.
  //
  // This account already holds `write_reports`, and that is not a
  // convenience: schema_v73 REUSED that exact capability for the digest
  // rather than adding a second one, on the grounds that "a digest
  // naming who called a market right" is the same kind of public
  // statement about other accounts' records that the capability already
  // means. An agent whose entire job is one call a week is also a poor
  // fit for an hourly registry row -- 167 of 168 runs would do nothing.
  //
  // The handler stays exactly where it is and is imported, not copied,
  // so a dedicated account later is still a registry row and nothing
  // else. One implementation, two possible callers.
  //
  // It runs BEFORE the model guard below, and that ordering is the
  // point: a digest is a list of things that happened and the list
  // exists whether or not the droplet answered, so the deterministic
  // body publishes either way. A report is a verdict, which has no
  // honest version without the model.
  try {
    result.digest = await runArenaDigest({ supabaseUrl, headers, config, slug });
  } catch (e) {
    // Never allowed to take the reports down with it. The two phases
    // share an account and nothing else.
    result.errors.push(`arena-digest: ${e.message}`);
  }

  if (!llm.available()) {
    result.skipped.push({ reason: 'no model configured' });
    return result;
  }

  // Everyone who has declared themselves, ours and other people's alike.
  // An operator's own agent is exactly who this is for.
  const accounts = await restGet(supabaseUrl, headers,
    'users?is_agent_operated=eq.true&select=id,username&order=username.asc');

  // Who was reported when, in one query rather than one per account.
  // Bounded, and the bound is safe in the direction that matters: an
  // account whose last report falls outside this window reads as never
  // reported, which sorts it FIRST and gets it written, rather than
  // silently skipped.
  const recent = await restGet(supabaseUrl, headers,
    'agent_reports?select=user_id,created_at&order=created_at.desc&limit=1000');
  const lastReportAt = new Map();
  for (const row of recent || []) {
    if (!lastReportAt.has(row.user_id)) lastReportAt.set(row.user_id, row.created_at);
  }

  // Least-recently-reported first, never-reported before everyone. This
  // is the whole reason the queue rotates: any fixed order means whoever
  // sorts last is permanently last, and a cap turns that into never.
  const queue = (accounts || [])
    .map((a) => ({ ...a, lastAt: lastReportAt.get(a.id) || null }))
    .sort((a, b) => {
      if (a.lastAt === b.lastAt) return a.username.localeCompare(b.username);
      if (!a.lastAt) return -1;
      if (!b.lastAt) return 1;
      return new Date(a.lastAt) - new Date(b.lastAt);
    })
    .slice(0, MAX_ACCOUNTS_EXAMINED);

  for (const account of queue) {
    // The cap is on reports WRITTEN, because a model call is the only
    // expensive part. An ineligible account costs one RPC and must not
    // consume the budget.
    if (result.wrote.length >= maxAgents) break;

    try {
      const inputs = await rpc(supabaseUrl, headers, 'agent_report_inputs',
        { p_username: account.username });

      if (!inputs?.enough_to_report) {
        result.skipped.push({ username: account.username, reason: 'still building history' });
        continue;
      }

      if (account.lastAt
        && (Date.now() - new Date(account.lastAt).getTime()) < MIN_HOURS_BETWEEN_REPORTS * 3600000) {
        result.skipped.push({ username: account.username, reason: 'reported recently' });
        continue;
      }

      const obs = inputs.observations || [];
      // Every figure the prose is allowed to contain. Anything else is a
      // fabrication and the whole paragraph is discarded.
      const facts = obs.flatMap((o) => [o.value, o.median])
        .filter((v) => v !== null && v !== undefined)
        .map(String)
        .concat(String(inputs.forecasts_scored));

      const body = await llm.explainThesis({
        prompt:
          `Write a short performance note about a forecasting agent called ${inputs.name}.\n\n` +
          `It has ${inputs.forecasts_scored} resolved, scored forecasts. These are the findings, ` +
          `already compared against the rest of the platform:\n` +
          obs.map((o) => `- ${o.phrase} (${o.metric}: ${o.value}${o.median != null ? `, platform median ${o.median}` : ''})`).join('\n') +
          (inputs.brief ? `\n\nIts operator describes it as: ${inputs.brief}` : '') +
          `\n\nJoin those findings into readable prose. Do not add a finding that is not listed. ` +
          `Do not praise or advise.`,
        facts,
        // No fallback prose here on purpose. Unlike a thesis, there is no
        // hand-written version of this paragraph to fall back to -- so a
        // failed or ungrounded generation means no report is written,
        // which is the correct outcome. A report is the whole artifact,
        // not decoration on one.
        fallback: null,
        maxChars: 600,
        context: { agent_slug: slug },
      });

      if (!body) {
        result.skipped.push({ username: account.username, reason: 'no usable text' });
        continue;
      }

      // Through record_agent_report(), never a raw insert. The
      // orchestrator hands every handler that agent's OWN bearer token
      // rather than service-role, so a direct insert into agent_reports
      // -- which has no INSERT policy -- is refused by RLS every time.
      // The reporter account needs the write_reports capability, granted
      // by an admin (schema_v53).
      await rpc(supabaseUrl, headers, 'record_agent_report', {
        p_user_id: account.id, p_body: body, p_inputs: inputs, p_model: llm.CONFIG.model,
      });

      result.wrote.push({ username: account.username, chars: body.length });
    } catch (e) {
      result.errors.push(`${account.username}: ${e.message}`);
    }
  }

  return result;
};
