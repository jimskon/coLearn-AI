const db = require('../db');

let ensured = false;
let ensurePromise = null;

// One uploaded consent-form template per activity (absent = built-in form).
// Also created by migrations/028_2026-12-01_add_consent_templates.sh.
async function ensureConsentTemplateSchema() {
  if (ensured) return;
  if (!ensurePromise) {
    ensurePromise = db.query(`
      CREATE TABLE IF NOT EXISTS consent_templates (
        activity_id INT NOT NULL PRIMARY KEY,
        filename VARCHAR(255) NOT NULL,
        html MEDIUMTEXT NOT NULL,
        uploaded_by INT DEFAULT NULL,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `)
      .then(() => {
        ensured = true;
      })
      .catch((err) => {
        ensurePromise = null;
        throw err;
      });
  }
  await ensurePromise;
}

module.exports = { ensureConsentTemplateSchema };
