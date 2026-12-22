#!/usr/bin/env bash
set -euo pipefail

# Brings the database in server/.env up to date. The migration runner applies
# each migration once and records it in schema_migrations, so running this
# again only applies what is new. See migrations/README.md.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

if command -v node >/dev/null 2>&1 && [[ -d "$ROOT_DIR/server/node_modules/mysql2" ]]; then
  cd "$ROOT_DIR/server"
  exec node scripts/migrate.js up
fi

# Without Node or the server's packages, fall back to running every script,
# as before the runner existed. Only the .sh migrations can run this way.
echo "Node or server/node_modules is missing; running the .sh migrations directly."
cd "$SCRIPT_DIR"
# shellcheck disable=SC1091
source "$SCRIPT_DIR/db.sh" >/dev/null

for script in $(ls -1 [0-9][0-9][0-9]_*.sh | sort); do
  echo "----------------------------------------"
  echo "Running: $script"
  bash "./$script"
done

if ls -1 [0-9][0-9][0-9]_*.sql [0-9][0-9][0-9]_*.js >/dev/null 2>&1; then
  echo "ERROR: .sql and .js migrations need Node: run 'node scripts/migrate.js up' in server/." >&2
  exit 1
fi

echo "----------------------------------------"
echo "All migrations completed successfully."
