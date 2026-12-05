# Backups and point-in-time recovery (US-1203)

Two kinds of backup cover different needs:

| | Point-in-time recovery (this page) | Per-business backups (US-1404) |
|---|---|---|
| What | The whole database, physically | One business's data, logically (JSON) |
| Restores to | Any moment in the last 7+ days | The moment of the backup |
| Used for | Undoing accidental deletes, corruption, a bad release | A business's own copy, region-pinned |

## How it works

* **WAL archiving.** PostgreSQL copies every finished WAL segment to the `wal-archive` volume (`archive_mode=on`). With `archive_timeout=60`, a segment is finished at least once a minute while there are writes, so at most a minute of changes is outside the archive. Segments are stored gzipped: one closed early on a quiet database is mostly zeros and takes a few KB instead of 16 MB. Settings: `ops/db/start.sh`.
* **Base backups.** The `pitr` sidecar (`ops/pitr/backup.sh`) takes a compressed base backup with `pg_basebackup` once a day, over TLS. It records each backup in `pitr_base_backups`.
* **Retention.** Base backups are kept `PITR_RETENTION_DAYS` days (default 8). Archived WAL older than the oldest kept base backup is removed. With daily base backups, any moment of at least the last 7 days can be recovered.
* **Monitoring.** Platform console → Compliance → Point-in-time recovery shows:
  * the recovery window;
  * archiving counts and failures;
  * the base backups.

  It raises alerts when:
  * archiving is off or failing;
  * there has been no base backup in 26 hours;
  * the window is under 7 days;
  * the quarterly restore test is overdue.

## Restoring (runbook)

Restores never overwrite the live database: they go into a separate scratch PostgreSQL container, and you copy back what is needed.

1. Find the time just before the mistake. Use the audit log, or the business's report of what happened.
2. Restore:
   ```
   ./build.sh restore "2026-12-04 14:03:00+00"
   ```
   The script picks the newest base backup finished before that time and replays archived WAL up to it. It then leaves the restored database running in container `tillcloud-pitr-restore`. For the production stack, set `PROJECT=tillcloud-prod`.
3. Inspect and export what is needed, for example:
   ```
   docker exec tillcloud-pitr-restore pg_dump -U pos_owner -t products --data-only --column-inserts pos > products.sql
   ```
   Then load the rows into the live database for the one business affected.
4. Record what was done in the business's audit trail and the support ticket.
5. Remove the scratch container: `docker rm -f tillcloud-pitr-restore`.

If the whole database is lost, use the same scripts to bring up a restored copy. Then point the app at it.

## Restore test (quarterly, and on every CI run)

`./build.sh restore-test` performs a real recovery:

1. Writes a row and notes the time.
2. Deletes the row.
3. Restores to the noted time in a scratch container.
4. Checks that the row is back.

The result (passed or failed, the base backup used and the duration) is recorded as a `restore_test` attestation on the Compliance page, which flags it once 92 days have passed. CI runs the drill after the tests on every push and pull request.
