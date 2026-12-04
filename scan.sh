#!/usr/bin/env bash
# US-1206: the CI security checks, locally. Needs Docker (Semgrep and gitleaks
# run in their official images) and Node 22. Exits non-zero on any
# high-severity finding.
set -euo pipefail
cd "$(dirname "$0")"
status=0
echo "== Dependency scan (npm audit, high and critical)"
(cd app && npm audit --omit=dev --audit-level=high) || status=1
echo "== SAST (Semgrep, ERROR severity)"
docker run --rm -v "$PWD:/src" -w /src semgrep/semgrep:latest semgrep scan --config p/javascript --config p/nodejs \
  --config p/expressjs --config p/secrets --config .semgrep.yml --severity ERROR --error --metrics off app/src app/public || status=1
echo "== Secret scan (gitleaks, full history)"
docker run --rm -v "$PWD:/repo" zricethezav/gitleaks:v8.21.2 detect --source /repo --config /repo/.gitleaks.toml \
  --redact --no-banner --exit-code 1 || status=1
[[ $status -eq 0 ]] && echo "No high-severity findings." || echo "Security checks FAILED."
exit $status
