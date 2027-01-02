#!/usr/bin/env bash
#
# Every offline test in this repo, one command:
#
#   npm test
#
# "Offline" is the selection rule. Everything here runs with no network,
# no database and no secrets, so it is safe on any machine and in CI on a
# fork. Two suites are deliberately NOT in here:
#
#   scripts/test-v4-v5-live.js   needs live Supabase credentials
#   scripts/test-schema-local.sh needs postgres server binaries
#
# Run those two by hand. The schema harness in particular is the one that
# answers "does this migration actually apply" -- run it before every
# migration touches production, because production is where schema_v27
# sat unapplied for weeks without anyone noticing.

set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

SUITES=(
  guardrail
  safeguards
  no-vendor-names
  seo-guardrails
  coingecko
  duel
  race
  race-verify-lockstep
  championship
  lending
  race-steward
  race-forecaster
  garage
  devig
  second-opinions
  agent-contracts
  ai-leaderboard
  models
  model-choice
  board
  agent-config
  crowd
  agent-minds
  forecast-log
  setup-passwords
  threshold
  congress
  moltbook-claims
  probability
  discover
  meter
  attestation-lockstep
  weather
  faa
  manifold
  wikipedia
  sports
  quake
  arxiv
  opportunities
  mcp
  racing
  migration-doors
  huggingface
  source-gate
  setup-scripts
  cricket
  cricketdata
  openapi
  workflow-repo
  sports-odds
  migration-ledger
  aviation-observer
  starter-lockstep
  reentry
  order-pricing
  schema-harness-wiring
  canonicalize
  opening-prices
  http-retry
  ecosystem
  ecosystem-scout
  gdelt-retry
  shared-failures
  squad-talk
  news-window
  stated-gap
  home-ticker
  planner
  frontend-static
  handler-lanes
  sql-safety
  live-script-lockstep
  deploy-limits
  seo
  orchestrator
  llm-guardrails
  llm-eval
  personas
  performance-reporter
  generic-agent
  market-maker
)

failed=()
for s in "${SUITES[@]}"; do
  echo "=============================================================="
  echo "  $s"
  echo "=============================================================="
  if ! node "scripts/test-$s.js"; then
    failed+=("$s")
  fi
done

echo "=============================================================="
if [ ${#failed[@]} -eq 0 ]; then
  echo "  all ${#SUITES[@]} suites green"
  echo "=============================================================="
  exit 0
fi
echo "  FAILED: ${failed[*]}"
echo "=============================================================="
exit 1
