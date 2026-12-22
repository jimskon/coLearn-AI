#!/usr/bin/env bash
set -euo pipefail

APP_DIR="${APP_DIR:-/opt/coLearn-AI}"
DEPLOY_SCRIPT="${DEPLOY_SCRIPT:-$APP_DIR/scripts/deploy-production.sh}"

echo "Updating $APP_DIR from origin/main..."
cd "$APP_DIR"
git fetch origin
if git diff --name-only --diff-filter=A HEAD...origin/main -- migrations | grep -E '/[0-9]{3}_' >/dev/null; then
  echo "This update has new database migrations. Nothing was changed; use scripts/upgrade.sh (docs/upgrading.md)." >&2
  exit 1
fi
git reset --hard origin/main

echo "Installing server dependencies..."
cd "$APP_DIR/server"
npm install

echo "Running server tests..."
npm test

echo "Running deploy..."
cd "$APP_DIR"
SKIP_UPDATE=1 \
SKIP_SERVER_INSTALL=1 \
SKIP_SERVER_TESTS=1 \
  "$DEPLOY_SCRIPT"

echo "Update and deploy complete."
