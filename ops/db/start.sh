#!/bin/sh
# Starts PostgreSQL for TillCloud (runs as root, then hands over to postgres).
#  US-1202: TLS only (1.2+); network connections must use TLS (pg_hba).
#  US-1203: every WAL segment is archived to /wal-archive (at least once a
#           minute when there are writes), so the database can be restored to
#           any moment covered by a base backup and the archive. Segments are
#           gzipped: a segment closed early by archive_timeout is mostly empty
#           (zero-filled, as segments are not recycled), so 16 MB shrinks to a
#           few KB and a quiet database does not fill the disk.
set -eu
dir=/var/lib/postgresql
install -o postgres -g postgres -m 600 /certs/db.key $dir/db.key
install -o postgres -g postgres -m 644 /certs/db.crt $dir/db.crt
if [ -n "${DB_OWNER_PASSWORD_SECRET:-}" ]; then
  install -o postgres -g postgres -m 600 "$DB_OWNER_PASSWORD_SECRET" $dir/owner_password
  export POSTGRES_PASSWORD_FILE=$dir/owner_password
fi
printf 'local all all trust\nhostssl all all all scram-sha-256\nhostssl replication all all scram-sha-256\n' > $dir/pg_hba.conf
chown postgres $dir/pg_hba.conf
mkdir -p /wal-archive && chown postgres:postgres /wal-archive && chmod 700 /wal-archive
exec docker-entrypoint.sh postgres \
  -c ssl=on -c ssl_cert_file=$dir/db.crt -c ssl_key_file=$dir/db.key -c ssl_min_protocol_version=TLSv1.2 \
  -c hba_file=$dir/pg_hba.conf \
  -c wal_level=replica -c archive_mode=on -c archive_timeout=60 \
  -c wal_recycle=off -c wal_init_zero=on \
  -c "archive_command=test ! -f /wal-archive/%f.gz && gzip -c %p > /wal-archive/%f.gz.tmp && mv /wal-archive/%f.gz.tmp /wal-archive/%f.gz"
