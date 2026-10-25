#!/usr/bin/env bash
#
# One-time setup for the aviation observer on the droplet. Idempotent --
# re-running it updates the crontab entry and leaves everything else.
#
# Run it ON THE DROPLET, over Tailscale:
#
#     ssh <droplet>
#     git clone <repo> ~/Fortell-Prediction-Market     # if not already there
#     bash ~/Fortell-Prediction-Market/scripts/droplet/install.sh
#
# It will PROMPT for the three Supabase values. They are read with the
# terminal echo off and written straight to a 0600 file -- never passed
# as arguments, so they never reach your shell history or the process
# list, where anything else on the box could read them.

set -euo pipefail

REPO="${FORETELL_REPO:-$HOME/Fortell-Prediction-Market}"
ENV_FILE="${FORETELL_ENV:-$HOME/.foretell.env}"
CRON_SCHEDULE="${FORETELL_CRON:-*/15 * * * *}"
WRAPPER="$REPO/scripts/droplet/observer-cron.sh"

echo "Foretell aviation observer -- droplet setup"
echo

# --- node -----------------------------------------------------------
if ! command -v node >/dev/null 2>&1; then
  echo "FATAL: node is not installed."
  echo "  Debian/Ubuntu:  curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash - && sudo apt-get install -y nodejs"
  exit 1
fi
major="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$major" -lt 18 ]; then
  echo "FATAL: node $(node -v) is too old; the agents need 18+ for built-in fetch."
  exit 1
fi
echo "  node $(node -v)"

# --- repo -----------------------------------------------------------
[ -d "$REPO/.git" ] || { echo "FATAL: $REPO is not a git checkout. Clone it first."; exit 1; }
[ -x "$WRAPPER" ] || { echo "FATAL: $WRAPPER missing or not executable."; exit 1; }
echo "  repo $REPO"

# --- flock ----------------------------------------------------------
command -v flock >/dev/null 2>&1 || { echo "FATAL: flock not found (apt-get install util-linux)."; exit 1; }

# --- secrets --------------------------------------------------------
if [ -f "$ENV_FILE" ]; then
  echo "  $ENV_FILE already exists -- leaving it alone."
  echo "  Delete it and re-run if you need to change the keys."
else
  echo
  echo "  The service-role key will live on this box, in $ENV_FILE (mode 600)."
  echo "  That is a real decision: this box currently holds a model and no"
  echo "  secrets. It is behind Tailscale with zero inbound, which is a"
  echo "  reasonable place for it -- but it is a second home for a key that"
  echo "  bypasses RLS entirely. Ctrl-C now if you would rather not."
  echo
  read -rp  "  SUPABASE_URL: " url
  read -rsp "  SUPABASE_ANON_KEY: " anon; echo
  read -rsp "  SUPABASE_SERVICE_ROLE_KEY: " svc; echo

  [ -n "$url" ] && [ -n "$anon" ] && [ -n "$svc" ] || { echo "FATAL: all three are required."; exit 1; }

  umask 077
  cat > "$ENV_FILE" <<EOF
SUPABASE_URL=$url
SUPABASE_ANON_KEY=$anon
SUPABASE_SERVICE_ROLE_KEY=$svc
EOF
  chmod 600 "$ENV_FILE"
  unset url anon svc
  echo "  wrote $ENV_FILE (mode $(stat -c '%a' "$ENV_FILE"))"
fi

# --- crontab --------------------------------------------------------
# Replace any previous Foretell line rather than appending a second one.
marker="# foretell-aviation-observer"
tmp="$(mktemp)"
crontab -l 2>/dev/null | grep -v "$marker" > "$tmp" || true
printf '%s %s >/dev/null 2>&1 %s\n' "$CRON_SCHEDULE" "$WRAPPER" "$marker" >> "$tmp"
crontab "$tmp"
rm -f "$tmp"

echo
echo "  crontab: $CRON_SCHEDULE"
echo
echo "Done. Check it works before walking away:"
echo
echo "    bash $WRAPPER; tail -20 \${FORETELL_LOG:-\$HOME/foretell-observer.log}"
echo
echo "You want to see 15 airports in \"recorded\" and \"0 failure(s)\"."
echo "A red run saying \"could not verify migrations\" means a migration in"
echo "supabase/ has not been applied -- that check is schema_v87 and it is"
echo "doing its job."
echo
echo "The GitHub workflow stays on as a fallback. Duplicate observations"
echo "cost nothing: coverage counts observations, so two rows seconds"
echo "apart only make a window better covered."
