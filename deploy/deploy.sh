#!/usr/bin/env bash
# US-905: zero-downtime release (blue-green).
#
#   deploy/deploy.sh            build the current commit and release it
#   deploy/deploy.sh rollback   switch back to the previous colour (if still running)
#   deploy/deploy.sh status     show which colour is live and its version
#
# Steps: build an image tagged with the commit; start the idle colour with it
# (it applies any new migrations; migrations must stay backward compatible
# with the running release: add columns and tables, never drop or rename in
# the same release); wait until its readiness check passes; switch nginx to it
# with a graceful reload; stop the old colour, which drains in-flight requests.
# If the new colour never becomes ready, it is stopped and nothing changes.
set -euo pipefail
cd "$(dirname "$0")/.."
set -a; source .env; set +a
COMPOSE=(docker compose -p tillcloud-prod -f deploy/docker-compose.bluegreen.yml)
ACTIVE_FILE=deploy/nginx/active.conf
TAGS_FILE=deploy/.tags
touch "$TAGS_FILE"; set -a; source "$TAGS_FILE"; set +a
log() { printf '\033[1;34m[deploy]\033[0m %s\n' "$*"; }

# US-1202: certificates (a private CA for the database, and one for the proxy:
# replace deploy/tls/proxy.* with your CA-issued certificate in production)
# and the secret files the app and database read (the stand-in for a vault).
ensure_tls() {
  local d=deploy/tls
  [[ -f $d/ca.crt && -f $d/db.crt && -f $d/proxy.crt ]] && return
  log "creating TLS certificates in $d"
  mkdir -p $d
  openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -subj "/CN=TillCloud CA" -keyout $d/ca.key -out $d/ca.crt 2>/dev/null
  for name in db proxy; do
    local cn=$name; [[ $name == proxy ]] && cn=localhost
    openssl req -newkey rsa:2048 -nodes -subj "/CN=$cn" -keyout $d/$name.key -out $d/$name.csr 2>/dev/null
    printf 'subjectAltName=DNS:%s,DNS:localhost\nextendedKeyUsage=serverAuth\n' "$cn" > $d/$name.ext
    openssl x509 -req -in $d/$name.csr -CA $d/ca.crt -CAkey $d/ca.key -CAcreateserial -days 825 -extfile $d/$name.ext -out $d/$name.crt 2>/dev/null
  done
  chmod 600 $d/*.key; chmod 644 $d/*.crt
}
ensure_secrets() {
  local d=deploy/secrets
  mkdir -p $d; chmod 700 $d
  write() { [[ -s $d/$1 ]] || { (umask 077; printf '%s' "$2" > $d/$1); log "created secret $1"; }; }
  write db_owner_password "$DB_OWNER_PASSWORD"
  write db_app_password "$DB_APP_PASSWORD"
  write jwt_secret "$JWT_SECRET"
  write backup_encryption_key "$(openssl rand -hex 32)"
}
ensure_tls
ensure_secrets

[[ -f "$ACTIVE_FILE" ]] || printf 'server app_blue:8080 max_fails=0;\n' > "$ACTIVE_FILE"
active=$(grep -o 'app_[a-z]*' "$ACTIVE_FILE")
if [[ "$active" == app_blue ]]; then idle=app_green; else idle=app_blue; fi

wait_ready() {
  local svc=$1 cid status
  for _ in $(seq 1 60); do
    cid=$("${COMPOSE[@]}" ps -q "$svc" 2>/dev/null || true)
    status=starting
    [[ -n "$cid" ]] && status=$(docker inspect -f '{{.State.Health.Status}}' "$cid" 2>/dev/null || echo starting)
    [[ "$status" == healthy ]] && return 0
    [[ "$status" == unhealthy ]] && return 1
    sleep 2
  done
  return 1
}

write_active() {
  printf 'server %s:8080 max_fails=0;\n' "$1" > "$ACTIVE_FILE.tmp"
  mv "$ACTIVE_FILE.tmp" "$ACTIVE_FILE"
}

switch_to() {
  write_active "$1"
  "${COMPOSE[@]}" exec -T proxy nginx -t >/dev/null
  "${COMPOSE[@]}" exec -T proxy nginx -s reload
}

case "${1:-release}" in
  status)
    log "live: $active ($("${COMPOSE[@]}" exec -T proxy wget -qO- http://127.0.0.1/api/health 2>/dev/null || echo 'not running'))"
    exit 0 ;;
  rollback)
    wait_ready "$idle" || { log "$idle is not running and ready; cannot roll back"; exit 1; }
    switch_to "$idle"; log "rolled back to $idle"; exit 0 ;;
  release) ;;
  *) sed -n '2,8p' "$0"; exit 1 ;;
esac

version="$(git rev-parse --short HEAD)-$(date +%Y%m%d%H%M%S)"
log "building tillcloud-pos:$version"
docker build -q -t "tillcloud-pos:$version" --build-arg APP_VERSION="$version" app >/dev/null

if [[ -z "$("${COMPOSE[@]}" ps -q proxy 2>/dev/null)" ]]; then
  # First release: the database, one colour and the proxy.
  target=$active
  export "$(echo "${target#app_}" | tr a-z A-Z)_TAG=$version"
  log "first release: starting $target and the proxy"
  "${COMPOSE[@]}" up -d db pitr "$target"
  wait_ready "$target" || { log "$target did not become ready"; "${COMPOSE[@]}" logs --tail 50 "$target"; exit 1; }
  write_active "$target"
  "${COMPOSE[@]}" up -d proxy
else
  target=$idle
  export "$(echo "${target#app_}" | tr a-z A-Z)_TAG=$version"
  log "starting $target with $version (live: $active)"
  "${COMPOSE[@]}" up -d --no-deps pitr
  "${COMPOSE[@]}" up -d --no-deps "$target"
  if ! wait_ready "$target"; then
    log "$target did not become ready: release abandoned, $active stays live"
    "${COMPOSE[@]}" logs --tail 50 "$target"
    "${COMPOSE[@]}" stop -t 30 "$target"
    exit 1
  fi
  log "switching traffic to $target"
  switch_to "$target"
  sleep 2
  log "stopping $active (draining in-flight requests)"
  "${COMPOSE[@]}" stop -t 30 "$active"
fi
tag_var="$(echo "${target#app_}" | tr a-z A-Z)_TAG"
{ grep -v "^$tag_var=" "$TAGS_FILE" || true; echo "$tag_var=$version"; } > "$TAGS_FILE.tmp"
mv "$TAGS_FILE.tmp" "$TAGS_FILE"
log "live: $target ($version)"
