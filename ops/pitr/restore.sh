#!/usr/bin/env bash
# US-1203: point-in-time recovery. Restores the database as it was at a moment
# into a separate, scratch PostgreSQL container, never over the live database:
# the data needed (for example rows deleted by mistake) is then copied back.
#
#   ops/pitr/restore.sh "2026-12-04 14:03:00+00"          restore and keep it running
#   ops/pitr/restore.sh "<time>" --check "<sql>"          restore, print the query's result, remove
#
# Uses the newest base backup finished before the time, then replays archived
# WAL up to it. PROJECT selects the stack (tillcloud, or tillcloud-prod).
set -euo pipefail
cd "$(dirname "$0")/../.."
[[ $# -ge 1 ]] || { sed -n '2,10p' "$0"; exit 1; }
set -a; source .env; set +a
target=$1; shift
check=""; [[ "${1:-}" == --check ]] && check=$2
PROJECT=${PROJECT:-tillcloud}
name="$PROJECT-pitr-restore"
user=${DB_OWNER_USER:-pos_owner}; db=${DB_NAME:-pos}
log() { printf '\033[1;34m[restore]\033[0m %s\n' "$*" >&2; }
target_epoch=$(date -u -d "$target" +%s) || { log "cannot read the time: $target"; exit 1; }
rt=$(date -u -d "$target" '+%Y-%m-%d %H:%M:%S.%6N+00')

label=$(docker run --rm -v "${PROJECT}_pitr-base:/backups:ro" postgres:16-alpine sh -c \
  'for d in /backups/base/*/; do [ -f "$d/finished_at" ] && echo "$(basename "$d") $(cat "$d/finished_at")"; done' |
  while read -r l fin; do [[ $(date -u -d "$fin" +%s) -lt $target_epoch ]] && echo "$l"; done | sort | tail -1)
[[ -n "$label" ]] || { log "no base backup finished before $rt: that time is outside the recovery window"; exit 1; }
log "restoring to $rt from base backup $label"

docker rm -f "$name" >/dev/null 2>&1 || true
docker run -d --name "$name" -e RT="$rt" -e LABEL="$label" \
  -v "${PROJECT}_pitr-base:/backups:ro" -v "${PROJECT}_wal-archive:/wal-archive:ro" \
  --entrypoint sh postgres:16-alpine -c '
    set -e; d=/var/lib/postgresql/restore; mkdir -p $d
    tar -xzf /backups/base/$LABEL/base.tar.gz -C $d
    rm -f $d/postmaster.pid; touch $d/recovery.signal
    printf "local all all trust\n" > $d/pg_hba.conf
    chown -R postgres:postgres $d; chmod 700 $d
    exec su-exec postgres postgres -D $d -c listen_addresses= -c ssl=off -c archive_mode=off \
      -c hba_file=$d/pg_hba.conf -c "restore_command=gunzip -c /wal-archive/%f.gz > %p" \
      -c "recovery_target_time=$RT" -c recovery_target_action=promote' >/dev/null

for _ in $(seq 1 120); do
  if [[ "$(docker inspect -f '{{.State.Running}}' "$name" 2>/dev/null)" != true ]]; then
    log "the restore stopped:"; docker logs --tail 30 "$name" >&2; docker rm -f "$name" >/dev/null; exit 1
  fi
  [[ "$(docker exec "$name" psql -U "$user" -d "$db" -Atc 'SELECT pg_is_in_recovery()' 2>/dev/null)" == f ]] && break
  sleep 1
done
[[ "$(docker exec "$name" psql -U "$user" -d "$db" -Atc 'SELECT pg_is_in_recovery()' 2>/dev/null)" == f ]] || { log "recovery did not finish"; docker logs --tail 30 "$name" >&2; exit 1; }
log "recovered: $(docker logs "$name" 2>&1 | grep -m1 -o 'recovery stopping before .*' || echo "replayed to $rt")"

if [[ -n "$check" ]]; then
  docker exec "$name" psql -U "$user" -d "$db" -v ON_ERROR_STOP=1 -Atc "$check"
  docker rm -f "$name" >/dev/null
else
  log "the restored database is running in container $name. For example:"
  log "  docker exec -it $name psql -U $user $db"
  log "  docker exec $name pg_dump -U $user -t <table> $db > rows.sql"
  log "remove it with: docker rm -f $name"
fi
