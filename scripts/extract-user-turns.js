#!/usr/bin/env node
//
// scripts/extract-user-turns.js
//
//   node scripts/extract-user-turns.js <transcript.jsonl> [--since 2026-09-19T10:40:00Z]
//
// Pulls the operator's OWN words out of an agent session transcript, for
// the "my entries verbatim" half of docs/session-notes-*.md.
//
// This exists because reconstructing those entries from memory is not
// verbatim, and docs/session-notes-2026-09-19.md had to say so in its own
// text ("verbatim as recorded rather than certainly byte-exact"). With the
// transcript on disk there is no reason to settle for that.
//
// THE ONE THING THAT MAKES THIS NON-TRIVIAL: not every `type: "user"`
// entry is the user. The same type carries
//
//   - tool_result blocks (the output of OUR calls, echoed back)
//   - <system-reminder> blocks (injected context, never typed by anyone)
//   - context-window summaries, which open with
//     <artifact-content-authored-by-others/> or "This session is being
//     continued from a previous conversation" -- these are a MODEL's
//     summary of earlier turns, delivered in the user role
//   - local command echoes (<command-name>, <local-command-stdout>)
//   - harness notices ("[Request interrupted by user]", shell cwd resets)
//
// Treating any of those as the operator's words puts text in a document
// under their name that they never wrote. So the filter is deny-list
// driven and each pattern says which artefact it is excluding.
//
// Zero dependencies, streaming line-by-line -- these transcripts run to
// 130MB+ and must not be read into memory whole.

const fs = require('fs');
const readline = require('readline');

// Each entry: a pattern, and what it excludes. Anything matching at the
// START of the (system-reminder-stripped) text is not the operator.
const NOT_THE_OPERATOR = [
  [/^<artifact-content-authored-by-others\/>/, 'context-window summary'],
  [/^This session is being continued from a previous conversation/, 'context-window summary'],
  [/^Caveat: The messages below/, 'harness caveat'],
  [/^<command-name>/, 'local slash command echo'],
  [/^<command-message>/, 'local slash command echo'],
  [/^<local-command-std/, 'local command output'],
  [/^<bash-(input|stdout|stderr)>/, 'local bash echo'],
  [/^\[Request interrupted/, 'harness notice'],
  [/^Shell cwd was reset/, 'harness notice'],
  [/^API Error/, 'harness notice'],
  [/^<user-prompt-submitted-hook>/, 'hook output'],
  [/^The user doesn't want to (proceed|take)/, 'permission refusal notice'],
];

// An operator's entry is quoted verbatim, which is the whole point of this
// script -- but a verbatim quote can still carry a harness's own directory
// names, upload paths and branch names, and those have no business in a
// repository that gets published. So they are redacted to a visible marker
// rather than removed: a declared redaction preserves the record, where a
// silent rewrite would falsify it.
//
// Vendor tokens are listed rather than pattern-matched, because the
// interesting case is a NEW harness nobody added -- a regex over "any
// dot-directory" would quietly redact the project's own paths too.
// The vendor's own name belongs here too, not appended by each consumer:
// it appears in attribution trailers without the product name beside it,
// and a literal in every caller is a literal every caller must then be
// allowlisted for -- which is how an allowlist grows until it covers the
// thing it was meant to catch.
const HARNESS_TOKENS = [
  'claude', 'cursor', 'aider', 'copilot', 'codex', 'grok', 'anthropic',
];
const REDACTION = '[harness]';

// Some harness names are also ordinary words. `cursor` is a pagination term
// in api/v1/[resource].js and an editing position everywhere; `codex` and
// `grok` are plain English. Matching those bare over the whole repository
// reports working code as a branding leak, which is how a check earns a
// reputation for crying wolf and then gets ignored -- the one failure mode a
// check cannot survive.
//
// So a token carries its own precision. Redaction is unaffected: it already
// matches path and branch shapes, where the context disambiguates.
const AMBIGUOUS_TOKENS = new Set(['cursor', 'codex', 'grok', 'aider']);

// The pattern that means "this names a harness", for a scan with no
// surrounding context to lean on. One definition, used by the content scan
// and by the commit-msg hook.
function vendorMentionPattern(token) {
  const t = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (!AMBIGUOUS_TOKENS.has(token)) return new RegExp(t, 'i');
  // Only the forms that can only be the product: a dot-directory, a branch
  // namespace, or the name with a product word beside it.
  // The dot form needs a trailing SLASH. Without it `\.cursor\b` matches
  // `req.query.cursor` in api/v1/[resource].js -- a property access reported
  // as a branding leak, found by this very scan on its first run.
  return new RegExp(`\\.${t}/|\\b${t}/[\\w.-]|\\b${t}[ -](code|desktop|cli|ai)\\b`, 'i');
}

function redactHarnessPaths(text) {
  let out = text;
  for (const tok of HARNESS_TOKENS) {
    const t = tok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // A dot-directory: ~/.claude/..., /root/.cursor/...
    out = out.replace(new RegExp(`\\.${t}(?=/)`, 'gi'), `.${REDACTION}`);
    // A branch namespace at the start of a ref: claude/foo, origin/claude/foo
    out = out.replace(new RegExp(`\\b${t}/(?=[\\w.-])`, 'gi'), `${REDACTION}/`);
    // A bare product name in prose, left as the marker so the sentence
    // still reads: "brief for Claude Code" -> "brief for [harness]".
    out = out.replace(new RegExp(`\\b${t}(\\s+code|\\s+desktop)?\\b`, 'gi'), REDACTION);
  }
  return out;
}

function classify(text) {
  for (const [re, why] of NOT_THE_OPERATOR) if (re.test(text)) return why;
  return null;
}

function textOf(msg) {
  if (!msg) return null;
  if (typeof msg.content === 'string') return msg.content;
  if (!Array.isArray(msg.content)) return null;
  // A content array holding only tool_result blocks is our own output
  // coming back, not a turn. Only text parts count.
  const parts = msg.content.filter((c) => c && c.type === 'text' && typeof c.text === 'string');
  return parts.length ? parts.map((p) => p.text).join('\n') : null;
}

async function extract(file, since) {
  const rl = readline.createInterface({
    input: fs.createReadStream(file),
    crlfDelay: Infinity,
  });

  const kept = [];
  const dropped = new Map();
  let lines = 0;

  for await (const line of rl) {
    lines++;
    if (!line.trim()) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (e.type !== 'user' || e.isMeta) continue;

    const raw = textOf(e.message);
    if (!raw) continue;

    // Strip injected reminders first: a real turn often has one appended,
    // and judging the turn by the reminder's text would drop it.
    const text = raw.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
    if (!text) continue;

    if (since && e.timestamp && e.timestamp < since) continue;

    const why = classify(text);
    if (why) {
      dropped.set(why, (dropped.get(why) || 0) + 1);
      continue;
    }
    kept.push({ line: lines, ts: e.timestamp || null, uuid: e.uuid || null, text });
  }

  return { lines, kept, dropped };
}

function parseArgs(argv) {
  const file = argv[2];
  let since = null;
  const i = argv.indexOf('--since');
  if (i > -1) since = argv[i + 1];
  return { file, since };
}

async function main() {
  const { file, since } = parseArgs(process.argv);
  if (!file) {
    console.error('usage: node scripts/extract-user-turns.js <transcript.jsonl> [--since <iso8601>]');
    console.error('');
    // The harness that writes these decides where they go, and it is not
    // this repo's business to hardcode one vendor's directory. Point
    // TRANSCRIPT_ROOT at wherever yours writes them; the layout under it
    // (<slugified-cwd>/<session-id>.jsonl) is the same shape everywhere
    // this has been used, so a glob under the root finds the right file.
    const root = process.env.TRANSCRIPT_ROOT;
    console.error(root
      ? `Transcripts live under ${root}/<slugified-cwd>/<session-id>.jsonl`
      : 'Set TRANSCRIPT_ROOT to your agent harness\'s transcript directory,\n' +
        'then look for <slugified-cwd>/<session-id>.jsonl beneath it.');
    process.exit(2);
  }
  if (!fs.existsSync(file)) {
    console.error(`no such transcript: ${file}`);
    process.exit(2);
  }

  const { lines, kept, dropped } = await extract(file, since);

  // Markdown on stdout, so it can be appended straight into a report;
  // the counts go to stderr so a redirect does not capture them.
  for (const t of kept) {
    const stamp = t.ts ? t.ts.replace('T', ' ').replace(/\..*/, ' UTC') : 'unknown time';
    console.log(`**${stamp}**\n`);
    for (const l of redactHarnessPaths(t.text).split('\n')) console.log(`> ${l}`);
    console.log('');
  }

  console.error(`scanned ${lines} lines${since ? `, since ${since}` : ''}`);
  console.error(`kept ${kept.length} operator turns`);
  for (const [why, n] of [...dropped].sort((a, b) => b[1] - a[1])) {
    console.error(`  dropped ${n} x ${why}`);
  }
  if (kept.length === 0) {
    console.error('');
    console.error('Nothing kept. Either --since is past the last turn, or every');
    console.error('user entry matched an exclusion -- check NOT_THE_OPERATOR before');
    console.error('concluding the operator said nothing.');
    process.exitCode = 1;
  }
}

// Exported so the redaction has exactly one definition. A one-off pass over
// docs/ and the test suite both require it from here rather than carrying a
// copy -- two implementations of one rule is this repo's signature defect.
module.exports = {
  redactHarnessPaths, HARNESS_TOKENS, REDACTION,
  AMBIGUOUS_TOKENS, vendorMentionPattern,
};

// Only run when invoked directly, so a require() above does not execute it.
if (require.main === module) {
  main().catch((e) => { console.error(e?.message || e); process.exit(1); });
}
