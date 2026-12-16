#!/usr/bin/env bash
# setup-backups.sh: check this server's automatic database backups, and set
# them up if they are missing.
#
#   ./setup-backups.sh             show backup status; if backups are not set up,
#                                  ask whether to start them
#   ./setup-backups.sh --yes       set up (or update) without asking
#   ./setup-backups.sh --at 02:30  nightly time, server clock, used when setting up
#
# Run it as the user that owns the app (no sudo). Exit status is 0 when backups
# are set up and healthy, 1 when they are not set up or something needs attention.
# Details: docs/backups.md
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="${APP_DIR:-$ROOT}"
BACKUP_DIR="${BACKUP_DIR:-$HOME/colearn-backups}"
MARK="# coLearn-AI db backup"
MAX_AGE_HOURS="${MAX_AGE_HOURS:-36}"
AT="02:30"
ASSUME_YES=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --yes|-y) ASSUME_YES=1; shift ;;
    --at) AT="${2:-}"; shift 2 ;;
    -h|--help) sed -n '2,12p' "$0"; exit 0 ;;
    *) echo "unknown option: $1 (try --help)" >&2; exit 2 ;;
  esac
done

if [[ -t 1 ]]; then B=$'\e[1m'; G=$'\e[32m'; Y=$'\e[33m'; R=$'\e[31m'; N=$'\e[0m'; else B=; G=; Y=; R=; N=; fi
problems=0
ok()   { printf '  %s✓%s %s\n' "$G" "$N" "$*"; }
warn() { printf '  %s!%s %s\n' "$Y" "$N" "$*"; problems=$((problems + 1)); }
bad()  { printf '  %s✗%s %s\n' "$R" "$N" "$*"; problems=$((problems + 1)); }
info() { printf '    %s\n' "$*"; }

interactive() { [[ -t 0 && -t 1 ]]; }
ask() { # ask "question" default(y|n)
  local reply hint="[y/N]"; [[ "$2" == y ]] && hint="[Y/n]"
  (( ASSUME_YES )) && return 0
  interactive || return 1
  read -r -p "$1 $hint " reply
  reply="${reply:-$2}"
  [[ "$reply" =~ ^[Yy] ]]
}

valid_time() { [[ "$1" =~ ^([01]?[0-9]|2[0-3]):[0-5][0-9]$ ]]; }
to_cron_at() { local h="${1%%:*}" m="${1##*:}"; echo "$((10#$m)) $((10#$h))"; }

cron_line() { crontab -l 2>/dev/null | grep -F "$MARK" | head -n 1; }

install_backups() { # install_backups "MIN HOUR" APP_DIR [--no-run]
  "$ROOT/scripts/install-backup-cron.sh" --app-dir "$2" --at "$1" ${3:-}
}

human_age() {
  local s="$1"
  if (( s < 60 )); then echo "just now"
  elif (( s < 3600 )); then echo "$((s / 60)) minutes ago"
  elif (( s < 172800 )); then echo "$((s / 3600)) hours ago"
  else echo "$((s / 86400)) days ago"; fi
}

show_status() {
  local line="$1" min hour cron_app last now age newest count d
  echo "${B}coLearn-AI database backups on $(hostname -s 2>/dev/null || hostname)${N}"

  min="$(awk '{print $1}' <<<"$line")"; hour="$(awk '{print $2}' <<<"$line")"
  printf -v when '%02d:%02d' "$hour" "$min" 2>/dev/null || when="$hour:$min"
  ok "Set up: runs every night at $when ($(date +%Z) server time)"

  if command -v systemctl >/dev/null; then
    if systemctl is-active --quiet cron 2>/dev/null || systemctl is-active --quiet crond 2>/dev/null; then
      ok "Cron service is running"
    else
      bad "Cron service is not running, so the nightly job will not fire"
    fi
  fi

  cron_app="$(grep -oE 'APP_DIR=[^ ]+' <<<"$line" | head -n 1 | cut -d= -f2)"
  if [[ -n "$cron_app" && "$cron_app" != "$APP_DIR" ]]; then
    warn "The nightly job backs up the app in $cron_app, not this checkout ($APP_DIR)"
  fi

  if [[ -f "$BACKUP_DIR/last-success" ]]; then
    last="$(cat "$BACKUP_DIR/last-success")"
    now="$(date +%s)"; age=$(( now - $(date -d "$last" +%s 2>/dev/null || echo "$now") ))
    if (( age > MAX_AGE_HOURS * 3600 )); then
      bad "Last good backup: $last ($(human_age "$age")), older than ${MAX_AGE_HOURS} hours"
    else
      ok "Last good backup: $last ($(human_age "$age"))"
    fi
  else
    bad "No nightly backup has succeeded yet"
  fi

  newest="$(ls -1t "$BACKUP_DIR"/daily/*.sql.gz 2>/dev/null | head -n 1)"
  if [[ -n "$newest" ]]; then
    if "$BACKUP_DIR/bin/restore-db.sh" --check "$newest" >/dev/null 2>&1; then
      ok "Newest backup checks out: $(basename "$newest") ($(du -h "$newest" | cut -f1))"
    else
      bad "Newest backup failed its check: $newest"
    fi
  fi

  counts=""
  for d in daily weekly monthly pre-deploy pre-restore; do
    count="$(ls -1 "$BACKUP_DIR/$d"/*.sql.gz 2>/dev/null | wc -l | tr -d ' ')"
    (( count > 0 )) && counts+="$count $d, "
  done
  [[ -n "$counts" ]] && info "Kept: ${counts%, }"
  info "Folder: $BACKUP_DIR ($(du -sh "$BACKUP_DIR" 2>/dev/null | cut -f1) used, $(df -Ph "$BACKUP_DIR" | awk 'NR==2 {print $4}') free on disk)"

  if [[ -f "$BACKUP_DIR/backup.log" ]] && tail -n 1 "$BACKUP_DIR/backup.log" | grep -q 'ERROR'; then
    bad "The last run failed. End of $BACKUP_DIR/backup.log:"
    tail -n 5 "$BACKUP_DIR/backup.log" | sed 's/^/      /'
  fi

  # Is the installed copy the same version as this checkout?
  local stale=0 f
  for f in backup-db.sh restore-db.sh; do
    cmp -s "$ROOT/scripts/$f" "$BACKUP_DIR/bin/$f" 2>/dev/null || stale=1
  done
  if (( stale )); then
    warn "The installed backup scripts differ from this checkout's version"
    if ask "  Update the installed scripts to this version?" y; then
      install_backups "$min $hour" "${cron_app:-$APP_DIR}" --no-run >/dev/null && ok "Installed scripts updated" && problems=$((problems - 1))
    fi
  fi
}

line="$(cron_line)"

if [[ -z "$line" ]]; then
  echo "${B}coLearn-AI database backups on $(hostname -s 2>/dev/null || hostname)${N}"
  bad "Automatic backups are NOT set up on this server"
  if [[ ! -f "$APP_DIR/server/.env" ]]; then
    info "There is no $APP_DIR/server/.env, so there is no database to back up from here."
    info "Run this from the app's install folder (usually /opt/coLearn-AI)."
    exit 1
  fi
  command -v crontab >/dev/null || { info "crontab is not installed, so nightly backups cannot be scheduled."; exit 1; }
  valid_time "$AT" || { echo "--at must be HH:MM, e.g. 02:30" >&2; exit 2; }
  echo
  echo "Setting up would:"
  info "back up the database in $APP_DIR/server/.env every night at $AT ($(date +%Z) server time)"
  info "keep 14 nightly, 8 weekly and 12 monthly copies in $BACKUP_DIR"
  info "check every copy before keeping it, and take a first backup right now"
  info "add one line to your crontab ($(id -un)); no sudo needed"
  echo
  if (( ! ASSUME_YES )) && ! interactive; then
    info "Run ./setup-backups.sh in a terminal to set it up, or add --yes."
    exit 1
  fi
  if ask "Start automatic nightly backups now?" n; then
    if interactive && (( ! ASSUME_YES )); then
      read -r -p "Time to run each night, HH:MM [$AT]: " t
      t="${t:-$AT}"
      while ! valid_time "$t"; do read -r -p "Please use HH:MM, e.g. 02:30: " t; done
      AT="$t"
    fi
    echo
    if ! install_backups "$(to_cron_at "$AT")" "$APP_DIR"; then
      echo; echo "${R}Setup failed.${N} Nothing is scheduled to run until the problem above is fixed."
      crontab -l 2>/dev/null | grep -qF "$MARK" && echo "(The crontab line was added; run this script again after fixing it.)"
      exit 1
    fi
    echo
    problems=0
    show_status "$(cron_line)"
  else
    echo "Left as is. Run ./setup-backups.sh again any time."
    exit 1
  fi
else
  show_status "$line"
fi

echo
if (( problems > 0 )); then
  echo "${Y}${problems} thing(s) need attention.${N} See docs/backups.md."
  exit 1
fi
echo "${G}Backups are set up and healthy.${N}"
