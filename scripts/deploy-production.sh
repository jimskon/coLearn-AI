#!/usr/bin/env bash
set -euo pipefail

APP_DIR="${APP_DIR:-/opt/coLearn-AI}"

cd "$APP_DIR"

if [[ "${SKIP_UPDATE:-0}" != "1" ]]; then
  # New migrations need upgrade.sh, which applies them and checks past work.
  git fetch origin
  if git diff --name-only --diff-filter=A 'HEAD...@{u}' -- migrations | grep -E '/[0-9]{3}_' >/dev/null; then
    echo "This update has new database migrations. Nothing was changed; use scripts/upgrade.sh (docs/upgrading.md)." >&2
    exit 1
  fi
fi

# Snapshot the database before anything changes, so a bad deploy can be undone.
if [[ "${SKIP_BACKUP:-0}" != "1" && -x scripts/backup-db.sh ]]; then
  BACKUP_TAG=pre-deploy APP_DIR="$APP_DIR" scripts/backup-db.sh
fi

if [[ "${SKIP_UPDATE:-0}" != "1" ]]; then
  git pull
fi

cd server
if [[ "${SKIP_SERVER_INSTALL:-0}" != "1" ]]; then
  npm install
fi
if [[ "${SKIP_SERVER_TESTS:-0}" != "1" ]]; then
  npm run test:ci
fi

cd ../client
npm ci
npm run build

cd ..
pm2 restart colearn-ai --update-env
pm2 save

sudo nginx -t
sudo systemctl reload nginx
