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

installed=0
seen=""
for target in "${AGENT_SKILLS_DIR:-}" .claude/skills .cursor/skills; do
  [ -n "$target" ] || continue
  # AGENT_SKILLS_DIR often names one of the defaults; installing twice is
  # harmless but the duplicate output reads as a bug.
  case " $seen " in *" $target "*) continue ;; esac
  seen="$seen $target"
  # Only populate a harness that is actually present, except for an
  # explicit AGENT_SKILLS_DIR, which is a deliberate request.
  if [ "$target" != "${AGENT_SKILLS_DIR:-}" ] && [ ! -d "$(dirname "$target")" ]; then
    continue
  fi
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

if [ "$installed" -eq 0 ]; then
  echo "no agent harness directory found." >&2
  echo "set AGENT_SKILLS_DIR=<your harness's skills dir> and re-run." >&2
  exit 1
fi
