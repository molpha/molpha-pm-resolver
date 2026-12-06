#!/usr/bin/env bash
# Runs on the droplet, from the directory the deploy workflow uploaded (compose.yml, .env).
# Usage: deploy.sh <ghcr-user>, with a registry token on stdin. The token is used for this pull
# only and the login is removed afterwards, so the host keeps no registry credential.
set -euo pipefail

cd "$(dirname "$0")"

user="${1:?usage: deploy.sh <ghcr-user> (token on stdin)}"
compose=(docker compose --env-file .env -f compose.yml)
timeout="${DEPLOY_WAIT_SECONDS:-300}"

[ -s keys/operator.json ] || { echo "keys/operator.json is missing: install the operator key first (keeper/deploy/README.md)" >&2; exit 1; }

trap 'docker logout ghcr.io > /dev/null 2>&1 || true' EXIT
docker login ghcr.io -u "$user" --password-stdin > /dev/null
"${compose[@]}" pull --quiet
docker logout ghcr.io > /dev/null
trap - EXIT

"${compose[@]}" up -d --remove-orphans

# The image's healthcheck passes once a full resolve (and seed) pass has completed.
deadline=$((SECONDS + timeout))
while :; do
  id="$("${compose[@]}" ps -q keeper)"
  status="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$id" 2>/dev/null || echo missing)"
  [ "$status" = healthy ] && break
  if [ "$SECONDS" -ge "$deadline" ]; then
    echo "keeper not healthy after ${timeout}s: $status" >&2
    "${compose[@]}" logs --tail 80 keeper >&2 || true
    exit 1
  fi
  sleep 5
done

"${compose[@]}" ps
curl -fsS http://127.0.0.1:8080/healthz || true
echo
# Every deploy pulls a new sha-<short> tag. Remove images no container uses; a rollback pulls its tag again.
docker image prune -af > /dev/null || true
echo "Deployed $(grep '^KEEPER_IMAGE=' .env | cut -d= -f2- | tr -d "'")"
