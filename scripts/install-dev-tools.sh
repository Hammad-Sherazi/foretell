#!/usr/bin/env bash
#
# scripts/install-dev-tools.sh
#
# Installs this repo's development skills into whichever agent harness is
# being used. The skills themselves live in tools/ under neutral names and
# are tracked; the harness directories they get copied into are gitignored,
# because a public repository should not carry a vendor's folder name.
#
# Re-run after a fresh clone, or after editing anything under tools/.
# Idempotent.
set -euo pipefail
cd "$(dirname "$0")/.."

# Harness directories are DISCOVERED, not named. A hardcoded list would put
# the vendor's name back into a tracked file -- the exact thing this script
# exists to avoid -- and a glob also picks up a harness nobody has added yet.
# Every agent harness seen so far keeps skills at <dot-dir>/skills.
candidates="${AGENT_SKILLS_DIR:-}"
for d in .*/; do
  d="${d%/}"
  case "$d" in .|..|.git) continue ;; esac
  [ -d "$d/skills" ] && candidates="$candidates $d/skills"
done

installed=0
seen=""
for target in $candidates; do
  [ -n "$target" ] || continue
  # AGENT_SKILLS_DIR often names a directory the glob also found; installing
  # twice is harmless but the duplicate output reads as a bug.
  case " $seen " in *" $target "*) continue ;; esac
  seen="$seen $target"
  mkdir -p "$target"
  for skill in tools/*/; do
    [ -f "${skill}SKILL.md" ] || continue
    name="$(basename "$skill")"
    rm -rf "${target:?}/$name"
    cp -R "$skill" "$target/$name"
    echo "installed $name -> $target/$name"
    installed=$((installed + 1))
  done
done

# Git does not share hooks, so every clone has to be pointed at them. The
# commit-msg hook refuses a message naming the agent harness -- the one
# check that must run BEFORE the object is written, since the only remedy
# afterwards is a history rewrite.
if [ -d .githooks ]; then
  git config core.hooksPath .githooks
  echo "hooks: core.hooksPath -> .githooks"
fi

if [ "$installed" -eq 0 ]; then
  echo "no agent harness directory found." >&2
  echo "set AGENT_SKILLS_DIR=<your harness's skills dir> and re-run." >&2
  exit 1
fi
