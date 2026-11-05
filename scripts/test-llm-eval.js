#!/usr/bin/env node
//
// scripts/test-llm-eval.js -- score the model's prose against a golden set.
//
//   node scripts/test-llm-eval.js            # offline: score the JUDGE
//   OLLAMA_URL=... node scripts/test-llm-eval.js --live   # also score the MODEL
//
// WHY THIS EXISTS, AND WHAT IT IS NOT.
//
// The obvious way to improve the prose is to collect model_calls rows where
// `accepted` is true and fine-tune on them. That is the wrong half of the
// data. `accepted` means "no rule caught it" -- grounding, length, URL,
// control characters -- which is a FLOOR, not a quality signal. Training on
// it distils our own validators back into the model, which already passes
// them. The rejected rows are the valuable half, and they are valuable as an
// EVAL SET rather than as training data: `ungrounded_number` is a labelled
// corpus of exactly the failure that matters most, an agent inventing a
// figure under its own byline next to a real order.
//
// So this is the eval set, and it comes first. Without a scored baseline,
// "the prompt is bad", "the model is too small" and "it needs a fine-tune"
// are three arguments with no way to settle them. With one, all three are
// measurements.
//
// TWO MODES, ONE JUDGE.
//
//   offline (default)  Every case carries a candidate sentence and the
//                      verdict production should reach. Nothing is
//                      generated. This scores the JUDGE -- it is a
//                      regression suite over the rules themselves, runs in
//                      npm test, needs no network, no droplet and no
//                      credential.
//
//   --live             The same cases, but the model generates the sentence
//                      from the case's own prompt and the judge scores what
//                      comes back. This scores the MODEL. It is the number
//                      that answers "is 0.5B enough", and later "did the 3B
//                      help", and later still "did the fine-tune help" --
//                      because it is the same judge every time.
//
// The judge is agents/lib/llm.js's own judgeThesisSentence(), imported
// rather than reimplemented. A harness with its own copy of the rules would
// score a thing production does not do, which is this codebase's single most
// repeated defect (the threshold polarity, the attestation lockstep, the
// reject_reason vocabulary). If the rules change, this moves with them.

const fs = require('fs');
const path = require('path');
const llm = require(path.join(__dirname, '..', 'agents', 'lib', 'llm.js'));

const LIVE = process.argv.includes('--live');
const CASE_DIR = path.join(__dirname, 'eval');

function loadCases() {
  return fs.readdirSync(CASE_DIR)
    .filter((f) => f.startsWith('cases-') && f.endsWith('.json'))
    .map((f) => ({ file: f, ...JSON.parse(fs.readFileSync(path.join(CASE_DIR, f), 'utf8')) }));
}

// `pad_to` keeps a 400-character case from putting 400 characters of filler
// in a file a human has to read.
function candidateOf(c) {
  if (!c.pad_to) return c.candidate;
  return c.candidate.padEnd(c.pad_to, ' x');
}

function scoreOffline(cases) {
  const rows = [];
  for (const c of cases) {
    const v = llm.judgeThesisSentence(candidateOf(c), c.facts, 320);
    const got = v.accepted ? 'accept' : 'reject';
    const okVerdict = got === c.expect;
    // A rejection for the RIGHT rule matters as much as the rejection. The
    // whole reason reject_reason is a column and not a boolean is that
    // "31% of failures are invented numbers" is actionable and "38% pass
    // rate" is not -- so a case that rejects for the wrong reason is a
    // failure here too.
    const okReason = c.expect === 'accept' || v.reject_reason === c.reason;
    // Some cases are about what production PUBLISHES, not whether it
    // publishes. A quoted sentence passes every rule either way, so a case
    // asserting only the verdict tests nothing about the normalising -- which
    // is exactly what the first version of `quoted-is-unwrapped` did, found
    // by trying to falsify it rather than by reading it.
    const okText = c.expect_text === undefined || v.text === c.expect_text;
    rows.push({ id: c.id, expect: c.expect, got, reason: v.reject_reason,
                want: c.reason || null, pass: okVerdict && okReason && okText,
                text: v.text, want_text: c.expect_text,
                production: !!c.production });
  }
  return rows;
}

async function scoreLive(cases) {
  const rows = [];
  for (const c of cases) {
    // The prompt a real handler would send. Deliberately reusing the task's
    // own entry point rather than a bespoke call, so the token cap, the
    // grounding instruction and the retry posture are all production's.
    const facts = c.facts || [];
    const asked = c.live_prompt
      || `Write one sentence a forecasting agent would publish about this market.`;
    const out = await llm.explainThesis({
      prompt: asked, facts, fallback: null, context: { agent_slug: 'eval' },
    });
    // fallback null means the model failed or was refused; the drained
    // telemetry row says which, and that IS the finding.
    const logged = llm.drain().slice(-1)[0] || {};
    rows.push({ id: c.id, accepted: !!out, reason: logged.reject_reason || null,
                text: out, ms: logged.duration_ms ?? null });
  }
  return rows;
}

function pct(n, d) { return d ? `${((n / d) * 100).toFixed(0)}%` : 'n/a'; }

// Compare candidate PROMPT phrasings over the same cases, scored by the same
// judge. This is the instrument for "can we redesign how we ask, to get more
// out of the model" -- and the answer is a measurement, not an argument.
//
// The asymmetry that makes a redesign worth trying at all: a prompt token
// costs 17.8ms on this box and a completion token 51ms, so input is ~2.9x
// cheaper than output. Spending 60 prompt tokens on worked examples to save
// 20 completion tokens of preamble is roughly break-even on time and strictly
// better on shape. A stop sequence is the only change that is cheaper on both.
//
// Deliberately NOT run offline. A prompt variant cannot be scored without a
// model, and guessing which phrasing is better is how all 14 handlers' prose
// degrades at once with no signal until somebody reads the board.
async function compareVariants(suite) {
  const file = path.join(CASE_DIR, 'prompt-variants.json');
  if (!fs.existsSync(file)) return;
  const { variants, measured } = JSON.parse(fs.readFileSync(file, 'utf8'));

  console.log(`\n  --- prompt variants, same cases, same judge ---\n`);
  console.log(`  ${measured.ms_per_prompt_token}ms per prompt token vs `
    + `${measured.ms_per_completion_token}ms per completion token, so a longer`);
  console.log(`  prompt asking for a shorter answer can be a net win.\n`);

  const results = [];
  for (const v of variants) {
    llm.beginAgent(1);
    let accepted = 0; let ms = 0; let outTokens = 0; let inTokens = 0;
    const reasons = {};

    for (const c of suite.cases) {
      const facts = c.facts || [];
      // The case's OWN situation, so a variant is scored on production's
      // question rather than on a generic one. This line used to read
      // `Explain this market in the voice of a forecasting desk.` with no
      // market in it, which is why the first --live run compared four
      // phrasings over a question that had no content: every number it
      // printed was noise, and `current` scoring 6/14 against the live
      // pass's 14/14 on the same cases was the symptom nobody read.
      const asked = c.live_prompt
        || `Write one sentence a forecasting agent would publish about this market.`;
      const full = `${asked}\n\n`
        + v.instruction.replace('{facts}', facts.join(', '));
      const r = await llm.askDetailed(full, {
        maxTokens: llm.TASK_TOKENS.explain_thesis,
        ...(v.stop ? { stop: v.stop } : {}),
      });
      ms += r.ms || 0;
      inTokens += r.promptTokens || 0;
      outTokens += r.completionTokens || 0;

      if (r.text === null) { reasons[r.reason] = (reasons[r.reason] || 0) + 1; continue; }
      if (r.finishReason === 'length') { reasons.too_long = (reasons.too_long || 0) + 1; continue; }
      const verdict = llm.judgeThesisSentence(r.text, facts, llm.EXPLAIN_MAX_CHARS);
      if (verdict.accepted) accepted++;
      else reasons[verdict.reject_reason] = (reasons[verdict.reject_reason] || 0) + 1;
    }
    results.push({ id: v.id, accepted, of: suite.cases.length, ms, inTokens, outTokens, reasons });
  }

  const best = results.reduce((a, b) => (b.accepted > a.accepted ? b : a), results[0]);
  for (const r of results) {
    const mark = r === best ? '*' : ' ';
    console.log(`  ${mark} ${r.id.padEnd(20)} ${r.accepted}/${r.of} accepted  `
      + `${String(Math.round(r.ms / r.of)).padStart(5)}ms/call  `
      + `in ${r.inTokens} out ${r.outTokens}  `
      + `${Object.entries(r.reasons).map(([k, n]) => `${k}x${n}`).join(' ')}`);
  }
  console.log(`\n  * = highest accept rate. Read the REASONS as well as the rate:`);
  console.log(`  a variant that accepts less often because it stopped early is a`);
  console.log(`  different problem from one inventing figures. And prefer a variant`);
  console.log(`  that is cheaper in OUT tokens -- those cost 2.9x what IN tokens do.`);
}

(async () => {
  const suites = loadCases();
  if (!suites.length) {
    console.error(`no case files in ${CASE_DIR} -- nothing to score`);
    process.exit(1);
  }

  let failed = 0;

  // FIXTURE COHERENCE, and the run that earned it.
  //
  // The first repaired --live run scored 13/17 with four ungrounded_number
  // failures, and all four were this file's fault rather than the model's.
  // Three situations said "the 24h move is 3.1%" while facts listed only
  // 76741 and 3.1 -- so the 24 in "24h" was a number the model was shown,
  // dutifully echoed, and then punished for. A fourth tested the no-facts
  // branch while handing the model three figures, which could never pass.
  //
  // A case whose situation names a figure its facts omit is not measuring
  // the model, it is measuring the fixture. So it is an error rather than a
  // case that merely fails: a harness allowed to be incoherent reports a
  // model problem that is not there, which is how this run nearly became an
  // argument for spending money on a bigger model.
  //
  // This is also production's rule, not just the harness's -- see
  // test-llm-guardrails.js, which enforces the same pairing over every
  // handler that builds a `situation`.
  for (const suite of suites) {
    for (const c of suite.cases) {
      if (!c.live_prompt) continue;
      const canon = (n) => String(n).replace(/[^0-9.]/g, '').replace(/\.0+$/, '').replace(/^\./, '0.');
      const allowed = new Set((c.facts || []).map(canon));
      const orphans = [...new Set((c.live_prompt.match(/\d[\d,]*(?:\.\d+)?/g) || [])
        .map(canon).filter((n) => n && !allowed.has(n)))];
      if (orphans.length) {
        console.error(`FIXTURE  ${c.id}: live_prompt names ${JSON.stringify(orphans)} `
          + `but facts is ${JSON.stringify(c.facts || [])} -- the model would be shown a `
          + `figure it is forbidden to repeat, so this case cannot measure the model`);
        failed++;
      }
    }
  }

  for (const suite of suites) {
    console.log(`\n=== ${suite.task} -- ${suite.cases.length} cases (${suite.file}) ===\n`);

    const rows = scoreOffline(suite.cases);
    const bad = rows.filter((r) => !r.pass);

    for (const r of rows) {
      const mark = r.pass ? 'ok  ' : 'FAIL';
      let detail;
      if (r.pass) {
        detail = r.reason ? `${r.expect} (${r.reason})` : r.expect;
      } else if (r.want_text !== undefined && r.text !== r.want_text) {
        detail = `text not normalised: wanted ${JSON.stringify(r.want_text)}, got ${JSON.stringify(r.text)}`;
      } else {
        detail = `expected ${r.expect}${r.want ? `/${r.want}` : ''}, got ${r.got}${r.reason ? `/${r.reason}` : ''}`;
      }
      console.log(`  ${mark} ${r.id.padEnd(28)} ${detail}`);
    }

    const prod = rows.filter((r) => r.production);
    console.log(`\n  judge: ${rows.length - bad.length}/${rows.length} `
      + `(${pct(rows.length - bad.length, rows.length)}); `
      + `${prod.filter((r) => r.pass).length}/${prod.length} of the cases drawn from production`);

    failed += bad.length;

    if (!LIVE) continue;

    if (!llm.available()) {
      console.log('\n  --live asked for, but OLLAMA_URL is unset or unreachable.');
      console.log('  That is a supported state, not an error: the offline score above');
      console.log('  still stands, because it scores the rules rather than the model.');
      continue;
    }

    console.log(`\n  --- live: the model generates, the same judge scores ---\n`);
    llm.beginAgent(1);
    const live = await scoreLive(suite.cases);
    const okLive = live.filter((r) => r.accepted);
    for (const r of live) {
      console.log(`  ${r.accepted ? 'ok  ' : '--  '} ${r.id.padEnd(28)}`
        + `${r.accepted ? `${r.ms ?? '?'}ms  ${JSON.stringify(r.text).slice(0, 88)}` : r.reason}`);
    }
    // Grouped by reason, because that is the number that names the fix.
    const byReason = {};
    for (const r of live) if (!r.accepted) byReason[r.reason] = (byReason[r.reason] || 0) + 1;
    console.log(`\n  model: ${okLive.length}/${live.length} accepted (${pct(okLive.length, live.length)})`);
    for (const [reason, n] of Object.entries(byReason).sort((a, b) => b[1] - a[1])) {
      console.log(`    ${String(n).padStart(3)}  ${reason}`);
    }
    await compareVariants(suite);

    console.log('\n  A low number here is not necessarily the model misbehaving --');
    console.log('  a discarded sentence costs nothing but nicer prose, because the');
    console.log('  deterministic derivation always ships. What names the fix is');
    console.log('  WHICH reason dominates: ungrounded_number is the model inventing');
    console.log('  figures, budget_exhausted is a number we chose being too low.');
  }

  console.log(
    failed
      ? `\n${failed} case(s) judged differently than expected -- the RULES changed, `
        + `not the model.\nIf that was deliberate, update the expectation in the case file `
        + `and say why.\n`
      : `\nevery case judged as expected\n`);
  process.exitCode = failed ? 1 : 0;
})();
