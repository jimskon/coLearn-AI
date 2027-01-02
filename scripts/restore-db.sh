#!/usr/bin/env bash
# Restore a coLearn-AI database dump made by backup-db.sh.
#
#   scripts/restore-db.sh --check FILE          # verify a dump, change nothing
#   scripts/restore-db.sh FILE                  # replace the live database
#   scripts/restore-db.sh FILE --into OTHER_DB  # load into another (existing) database
#   scripts/restore-db.sh --exact FILE          # also drop tables the dump does not have
#
# Replacing the live database first takes a "pre-restore" backup, then asks you
# to type the database name. Stop the app first (pm2 stop colearn-ai) so no one
# writes while it loads. Tables that exist now but not in the dump are left alone,
# unless you add --exact, which upgrade.sh uses to undo a failed upgrade.
#
# To recover only some rows (say, one deleted activity and its student work),
# load the dump into a spare database with --into and copy the rows across;
# that database must already exist and the .env user must be allowed to use it.
set -euo pipefail
umask 077

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="${APP_DIR:-$(cd "$SCRIPT_DIR/.." && pwd)}"
[[ -f "$APP_DIR/server/.env" ]] || APP_DIR=/opt/coLearn-AI
ENV_FILE="${ENV_FILE:-$APP_DIR/server/.env}"
BACKUP_DIR="${BACKUP_DIR:-$HOME/colearn-backups}"

FILE=""; INTO=""; CHECK=0; YES=0; EXACT=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --check) CHECK=1; shift ;;
    --into) INTO="$2"; shift 2 ;;
    --yes) YES=1; shift ;;
    --exact) EXACT=1; shift ;;
    -h|--help) sed -n '2,17p' "$0"; exit 0 ;;
    -*) echo "unknown option: $1" >&2; exit 2 ;;
    *) FILE="$1"; shift ;;
  esac
done
[[ -n "$FILE" && -f "$FILE" ]] || { echo "usage: restore-db.sh [--check] FILE [--into DB]" >&2; exit 2; }

# Structural check, shared by --check and restore.
echo "checking $FILE"
if [[ -f "$FILE.sha256" ]]; then
  ( cd "$(dirname "$FILE")" && sha256sum -c --status "$(basename "$FILE").sha256" ) || { echo "checksum mismatch" >&2; exit 1; }
  echo "  checksum ok"
fi
gzip -t "$FILE" || { echo "gzip check failed" >&2; exit 1; }
gzip -dc "$FILE" | tail -n 1 | grep -q 'Dump completed' || { echo "dump trailer missing" >&2; exit 1; }
tables="$(gzip -dc "$FILE" | grep -c '^CREATE TABLE ' || true)"
echo "  complete dump, $tables tables"
(( CHECK )) && exit 0

[[ -f "$ENV_FILE" ]] || { echo "env file not found: $ENV_FILE" >&2; exit 1; }
env_get() {
  local line
  line="$(grep -E "^[[:space:]]*(export[[:space:]]+)?$1=" "$ENV_FILE" | tail -n 1 || true)"
  [[ -n "$line" ]] || return 0
  line="${line#*=}"; line="${line%$'\r'}"
  if [[ "$line" =~ ^\"(.*)\"$ || "$line" =~ ^\'(.*)\'$ ]]; then line="${BASH_REMATCH[1]}"; fi
  printf '%s' "$line"
}
first_set() { local v; for k in "$@"; do v="$(env_get "$k")"; [[ -n "$v" ]] && { printf '%s' "$v"; return; }; done; }
DB_HOST="$(first_set DB_HOST MYSQL_HOST)"; DB_HOST="${DB_HOST:-localhost}"
DB_PORT="$(first_set DB_PORT MYSQL_PORT)"; DB_PORT="${DB_PORT:-3306}"
DB_USER="$(first_set DB_USER MYSQL_USER)"; DB_USER="${DB_USER:-root}"
DB_PASSWORD="$(first_set DB_PASSWORD MYSQL_PASSWORD)"
DB_NAME="$(first_set DB_NAME MYSQL_DATABASE MYSQL_DB)"
TARGET="${INTO:-$DB_NAME}"
CLI_BIN="$(command -v mariadb || command -v mysql)"

CNF="$(mktemp)"; trap 'rm -f "$CNF"' EXIT
pw="${DB_PASSWORD//\\/\\\\}"; pw="${pw//\"/\\\"}"
printf '[client]\nuser="%s"\npassword="%s"\nhost="%s"\nport=%s\nprotocol=tcp\n' \
  "$DB_USER" "$pw" "$DB_HOST" "$DB_PORT" > "$CNF"
unset pw

if [[ "$TARGET" == "$DB_NAME" ]]; then
  echo
  echo "This REPLACES the live database '$DB_NAME' with the contents of:"
  echo "  $(basename "$FILE")"
  if (( ! YES )) && command -v pm2 >/dev/null && pm2 jlist 2>/dev/null | grep -q '"status":"online"'; then
    echo "pm2 apps are still running; stopping the app first (pm2 stop colearn-ai) is recommended."
  fi
  if (( ! YES )); then
    read -r -p "Type the database name to continue: " answer
    [[ "$answer" == "$DB_NAME" ]] || { echo "cancelled"; exit 1; }
  fi
  echo "taking a pre-restore backup first..."
  APP_DIR="$APP_DIR" BACKUP_DIR="$BACKUP_DIR" BACKUP_TAG=pre-restore "$SCRIPT_DIR/backup-db.sh"
fi

echo "loading into $TARGET..."
gzip -dc "$FILE" | "$CLI_BIN" --defaults-extra-file="$CNF" "$TARGET"
if (( EXACT )); then
  in_dump="$(gzip -dc "$FILE" | sed -n 's/^CREATE TABLE `\([^`]*\)`.*/\1/p' | sort)"
  # Never drop anything on a table list that does not add up.
  [[ "$tables" -gt 0 && "$(wc -l <<<"$in_dump")" -eq "$tables" ]] || { echo "cannot read the dump's table list" >&2; exit 1; }
  extra="$(comm -13 <(echo "$in_dump") \
    <("$CLI_BIN" --defaults-extra-file="$CNF" -N -B -e \
      "SELECT table_name FROM information_schema.tables WHERE table_schema = DATABASE() AND table_type = 'BASE TABLE'" "$TARGET" | sort))"
  for table in $extra; do
    "$CLI_BIN" --defaults-extra-file="$CNF" -e "SET FOREIGN_KEY_CHECKS=0; DROP TABLE \`$table\`" "$TARGET"
    echo "dropped $table, which is not in the dump"
  done
fi
loaded="$("$CLI_BIN" --defaults-extra-file="$CNF" -N -B -e \
  "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = DATABASE() AND table_type = 'BASE TABLE'" "$TARGET")"
echo "done: $TARGET now has $loaded tables (dump had $tables)"
