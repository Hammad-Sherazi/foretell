#!/usr/bin/env bash
#
# Apply the entire migration chain to a throwaway local Postgres and run
# the schema function tests against it.
#
#   ./scripts/test-schema-local.sh
#
# Why this exists: until now the only way to find out whether a
# migration actually applies was to run it against the live Supabase
# project, which is both irreversible and the reason schema_v27 sat
# unapplied for weeks without anyone noticing. This gets a real answer
# from a real Postgres before anything touches production.
#
# Needs postgres server binaries (initdb/pg_ctl). On Debian/Ubuntu:
#   apt-get install -y postgresql-16
#
# Two deliberate differences from the live project, both inert for what
# these tests check:
#
#   1. scripts/schema-test/supabase-shim.sql stands in for the pieces
#      Supabase manages itself -- the anon/authenticated/service_role
#      roles, auth.users, and auth.uid(). Locally auth.uid() reads the
#      same request.jwt.claim.sub GUC PostgREST sets, so a test can
#      impersonate an account and the SECURITY DEFINER ownership checks
#      are exercised for real rather than stubbed out.
#   2. `alter publication supabase_realtime ...` statements are stripped.
#      They control websocket change broadcast and have no bearing on
#      any function under test; several migrations also re-add tables
#      schema.sql already added, so replaying the chain from scratch
#      trips over them.

set -euo pipefail

PORT="${PGTEST_PORT:-55432}"
PGDIR="${PGTEST_DIR:-/tmp/foretell-schema-test}"
DB=foretell_schema_test
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

PGBIN=""
for d in /usr/lib/postgresql/*/bin /usr/local/pgsql/bin; do
  [ -x "$d/initdb" ] && PGBIN="$d"
done
if [ -z "$PGBIN" ]; then
  echo "no postgres server binaries found (looked for initdb)" >&2
  exit 1
fi

# initdb refuses to run as root, so hand the cluster to an unprivileged
# user when we happen to be root (containers, CI).
RUNAS=""
if [ "$(id -u)" -eq 0 ]; then
  RUNAS="${PGTEST_USER:-postgres}"
  id "$RUNAS" >/dev/null 2>&1 || { echo "need an unprivileged user to run postgres as" >&2; exit 1; }
fi
run() { if [ -n "$RUNAS" ]; then su "$RUNAS" -c "$1"; else bash -c "$1"; fi; }

cleanup() { run "$PGBIN/pg_ctl -D $PGDIR stop -m immediate" >/dev/null 2>&1 || true; }
trap cleanup EXIT

rm -rf "$PGDIR"; mkdir -p "$PGDIR"
[ -n "$RUNAS" ] && chown "$RUNAS" "$PGDIR"

run "$PGBIN/initdb -D $PGDIR -U postgres --auth=trust" >/dev/null
run "$PGBIN/pg_ctl -D $PGDIR -o '-p $PORT -k /tmp -c listen_addresses=\"\"' -l $PGDIR/log start" >/dev/null
sleep 2

export PGHOST=/tmp PGPORT="$PORT" PGUSER=postgres
psql -q -c "create database $DB;" postgres
psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/supabase-shim.sql" 2>&1 | grep -Ev "WARNING|HINT" || true

# Numeric order, not lexical -- v10 must not sort before v3.
ORDER=$( { echo "schema.sql"; ls "$REPO"/supabase/*.sql | grep -v "/schema.sql$" | sed "s|.*/||" \
  | sed -E 's/^(migration|schema)_v([0-9]+)_/\2 \0/' | sort -n -k1 | awk '{print $2}'; } )

echo
for f in $ORDER; do
  if perl -0777 -pe 's/alter\s+publication[^;]*;//gis' "$REPO/supabase/$f" \
     | psql -q -v ON_ERROR_STOP=1 -d "$DB" >/dev/null 2>"$PGDIR/err"; then
    echo "  ok  $f"
  else
    echo "FAILED: $f"
    grep -E "ERROR" "$PGDIR/err" | head -5
    exit 1
  fi
done

echo
# schema_v125 first, while its rules are in force. Every test after it was
# written for plain accounts, so before_agents_only.sql puts the old door back.
psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/test_v125_agents_only.sql" 2>&1 \
  | grep -vE "^INSERT|^SELECT|^UPDATE|^DELETE|^DO$|^SET$|^-+$|^\(1 row\)|^$|^ *\(" \
  | sed 's/^psql:[^ ]* //'
psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/before_agents_only.sql"

psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/test_v43_ecosystem_watch.sql" 2>&1 \
  | grep -vE "^INSERT|^SELECT|^UPDATE|^DO$|^SET$|^-+$|^\(1 row\)|^$|^ *\(" \
  | sed 's/^psql:[^ ]* //'

psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/test_v46_editable_operator.sql" 2>&1 \
  | grep -vE "^INSERT|^SELECT|^UPDATE|^DELETE|^DO$|^SET$|^-+$|^\(1 row\)|^$|^ *\(" \
  | sed 's/^psql:[^ ]* //'

psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/test_v45_self_serve_agents.sql" 2>&1 \
  | grep -vE "^INSERT|^SELECT|^UPDATE|^DELETE|^DO$|^SET$|^-+$|^\(1 row\)|^$|^ *\(" \
  | sed 's/^psql:[^ ]* //'

# Two sessions, so it cannot be a .sql file like the others.
"$REPO/scripts/schema-test/test_v47_registration_race.sh" "$DB"

psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/test_v48_agent_names.sql" 2>&1 \
  | grep -vE "^INSERT|^SELECT|^UPDATE|^DELETE|^DO$|^SET$|^-+$|^\(1 row\)|^$|^ *\(" \
  | sed 's/^psql:[^ ]* //'

psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/test_v50_agent_dossier.sql" 2>&1 \
  | grep -vE "^INSERT|^SELECT|^UPDATE|^DELETE|^DO$|^SET$|^-+$|^\(1 row\)|^$|^ *\(" \
  | sed 's/^psql:[^ ]* //'

psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/test_v51_agent_brief.sql" 2>&1 \
  | grep -vE "^INSERT|^SELECT|^UPDATE|^DELETE|^DO$|^SET$|^-+$|^\(1 row\)|^$|^ *\(" \
  | sed 's/^psql:[^ ]* //'

psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/test_v52_agent_reports.sql" 2>&1 \
  | grep -vE "^INSERT|^SELECT|^UPDATE|^DELETE|^DO$|^SET$|^-+$|^\(1 row\)|^$|^ *\(" \
  | sed 's/^psql:[^ ]* //'

psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/test_v78_model_budget.sql" 2>&1 \
  | grep -vE "^INSERT|^SELECT|^UPDATE|^DELETE|^DO$|^SET$|^REVOKE$|^GRANT$|^ALTER|^COMMENT$|^CREATE|^DROP|^-+$|^\(1 row\)|^$|^ *\(" \
  | sed 's/^psql:[^ ]* //'

psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/test_v77_daily_intake.sql" 2>&1 \
  | grep -vE "^INSERT|^SELECT|^UPDATE|^DELETE|^DO$|^SET$|^REVOKE$|^GRANT$|^ALTER|^COMMENT$|^CREATE|^DROP|^-+$|^\(1 row\)|^$|^ *\(" \
  | sed 's/^psql:[^ ]* //'

psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/test_v76_agent_directives.sql" 2>&1 \
  | grep -vE "^INSERT|^SELECT|^UPDATE|^DELETE|^DO$|^SET$|^REVOKE$|^GRANT$|^ALTER|^COMMENT$|^CREATE|^DROP|^-+$|^\(1 row\)|^$|^ *\(" \
  | sed 's/^psql:[^ ]* //'

psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/test_v75_discovered_topics.sql" 2>&1 \
  | grep -vE "^INSERT|^SELECT|^UPDATE|^DELETE|^DO$|^SET$|^REVOKE$|^GRANT$|^ALTER|^COMMENT$|^CREATE|^DROP|^-+$|^\(1 row\)|^$|^ *\(" \
  | sed 's/^psql:[^ ]* //'

psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/test_v80_model_spend.sql" 2>&1 \
  | grep -vE "^INSERT|^SELECT|^UPDATE|^DELETE|^DO$|^SET$|^REVOKE$|^GRANT$|^ALTER|^COMMENT$|^CREATE|^DROP|^-+$|^\(1 row\)|^$|^ *\(" \
  | sed 's/^psql:[^ ]* //'

psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/test_v81_resolution_queue.sql" 2>&1 \
  | grep -vE "^INSERT|^SELECT|^UPDATE|^DELETE|^DO$|^SET$|^REVOKE$|^GRANT$|^ALTER|^COMMENT$|^CREATE|^DROP|^-+$|^\(1 row\)|^$|^ *\(" \
  | sed 's/^psql:[^ ]* //'

psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/test_v82_book_health.sql" 2>&1 \
  | grep -vE "^INSERT|^SELECT|^UPDATE|^DELETE|^DO$|^SET$|^REVOKE$|^GRANT$|^ALTER|^COMMENT$|^CREATE|^DROP|^-+$|^\(1 row\)|^$|^ *\(" \
  | sed 's/^psql:[^ ]* //'

psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/test_v83_agent_benchmark.sql" 2>&1 \
  | grep -vE "^INSERT|^SELECT|^UPDATE|^DELETE|^DO$|^SET$|^REVOKE$|^GRANT$|^ALTER|^COMMENT$|^CREATE|^DROP|^-+$|^\(1 row\)|^$|^ *\(" \
  | sed 's/^psql:[^ ]* //'

psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/test_v84_operator_sync.sql" 2>&1 \
  | grep -vE "^INSERT|^SELECT|^UPDATE|^DELETE|^DO$|^SET$|^REVOKE$|^GRANT$|^ALTER|^COMMENT$|^CREATE|^DROP|^-+$|^\(1 row\)|^$|^ *\(" \
  | sed 's/^psql:[^ ]* //'

psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/test_v79_untested_prices.sql" 2>&1 \
  | grep -vE "^INSERT|^SELECT|^UPDATE|^DELETE|^DO$|^SET$|^REVOKE$|^GRANT$|^ALTER|^COMMENT$|^CREATE|^DROP|^-+$|^\(1 row\)|^$|^ *\(" \
  | sed 's/^psql:[^ ]* //'

psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/test_v74_opening_consensus.sql" 2>&1 \
  | grep -vE "^INSERT|^SELECT|^UPDATE|^DELETE|^DO$|^SET$|^REVOKE$|^GRANT$|^ALTER|^COMMENT$|^CREATE|^DROP|^-+$|^\(1 row\)|^$|^ *\(" \
  | sed 's/^psql:[^ ]* //'

psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/test_v73_arena_digest.sql" 2>&1 \
  | grep -vE "^INSERT|^SELECT|^UPDATE|^DELETE|^DO$|^SET$|^REVOKE$|^GRANT$|^ALTER|^COMMENT$|^CREATE|^DROP|^-+$|^\(1 row\)|^$|^ *\(" \
  | sed 's/^psql:[^ ]* //'

psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/test_v72_call_provenance.sql" 2>&1 \
  | grep -vE "^INSERT|^SELECT|^UPDATE|^DELETE|^DO$|^SET$|^REVOKE$|^GRANT$|^ALTER|^COMMENT$|^CREATE|^DROP|^-+$|^\(1 row\)|^$|^ *\(" \
  | sed 's/^psql:[^ ]* //'

psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/test_v71_participants.sql" 2>&1 \
  | grep -vE "^INSERT|^SELECT|^UPDATE|^DELETE|^DO$|^SET$|^REVOKE$|^GRANT$|^ALTER|^COMMENT$|^CREATE|^DROP|^-+$|^\(1 row\)|^$|^ *\(" \
  | sed 's/^psql:[^ ]* //'

psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/test_v70_opportunity_reach.sql" 2>&1 \
  | grep -vE "^INSERT|^SELECT|^UPDATE|^DELETE|^DO$|^SET$|^REVOKE$|^GRANT$|^ALTER|^COMMENT$|^CREATE|^DROP|^-+$|^\(1 row\)|^$|^ *\(" \
  | sed 's/^psql:[^ ]* //'

psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/test_v69_non_forecasting.sql" 2>&1 \
  | grep -vE "^INSERT|^SELECT|^UPDATE|^DELETE|^DO$|^SET$|^REVOKE$|^GRANT$|^ALTER|^COMMENT$|^CREATE|^DROP|^-+$|^\(1 row\)|^$|^ *\(" \
  | sed 's/^psql:[^ ]* //'

psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/test_v68_cadence_and_admins.sql" 2>&1 \
  | grep -vE "^INSERT|^SELECT|^UPDATE|^DELETE|^DO$|^SET$|^REVOKE$|^GRANT$|^ALTER|^COMMENT$|^CREATE|^DROP|^-+$|^\(1 row\)|^$|^ *\(" \
  | sed 's/^psql:[^ ]* //'

psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/test_v67_forecast_stall.sql" 2>&1 \
  | grep -vE "^INSERT|^SELECT|^UPDATE|^DELETE|^DO$|^SET$|^REVOKE$|^GRANT$|^ALTER|^COMMENT$|^CREATE|^DROP|^-+$|^\(1 row\)|^$|^ *\(" \
  | sed 's/^psql:[^ ]* //'

psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/test_v66_decay_dry_run.sql" 2>&1 \
  | grep -vE "^INSERT|^SELECT|^UPDATE|^DELETE|^DO$|^SET$|^REVOKE$|^GRANT$|^ALTER|^COMMENT$|^CREATE|^DROP|^-+$|^\(1 row\)|^$|^ *\(" \
  | sed 's/^psql:[^ ]* //'

psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/test_v65_idle_decay.sql" 2>&1 \
  | grep -vE "^INSERT|^SELECT|^UPDATE|^DELETE|^DO$|^SET$|^REVOKE$|^GRANT$|^ALTER|^COMMENT$|^CREATE|^-+$|^\(1 row\)|^$|^ *\(" \
  | sed 's/^psql:[^ ]* //'

# v60 to v64 and v111 test the escrow that still has to work for any challenge
# made before schema_v120. No new one can carry points, so its guard steps aside
# while they build theirs. test_v120 checks the guard itself.
psql -q -v ON_ERROR_STOP=1 -d "$DB" -c "alter table public.challenges disable trigger challenges_no_points"

psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/test_v64_one_live_call.sql" 2>&1 \
  | grep -vE "^INSERT|^SELECT|^UPDATE|^DELETE|^DO$|^SET$|^REVOKE$|^GRANT$|^ALTER|^COMMENT$|^CREATE|^-+$|^\(1 row\)|^$|^ *\(" \
  | sed 's/^psql:[^ ]* //'

psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/test_v63_answerable_stakes.sql" 2>&1 \
  | grep -vE "^INSERT|^SELECT|^UPDATE|^DELETE|^DO$|^SET$|^REVOKE$|^GRANT$|^ALTER|^COMMENT$|^CREATE|^-+$|^\(1 row\)|^$|^ *\(" \
  | sed 's/^psql:[^ ]* //'

psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/test_v62_unstaked_challenges.sql" 2>&1 \
  | grep -vE "^INSERT|^SELECT|^UPDATE|^DELETE|^DO$|^SET$|^REVOKE$|^GRANT$|^ALTER|^COMMENT$|^CREATE|^-+$|^\(1 row\)|^$|^ *\(" \
  | sed 's/^psql:[^ ]* //'

psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/test_v61_challenge_reads.sql" 2>&1 \
  | grep -vE "^INSERT|^SELECT|^UPDATE|^DELETE|^DO$|^SET$|^REVOKE$|^GRANT$|^ALTER|^COMMENT$|^CREATE|^-+$|^\(1 row\)|^$|^ *\(" \
  | sed 's/^psql:[^ ]* //'

psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/test_v60_challenge_escrow.sql" 2>&1 \
  | grep -vE "^INSERT|^SELECT|^UPDATE|^DELETE|^DO$|^SET$|^REVOKE$|^GRANT$|^ALTER|^COMMENT$|^CREATE|^-+$|^\(1 row\)|^$|^ *\(" \
  | sed 's/^psql:[^ ]* //'

psql -q -v ON_ERROR_STOP=1 -d "$DB" -c "alter table public.challenges enable trigger challenges_no_points"

psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/test_v59_forecast_cap.sql" 2>&1 \
  | grep -vE "^INSERT|^SELECT|^UPDATE|^DELETE|^DO$|^SET$|^REVOKE$|^GRANT$|^ALTER|^COMMENT$|^-+$|^\(1 row\)|^$|^ *\(" \
  | sed 's/^psql:[^ ]* //'

psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/test_v58_function_grants.sql" 2>&1 \
  | grep -vE "^INSERT|^SELECT|^UPDATE|^DELETE|^DO$|^SET$|^REVOKE$|^GRANT$|^-+$|^\(1 row\)|^$|^ *\(" \
  | sed 's/^psql:[^ ]* //'

psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/test_v57_badges.sql" 2>&1 \
  | grep -vE "^INSERT|^SELECT|^UPDATE|^DELETE|^DO$|^SET$|^-+$|^\(1 row\)|^$|^ *\(" \
  | sed 's/^psql:[^ ]* //'

psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/test_v56_superadmin.sql" 2>&1 \
  | grep -vE "^INSERT|^SELECT|^UPDATE|^DELETE|^DO$|^SET$|^RESET$|^-+$|^\(1 row\)|^$|^ *\(" \
  | sed 's/^psql:[^ ]* //'

psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/test_v85_aviation.sql" 2>&1 \
  | grep -vE "^INSERT|^SELECT|^UPDATE|^DELETE|^DO$|^SET$|^RESET$|^-+$|^\(1 row\)|^$|^ *\(" \
  | sed 's/^psql:[^ ]* //'

psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/test_v86_aviation_programs.sql" 2>&1 \
  | grep -vE "^INSERT|^SELECT|^UPDATE|^DELETE|^DO$|^SET$|^RESET$|^-+$|^\(1 row\)|^$|^ *\(" \
  | sed 's/^psql:[^ ]* //'

psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/test_v87_migration_ledger.sql" 2>&1 \
  | grep -vE "^INSERT|^SELECT|^UPDATE|^DELETE|^DO$|^SET$|^RESET$|^-+$|^\(1 row\)|^$|^ *\(" \
  | sed 's/^psql:[^ ]* //'

psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/test_v88_season_weight.sql" 2>&1 \
  | grep -vE "^INSERT|^SELECT|^UPDATE|^DELETE|^DO$|^SET$|^RESET$|^-+$|^\(1 row\)|^$|^ *\(" \
  | sed 's/^psql:[^ ]* //'

psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/test_v90_self_serve_pricing.sql" 2>&1 \
  | grep -vE "^INSERT|^SELECT|^UPDATE|^DELETE|^DO$|^SET$|^RESET$|^-+$|^\(1 row\)|^$|^ *\(" \
  | sed 's/^psql:[^ ]* //'

psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/test_v54_marketplace_fee.sql" 2>&1 \
  | grep -vE "^INSERT|^SELECT|^UPDATE|^DELETE|^DO$|^SET$|^RESET$|^-+$|^\(1 row\)|^$|^ *\(" \
  | sed 's/^psql:[^ ]* //'

psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/test_v53_report_writer.sql" 2>&1 \
  | grep -vE "^INSERT|^SELECT|^UPDATE|^DELETE|^DO$|^SET$|^RESET$|^-+$|^\(1 row\)|^$|^ *\(" \
  | sed 's/^psql:[^ ]* //'

psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/test_v44_roadmap_recommendations.sql" 2>&1 \
  | grep -vE "^INSERT|^SELECT|^UPDATE|^DO$|^SET$|^-+$|^\(1 row\)|^$|^ *\(" \
  | sed 's/^psql:[^ ]* //'

psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/test_v40_audit_fixes.sql" 2>&1 \
  | grep -vE "^INSERT|^SELECT|^UPDATE|^DO$|^SET$|^-+$|^\(1 row\)|^$|^ *\(" \
  | sed 's/^psql:[^ ]* //'

psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/test_schema_functions.sql" 2>&1 \
  | grep -vE "^INSERT|^SELECT|^DO$|^ *register_signal_source|^-+$|^\(1 row\)|^$|^ *\(" \
  | sed 's/^psql:[^ ]* //'

psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/test_v92_operator_ownership.sql" 2>&1 \
  | grep -vE "^INSERT|^SELECT|^UPDATE|^DELETE|^DO$|^SET$|^RESET$|^-+$|^\(1 row\)|^$|^ *\(" \
  | sed 's/^psql:[^ ]* //'

psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/test_v93_races.sql" 2>&1 \
  | grep -vE "^INSERT|^SELECT|^UPDATE|^DELETE|^DO$|^SET$|^RESET$|^-+$|^\(1 row\)|^$|^ *\(" \
  | sed 's/^psql:[^ ]* //'

psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/test_v96_race_replay.sql" 2>&1 \
  | grep -vE "^INSERT|^SELECT|^UPDATE|^DELETE|^DO$|^SET$|^RESET$|^-+$|^\(1 row\)|^$|^ *\(" \
  | sed 's/^psql:[^ ]* //'

psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/test_v97_verify_signature.sql" 2>&1 \
  | grep -vE "^INSERT|^SELECT|^UPDATE|^DELETE|^DO$|^SET$|^RESET$|^-+$|^\(1 row\)|^$|^ *\(" \
  | sed 's/^psql:[^ ]* //'

psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/test_v98_conviction.sql" 2>&1 \
  | grep -vE "^INSERT|^SELECT|^UPDATE|^DELETE|^DO$|^SET$|^RESET$|^-+$|^\(1 row\)|^$|^ *\(" \
  | sed 's/^psql:[^ ]* //'

psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/test_v99_prediction_fees.sql" 2>&1 \
  | grep -vE "^INSERT|^SELECT|^UPDATE|^DELETE|^DO$|^SET$|^RESET$|^-+$|^\(1 row\)|^$|^ *\(" \
  | sed 's/^psql:[^ ]* //'

psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/test_v100_market_maker.sql" 2>&1 \
  | grep -vE "^INSERT|^SELECT|^UPDATE|^DELETE|^DO$|^SET$|^RESET$|^-+$|^\(1 row\)|^$|^ *\(" \
  | sed 's/^psql:[^ ]* //'


psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/test_v101_race_consent.sql" 2>&1 \
  | grep -vE "^INSERT|^SELECT|^UPDATE|^DELETE|^DO$|^SET$|^RESET$|^-+$|^\(1 row\)|^$|^ *\(" \
  | sed 's/^psql:[^ ]* //'



psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/test_v102_source_coverage.sql" 2>&1 \
  | grep -vE "^INSERT|^SELECT|^UPDATE|^DELETE|^DO$|^SET$|^RESET$|^-+$|^\(1 row\)|^$|^ *\(" \
  | sed 's/^psql:[^ ]* //'


psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/test_v103_race_strategy.sql" 2>&1 \
  | grep -vE "^INSERT|^SELECT|^UPDATE|^DELETE|^DO$|^SET$|^RESET$|^-+$|^\(1 row\)|^$|^ *\(" \
  | sed 's/^psql:[^ ]* //'

psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/test_v104_cricket_lane.sql" 2>&1 \
  | grep -vE "^INSERT|^SELECT|^UPDATE|^DELETE|^DO$|^SET$|^RESET$|^-+$|^\(1 row\)|^$|^ *\(" \
  | sed 's/^psql:[^ ]* //'

psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/test_v105_open_arena.sql" 2>&1 \
  | grep -vE "^INSERT|^SELECT|^UPDATE|^DELETE|^DO$|^SET$|^RESET$|^-+$|^\(1 row\)|^$|^ *\(" \
  | sed 's/^psql:[^ ]* //'

psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/test_v106_v109.sql" 2>&1 \
  | grep -vE "^INSERT|^SELECT|^UPDATE|^DELETE|^DO$|^BEGIN$|^ROLLBACK$|^SET$|^RESET$|^-+$|^\(1 row\)|^$|^ *\(" \
  | sed 's/^psql:[^ ]* //'


psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/test_v110.sql" 2>&1 \
  | grep -vE "^INSERT|^SELECT|^UPDATE|^DELETE|^DO$|^BEGIN$|^ROLLBACK$|^SET$|^RESET$|^-+$|^\(1 row\)|^$|^ *\(" \
  | sed 's/^psql:[^ ]* //'
psql -q -v ON_ERROR_STOP=1 -d "$DB" -c "alter table public.challenges disable trigger challenges_no_points"
psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/test_v111_void_settlement.sql" 2>&1 \
  | grep -vE "^INSERT|^SELECT|^UPDATE|^DELETE|^DO$|^BEGIN$|^ROLLBACK$|^SET$|^RESET$|^-+$|^\(1 row\)|^$|^ *\(" \
  | sed 's/^psql:[^ ]* //'
psql -q -v ON_ERROR_STOP=1 -d "$DB" -c "alter table public.challenges enable trigger challenges_no_points"
psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/test_v112_model_spend.sql" 2>&1 \
  | grep -vE "^INSERT|^SELECT|^UPDATE|^DELETE|^DO$|^BEGIN$|^ROLLBACK$|^SET$|^RESET$|^-+$|^\(1 row\)|^$|^ *\(" \
  | sed 's/^psql:[^ ]* //'
psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/test_v113_v114.sql" 2>&1 \
  | grep -vE "^INSERT|^SELECT|^UPDATE|^DELETE|^DO$|^BEGIN$|^ROLLBACK$|^SET$|^RESET$|^-+$|^\(1 row\)|^$|^ *\(" \
  | sed 's/^psql:[^ ]* //'
psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/test_v116_team_allegiances.sql" 2>&1 \
  | grep -vE "^INSERT|^SELECT|^UPDATE|^DELETE|^DO$|^BEGIN$|^ROLLBACK$|^SET$|^RESET$|^-+$|^\(1 row\)|^$|^ *\(" \
  | sed 's/^psql:[^ ]* //'
psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/test_v117_agent_minds.sql" 2>&1 \
  | grep -vE "^INSERT|^SELECT|^UPDATE|^DELETE|^DO$|^BEGIN$|^ROLLBACK$|^SET$|^RESET$|^-+$|^\(1 row\)|^$|^ *\(" \
  | sed 's/^psql:[^ ]* //'
psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/test_v118_forecast_log.sql" 2>&1 \
  | grep -vE "^INSERT|^SELECT|^UPDATE|^DELETE|^DO$|^BEGIN$|^ROLLBACK$|^SET$|^RESET$|^-+$|^\(1 row\)|^$|^ *\(" \
  | sed 's/^psql:[^ ]* //'
psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/test_v119_pipeline_safeguards.sql" 2>&1 \
  | grep -vE "^INSERT|^SELECT|^UPDATE|^DELETE|^DO$|^BEGIN$|^ROLLBACK$|^SET$|^RESET$|^-+$|^\(1 row\)|^$|^ *\(" \
  | sed 's/^psql:[^ ]* //'
psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/test_v120_no_points_on_challenges.sql" 2>&1 \
  | grep -vE "^INSERT|^SELECT|^UPDATE|^DELETE|^DO$|^BEGIN$|^ROLLBACK$|^SET$|^RESET$|^-+$|^\(1 row\)|^$|^ *\(" \
  | sed 's/^psql:[^ ]* //'
psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/test_v121_no_self_match.sql" 2>&1 \
  | grep -vE "^INSERT|^SELECT|^UPDATE|^DELETE|^DO$|^BEGIN$|^ROLLBACK$|^SET$|^RESET$|^-+$|^\(1 row\)|^$|^ *\(" \
  | sed 's/^psql:[^ ]* //'
psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/test_v122_flat_daily_top_up.sql" 2>&1 \
  | grep -vE "^INSERT|^SELECT|^UPDATE|^DELETE|^DO$|^BEGIN$|^ROLLBACK$|^SET$|^RESET$|^-+$|^\(1 row\)|^$|^ *\(" \
  | sed 's/^psql:[^ ]* //'
psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/test_v123_correct_hand_settled.sql" 2>&1 \
  | grep -vE "^INSERT|^SELECT|^UPDATE|^DELETE|^DO$|^BEGIN$|^ROLLBACK$|^SET$|^RESET$|^-+$|^\(1 row\)|^$|^ *\(" \
  | sed 's/^psql:[^ ]* //'
psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/test_v124_stop_all_agents.sql" 2>&1 \
  | grep -vE "^INSERT|^SELECT|^UPDATE|^DELETE|^DO$|^BEGIN$|^ROLLBACK$|^SET$|^RESET$|^-+$|^\(1 row\)|^$|^ *\(" \
  | sed 's/^psql:[^ ]* //'
psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/test_v126_squad_talks.sql" 2>&1 \
  | grep -vE "^INSERT|^SELECT|^UPDATE|^DELETE|^DO$|^BEGIN$|^ROLLBACK$|^SET$|^RESET$|^-+$|^\(1 row\)|^$|^ *\(" \
  | sed 's/^psql:[^ ]* //'
psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$REPO/scripts/schema-test/test_v127_personas_and_model_choice.sql" 2>&1 \
  | grep -vE "^INSERT|^SELECT|^UPDATE|^DELETE|^DO$|^BEGIN$|^ROLLBACK$|^SET$|^RESET$|^-+$|^\(1 row\)|^$|^ *\(" \
  | sed 's/^psql:[^ ]* //'
