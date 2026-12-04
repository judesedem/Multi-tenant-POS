#!/usr/bin/env bash
# US-905: proves a release drops nothing. Sends requests continuously through
# the proxy while deploy.sh runs, then reports how many failed (must be 0).
set -uo pipefail
cd "$(dirname "$0")/.."
url="https://localhost:${PROXY_TLS_PORT:-8443}/api/health"
log=deploy/.verify.log
: > "$log"
( while :; do curl -s --cacert deploy/tls/ca.crt -o /dev/null -w '%{http_code}\n' --max-time 5 "$url" >> "$log"; done ) &
loop=$!
sleep 1
deploy/deploy.sh; result=$?
sleep 3
kill "$loop"; wait "$loop" 2>/dev/null
total=$(wc -l < "$log"); failed=$(grep -vc '^200$' "$log")
echo "requests: $total, failed: $failed, deploy exit: $result"
[[ $result -eq 0 && $failed -eq 0 ]]
