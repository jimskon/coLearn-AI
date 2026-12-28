'use strict';

// Saved versions of every activity (server/activities/versions.js).
//
//   activity_versions                        every text an activity has had; rows never change
//   activity_instances.activity_version_id   the version a group works on; NULL until it starts
//
// Then keeps today's text of every activity as its version 1, Google Docs
// included, and puts every group that has already worked on that version, so
// past work reads the same however the activity is edited later. A Doc that
// cannot be read is left as it was: the app keeps its text the next time it
// can read it.

const path = require('path');

const server = path.join(__dirname, '../server');
const DOC_TIMEOUT_MS = 15000;
const DOCS_AT_ONCE = 5;

async function up(conn) {
  await conn.query(`
    CREATE TABLE IF NOT EXISTS activity_versions (
      id INT UNSIGNED NOT NULL AUTO_INCREMENT,
      activity_id INT NOT NULL,
      version_number INT UNSIGNED NOT NULL,
      content_text LONGTEXT NOT NULL,
      content_hash CHAR(64) NOT NULL,
      origin VARCHAR(32) NOT NULL,
      restored_from INT UNSIGNED NULL,
      saved_by INT NULL,
      saved_at DATETIME(3) NOT NULL,
      PRIMARY KEY (id),
      UNIQUE KEY activity_versions_number (activity_id, version_number),
      CONSTRAINT activity_versions_activity_fk FOREIGN KEY (activity_id)
        REFERENCES pogil_activities (id) ON DELETE CASCADE,
      CONSTRAINT activity_versions_user_fk FOREIGN KEY (saved_by)
        REFERENCES users (id) ON DELETE SET NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  await conn.query('ALTER TABLE activity_instances ADD COLUMN IF NOT EXISTS activity_version_id INT UNSIGNED NULL');
  await conn.query('ALTER TABLE activity_instances ADD KEY IF NOT EXISTS idx_ai_activity_version (activity_version_id)');
  const [[fk]] = await conn.query(
    `SELECT COUNT(*) AS n FROM information_schema.table_constraints
      WHERE table_schema = DATABASE() AND table_name = 'activity_instances'
        AND constraint_name = 'activity_instances_version_fk'`
  );
  if (!Number(fk.n)) {
    await conn.query(
      `ALTER TABLE activity_instances ADD CONSTRAINT activity_instances_version_fk
         FOREIGN KEY (activity_version_id) REFERENCES activity_versions (id) ON DELETE SET NULL`
    );
  }

  const { loadActivitySourceText } = require(path.join(server, 'utils/activityContent'));
  const { keepFirstVersion } = require(path.join(server, 'activities/versions'));
  const [activities] = await conn.query(
    `SELECT a.id, a.is_test, a.sheet_url, a.source_type, a.content_text, a.source_updated_at
       FROM pogil_activities a
      WHERE NOT EXISTS (SELECT 1 FROM activity_versions v WHERE v.activity_id = a.id)
      ORDER BY a.id`
  );

  // Docs are read a few at a time; the database work is one activity at a time.
  const unread = [];
  const texts = new Map();
  const queue = [...activities];
  const worker = async () => {
    for (let a = queue.shift(); a; a = queue.shift()) {
      let timer;
      try {
        const late = new Promise((resolve, reject) => {
          timer = setTimeout(() => reject(new Error('timed out')), DOC_TIMEOUT_MS);
        });
        texts.set(a.id, (await Promise.race([loadActivitySourceText(a), late])).text);
      } catch {
        unread.push(a.id);
      } finally {
        clearTimeout(timer);
      }
    }
  };
  await Promise.all(Array.from({ length: DOCS_AT_ONCE }, worker));

  let kept = 0;
  let groups = 0;
  for (const a of activities) {
    if (!texts.has(a.id)) continue;
    const result = await keepFirstVersion(conn, a, texts.get(a.id));
    if (result.versionId) kept += 1;
    groups += result.groups;
  }
  console.log(`activity versions: kept the text of ${kept} of ${activities.length} activities; ${groups} group(s) with work put on them`);
  if (unread.length) {
    console.log(`activity versions: could not read the Google Doc of ${unread.length} activit${unread.length === 1 ? 'y' : 'ies'} (id ${unread.sort((x, y) => x - y).join(', ')})`);
  }
}

module.exports = { up };
