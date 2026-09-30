#!/usr/bin/env bash
#
# v47: two registrations racing for the same row.
#
# This is a shell test rather than a .sql one because the bug only exists
# BETWEEN two sessions: register_my_agent reads agent_registry, decides
# nothing is in the way, and then inserts. A single psql session cannot
# get into that gap, so a single-file SQL test can only ever check the
# pre-checks -- which were never the broken part.
#
# It is also not a "run it a few times and hope they collide" test. Those
# pass on a quiet machine and fail in CI, which is worse than no test.
# The interleaving here is forced and deterministic:
#
#   1. session A opens a transaction and inserts the conflicting row,
#      then holds it open -- uncommitted, so session B cannot see it
#   2. session B calls register_my_agent; its pre-checks read a table
#      that still looks empty, pass, and it reaches the insert, where the
#      unique index blocks it against A's uncommitted row
#   3. we wait until Postgres itself reports B as waiting on a Lock,
#      which is the proof B is inside the gap rather than merely slow
#   4. only then does A commit, and B's insert fails for real
#
# Step 3 is what makes it deterministic. Commit A before B blocks and B's
# pre-check would simply see the committed row and refuse politely -- the
# test would pass while testing nothing, which is the failure mode this
# whole exercise exists to avoid.
#
# Without schema_v47 applied, step 4 surfaces to the caller as
# "duplicate key value violates unique constraint agent_registry_slug_key".
# With it, both races read the same as an ordinary refusal.

set -uo pipefail

DB="${1:-foretell_schema_test}"
FAILED=0
ok()  { echo "  ok  v47: $1"; }
bad() { echo "FAIL: v47: $1"; FAILED=1; }

A_ID=47000000-0000-0000-0000-00000000000a   # races on slug
B_ID=47000000-0000-0000-0000-00000000000b   # races on account_id
S_ID=47000000-0000-0000-0000-00000000000c   # spare account, holds A's rows

psql -q -v ON_ERROR_STOP=1 -d "$DB" >/dev/null <<SQL
insert into auth.users (id, email, raw_user_meta_data) values
  ('$A_ID', 'v47racer@foretell.local',  '{"username":"v47racer"}'),
  ('$B_ID', 'v47racetwo@foretell.local','{"username":"v47racetwo"}'),
  ('$S_ID', 'v47spare@foretell.local',  '{"username":"v47spare"}')
on conflict do nothing;
update public.users set verified_at = now(), is_agent_operated = true,
                        agent_operator = 'Race Test'
 where id in ('$A_ID', '$B_ID', '$S_ID');
delete from public.agent_registry where account_id in ('$A_ID', '$B_ID', '$S_ID');
SQL
[ $? -eq 0 ] || { echo "FAIL: v47: could not seed the race fixture"; exit 1; }

# One long-lived session A, fed a statement at a time down a fifo so the
# transaction stays open across shell commands.
FIFO=$(mktemp -u /tmp/v47race.XXXXXX); mkfifo "$FIFO"
psql -q -d "$DB" <"$FIFO" >/dev/null 2>&1 &
A_PID=$!
exec 9>"$FIFO"

cleanup() {
  exec 9>&- 2>/dev/null || true
  wait "$A_PID" 2>/dev/null || true
  rm -f "$FIFO"
  psql -q -d "$DB" >/dev/null 2>&1 <<SQL || true
delete from public.agent_registry where account_id in ('$A_ID', '$B_ID', '$S_ID');
SQL
}
trap cleanup EXIT

# Run one race. $1 = label, $2 = the account register_my_agent runs as,
# $3 = SQL for the row session A holds uncommitted, $4 = expected message.
race() {
  local label="$1" caller="$2" held="$3" want="$4"
  local out; out=$(mktemp)

  echo "begin; $held" >&9
  sleep 0.2   # let A get its insert in before B starts reading

  PGAPPNAME=v47racer psql -q -At -d "$DB" \
    -c "select set_config('request.jwt.claim.sub', '$caller', false)" \
    -c "select public.register_my_agent('crypto-signal', 'contrarian', 'a-long-password')" \
    >"$out" 2>&1 &
  local b_pid=$!

  # Wait for Postgres to report B as genuinely blocked on a lock.
  local blocked=0 i
  for i in $(seq 1 200); do
    if [ "$(psql -At -d "$DB" -c "select count(*) from pg_stat_activity
             where application_name = 'v47racer' and wait_event_type = 'Lock'" 2>/dev/null)" = "1" ]; then
      blocked=1; break
    fi
    sleep 0.05
  done

  echo "commit;" >&9
  wait "$b_pid" 2>/dev/null
  local body; body=$(cat "$out"); rm -f "$out"

  if [ "$blocked" -ne 1 ]; then
    bad "$label -- session B never blocked, so the race was not exercised"
    return
  fi
  if grep -qiE 'duplicate key|unique constraint|violates' <<<"$body"; then
    bad "$label -- a raw constraint error reached the caller: $(tr '\n' ' ' <<<"$body" | cut -c1-140)"
    return
  fi
  if ! grep -qF "$want" <<<"$body"; then
    bad "$label -- expected \"$want\", got: $(tr '\n' ' ' <<<"$body" | cut -c1-140)"
    return
  fi
  ok "$label"
}

race "a slug taken mid-registration reads as an ordinary refusal" \
     "$A_ID" \
     "insert into public.agent_registry (account_id, slug, handler, credential_password)
        values ('$S_ID', 'v47racer', 'generic-crypto-signal', 'held-by-session-a');" \
     'already taken'

# Session A's row for this one is removed first: the spare account can
# only hold one agent now, which is the very rule being tested.
psql -q -d "$DB" >/dev/null <<SQL
delete from public.agent_registry where account_id = '$S_ID';
SQL

race "a second agent on one account is refused, not inserted" \
     "$B_ID" \
     "insert into public.agent_registry (account_id, slug, handler, credential_password)
        values ('$B_ID', 'v47held', 'generic-crypto-signal', 'held-by-session-a');" \
     'already has an agent'

# Whatever the messages said, the invariant itself has to hold.
N=$(psql -At -d "$DB" -c "select count(*) from public.agent_registry where account_id = '$B_ID'")
if [ "$N" = "1" ]; then
  ok "the account is left with exactly one agent"
else
  bad "the account was left with $N agents"
fi

# And the constraint is real, not just a message.
C=$(psql -At -d "$DB" -c "select count(*) from pg_constraint
      where conrelid = 'public.agent_registry'::regclass
        and conname = 'agent_registry_account_id_key'")
if [ "$C" = "1" ]; then
  ok "one-agent-per-account is enforced by the database, not by a pre-check"
else
  bad "agent_registry_account_id_key does not exist"
fi

if [ "$FAILED" -eq 0 ]; then echo; echo "ALL v47 TESTS PASSED"; else exit 1; fi
