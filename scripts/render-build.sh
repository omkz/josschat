#!/usr/bin/env bash
# Render build command. Installs from the committed lockfile, fetches the
# pinned tracking models and builds the frontend. It never reads or writes the
# database, the backup directory or the persistent disk.
set -euo pipefail

PNPM_VERSION="11.5.3" # keep equal to "packageManager" in the root package.json

cd "$(dirname "${BASH_SOURCE[0]}")/.."

# Activate the pinned pnpm. `corepack prepare` does not modify package.json.
# Unverified on Render's image; see docs/render-deployment.md.
if command -v corepack >/dev/null 2>&1; then
  corepack enable
  corepack prepare "pnpm@${PNPM_VERSION}" --activate
fi

actual="$(pnpm --version)"
if [[ "$actual" != "$PNPM_VERSION" ]]; then
  echo "render-build: expected pnpm ${PNPM_VERSION}, found ${actual}" >&2
  exit 1
fi

pnpm install --frozen-lockfile --prod=false
pnpm setup:models
pnpm build
