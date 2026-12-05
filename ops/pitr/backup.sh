#!/bin/sh
# US-1203: base backups for point-in-time recovery. Runs in the "pitr" sidecar.
#
#   backup.sh loop    take a base backup when none is under a day old, prune, repeat hourly
#   backup.sh take    take a base backup now
#   backup.sh prune   apply retention now
#
# A restore needs a base backup taken before the target time plus every WAL
# segment archived since. Base backups are kept PITR_RETENTION_DAYS (default 8)
# days, so with daily backups any moment of the last 7 days can be recovered;
# archived WAL older than the oldest kept base backup is removed. Both live on
# the backup volume (encrypted at rest by the platform's storage, US-1202).
set -eu
BASE=/backups/base
WAL=/wal-archive
RETENTION_DAYS=${PITR_RETENTION_DAYS:-8}
[ -n "${PGPASSWORD_FILE:-}" ] && PGPASSWORD=$(cat "$PGPASSWORD_FILE") && export PGPASSWORD
mkdir -p "$BASE"
log() { echo "[pitr] $*"; }
sql() { psql -h "$PGHOST" -U "$PGUSER" -d "$PGDATABASE" -v ON_ERROR_STOP=1 -qAt -c "$1"; }

take() {
  label=$(date -u +%Y%m%dT%H%M%SZ)
  started=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  rm -rf "$BASE"/*.partial
  log "base backup $label starting"
  # -X none: the WAL needed comes from the archive; pg_basebackup waits until it is archived.
  pg_basebackup -h "$PGHOST" -U "$PGUSER" -D "$BASE/$label.partial" -Ft -z -X none -c fast -l "pitr-$label"
  date -u +%Y-%m-%dT%H:%M:%SZ > "$BASE/$label.partial/finished_at"
  mv "$BASE/$label.partial" "$BASE/$label"
  size=$(du -sk "$BASE/$label" | cut -f1)
  sql "INSERT INTO pitr_base_backups (label, started_at, finished_at, size_bytes) VALUES ('$label', '$started', '$(cat "$BASE/$label/finished_at")', $size * 1024)"
  log "base backup $label done ($size KiB)"
}

prune() {
  newest=$(ls "$BASE" | grep -v partial | sort | tail -1)
  for d in $(find "$BASE" -mindepth 1 -maxdepth 1 -type d -mmin +$((RETENTION_DAYS * 1440)) ! -name '*.partial' -exec basename {} \;); do
    [ "$d" = "$newest" ] && continue
    rm -rf "${BASE:?}/$d"
    sql "UPDATE pitr_base_backups SET deleted_at = now() WHERE label = '$d'"
    log "removed base backup $d (older than $RETENTION_DAYS days)"
  done
  oldest=$(ls "$BASE" | grep -v partial | sort | head -1)
  [ -n "$oldest" ] || return 0
  marker=""
  for f in "$WAL"/*.backup.gz; do [ -f "$f" ] && gunzip -c "$f" | grep -q "LABEL: pitr-$oldest" && marker=$f && break; done
  [ -n "$marker" ] && pg_archivecleanup -x .gz "$WAL" "$(basename "$marker" .gz)"
  return 0
}

case "${1:-loop}" in
  take) take ;;
  prune) prune ;;
  loop)
    until pg_isready -q -h "$PGHOST" -U "$PGUSER"; do sleep 2; done
    until [ "$(sql "SELECT to_regclass('pitr_base_backups') IS NOT NULL" 2>/dev/null)" = t ]; do sleep 5; done
    while :; do
      if [ -z "$(find "$BASE" -mindepth 1 -maxdepth 1 -type d -mmin -1440 ! -name '*.partial')" ]; then take || log "base backup FAILED"; fi
      prune || log "prune FAILED"
      sleep "${PITR_CHECK_SECONDS:-3600}"
    done ;;
  *) sed -n '2,7p' "$0"; exit 1 ;;
esac
