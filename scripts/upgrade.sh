#!/usr/bin/env bash
# Upgrade a coLearn-AI server to a new version, and undo it if anything is wrong.
#
#   upgrade.sh                    upgrade to origin/main
#   upgrade.sh --check            build and test the new version, change nothing
#   upgrade.sh --ref REF          upgrade to another branch, tag or commit
#   upgrade.sh rollback           go back to the version before the last upgrade,
#                                 keeping everything stored since
#   upgrade.sh rollback --restore-db
#                                 also put the database back as it was then
#
# Other options: --yes (do not ask), --skip-tests, --force (allow a target that
# does not contain the running version, or that is already checked out).
#
# Run it as the user that owns the app; it does not use sudo. The new version is
# built and tested in ~/colearn-upgrades while the site keeps running. Only then
# does the app stop, for: backup, fingerprint of past work, migrations, second
# fingerprint, trial start on a private port, switch, restart. If any of these
# fails, or past work changed, the old version and database are put back.
#
# Details, and how to run it on a server that does not have it yet:
# docs/upgrading.md
set -Eeuo pipefail

log() { printf '%s  %s\n' "$(date '+%H:%M:%S')" "$*"; }
step() { printf '\n%s  == %s\n' "$(date '+%H:%M:%S')" "$*"; }
die() { log "ERROR: $*"; exit 1; }

# Read KEY=value from server/.env without executing it; last definition wins.
env_get() {
  local line
  line="$(grep -E "^[[:space:]]*(export[[:space:]]+)?$1=" "$ENV_FILE" | tail -n 1 || true)"
  [[ -n "$line" ]] || return 0
  line="${line#*=}"; line="${line%$'\r'}"
  if [[ "$line" =~ ^\"(.*)\"$ || "$line" =~ ^\'(.*)\'$ ]]; then line="${BASH_REMATCH[1]}"; fi
  printf '%s' "$line"
}

usage() { sed -n '2,/^set -Eeuo/p' "$0" | sed -e '$d' -e 's/^# \{0,1\}//'; }

setup() {
  APP_DIR="${APP_DIR:-/opt/coLearn-AI}"
  PM2_APP="${PM2_APP:-colearn-ai}"
  UPGRADE_DIR="${UPGRADE_DIR:-$HOME/colearn-upgrades}"
  BACKUP_DIR="${BACKUP_DIR:-$HOME/colearn-backups}"
  KEEP_RUNS="${KEEP_RUNS:-2}"
  HEALTH_SECONDS="${HEALTH_SECONDS:-45}"
  ENV_FILE="$APP_DIR/server/.env"

  local tool
  for tool in git node npm pm2 curl flock tar gzip sha256sum; do
    command -v "$tool" >/dev/null || die "$tool is not installed or not on PATH"
  done
  [[ -d "$APP_DIR/.git" ]] || die "$APP_DIR is not a git checkout (set APP_DIR)"
  [[ -f "$ENV_FILE" ]] || die "$ENV_FILE not found"
  [[ -n "$(pm2 pid "$PM2_APP")" ]] || die "pm2 has no app named $PM2_APP (set PM2_APP)"

  # Every tool below must use the app's database, whatever the shell has set.
  local key value
  for key in DB_HOST DB_PORT DB_USER DB_PASSWORD DB_NAME; do
    unset "$key"
    value="$(env_get "$key")"
    [[ -z "$value" ]] || export "$key=$value"
  done
  [[ -n "${DB_NAME:-}" ]] || die "DB_NAME is not set in $ENV_FILE"
  unset NODE_ENV PORT LISTEN_HOST COLEARN_MIGRATE_ENV
  PORT_LIVE="$(env_get PORT)"; PORT_LIVE="${PORT_LIVE:-4000}"
  export APP_DIR BACKUP_DIR

  mkdir -p "$UPGRADE_DIR"; chmod 700 "$UPGRADE_DIR"
  exec 9>"$UPGRADE_DIR/.lock"
  flock -n 9 || die "another upgrade or rollback is running"
}

# From here on, print to the terminal and to a log. Neither a dropped SSH
# connection nor a closed terminal stops the script part way.
start_log() {
  trap '' HUP
  exec > >(exec 9>&-; tee -ip -a "$1") 2>&1
  TEE_PID=$!
}
end_log() {
  [[ -n "${TEE_PID:-}" ]] || return 0
  exec >&- 2>&-
  wait "$TEE_PID" 2>/dev/null || true
}

confirm() { # confirm WORD
  local answer=""
  if (( ! YES )); then
    printf '\nType "%s" to continue: ' "$1"
    read -r answer || true
    printf '\n'
    [[ "$answer" == "$1" ]] || { log "Cancelled. Nothing was changed."; exit 3; }
  fi
  # Let go of the terminal: node aborts if it goes away while node is running.
  exec </dev/null
}

people_connected() {
  ( cd "$RUN/src/server" && node -e '
    require("mysql2/promise").createConnection({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT || 3306),
      user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.DB_NAME }).then(async (c) => {
      const [[r]] = await c.query("SELECT COUNT(DISTINCT student_id) n FROM group_members WHERE last_heartbeat > NOW() - INTERVAL 5 MINUTE");
      console.log(r.n); await c.end();
    }).catch(() => { console.log("unknown"); process.exit(0); });' )
}

# Healthy: the page loads and a request that reads the database succeeds. With
# a second argument, the answer must also come from that process.
healthy() { # healthy PORT [PID]
  local port="$1" pid="${2:-}" i headers
  for (( i = 0; i < HEALTH_SECONDS; i++ )); do
    if headers="$(curl -fsS -m 5 -D - -o /dev/null "http://127.0.0.1:$port/" 2>/dev/null)" \
      && curl -fsS -m 10 -o /dev/null "http://127.0.0.1:$port/api/classes" 2>/dev/null; then
      if [[ -z "$pid" ]] || grep -qiE "^X-POGIL-PID: $pid"$'\r?$' <<<"$headers"; then return 0; fi
    fi
    [[ -z "$pid" ]] || kill -0 "$pid" 2>/dev/null || return 1 # it crashed
    sleep 1
  done
  return 1
}

app_stop() { pm2 stop "$PM2_APP" >/dev/null 9>&-; }
app_start() {
  pm2 restart "$PM2_APP" >/dev/null 9>&- || return 1
  healthy "$PORT_LIVE" "$(pm2 pid "$PM2_APP" 9>&- | tail -n 1)"
}

fingerprint() { # fingerprint NAME
  ( cd "$RUN/src/server" && node scripts/fingerprint.js snapshot --quiet --out "$RUN/$1.json" ) | { grep -v '^Connecting to DB' || true; }
}
compare() { # compare BEFORE AFTER
  ( cd "$RUN/src/server" && node scripts/fingerprint.js compare "$RUN/$1.json" "$RUN/$2.json" )
}

save_state() {
  local key
  for key in STATUS FROM_COMMIT FROM_BRANCH FROM_VERSION TO_COMMIT TO_BRANCH TO_VERSION DUMP FINISHED; do
    printf '%s=%q\n' "$key" "${!key:-}"
  done > "$RUN/state.tmp"
  mv "$RUN/state.tmp" "$RUN/state"
}

checkout() { # checkout COMMIT BRANCH  (an empty BRANCH means a detached checkout)
  if [[ -n "$2" ]]; then
    git -C "$APP_DIR" checkout -q -B "$2" "$1" || return 1
    git -C "$APP_DIR" branch -q --set-upstream-to "origin/$2" "$2" 2>/dev/null || true
  else git -C "$APP_DIR" checkout -q --detach "$1"; fi
}

switch_to_new() {
  mkdir -p "$RUN/previous"
  checkout "$TO_COMMIT" "$TO_BRANCH"
  [[ ! -d "$APP_DIR/server/node_modules" ]] || mv "$APP_DIR/server/node_modules" "$RUN/previous/node_modules"
  mv "$RUN/src/server/node_modules" "$APP_DIR/server/node_modules"
  [[ ! -d "$APP_DIR/client/dist" ]] || mv "$APP_DIR/client/dist" "$RUN/previous/dist"
  mv "$RUN/src/client/dist" "$APP_DIR/client/dist"
  [[ ! -f "$APP_DIR/server/package-lock.json" ]] || cp -p "$APP_DIR/server/package-lock.json" "$RUN/previous/package-lock.json"
  [[ ! -f "$RUN/src/server/package-lock.json" ]] || cp "$RUN/src/server/package-lock.json" "$APP_DIR/server/package-lock.json"
}

# Undo switch_to_new, from wherever it got to. The new version's folders go
# back to src/, whose tools the rest of a rollback uses.
switch_back() {
  if [[ -d "$RUN/previous/node_modules" ]]; then
    if [[ -d "$APP_DIR/server/node_modules" ]]; then mv "$APP_DIR/server/node_modules" "$RUN/src/server/node_modules" || return 1; fi
    mv "$RUN/previous/node_modules" "$APP_DIR/server/node_modules" || return 1
  fi
  if [[ -d "$RUN/previous/dist" ]]; then
    if [[ -d "$APP_DIR/client/dist" ]]; then mv "$APP_DIR/client/dist" "$RUN/src/client/dist" || return 1; fi
    mv "$RUN/previous/dist" "$APP_DIR/client/dist" || return 1
  fi
  if [[ -f "$RUN/previous/package-lock.json" ]]; then
    mv "$RUN/previous/package-lock.json" "$APP_DIR/server/package-lock.json" || return 1
  fi
  checkout "$FROM_COMMIT" "$FROM_BRANCH"
}

# Put the previous version back. With 1, put back the database too, and check it.
roll_back() { # roll_back RESTORE_DB
  step "Rolling back to $FROM_VERSION"
  app_stop || true
  if ! switch_back; then
    log "ROLLBACK FAILED while putting the old files back. The app is stopped."
    log "Old files not yet moved back are in $RUN/previous; the old commit is $FROM_COMMIT."
    [[ "$1" != 1 ]] || log "The database has not been restored yet; its backup is $DUMP"
    return 1
  fi
  log "code is back at $FROM_VERSION (${FROM_COMMIT:0:7})"
  if [[ "$1" == 1 ]]; then
    if ! bash "$RUN/src/scripts/restore-db.sh" --yes --exact "$DUMP"; then
      log "ROLLBACK FAILED while restoring the database. The app is stopped."
      log "Restore it by hand: bash $RUN/src/scripts/restore-db.sh --exact $DUMP"
      return 1
    fi
    if [[ -f "$RUN/before.json" ]]; then
      if fingerprint restored && compare before restored; then
        log "the restored database matches the fingerprint taken before the upgrade"
      else
        log "WARNING: the restored database does not match the fingerprint taken before the upgrade."
        log "Compare $RUN/before.json and $RUN/restored.json. The backup is $DUMP"
        ROLLBACK_WARNING=1
      fi
    fi
  fi
  if ! app_start; then
    log "ROLLBACK: the old version is back but does not answer on port $PORT_LIVE. See: pm2 logs $PM2_APP"
    return 1
  fi
  log "$FROM_VERSION is running again"
}

stop_trial() {
  [[ -n "${TRIAL_PID:-}" ]] || return 0
  kill "$TRIAL_PID" 2>/dev/null || true
  wait "$TRIAL_PID" 2>/dev/null || true
  TRIAL_PID=""
}

on_exit() {
  local code=$?
  trap - EXIT ERR
  trap '' INT TERM HUP
  set +e
  stop_trial
  if (( code != 0 )); then
    case "${PHASE:-}" in
      preparing)
        (( code == 3 )) || log "Stopped before anything changed. $FROM_VERSION is still running."
        rm -rf "$RUN/src" ;;
      stopped|migrating|switching)
        log "The upgrade failed (exit $code) while: $DOING"
        # Until the migrations start, the database is untouched.
        local restore=1; [[ "$PHASE" != stopped ]] || restore=0
        if roll_back "$restore"; then
          STATUS=failed-rolled-back; code=1
          step "The upgrade to $TO_VERSION failed and was undone. $FROM_VERSION is running."
        else
          STATUS=failed; code=2
          step "THE UPGRADE FAILED AND COULD NOT BE FULLY UNDONE. See the messages above."
        fi
        save_state ;;
    esac
    [[ ! -d "${RUN:-/nonexistent}" ]] || log "Log: $RUN/log.txt"
  fi
  end_log
  exit "$code"
}

prepare() {
  step "Preparing"
  [[ "$NO_FETCH" == 1 ]] || git -C "$APP_DIR" fetch -q origin
  TO_COMMIT="$(git -C "$APP_DIR" rev-parse --verify -q "$REF^{commit}")" || die "no such branch, tag or commit: $REF"
  FROM_COMMIT="$(git -C "$APP_DIR" rev-parse HEAD)"
  FROM_BRANCH="$(git -C "$APP_DIR" branch --show-current)"
  FROM_VERSION="$(tr -d '[:space:]' < "$APP_DIR/VERSION")"
  TO_VERSION="$(git -C "$APP_DIR" show "$TO_COMMIT:VERSION" | tr -d '[:space:]')"
  TO_BRANCH=""
  if git -C "$APP_DIR" show-ref -q --verify "refs/remotes/$REF"; then TO_BRANCH="${REF#*/}"; fi

  log "running: $FROM_VERSION (${FROM_COMMIT:0:7}, ${FROM_BRANCH:-detached})"
  log "target:  $TO_VERSION (${TO_COMMIT:0:7}, $REF)"
  if [[ "$FROM_COMMIT" == "$TO_COMMIT" ]] && (( ! FORCE )); then
    log "Already at this version; nothing to do."
    exit 0
  fi
  [[ -z "$(git -C "$APP_DIR" status --porcelain --untracked-files=no)" ]] \
    || die "$APP_DIR has local edits to tracked files; commit or undo them first (git status)"
  git -C "$APP_DIR" cat-file -e "$TO_COMMIT:server/scripts/fingerprint.js" 2>/dev/null \
    || die "$TO_VERSION has no fingerprint or migration tools; this script upgrades to 2.4.0 or later"
  if (( ! FORCE )); then
    git -C "$APP_DIR" merge-base --is-ancestor "$FROM_COMMIT" "$TO_COMMIT" \
      || die "$REF does not contain everything this server is running; merge first, or use --force"
    if [[ -n "$TO_BRANCH" ]] && git -C "$APP_DIR" show-ref -q --verify "refs/heads/$TO_BRANCH"; then
      git -C "$APP_DIR" merge-base --is-ancestor "refs/heads/$TO_BRANCH" "$TO_COMMIT" \
        || die "the local branch $TO_BRANCH has commits that $REF lacks; push or remove them first, or use --force"
    fi
  fi
  # A file that is untracked here but tracked in the new version would be overwritten.
  local clash
  clash="$(comm -z -12 <(git -C "$APP_DIR" ls-files -z --others | sort -z) \
                       <(git -C "$APP_DIR" ls-tree -r -z --name-only "$TO_COMMIT" | sort -z) | tr '\0' '\n')"
  [[ -z "$clash" ]] || die "these untracked files would be overwritten; move them away first:"$'\n'"$clash"
  local free_mb
  free_mb=$(( $(df -Pk "$UPGRADE_DIR" | awk 'NR==2 {print $4}') / 1024 ))
  (( free_mb >= MIN_FREE_MB )) || die "only $free_mb MB free in $UPGRADE_DIR; need $MIN_FREE_MB MB"

  mkdir -p "$RUN/src"
  git -C "$APP_DIR" archive "$TO_COMMIT" | tar -x -C "$RUN/src"
  [[ ! -f "$RUN/src/scripts/upgrade.sh" ]] || cp "$RUN/src/scripts/upgrade.sh" "$RUN/upgrade.sh"

  # What this server adds to a clean checkout: its client settings, the exact
  # server package versions it runs, and pictures put in client/public by hand.
  [[ ! -f "$APP_DIR/client/.env" ]] || cp -p "$APP_DIR/client/.env" "$RUN/src/client/.env"
  [[ ! -f "$APP_DIR/server/package-lock.json" ]] || cp "$APP_DIR/server/package-lock.json" "$RUN/src/server/package-lock.json"
  git -C "$APP_DIR" ls-files -z --others --exclude-standard client/public \
    | tar -C "$APP_DIR" --null -T - -cf - | tar -x -C "$RUN/src"

  step "Installing and testing the server"
  ( cd "$RUN/src/server" && npm install --no-audit --no-fund --loglevel=error )
  if (( SKIP_TESTS )); then log "tests skipped"; else
    # server/.env is not linked in yet, so no test can reach the live database.
    ( cd "$RUN/src/server"; unset DB_HOST DB_PORT DB_USER DB_PASSWORD DB_NAME
      npm run -s lint:syntax && npm run -s test:unit ) > "$RUN/tests.txt" 2>&1 \
      || { tail -n 40 "$RUN/tests.txt"; die "server tests failed; full output in $RUN/tests.txt"; }
    log "server tests passed"
  fi

  step "Building the client"
  # The exported copy has no Git data, so tell the build what the page should show.
  ( export APP_GIT_COMMIT="$TO_COMMIT" APP_GIT_BRANCH="$TO_BRANCH"
    cd "$RUN/src/client" && npm ci --no-audit --no-fund --loglevel=error && npm run -s build ) > "$RUN/build.txt" 2>&1 \
    || { tail -n 40 "$RUN/build.txt"; die "client build failed; full output in $RUN/build.txt"; }
  [[ -f "$RUN/src/client/dist/index.html" ]] || die "the client build made no index.html"
  rm -rf "$RUN/src/client/node_modules"
  log "client built"

  # Files the site serves today that the new build lacks (assets/ names change every build).
  local gone=""
  if [[ -d "$APP_DIR/client/dist" ]]; then
    gone="$(comm -23 <(cd "$APP_DIR/client/dist" && find . -type f -not -path './assets/*' | sort) \
                     <(cd "$RUN/src/client/dist" && find . -type f | sort))"
  fi
  [[ -z "$gone" ]] || { log "WARNING: the site serves these files now, and the new version will not:"; sed 's/^/          /' <<<"$gone" | head -n 20; }

  ln -s "$ENV_FILE" "$RUN/src/server/.env"
  [[ ! -f "$APP_DIR/server/utils/service-account.json" ]] \
    || ln -s "$APP_DIR/server/utils/service-account.json" "$RUN/src/server/utils/service-account.json"

  step "Ready"
  ( cd "$RUN/src/server" && node scripts/migrate.js status )
  log "students connected in the last 5 minutes: $(people_connected)"
}

trial_start() {
  local port
  port="$(node -e 'const s=require("net").createServer().listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})')"
  ( cd "$RUN/src/server" && exec env DOTENV_OVERRIDE=false PORT="$port" LISTEN_HOST=127.0.0.1 node index.js 9>&- ) > "$RUN/trial.txt" 2>&1 &
  TRIAL_PID=$!
  healthy "$port" "$TRIAL_PID" || { tail -n 30 "$RUN/trial.txt"; die "$TO_VERSION did not start properly; output in $RUN/trial.txt"; }
  stop_trial
}

# Keep the files needed to roll back the last few upgrades; keep every log and state.
prune_runs() {
  local dir
  find "$UPGRADE_DIR" -mindepth 1 -maxdepth 1 -type d -name '20*' | sort -r | tail -n +"$((KEEP_RUNS + 1))" | while read -r dir; do
    rm -rf "$dir/src" "$dir/previous"
  done
}

upgrade() {
  FROM_VERSION="the current version"
  RUN="$UPGRADE_DIR/$(date '+%Y-%m-%d_%H%M%S')"
  while ! mkdir "$RUN" 2>/dev/null; do # the last run started this very second
    [[ -d "$RUN" ]] || die "cannot create $RUN"
    sleep 1
    RUN="$UPGRADE_DIR/$(date '+%Y-%m-%d_%H%M%S')"
  done
  start_log "$RUN/log.txt"
  PHASE=preparing
  trap on_exit EXIT
  trap 'exit 130' INT TERM

  prepare
  if (( CHECK )); then
    rm -rf "$RUN/src"
    step "Check passed: $TO_VERSION builds and its tests pass. Nothing was changed."
    return 0
  fi
  log "The site will be down for a minute or two. If anything fails, $FROM_VERSION is put back."
  confirm upgrade

  STATUS=started; save_state
  local started=$SECONDS
  DOING="stopping the app"; step "Stopping the app"
  PHASE=stopped
  app_stop

  DOING="backing up the database"; step "Backing up the database"
  BACKUP_TAG=pre-upgrade bash "$RUN/src/scripts/backup-db.sh"
  DUMP="$(ls -1t "$BACKUP_DIR"/pre-upgrade/*.sql.gz | head -n 1)"
  save_state
  DOING="fingerprinting past work"; step "Fingerprinting past work"
  fingerprint before

  PHASE=migrating
  DOING="migrating the database"; step "Migrating the database"
  ( cd "$RUN/src/server" && node scripts/migrate.js up ) > "$RUN/migrate.txt" 2>&1 \
    || { tail -n 30 "$RUN/migrate.txt"; die "a migration failed; full output in $RUN/migrate.txt"; }
  grep -E '^(Applied|Nothing|warning:)' "$RUN/migrate.txt" || true
  DOING="checking that past work is unchanged"; step "Checking that past work is unchanged"
  fingerprint after
  compare before after

  DOING="trying the new version on a private port"; step "Trying $TO_VERSION on a private port"
  trial_start
  log "it starts, serves the site and reads the database"

  PHASE=switching
  DOING="switching to the new version"; step "Switching to $TO_VERSION"
  switch_to_new
  DOING="starting the new version"
  app_start || die "$TO_VERSION does not answer on port $PORT_LIVE; see: pm2 logs $PM2_APP"

  PHASE=done
  STATUS=done; FINISHED="$(date '+%Y-%m-%d %H:%M:%S')"; save_state
  prune_runs
  step "Upgraded $FROM_VERSION -> $TO_VERSION. The site was down for $(( SECONDS - started )) seconds."
  log "To undo it:  bash $RUN/upgrade.sh rollback"
  log "Log:         $RUN/log.txt"
}

rollback() {
  local dir=""
  dir="$(grep -lx 'STATUS=done' "$UPGRADE_DIR"/20*/state 2>/dev/null | sort | tail -n 1 || true)"
  [[ -n "$dir" ]] || die "no finished upgrade to roll back in $UPGRADE_DIR"
  RUN="$(dirname "$dir")"
  # shellcheck disable=SC1091
  source "$RUN/state"
  [[ -d "$RUN/previous" && -d "$RUN/src" ]] || die "the files of the version before $TO_VERSION are no longer kept"
  start_log "$RUN/rollback-log.txt"
  trap end_log EXIT

  [[ "$(git -C "$APP_DIR" rev-parse HEAD)" == "$TO_COMMIT" ]] || (( FORCE )) \
    || die "the server has been updated since that upgrade to $TO_VERSION; use --force to roll back anyway"
  [[ -z "$(git -C "$APP_DIR" status --porcelain --untracked-files=no)" ]] \
    || die "$APP_DIR has local edits to tracked files; commit or undo them first (git status)"

  step "Roll back $TO_VERSION -> $FROM_VERSION (upgraded $FINISHED)"
  if (( RESTORE_DB )); then
    log "The database goes back to how it was before the upgrade. ALL WORK SINCE $FINISHED IS REMOVED from it."
    log "It is backed up first, in $BACKUP_DIR/pre-restore."
  else
    log "The database is left as it is, with all work since the upgrade."
  fi
  confirm rollback

  # Finish or fail loudly; do not stop half way.
  trap '' INT TERM
  ROLLBACK_WARNING=0
  if ! roll_back "$RESTORE_DB"; then step "THE ROLLBACK DID NOT FINISH. See the messages above."; exit 2; fi
  STATUS=rolled-back; save_state
  step "Rolled back to $FROM_VERSION."
  (( ! ROLLBACK_WARNING )) || exit 2
}

main() {
  local command=upgrade
  REF=origin/main; CHECK=0; YES=0; FORCE=0; SKIP_TESTS=0; RESTORE_DB=0
  NO_FETCH="${NO_FETCH:-0}"; MIN_FREE_MB="${MIN_FREE_MB:-2000}"
  if [[ "${1:-}" == rollback ]]; then command=rollback; shift; fi
  while (( $# )); do
    case "$command $1" in
      *" --yes") YES=1 ;;
      *" --force") FORCE=1 ;;
      *" -h"|*" --help") usage; exit 0 ;;
      "upgrade --ref") REF="${2:?--ref needs a branch, tag or commit}"; shift ;;
      "upgrade --check") CHECK=1 ;;
      "upgrade --skip-tests") SKIP_TESTS=1 ;;
      "rollback --restore-db") RESTORE_DB=1 ;;
      *) echo "unknown option for $command: $1" >&2; exit 2 ;;
    esac
    shift
  done
  setup
  "$command"
}

# Read the whole file before running any of it: the upgrade replaces it.
main "$@"; exit $?
