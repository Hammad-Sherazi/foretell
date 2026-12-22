---
name: session-report
description: Write the next docs/session-notes-<date>.md — what was built since the previous one, plus the operator's own entries extracted verbatim from the agent transcript. Use when asked for a session report, session summary, session notes, "what have we built since last time", or "give me my entries/inputs verbatim".
---

# Session report

Produces one file, `docs/session-notes-YYYY-MM-DD.md`, in the house style
already set by `docs/session-notes-2026-09-12.md`, `-13.md` and `-19.md`.
Read the most recent of those before writing — it is the format, and it
is more specific than any description of it here.

The report is **not** a changelog. `git log` is already the changelog. A
report earns its place by saying what a defect *was*, why it survived,
and what now stops it recurring — which is the same standard `AGENTS.md`
holds itself to and the reason both documents exist.

---

## 1. Find the window, do not guess it

```bash
ls docs/session-notes-*.md | sort | tail -1
```

**Do not search for `*report*`.** The files are named `session-notes-*`,
so `find . -iname "*session*report*"` returns nothing and invites the
conclusion that no report has ever been written. That happened; it cost a
wrong premise that had to be walked back.

Then take the boundary from the previous report's own commit, not from a
date typed by hand:

```bash
PREV=docs/session-notes-2026-09-19.md          # whatever tail -1 gave
SHA=$(git log --format=%H -1 -- "$PREV")
TS=$(git log --format=%aI -1 -- "$PREV")
echo "$SHA  $TS"
```

`$SHA..HEAD` is the work the report covers. `$TS` is the cut for the
operator's entries. Using one for both keeps the prose and the quotes
describing the same period.

## 2. Assemble the material

```bash
git log --oneline "$SHA"..HEAD | wc -l                       # commit count
git log --format='%h|%ad|%s' --date=short "$SHA"..HEAD        # the spine
git diff --name-only --diff-filter=A "$SHA"..HEAD -- supabase/ | sort
git diff --name-only --diff-filter=A "$SHA"..HEAD | grep -v '^supabase/' | sort
```

Migrations are the skeleton of the narrative here, because almost every
section of every prior report is organised around one. New files outside
`supabase/` tell you which capabilities are genuinely new versus which
are fixes.

Read `AGENTS.md`'s sections for that range — they were written while the
work was fresh and carry the reasoning. The report **compresses** them
for someone catching up; it does not restate them at length.

Do not trust either document as evidence of live state. That rule is
`AGENTS.md`'s own: *a file existing in this repo, even one this file
claims was live-reconciled, is not proof it actually ran.* Say what is
applied and what is not, and where you cannot tell, say that.

## 3. Extract the operator's entries verbatim

```bash
node scripts/extract-user-turns.js \
  "$TRANSCRIPT_ROOT"/<slugified-cwd>/<session-id>.jsonl \
  --since "$TS"
```

`TRANSCRIPT_ROOT` is wherever your harness writes transcripts; run the
script with no arguments and it tells you. Beneath it, the directory is
the working directory with `/` replaced by `-`; there is usually one
`.jsonl` per session, and `ls -lt` finds the live one.

`docs/session-notes-2026-09-19.md` had to admit its own entries were
"verbatim as recorded rather than certainly byte-exact", because they were
rebuilt from a context summary. With the transcript on disk there is no
reason to accept that again — reconstructing from memory is paraphrase
wearing quotation marks, and it puts words under someone's name they did
not write.

The script prints blockquoted Markdown on stdout and its counts on
stderr, so it can be redirected straight into the report. **Read the
stderr counts.** It names what it dropped and why; a run that drops
something surprising is telling you the filter needs a look, and it exits
non-zero rather than quietly reporting that the operator said nothing.

What it excludes and why it has to: `type: "user"` in a transcript is a
*role*, not an author. Tool results, injected `<system-reminder>` blocks,
harness notices, and — the one most likely to be mistaken for real input
— **context-window summaries** all arrive in that role. A summary is a
model's account of earlier turns, so quoting one as the operator's words
attributes the model's prose to them.

Include the entries whole. SQL result pastes, terminal errors and
workflow logs are genuinely what they sent, and the pattern in them (a
run of `NN - Success. No rows returned` next to a question) is a real
record of how the work went.

## 4. Write it

Section per theme, not per commit. The last three reports all open with
one sentence naming the period's theme, and each earns it — *"the
platform got its first real users, and almost everything that broke broke
because we had only ever used it ourselves"* is worth more than any
section under it.

Then, matching the established close:

- **Where things actually stand** — live and running; applied to the live
  project; not yet exercised live; still open and named rather than
  solved; test counts (`npm test` suite count, schema assertion count,
  both from a real run rather than carried forward).
- **The operator's entries, verbatim** — the extractor's output.

Two habits from the prior reports worth keeping:

- **Count from a real run.** `AGENTS.md` carried an overstated assertion
  total for several sections because each one copied the last. Run
  `npm test` and `npm run test:schema` and use what they print.
- **Record corrections.** Where this session said something that later
  turned out wrong, the report says so plainly. A report that only lists
  wins is not a record, and the corrections are the most useful part of
  every prior one.

## 5. Commit it

```bash
npm test
git add docs/session-notes-*.md
git commit -m "Session notes for <range>"
```

Then push to whichever refs this repo is currently tracking (check
`git remote -v` and the recent history — it has pushed to more than one).
