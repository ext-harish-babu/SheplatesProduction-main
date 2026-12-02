#!/usr/bin/env bash
# Build and (re)start the web app container from the current checkout. Run from anywhere on the server.
#   cd /opt/sheplates/app && git pull && deploy/selfhost/deploy-app.sh
set -euo pipefail
cd "$(dirname "$0")/../.."
[ -r /opt/sheplates/app.env ] || { echo "Missing /opt/sheplates/app.env (copy deploy/selfhost/app.env.example)"; exit 1; }
docker compose --env-file /opt/sheplates/app.env -f deploy/selfhost/docker-compose.app.yml up -d --build
for i in $(seq 1 30); do
  curl -fsS http://127.0.0.1:3000/api/health >/dev/null 2>&1 && { echo "App is up: http://127.0.0.1:3000/api/health"; docker image prune -f >/dev/null; exit 0; }
  sleep 3
done
echo "App did not become healthy; see: docker logs --tail 80 sheplates-web"; exit 1
