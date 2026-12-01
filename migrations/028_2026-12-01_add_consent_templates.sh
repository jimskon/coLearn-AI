#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/db.sh"

echo "Adding consent_templates..."

# An uploaded consent form per activity, printed from the activity editor with
# each student's study ID. No row = the built-in form. The server also creates
# this table on first use (server/utils/consentTemplateSchema.js).
db_exec <<'SQL'
CREATE TABLE IF NOT EXISTS consent_templates (
  activity_id INT NOT NULL PRIMARY KEY,
  filename VARCHAR(255) NOT NULL,
  html MEDIUMTEXT NOT NULL,
  uploaded_by INT DEFAULT NULL,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
SQL

echo "Migration completed successfully."
