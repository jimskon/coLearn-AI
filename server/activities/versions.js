'use strict';

// Saved versions of activities (migration 031).
//
// Every change to an activity's text is kept in activity_versions and never
// altered. A group works on one version from the moment a student first opens
// it, so later edits cannot change what the group sees, or how its answers
// read in review and research. Until then it follows the activity.
//
//   demos            always show the latest text: nothing in them is graded
//   sandbox runs     (instructor previews, the test student) likewise
//   a cleared run    starts over, on the version that is current then
//
// Text is written only through changeActivityText(), which keeps the version
// in the same transaction. Everything that reads an activity for a group
// selects RUN_SOURCE from RUN_SOURCE_FROM, or calls loadRunSource().

const { loadActivitySourceText, sourceHash } = require('../utils/activityContent');
const { inferAuthoredModeFromLines } = require('../utils/activityType');

// The text a run reads, under the column names loadActivitySourceLines expects.
const RUN_SOURCE = `a.sheet_url, a.is_test,
  IF(av.id IS NULL, a.source_type, 'local') AS source_type,
  COALESCE(av.content_text, a.content_text) AS content_text`;
const RUN_SOURCE_FROM = `activity_instances ai
  JOIN pogil_activities a ON a.id = ai.activity_id
  LEFT JOIN activity_versions av ON av.id = ai.activity_version_id`;

const NOT_SANDBOX = `ai.sandbox_owner_id IS NULL AND COALESCE(ai.active_rotation_mode, '') <> 'sandbox'`;
const HAS_WORK = `(ai.submitted_at IS NOT NULL OR COALESCE(ai.completed_groups, 0) > 0
  OR EXISTS (SELECT 1 FROM responses r WHERE r.activity_instance_id = ai.id)
  OR EXISTS (SELECT 1 FROM response_drafts d WHERE d.activity_instance_id = ai.id))`;
// Still being worked on, as far as the run itself says.
const UNFINISHED = `ai.submitted_at IS NULL AND ai.ended_at IS NULL AND COALESCE(ai.progress_status, '') <> 'completed'`;

const isDemoText = (text) => inferAuthoredModeFromLines(String(text).split('\n')) === 'demo';

async function latestVersion(conn, activityId) {
  const [[row]] = await conn.query(
    `SELECT id, version_number, content_hash FROM activity_versions
      WHERE activity_id = ? ORDER BY version_number DESC LIMIT 1`,
    [activityId]
  );
  return row || null;
}

/** Add a version unless the newest one already holds this text. The caller holds the activity's row. */
async function addVersion(conn, activityId, text, { origin, savedBy = null, savedAt = null, restoredFrom = null }) {
  const hash = sourceHash(text);
  const latest = await latestVersion(conn, activityId);
  if (latest?.content_hash === hash) return { id: latest.id, number: latest.version_number, added: false };
  const number = (latest?.version_number || 0) + 1;
  const [{ insertId }] = await conn.query(
    `INSERT INTO activity_versions
       (activity_id, version_number, content_text, content_hash, origin, restored_from, saved_by, saved_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, COALESCE(?, NOW(3)))`,
    [activityId, number, text, hash, origin, restoredFrom, savedBy, savedAt]
  );
  return { id: insertId, number, added: true };
}

/**
 * Keep an activity's text as its first version, and put the groups that have
 * already worked on it there. Does nothing for an empty text.
 */
async function keepFirstVersion(conn, activity, text) {
  if (!String(text ?? '').trim()) return { versionId: null, groups: 0 };
  const isDoc = String(activity.source_type || 'remote').toLowerCase() !== 'local';
  const version = await addVersion(conn, activity.id, text, {
    origin: isDoc ? 'google_doc' : 'existing',
    savedAt: isDoc ? null : activity.source_updated_at || null,
  });
  if (isDemoText(text)) return { versionId: version.id, groups: 0 };
  const [{ affectedRows }] = await conn.query(
    `UPDATE activity_instances ai SET ai.activity_version_id = ?
      WHERE ai.activity_id = ? AND ai.activity_version_id IS NULL AND ${NOT_SANDBOX} AND ${HAS_WORK}`,
    [version.id, activity.id]
  );
  return { versionId: version.id, groups: affectedRows };
}

async function inTransaction(db, work) {
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const result = await work(conn);
    await conn.commit();
    return result;
  } catch (err) {
    try { await conn.rollback(); } catch { /* the first error matters */ }
    throw err;
  } finally {
    conn.release();
  }
}

// Holding the activity's row keeps saves, first opens and restores in order.
async function lockActivity(conn, activityId) {
  const [[activity]] = await conn.query(
    `SELECT id, is_test, sheet_url, source_type, content_text, source_updated_at
       FROM pogil_activities WHERE id = ? FOR UPDATE`,
    [activityId]
  );
  return activity || null;
}

/** An activity whose text has never been kept (a linked Doc nobody opened yet) gets its first version now. */
async function ensureFirstVersion(db, activityId) {
  if (await latestVersion(db, activityId)) return;
  const [[activity]] = await db.query(
    'SELECT id, sheet_url, source_type, content_text FROM pogil_activities WHERE id = ?', [activityId]
  );
  if (!activity) return;
  let text;
  try {
    ({ text } = await loadActivitySourceText(activity)); // may read Google, so not while holding the row
  } catch (err) {
    console.warn(`activity versions: could not read activity ${activityId}: ${err.message}`);
    return;
  }
  await inTransaction(db, async (conn) => {
    const locked = await lockActivity(conn, activityId);
    if (locked && !(await latestVersion(conn, activityId))) await keepFirstVersion(conn, locked, text);
  });
}

/**
 * Change an activity's text and keep the result as a version, together.
 * change(conn) runs the UPDATE and returns its result; when it changed nothing
 * (someone saved first), no version is added.
 */
async function changeActivityText(db, activityId, details, change) {
  await ensureFirstVersion(db, activityId);
  return inTransaction(db, async (conn) => {
    await lockActivity(conn, activityId);
    const result = await change(conn);
    if (!result.affectedRows) return { result, version: null };
    const [[after]] = await conn.query('SELECT source_type, content_text FROM pogil_activities WHERE id = ?', [activityId]);
    const isLocal = after?.source_type === 'local' && String(after.content_text ?? '').trim();
    return { result, version: isLocal ? await addVersion(conn, activityId, after.content_text, details) : null };
  });
}

/** Keep a newly made activity's text. Never fails the request that made it: the next save or opening keeps it too. */
async function keepNewActivity(db, activityId, savedBy) {
  try {
    await inTransaction(db, async (conn) => {
      const activity = await lockActivity(conn, activityId);
      if (activity?.source_type === 'local' && String(activity.content_text ?? '').trim()) {
        await addVersion(conn, activityId, activity.content_text, { origin: 'created', savedBy });
      }
    });
  } catch (err) {
    console.error(`activity versions: could not keep new activity ${activityId}:`, err);
  }
}

async function runRow(db, instanceId) {
  const [[run]] = await db.query(
    `SELECT ai.activity_id, ai.activity_version_id, (${NOT_SANDBOX}) AS follows_versions, ${RUN_SOURCE}
       FROM ${RUN_SOURCE_FROM} WHERE ai.id = ?`,
    [instanceId]
  );
  return run || null;
}

/** The text a run reads: { run, lines, text }, or null when there is no such run. */
async function loadRunSource(db, instanceId) {
  const run = await runRow(db, instanceId);
  return run && { run, ...(await loadActivitySourceText(run)) };
}

/**
 * loadRunSource() for a student opening the run. The first opening settles
 * which version the group works on. If that cannot be recorded the student
 * still gets the text, and the next opening tries again.
 */
async function openRunSource(db, instanceId) {
  const source = await loadRunSource(db, instanceId);
  if (!source || source.run.activity_version_id || !Number(source.run.follows_versions)) return source;
  if (!source.text.trim() || isDemoText(source.text)) return source;
  const { activity_id: activityId } = source.run;
  try {
    await ensureFirstVersion(db, activityId);
    await inTransaction(db, async (conn) => {
      const activity = await lockActivity(conn, activityId);
      const isLocal = activity.source_type === 'local' && String(activity.content_text ?? '').trim();
      const text = isLocal ? activity.content_text : source.text;
      const version = await addVersion(conn, activityId, text, { origin: isLocal ? 'existing' : 'google_doc' });
      await conn.query(
        'UPDATE activity_instances SET activity_version_id = ? WHERE id = ? AND activity_version_id IS NULL',
        [version.id, instanceId]
      );
    });
    return await loadRunSource(db, instanceId);
  } catch (err) {
    console.error(`activity versions: could not settle the version of run ${instanceId}:`, err);
    return source;
  }
}

/** Every version, newest first, with how many groups are on each. Times are epoch milliseconds. */
async function listVersions(db, activityId) {
  await ensureFirstVersion(db, activityId);
  const [versions] = await db.query(
    `SELECT v.version_number AS number, v.origin, v.restored_from AS restoredFrom,
            UNIX_TIMESTAMP(v.saved_at) * 1000 AS savedAt,
            u.name AS savedBy, COUNT(ai.id) AS \`groups\`
       FROM activity_versions v
       LEFT JOIN users u ON u.id = v.saved_by
       LEFT JOIN activity_instances ai ON ai.activity_version_id = v.id
      WHERE v.activity_id = ?
      GROUP BY v.id
      ORDER BY v.version_number DESC`,
    [activityId]
  );
  return versions.map((v) => ({ ...v, savedAt: Math.round(Number(v.savedAt)), groups: Number(v.groups) }));
}

async function getVersion(db, activityId, number) {
  const [[version]] = await db.query(
    `SELECT id, version_number AS number, content_text AS text
       FROM activity_versions WHERE activity_id = ? AND version_number = ?`,
    [activityId, number]
  );
  return version || null;
}

/**
 * Classes with groups on an older version that an instructor may want on the
 * current one: groups still working, and finished tests (to regrade them with
 * a corrected answer key). Finished group work is never offered.
 */
async function groupsBehind(db, activityId) {
  const latest = await latestVersion(db, activityId);
  if (!latest) return [];
  const [rows] = await db.query(
    `SELECT ai.course_id AS courseId, c.name, c.section, c.semester, c.year,
            SUM(${UNFINISHED}) AS working,
            SUM(ai.submitted_at IS NOT NULL AND ai.test_start_at IS NOT NULL) AS finishedTests,
            UNIX_TIMESTAMP(MAX(GREATEST(
              COALESCE((SELECT MAX(gm.last_heartbeat) FROM group_members gm WHERE gm.activity_instance_id = ai.id), '1970-01-02'),
              COALESCE((SELECT MAX(r.submitted_at) FROM responses r WHERE r.activity_instance_id = ai.id), '1970-01-02')
            ))) * 1000 AS lastWorked
       FROM activity_instances ai
       JOIN courses c ON c.id = ai.course_id
      WHERE ai.activity_id = ? AND ai.activity_version_id <> ? AND ${NOT_SANDBOX}
      GROUP BY ai.course_id
     HAVING working > 0 OR finishedTests > 0
      ORDER BY lastWorked DESC`,
    [activityId, latest.id]
  );
  return rows.map((r) => ({
    ...r,
    working: Number(r.working),
    finishedTests: Number(r.finishedTests),
    lastWorked: Number(r.lastWorked) > 3e10 ? Math.round(Number(r.lastWorked)) : null, // null: never
  }));
}

/** Put one class's groups on the current version: 'working' or 'finishedTests'. Returns the runs moved. */
async function moveGroups(db, activityId, courseId, which) {
  const condition = which === 'finishedTests'
    ? 'ai.submitted_at IS NOT NULL AND ai.test_start_at IS NOT NULL'
    : UNFINISHED;
  return inTransaction(db, async (conn) => {
    await lockActivity(conn, activityId);
    const latest = await latestVersion(conn, activityId);
    if (!latest) return { version: null, moved: [] };
    const [runs] = await conn.query(
      `SELECT ai.id, av.version_number AS fromVersion
         FROM activity_instances ai JOIN activity_versions av ON av.id = ai.activity_version_id
        WHERE ai.activity_id = ? AND ai.course_id = ? AND ai.activity_version_id <> ?
          AND ${NOT_SANDBOX} AND ${condition}
        FOR UPDATE`,
      [activityId, courseId, latest.id]
    );
    if (runs.length) {
      await conn.query('UPDATE activity_instances SET activity_version_id = ? WHERE id IN (?)', [latest.id, runs.map((r) => r.id)]);
    }
    return { version: latest.version_number, moved: runs };
  });
}

module.exports = {
  RUN_SOURCE,
  RUN_SOURCE_FROM,
  keepFirstVersion,
  ensureFirstVersion,
  changeActivityText,
  keepNewActivity,
  loadRunSource,
  openRunSource,
  listVersions,
  getVersion,
  groupsBehind,
  moveGroups,
};
