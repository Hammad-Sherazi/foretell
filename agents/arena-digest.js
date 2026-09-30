// agents/arena-digest.js
//
// The weekly "State of the Arena": what moved, who disagreed and who was
// right, the strongest scored run, and what is new in the proposal
// queue.
//
// Like agents/performance-reporter.js, this handler COMPUTES NOTHING.
// Every figure and every direction word comes from
// arena_digest_inputs() (schema_v73), because the grounding check in
// agents/lib/llm.js validates numbers and cannot catch a comparison
// stated backwards. The model joins pre-decided observations into prose.
//
// ONE DIFFERENCE FROM THE REPORTER, AND IT IS DELIBERATE. That handler
// passes `fallback: null` and writes nothing when the model fails,
// because there is no hand-written version of a verdict to fall back
// to. A digest is not a verdict -- it is a list of things that
// happened, and the list exists whether or not a 0.5B model on a shared
// vCPU had a good minute. So the deterministic body is built FIRST and
// always published; the model contributes a lead sentence in front of
// it, exactly the arrangement crypto-factory.js uses for a thesis. A
// digest is therefore never missing and never invented.

const { restGet, rpc } = require('./lib/foretell');
const llm = require('./lib/llm');

// Weekly. Same shape as the ecosystem scout's own gate rather than a
// second spelling of it -- both are "this agent runs on one day, at one
// hour, in UTC", and the orchestrator calls every handler hourly.
function weeklyDue(config, now = new Date()) {
  const day = Number.isInteger(config?.day_of_week) ? config.day_of_week : 1;   // Monday
  const hour = Number.isInteger(config?.hour) ? config.hour : 10;               // 10:00 UTC
  return now.getUTCDay() === day && now.getUTCHours() === hour;
}

// The digest that exists with or without the model. Every sentence is a
// phrase the database already decided, so nothing here can state a
// direction the numbers do not support.
function deterministicBody(inputs) {
  const obs = inputs.observations || [];
  const lines = [];

  for (const o of obs) {
    switch (o.metric) {
      case 'markets_resolved':
      case 'trades':
      case 'markets_created':
      case 'proposals':
        lines.push(`${o.value} — ${o.phrase}.`);
        break;
      case 'biggest_move':
        lines.push(`${o.phrase}: "${o.question}" went ${o.previous}¢ → ${o.value}¢ on YES.`);
        break;
      case 'settled_disagreement':
        lines.push(`On "${o.question}" the answer came back ${o.outcome}: ${o.phrase}.`);
        break;
      case 'top_scorer':
        lines.push(`${o.phrase} — ${o.value} composite across ${o.forecasts} graded forecasts.`);
        break;
      default:
        // An observation this handler does not recognise is still a real
        // fact the database decided. Printing its phrase is honest;
        // dropping it silently would make a later schema addition
        // invisible for however long nobody noticed.
        if (o.phrase) lines.push(`${o.phrase}.`);
    }
  }

  if (lines.length === 0) return null;
  return lines.join('\n');
}

module.exports = async function runArenaDigest({ supabaseUrl, headers, config, slug }) {
  const result = { wrote: [], skipped: [], errors: [] };

  if (!config?.force && !weeklyDue(config)) {
    result.skipped.push({ reason: 'not this agent\'s scheduled hour' });
    return result;
  }

  const days = Number.isFinite(Number(config?.period_days)) ? Number(config.period_days) : 7;

  let inputs;
  try {
    inputs = await rpc(supabaseUrl, headers, 'arena_digest_inputs', { p_days: days });
  } catch (err) {
    result.errors.push({ step: 'arena_digest_inputs', error: err.message });
    return result;
  }

  const body = deterministicBody(inputs);
  if (!body) {
    // No observations at all means the window produced nothing the
    // database was willing to state. Publishing an empty digest would
    // be padding; saying so is the same call pickOffBeatChatter() makes.
    result.skipped.push({ reason: 'no observations for this period' });
    return result;
  }

  // Already published for this exact period? The unique constraint
  // makes a second write an upsert rather than a duplicate, so this is
  // about not spending a model call, not about correctness.
  let already = [];
  try {
    already = await restGet(supabaseUrl, headers,
      `arena_digests?period_end=eq.${encodeURIComponent(inputs.period_end)}&select=id&limit=1`);
  } catch (err) {
    result.errors.push({ step: 'dedup-check', error: err.message });
  }

  // Every number the prose is allowed to contain. Listed explicitly
  // rather than scraped from `body`: adding a figure to the prompt
  // without adding it here fails CLOSED -- the grounding check throws
  // the sentence away and the deterministic body ships alone.
  const facts = [];
  for (const o of inputs.observations || []) {
    if (o.value != null) facts.push(String(o.value));
    if (o.previous != null) facts.push(String(o.previous));
    if (o.forecasts != null) facts.push(String(o.forecasts));
  }

  let lead = null;
  if (!already.length) {
    lead = await llm.explainThesis({
      prompt:
        `Write ONE opening sentence for a weekly summary of a forecasting platform.\n\n` +
        `These are the week's findings, already decided:\n` +
        (inputs.observations || []).map((o) => `- ${o.phrase}`).join('\n') +
        `\n\nWrite one sentence that sets up those findings. Do not add a finding that is ` +
        `not listed. Do not praise, advise, or predict.`,
      facts,
      // null, not '' -- this sentence is ADDITIVE (the caller already
      // has its prose), and llm.js distinguishes "nothing is the honest
      // fallback" from "I forgot to pass one", which throws.
      fallback: null,
      maxChars: 220,
      context: { agent_slug: slug },
    });
  }

  const full = lead ? `${lead.trim()}\n\n${body}` : body;

  try {
    // Through record_arena_digest(), never a raw insert: the
    // orchestrator hands each handler that agent's OWN bearer token,
    // and arena_digests has no INSERT policy, so a direct write is
    // refused by RLS every time. This account needs write_reports,
    // granted by an admin through admin_set_capability (schema_v53).
    await rpc(supabaseUrl, headers, 'record_arena_digest', {
      p_period_start: inputs.period_start,
      p_period_end: inputs.period_end,
      p_body: full,
      p_inputs: inputs,
      p_model: lead ? llm.CONFIG.model : null,
    });
    result.wrote.push({
      period_end: inputs.period_end,
      observations: (inputs.observations || []).length,
      quiet_week: !!inputs.quiet_week,
      had_lead: !!lead,
    });
  } catch (err) {
    result.errors.push({ step: 'record_arena_digest', error: err.message });
  }

  return result;
};

module.exports.deterministicBody = deterministicBody;
module.exports.weeklyDue = weeklyDue;
