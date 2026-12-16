#!/usr/bin/env bash
# Back up the coLearn-AI MariaDB database to a compressed, verified dump.
#
#   scripts/backup-db.sh                 # nightly-style backup with rotation
#   BACKUP_TAG=pre-deploy scripts/backup-db.sh   # one-off copy kept in its own folder
#
# Reads DB_* settings from server/.env (never executes the file). Writes to
# $BACKUP_DIR (default ~/colearn-backups):
#   daily/    one file per run, newest KEEP_DAILY kept      (default 14)
#   weekly/   first backup of each ISO week, KEEP_WEEKLY    (default 8)
#   monthly/  first backup of each month, KEEP_MONTHLY      (default 12)
#   <tag>/    tagged one-off backups, KEEP_TAGGED           (default 10)
# weekly/ and monthly/ are hard links, so they cost no extra space until the
# daily copy rotates out. A dump only lands in place after it has been checked:
# gzip integrity, the dump trailer, and one CREATE TABLE per live table.
set -euo pipefail
umask 077

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="${APP_DIR:-$(cd "$SCRIPT_DIR/.." && pwd)}"
ENV_FILE="${ENV_FILE:-$APP_DIR/server/.env}"
BACKUP_DIR="${BACKUP_DIR:-$HOME/colearn-backups}"
BACKUP_TAG="${BACKUP_TAG:-}"
KEEP_DAILY="${KEEP_DAILY:-14}"
KEEP_WEEKLY="${KEEP_WEEKLY:-8}"
KEEP_MONTHLY="${KEEP_MONTHLY:-12}"
KEEP_TAGGED="${KEEP_TAGGED:-10}"
MIN_FREE_MB="${MIN_FREE_MB:-200}"

log() { printf '%s %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*"; }
die() { log "ERROR: $*" >&2; exit 1; }

[[ -f "$ENV_FILE" ]] || die "env file not found: $ENV_FILE (set APP_DIR or ENV_FILE)"

# Read KEY=value from .env without sourcing it; last definition wins.
env_get() {
  local line
  line="$(grep -E "^[[:space:]]*(export[[:space:]]+)?$1=" "$ENV_FILE" | tail -n 1 || true)"
  [[ -n "$line" ]] || return 0
  line="${line#*=}"
  line="${line%$'\r'}"
  if [[ "$line" =~ ^\"(.*)\"$ || "$line" =~ ^\'(.*)\'$ ]]; then
    line="${BASH_REMATCH[1]}"
  fi
  printf '%s' "$line"
}
first_set() { local v; for k in "$@"; do v="$(env_get "$k")"; [[ -n "$v" ]] && { printf '%s' "$v"; return; }; done; }

DB_HOST="$(first_set DB_HOST MYSQL_HOST)"; DB_HOST="${DB_HOST:-localhost}"
DB_PORT="$(first_set DB_PORT MYSQL_PORT)"; DB_PORT="${DB_PORT:-3306}"
DB_USER="$(first_set DB_USER MYSQL_USER)"; DB_USER="${DB_USER:-root}"
DB_PASSWORD="$(first_set DB_PASSWORD MYSQL_PASSWORD)"
DB_NAME="$(first_set DB_NAME MYSQL_DATABASE MYSQL_DB)"
[[ -n "$DB_NAME" ]] || die "DB_NAME not set in $ENV_FILE"

DUMP_BIN="$(command -v mariadb-dump || command -v mysqldump || true)"
CLI_BIN="$(command -v mariadb || command -v mysql || true)"
[[ -n "$DUMP_BIN" && -n "$CLI_BIN" ]] || die "mariadb-dump/mysqldump and mariadb/mysql client are required"

# Credentials go in a private option file, not on the command line.
CNF="$(mktemp)"
TMP=""
cleanup() { rm -f "$CNF"; [[ -n "$TMP" ]] && rm -f "$TMP"; return 0; }
trap cleanup EXIT
pw="${DB_PASSWORD//\\/\\\\}"; pw="${pw//\"/\\\"}"
printf '[client]\nuser="%s"\npassword="%s"\nhost="%s"\nport=%s\nprotocol=tcp\n' \
  "$DB_USER" "$pw" "$DB_HOST" "$DB_PORT" > "$CNF"
unset pw

if [[ -n "$BACKUP_TAG" ]]; then
  [[ "$BACKUP_TAG" =~ ^[A-Za-z0-9._-]+$ ]] || die "BACKUP_TAG may only use letters, digits, . _ -"
  OUT_DIR="$BACKUP_DIR/$BACKUP_TAG"
else
  OUT_DIR="$BACKUP_DIR/daily"
fi
mkdir -p "$OUT_DIR" "$BACKUP_DIR/weekly" "$BACKUP_DIR/monthly"

# Refuse to start if the disk is nearly full: a half-written dump helps no one.
last="$(ls -1t "$BACKUP_DIR"/daily/*.sql.gz 2>/dev/null | head -n 1 || true)"
last_mb=0; [[ -n "$last" ]] && last_mb=$(( $(stat -c %s "$last") / 1048576 + 1 ))
free_mb=$(( $(df -Pk "$BACKUP_DIR" | awk 'NR==2 {print $4}') / 1024 ))
need_mb=$(( MIN_FREE_MB > last_mb * 3 ? MIN_FREE_MB : last_mb * 3 ))
(( free_mb >= need_mb )) || die "only ${free_mb} MB free in $BACKUP_DIR; need ${need_mb} MB"

host="$(hostname -s 2>/dev/null || hostname)"
stamp="$(date '+%Y-%m-%d_%H%M%S')"
name="${DB_NAME}-${host}-${stamp}${BACKUP_TAG:+-$BACKUP_TAG}.sql.gz"
FINAL="$OUT_DIR/$name"
TMP="$OUT_DIR/.${name}.partial"

log "backing up $DB_NAME on $host -> $FINAL"
"$DUMP_BIN" --defaults-extra-file="$CNF" \
  --single-transaction --quick --routines --triggers --events --hex-blob \
  --default-character-set=utf8mb4 "$DB_NAME" | gzip -6 > "$TMP"

# Verify before it counts as a backup.
gzip -t "$TMP" || die "gzip check failed"
gzip -dc "$TMP" | tail -n 1 | grep -q 'Dump completed' || die "dump trailer missing (dump was cut short)"
dumped_tables="$(gzip -dc "$TMP" | grep -c '^CREATE TABLE ' || true)"
live_tables="$("$CLI_BIN" --defaults-extra-file="$CNF" -N -B -e \
  "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = DATABASE() AND table_type = 'BASE TABLE'" "$DB_NAME")"
[[ "$dumped_tables" == "$live_tables" ]] || die "dump has $dumped_tables tables but the database has $live_tables"

mv "$TMP" "$FINAL"; TMP=""
( cd "$OUT_DIR" && sha256sum "$name" > "$name.sha256" )
size="$(du -h "$FINAL" | cut -f1)"
log "ok: $dumped_tables tables, $size"

prune() { # keep the newest $2 dumps in directory $1
  local dir="$1" keep="$2" f
  ls -1t "$dir"/*.sql.gz 2>/dev/null | tail -n +"$((keep + 1))" | while read -r f; do
    rm -f "$f" "$f.sha256"; log "pruned $(basename "$f")"
  done || true
}

keep_copy() { # hard-link the new dump into folder $1 as $2, with its own checksum
  ln "$FINAL" "$BACKUP_DIR/$1/$2"
  ( cd "$BACKUP_DIR/$1" && sha256sum "$2" > "$2.sha256" )
}

if [[ -z "$BACKUP_TAG" ]]; then
  week="$(date '+%G-W%V')"; month="$(date '+%Y-%m')"
  if ! ls "$BACKUP_DIR"/weekly/*-"$week".sql.gz >/dev/null 2>&1; then
    keep_copy weekly "${DB_NAME}-${host}-${week}.sql.gz"
  fi
  if ! ls "$BACKUP_DIR"/monthly/*-"$month".sql.gz >/dev/null 2>&1; then
    keep_copy monthly "${DB_NAME}-${host}-${month}.sql.gz"
  fi
  prune "$BACKUP_DIR/daily" "$KEEP_DAILY"
  prune "$BACKUP_DIR/weekly" "$KEEP_WEEKLY"
  prune "$BACKUP_DIR/monthly" "$KEEP_MONTHLY"
  date '+%Y-%m-%d %H:%M:%S' > "$BACKUP_DIR/last-success"
else
  prune "$OUT_DIR" "$KEEP_TAGGED"
fi

# Keep the cron log from growing without bound.
if [[ -f "$BACKUP_DIR/backup.log" ]] && (( $(wc -l < "$BACKUP_DIR/backup.log") > 2000 )); then
  tail -n 1000 "$BACKUP_DIR/backup.log" > "$BACKUP_DIR/backup.log.tmp" && mv "$BACKUP_DIR/backup.log.tmp" "$BACKUP_DIR/backup.log"
fi
