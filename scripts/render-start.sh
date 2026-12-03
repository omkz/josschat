#!/usr/bin/env bash
# Render start command. Initializes or migrates the database, then replaces
# this shell with the API process so SIGTERM reaches Node.js directly.
# It never deletes, moves or overwrites a database lock file.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

is_blank() { [[ -z "${1//[[:space:]]/}" ]]; }

# Origin: use the Render URL only when no origin was configured explicitly.
# If both are blank nothing is exported and the API config check fails closed.
if is_blank "${JOSSCHAT_ALLOWED_ORIGINS:-}" && ! is_blank "${RENDER_EXTERNAL_URL:-}"; then
  export JOSSCHAT_ALLOWED_ORIGINS="$RENDER_EXTERNAL_URL"
fi

export HOST="0.0.0.0"
export JOSSCHAT_STATIC_DIR="$ROOT/apps/web/dist" # Vite default outDir of apps/web

database_file="${JOSSCHAT_DATABASE_FILE:?JOSSCHAT_DATABASE_FILE is required}"
backup_dir="${JOSSCHAT_BACKUP_DIR:?JOSSCHAT_BACKUP_DIR is required}"

mkdir -p -m 0700 "$backup_dir"

# Render runs a service with a persistent disk as one instance and stops the old
# instance before starting the new one (https://render.com/docs/disks), so a lock
# record from another host at this point is from a dead instance. Opt in to
# treating it as stale. Same-host live PIDs and unreadable records are still refused.
export JOSSCHAT_LOCK_FOREIGN_HOST_STALE=1

if [[ -e "$database_file" ]]; then
  pnpm --filter @josschat/api db:migrate:prod
else
  pnpm --filter @josschat/api db:migrate:prod --init
fi

cd "$ROOT/apps/api"
exec node --import tsx src/index.ts
