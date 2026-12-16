#!/usr/bin/env bash
# Install (or update) the nightly coLearn-AI database backup for the current user.
#
#   scripts/install-backup-cron.sh [--app-dir /opt/coLearn-AI] [--at "30 2"] [--no-run]
#
# Copies backup-db.sh and restore-db.sh to $BACKUP_DIR/bin, so the job keeps
# working whatever branch the app checkout is on, then adds one crontab line
# (marked "# coLearn-AI db backup") for the current user and runs a first
# backup so a broken setup shows up now rather than at 2:30 AM. Running it
# again replaces the old line; no sudo is needed.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="${APP_DIR:-/opt/coLearn-AI}"
AT="30 2"
RUN_NOW=1
BACKUP_DIR="${BACKUP_DIR:-$HOME/colearn-backups}"
MARK="# coLearn-AI db backup"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --app-dir) APP_DIR="$2"; shift 2 ;;
    --at) AT="$2"; shift 2 ;;
    --no-run) RUN_NOW=0; shift ;;
    -h|--help) sed -n '2,12p' "$0"; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

[[ "$AT" =~ ^[0-9]{1,2}\ [0-9]{1,2}$ ]] || { echo "--at must be \"MINUTE HOUR\", e.g. \"30 2\"" >&2; exit 2; }
[[ -f "$APP_DIR/server/.env" ]] || { echo "no server/.env under $APP_DIR (use --app-dir)" >&2; exit 1; }
command -v crontab >/dev/null || { echo "crontab not found" >&2; exit 1; }

mkdir -p "$BACKUP_DIR/bin"
chmod 700 "$BACKUP_DIR"
install -m 700 "$SCRIPT_DIR/backup-db.sh" "$BACKUP_DIR/bin/backup-db.sh"
[[ -f "$SCRIPT_DIR/restore-db.sh" ]] && install -m 700 "$SCRIPT_DIR/restore-db.sh" "$BACKUP_DIR/bin/restore-db.sh"

FLOCK="$(command -v flock || true)"
job="APP_DIR=$APP_DIR BACKUP_DIR=$BACKUP_DIR $BACKUP_DIR/bin/backup-db.sh >> $BACKUP_DIR/backup.log 2>&1"
[[ -n "$FLOCK" ]] && job="$FLOCK -n $BACKUP_DIR/.lock -c '$job'"
line="$AT * * * $job $MARK"

current="$(crontab -l 2>/dev/null || true)"
{ [[ -n "$current" ]] && printf '%s\n' "$current" | grep -vF "$MARK" || true; printf '%s\n' "$line"; } | crontab -
echo "crontab entry installed:"
crontab -l | grep -F "$MARK"

if (( RUN_NOW )); then
  echo "running a first backup..."
  APP_DIR="$APP_DIR" BACKUP_DIR="$BACKUP_DIR" "$BACKUP_DIR/bin/backup-db.sh" 2>&1 | tee -a "$BACKUP_DIR/backup.log"
fi
