#!/usr/bin/env bash
# US-1203: the quarterly restore test, run for real. Writes a row, notes the
# time, deletes the row (the "accident"), restores the database to that time
# in a scratch container and checks the row is back. The result is recorded as
# a restore_test attestation, shown (and flagged when overdue) on the platform
# console's Compliance page. Also run by CI on every merge.
set -euo pipefail
cd "$(dirname "$0")/../.."
set -a; source .env; set +a
PROJECT=${PROJECT:-tillcloud}
C=(docker compose -p "$PROJECT"); [[ -n "${COMPOSE_FILE_PATH:-}" ]] && C+=(-f "$COMPOSE_FILE_PATH")
user=${DB_OWNER_USER:-pos_owner}; db=${DB_NAME:-pos}
log() { printf '\033[1;34m[restore-test]\033[0m %s\n' "$*"; }
live() { "${C[@]}" exec -T db psql -U "$user" -d "$db" -v ON_ERROR_STOP=1 -qAt -c "$1"; }
started=$(date +%s)

if [[ $(live "SELECT count(*) FROM pitr_base_backups WHERE deleted_at IS NULL") == 0 ]]; then
  log "no base backup yet: taking one"
  "${C[@]}" exec -T pitr /ops/pitr/backup.sh take
fi
token="restore-test-$(date +%s)-$RANDOM"
live "INSERT INTO restore_test_markers (token) VALUES ('$token')"
sleep 1
target=$(live "SELECT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') || '+00'")
sleep 1
live "DELETE FROM restore_test_markers WHERE token = '$token'"
log "row $token written, then deleted after $target"

seg=$(live "SELECT pg_walfile_name(pg_switch_wal())")
for _ in $(seq 1 60); do [[ $(live "SELECT coalesce(last_archived_wal >= '$seg', false) FROM pg_stat_archiver") == t ]] && break; sleep 1; done

found=$(ops/pitr/restore.sh "$target" --check "SELECT count(*) FROM restore_test_markers WHERE token = '$token'" || echo error)
secs=$(( $(date +%s) - started ))
if [[ "$found" == 1 ]]; then result=passed; else result=failed; fi
label=$(live "SELECT label FROM pitr_base_backups WHERE deleted_at IS NULL AND finished_at < '$target' ORDER BY finished_at DESC LIMIT 1")
live "INSERT INTO compliance_attestations (kind, completed_at, completed_by, result, notes)
      VALUES ('restore_test', current_date, 'ops/pitr/restore-test.sh', '$result',
              'Point-in-time restore to $target from base backup $label in ${secs} s: deleted row ' || CASE WHEN '$result' = 'passed' THEN 'recovered' ELSE 'NOT recovered' END)" >/dev/null
log "$result in ${secs}s (recorded on the Compliance page)"
[[ "$result" == passed ]]
