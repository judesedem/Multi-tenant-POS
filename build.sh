#!/usr/bin/env bash
# TillCloud POS: build, run, seed and test the stack with Docker Compose.
#
#   ./build.sh            build images, start everything, load demo data (first run)
#   ./build.sh build      build the app image only
#   ./build.sh up         start (or restart) the stack without seeding
#   ./build.sh seed       load demo data if it is not there yet
#   ./build.sh reseed     wipe ALL data and load fresh demo data
#   ./build.sh test       run the automated tests against the running stack
#   ./build.sh loadtest   checkout load test at 10x expected peak (--quick for CI)
#   ./build.sh restore-test  point-in-time recovery drill: delete a row, restore to before it, check (recorded)
#   ./build.sh restore TIME  restore the database as at TIME into a scratch container
#   ./build.sh scan       security checks: dependency audit, SAST and secret scan (as in CI)
#   ./build.sh logs       follow the app logs
#   ./build.sh psql       open a psql shell on the database
#   ./build.sh status     show container status
#   ./build.sh down       stop containers (data is kept)
#   ./build.sh destroy    stop containers and DELETE the database volume
set -euo pipefail

cd "$(dirname "$0")"

bold() { printf '\033[1m%s\033[0m\n' "$*"; }
info() { printf '\033[36m==>\033[0m %s\n' "$*"; }
fail() { printf '\033[31mError:\033[0m %s\n' "$*" >&2; exit 1; }

check_prereqs() {
  command -v docker >/dev/null 2>&1 || fail "Docker is not installed. See https://docs.docker.com/get-docker/"
  docker compose version >/dev/null 2>&1 || fail "Docker Compose v2 is required ('docker compose')."
  docker info >/dev/null 2>&1 || fail "Cannot reach the Docker daemon. Is Docker running, and can this user use it?"
}

random_secret() {
  if command -v openssl >/dev/null 2>&1; then openssl rand -hex "$1"
  else head -c "$1" /dev/urandom | od -An -tx1 | tr -d ' \n'; fi
}

ensure_env() {
  if [[ ! -f .env ]]; then
    info "Creating .env with random secrets"
    sed -e "s/^DB_OWNER_PASSWORD=.*/DB_OWNER_PASSWORD=$(random_secret 16)/" \
        -e "s/^DB_APP_PASSWORD=.*/DB_APP_PASSWORD=$(random_secret 16)/" \
        -e "s/^JWT_SECRET=.*/JWT_SECRET=$(random_secret 32)/" \
        .env.example > .env
    chmod 600 .env
  fi
  # shellcheck disable=SC1091
  set -a; source .env; set +a
}

# US-1202: a private CA and a certificate for the database (name "db"), so the
# app connects to PostgreSQL over TLS and verifies whom it is talking to.
ensure_certs() {
  [[ -f certs/ca.crt && -f certs/db.crt && -f certs/db.key ]] && return
  info "Creating TLS certificates for the database (certs/)"
  mkdir -p certs
  openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -subj "/CN=TillCloud dev CA" \
    -keyout certs/ca.key -out certs/ca.crt 2>/dev/null
  openssl req -newkey rsa:2048 -nodes -subj "/CN=db" -keyout certs/db.key -out certs/db.csr 2>/dev/null
  printf 'subjectAltName=DNS:db,DNS:localhost\nextendedKeyUsage=serverAuth\n' > certs/db.ext
  openssl x509 -req -in certs/db.csr -CA certs/ca.crt -CAkey certs/ca.key -CAcreateserial -days 825 \
    -extfile certs/db.ext -out certs/db.crt 2>/dev/null
  chmod 600 certs/ca.key certs/db.key
  chmod 644 certs/ca.crt certs/db.crt
}

ensure_lockfile() {
  if [[ ! -f app/package-lock.json ]]; then
    info "Generating app/package-lock.json"
    docker run --rm -u "$(id -u):$(id -g)" -v "$PWD/app:/app" -w /app -e npm_config_cache=/tmp/.npm \
      node:22-alpine npm install --package-lock-only --no-audit --no-fund
  fi
}

build() {
  ensure_lockfile
  info "Building images"
  docker compose build
}

wait_healthy() {
  info "Waiting for the app to become healthy"
  for _ in $(seq 1 60); do
    status=$(docker inspect -f '{{.State.Health.Status}}' "$(docker compose ps -q app)" 2>/dev/null || echo starting)
    if [[ "$status" == "healthy" ]]; then return 0; fi
    sleep 2
  done
  docker compose logs --tail 50 app
  fail "The app did not become healthy in time (logs above)."
}

up() {
  info "Starting containers"
  docker compose up -d
  wait_healthy
}

seed() {
  info "Loading demo data"
  docker compose exec -T app node src/seed.js "$@"
}

summary() {
  echo
  bold "TillCloud POS is running at http://localhost:${APP_PORT:-8080}"
  echo "Demo logins (password: password123):"
  echo "  kofi@kofis-corner.test   owner, Kofi's Corner Shop (retail, GHS)"
  echo "  ama@ama-cafe.test        owner, Ama's Café (2 stores, GHS)"
  echo "  chidi@healthplus.test    owner, HealthPlus Pharmacy (NGN)"
  echo "  yaw@kofis-corner.test    cashier       efua@books-and-tax.test  accountant in two businesses"
  echo "  admin@tillcloud.test     platform admin (password: admin12345)"
  echo "Till PINs: owner 1111, manager 2222, cashier 3333"
}

cmd="${1:-all}"
shift || true
case "$cmd" in
  all)     check_prereqs; ensure_env; ensure_certs; build; up; seed; summary ;;
  build)   check_prereqs; ensure_env; build ;;
  up)      check_prereqs; ensure_env; ensure_certs; up; summary ;;
  seed)    check_prereqs; ensure_env; seed ;;
  reseed)  check_prereqs; ensure_env; seed --reset ;;
  test)    check_prereqs; ensure_env; info "Running tests"; docker compose exec -T app node --test --test-concurrency=1 ;;
  loadtest) check_prereqs; ensure_env; info "Load-testing checkout (TE-05)"; docker compose exec -T app node load/checkout.mjs "$@" ;;
  scan)    ./scan.sh ;;
  restore-test) ensure_env; ops/pitr/restore-test.sh ;;
  restore) ensure_env; ops/pitr/restore.sh "$@" ;;
  logs)    docker compose logs -f app ;;
  psql)    ensure_env; docker compose exec db psql -U "${DB_OWNER_USER:-pos_owner}" -d "${DB_NAME:-pos}" ;;
  status)  docker compose ps ;;
  down)    docker compose down ;;
  destroy) read -r -p "This deletes ALL POS data. Type 'yes' to continue: " ok
           [[ "$ok" == "yes" ]] && docker compose down -v || echo "Cancelled." ;;
  *)       sed -n '2,15p' "$0"; exit 1 ;;
esac
