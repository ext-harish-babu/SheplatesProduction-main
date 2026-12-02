#!/usr/bin/env bash
# Step 3. Copies every uploaded file (all buckets) from the old project to the self-hosted storage. Safe to repeat.
set -euo pipefail
cd "$(dirname "$0")"
ENV_FILE="${MIGRATION_ENV:-/opt/sheplates/migration.env}"
set -a; . "$ENV_FILE"; set +a
export NEW_SUPABASE_URL="http://127.0.0.1:8000"
NEW_SERVICE_ROLE_KEY="$(grep -E '^SERVICE_ROLE_KEY=' "${SUPABASE_DIR:-/opt/sheplates/supabase}/.env" | cut -d= -f2-)"; export NEW_SERVICE_ROLE_KEY
docker run --rm --network host -e OLD_SUPABASE_URL -e OLD_SERVICE_ROLE_KEY -e NEW_SUPABASE_URL -e NEW_SERVICE_ROLE_KEY \
  -v "$PWD:/work:ro" -w /work node:22-alpine node 03-copy-storage.mjs
