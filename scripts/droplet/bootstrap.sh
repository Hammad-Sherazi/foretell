#!/usr/bin/env bash
#
# The whole droplet setup, as ONE paste.
#
# This replaces a six-step chore that was, fairly, abandoned as too
# complicated: ssh-keygen, a deploy key pasted into a GitHub settings page,
# an ssh config block, a clone, then an installer. Nothing about the
# observer needed that; the clone was the only hard part, and only because
# the repository is private.
#
# Paste this whole block into a shell on the droplet:
#
#   bash <(cat <<'EOF'
#   ... this file's contents ...
#   EOF
#   )
#
# or, once the repo is already there, just run it:
#
#   bash ~/Fortell-Prediction-Market/scripts/droplet/bootstrap.sh
#
# It asks for four values with the terminal echo off and writes them to a
# 0600 file. Nothing is passed as an argument, so nothing reaches the shell
# history or the process list, where anything else on the box could read it.
#
# ON THE GITHUB TOKEN, stated rather than buried. A token with read access
# to one private repository now lives on this box. Two things are done about
# that: the git remote is rewritten WITHOUT it immediately after cloning, so
# .git/config (mode 644) never holds a credential, and the token itself goes
# into the same 0600 env file the service-role key already uses. The wrapper
# reads it from there when it pulls.
#
# This box already holds the service-role key, which bypasses RLS entirely,
# so a read-only repo token is not the most sensitive thing here by some
# distance. It is behind Tailscale with zero inbound. Ctrl-C now if you would
# rather not.

set -euo pipefail

REPO_SLUG="Hammad-Sherazi/Fortell-Prediction-Market"
REPO="${FORETELL_REPO:-$HOME/Fortell-Prediction-Market}"
ENV_FILE="${FORETELL_ENV:-$HOME/.foretell.env}"

echo "Foretell aviation observer -- one-paste setup"
echo

# --- node -------------------------------------------------------------
if ! command -v node >/dev/null 2>&1; then
  echo "node is not installed. Installing from NodeSource..."
  curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
  sudo apt-get install -y nodejs
fi
major="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$major" -lt 18 ]; then
  echo "FATAL: node $(node -v) is too old; the agents need 18+ for built-in fetch."
  exit 1
fi
command -v flock >/dev/null 2>&1 || sudo apt-get install -y util-linux
command -v git   >/dev/null 2>&1 || sudo apt-get install -y git
echo "  node $(node -v)"

# --- secrets, before the clone, so one prompt block covers everything ---
if [ -f "$ENV_FILE" ]; then
  echo "  $ENV_FILE already exists -- leaving it alone."
  echo "  Delete it and re-run if you need to change anything."
  # shellcheck disable=SC1090
  set -a; . "$ENV_FILE"; set +a
else
  echo
  echo "  Four values. Each is read with the terminal echo off and written"
  echo "  to $ENV_FILE (mode 600). None is passed as an argument."
  echo
  read -rsp "  GitHub token (read access to the repo): " GH_TOKEN; echo
  read -rp  "  SUPABASE_URL: " SUPABASE_URL
  read -rsp "  SUPABASE_ANON_KEY: " SUPABASE_ANON_KEY; echo
  read -rsp "  SUPABASE_SERVICE_ROLE_KEY: " SUPABASE_SERVICE_ROLE_KEY; echo

  for v in GH_TOKEN SUPABASE_URL SUPABASE_ANON_KEY SUPABASE_SERVICE_ROLE_KEY; do
    if [ -z "${!v:-}" ]; then echo "FATAL: $v is empty."; exit 1; fi
  done

  # Written with a restrictive umask so there is never an instant at which
  # the file exists and is world-readable.
  ( umask 077; cat > "$ENV_FILE" <<ENV
GH_TOKEN=$GH_TOKEN
SUPABASE_URL=$SUPABASE_URL
SUPABASE_ANON_KEY=$SUPABASE_ANON_KEY
SUPABASE_SERVICE_ROLE_KEY=$SUPABASE_SERVICE_ROLE_KEY
ENV
  )
  chmod 600 "$ENV_FILE"
  echo "  wrote $ENV_FILE (mode $(stat -c '%a' "$ENV_FILE"))"
fi

# --- repo -------------------------------------------------------------
if [ -d "$REPO/.git" ]; then
  echo "  repo already at $REPO"
else
  echo "  cloning..."
  git clone --quiet "https://${GH_TOKEN}@github.com/${REPO_SLUG}.git" "$REPO"
  # The token must not persist in .git/config, which is mode 644. The
  # wrapper supplies it per-pull from the 0600 env file instead.
  git -C "$REPO" remote set-url origin "https://github.com/${REPO_SLUG}.git"
  echo "  cloned to $REPO (remote rewritten without the token)"
fi

# --- cron -------------------------------------------------------------
WRAPPER="$REPO/scripts/droplet/observer-cron.sh"
[ -x "$WRAPPER" ] || chmod +x "$WRAPPER"
MARKER="# foretell-aviation-observer"
SCHEDULE="${FORETELL_CRON:-*/15 * * * *}"
( crontab -l 2>/dev/null | grep -v "$MARKER" || true
  echo "$SCHEDULE $WRAPPER $MARKER" ) | crontab -
echo "  cron installed: $SCHEDULE"

# --- prove it works, now, rather than leaving it to find out at 03:00 ---
echo
echo "  running once..."
if "$WRAPPER"; then
  echo
  echo "  Done. Last lines of the log:"
  tail -n 12 "$HOME/foretell-observer.log" 2>/dev/null || true
  echo
  echo "  Expect 15 airports in \"recorded\" and 0 failures. If every airport"
  echo "  failed the run throws rather than exiting green -- that guard exists"
  echo "  because 21 consecutive green runs once wrote nothing at all."
else
  echo
  echo "  The first run FAILED. The log is at $HOME/foretell-observer.log --"
  echo "  the cron entry is installed either way, so fixing the cause is"
  echo "  enough; there is nothing to re-run here."
  exit 1
fi
