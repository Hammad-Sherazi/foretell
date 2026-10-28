#!/usr/bin/env bash
#
# The aviation observer, run from the droplet on a real schedule.
#
# WHY THIS EXISTS. GitHub Actions does not deliver the cadence aviation
# needs, and that is measured rather than assumed. Over 21 runs scheduled
# at 7,22,37,52 past every hour -- 96 a day:
#
#     delivered   6.6 runs/day   (a 7% landing rate)
#     mean gap    3.8h
#     85% of gaps exceeded aviation_window_coverage()'s 150-minute tolerance
#
# Quadrupling the schedule bought 35% more runs, which says GitHub
# throttles per REPOSITORY rather than per schedule. So "schedule more
# often" is a strategy that has already hit its ceiling.
#
# The FAA feed keeps no history, so an hour not observed can never be
# recovered -- and because ground stops are rare, most aviation markets
# will want to resolve NO, which is exactly the answer that requires real
# coverage. v86's bracketing makes YES provable across a gap; it cannot
# make NO provable. So the common case is the one that fails.
#
# This box already runs 24/7 for Ollama and is idle most of it. One
# national HTTP call plus fifteen RPCs is ~10s of mostly waiting.
#
# The GitHub workflow is deliberately LEFT IN PLACE as a fallback. A
# duplicate observation costs nothing -- coverage counts observations, so
# two rows seconds apart only make a window better covered.

set -uo pipefail

REPO="${FORETELL_REPO:-$HOME/Fortell-Prediction-Market}"
ENV_FILE="${FORETELL_ENV:-$HOME/.foretell.env}"
LOG="${FORETELL_LOG:-$HOME/foretell-observer.log}"
LOCK="${FORETELL_LOCK:-/tmp/foretell-observer.lock}"

log() { printf '%s %s\n' "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" "$*" >> "$LOG"; }

# One at a time. A 15-minute schedule against a ~10s run has enormous
# headroom, but a hung fetch must not let runs pile up on a 1GB box.
exec 9>"$LOCK"
if ! flock -n 9; then
  log "skipped: a previous run still holds the lock"
  exit 0
fi

if [ ! -f "$ENV_FILE" ]; then
  log "FATAL: $ENV_FILE does not exist -- run scripts/droplet/install.sh"
  exit 1
fi

# The service-role key lives in this file. Refuse to read it if anyone
# else on the box can.
perms="$(stat -c '%a' "$ENV_FILE" 2>/dev/null || echo '???')"
if [ "$perms" != "600" ]; then
  log "FATAL: $ENV_FILE is mode $perms, expected 600 -- refusing to load the service-role key"
  exit 1
fi

# shellcheck disable=SC1090
set -a; . "$ENV_FILE"; set +a

cd "$REPO" || { log "FATAL: $REPO is not a directory"; exit 1; }

# Run what was last pushed, the same as the GitHub workflow's checkout
# does. Non-fatal: a network blip must cost us freshness, never the
# observation -- which is the thing that cannot be backfilled.
# The remote deliberately carries no credential (.git/config is mode 644),
# so a private-repo pull needs the token supplied for this one command from
# the 0600 env file. Unset, this is a public clone or an offline box, and
# the pull simply fails the way it always could -- which is a warning, not a
# reason to skip the observation.
if [ -n "${GH_TOKEN:-}" ]; then
  git -c "url.https://${GH_TOKEN}@github.com/.insteadOf=https://github.com/" \
      pull --ff-only --quiet 2>>"$LOG" || git_pull_failed=1
else
  git pull --ff-only --quiet 2>>"$LOG" || git_pull_failed=1
fi
if [ "${git_pull_failed:-0}" = "1" ]; then
  log "warning: git pull failed, running the checkout as it stands"
fi

out="$(ONLY_HANDLER=aviation-observer node agents/orchestrator.js 2>&1)"
rc=$?
printf '%s\n' "$out" >> "$LOG"
log "exit=$rc"

# Keep the log bounded without needing logrotate configured.
if [ "$(stat -c '%s' "$LOG" 2>/dev/null || echo 0)" -gt 5242880 ]; then
  tail -n 2000 "$LOG" > "$LOG.tmp" && mv "$LOG.tmp" "$LOG"
  log "log truncated to the last 2000 lines"
fi

exit "$rc"
