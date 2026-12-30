'use strict';

// Which students are part of the research on a class (table research_students,
// migration 034). A student who did not agree is left out together with every
// run they were in: the others in the group answered with them, so taking out
// one person's rows would not take out their part. Only research reads this;
// grades, answers and the teaching pages do not change.

const { recordAuditEvent } = require('../utils/auditLogger');

class ReviewNeeded extends Error {
  constructor(courseIds) {
    super('Choose which students are part of the research first.');
    this.status = 409;
    this.code = 'review_students';
    this.courseIds = courseIds;
  }
}

// Everyone who is or was a student of these classes: enrolled, in a group, or
// with an answer in a run they were later taken out of. Demo classes are never
// part of research. Takes the class ids three times.
const CLASS_STUDENTS = `
  SELECT p.course_id, p.user_id FROM (
    SELECT course_id, student_id AS user_id FROM course_enrollments WHERE course_id IN (?)
    UNION
    SELECT ai.course_id, gm.student_id FROM activity_instances ai
      JOIN group_members gm ON gm.activity_instance_id = ai.id
     WHERE ai.course_id IN (?) AND ai.sandbox_owner_id IS NULL
    UNION
    SELECT ai.course_id, r.answered_by_user_id FROM activity_instances ai
      JOIN responses r ON r.activity_instance_id = ai.id
     WHERE ai.course_id IN (?) AND ai.sandbox_owner_id IS NULL AND r.answered_by_user_id IS NOT NULL
  ) p
  JOIN courses c ON c.id = p.course_id
  LEFT JOIN pogil_classes pc ON pc.id = c.class_id
 WHERE COALESCE(pc.demo_mode, 0) = 0`;

/** Classes with a student nobody has decided about yet. */
async function classesToReview(db, courseIds) {
  if (!courseIds.length) return [];
  const [rows] = await db.query(
    `SELECT DISTINCT s.course_id AS id
       FROM (${CLASS_STUDENTS}) s
       JOIN users u ON u.id = s.user_id AND u.role = 'student'
       LEFT JOIN research_students rs ON rs.course_id = s.course_id AND rs.user_id = s.user_id
      WHERE rs.user_id IS NULL`,
    [courseIds, courseIds, courseIds]
  );
  return rows.map((r) => r.id);
}

/** The runs that people left out of these classes' research took part in, and how many people that is. */
async function leftOut(db, courseIds) {
  if (!courseIds.length) return { runs: new Set(), students: 0 };
  const [people] = await db.query(
    'SELECT DISTINCT user_id FROM research_students WHERE included = 0 AND course_id IN (?)', [courseIds]
  );
  const runs = new Set();
  if (people.length) {
    const runsWith = (table, column) => db.query(
      `SELECT DISTINCT ai.id
         FROM research_students rs
         JOIN activity_instances ai ON ai.course_id = rs.course_id
         JOIN ${table} t ON t.activity_instance_id = ai.id AND t.${column} = rs.user_id
        WHERE rs.included = 0 AND rs.course_id IN (?)`,
      [courseIds]
    );
    for (const [table, column] of [
      ['group_members', 'student_id'], ['responses', 'answered_by_user_id'], ['group_activity_slices', 'user_id'],
    ]) {
      try {
        for (const r of (await runsWith(table, column))[0]) runs.add(r.id);
      } catch (err) {
        // Activity slices are recorded only since migration 025.
        if (err?.code !== 'ER_NO_SUCH_TABLE' || table !== 'group_activity_slices') throw err;
      }
    }
  }
  return { runs, students: people.length };
}

/** What statistics and exports use: throws ReviewNeeded until every student was decided about. */
async function decidedLeftOut(db, courseIds) {
  const waiting = await classesToReview(db, courseIds);
  if (waiting.length) throw new ReviewNeeded(waiting);
  return leftOut(db, courseIds);
}

/**
 * The students of these classes and what was decided. `visibleIds` are all the
 * classes this person may research: someone left out of one of those is pointed
 * out in the others, where they may not have been decided about yet.
 */
async function listStudents(db, courseIds, visibleIds = courseIds) {
  if (!courseIds.length) return [];
  const [students] = await db.query(
    `SELECT s.course_id AS courseId, u.id, u.name, u.email, rs.included,
            (SELECT COUNT(DISTINCT ai.id) FROM group_members gm
               JOIN activity_instances ai ON ai.id = gm.activity_instance_id
               JOIN pogil_activities a ON a.id = ai.activity_id
              WHERE gm.student_id = u.id AND ai.course_id = s.course_id
                AND ai.sandbox_owner_id IS NULL AND COALESCE(a.is_test, 0) = 0) AS runs
       FROM (${CLASS_STUDENTS}) s
       JOIN users u ON u.id = s.user_id
       LEFT JOIN research_students rs ON rs.course_id = s.course_id AND rs.user_id = s.user_id
      WHERE u.role = 'student' OR rs.included = 0
      ORDER BY u.name, u.email, u.id`,
    [courseIds, courseIds, courseIds]
  );
  const [elsewhere] = await db.query(
    `SELECT rs.user_id AS userId, rs.course_id AS courseId, c.name, c.section
       FROM research_students rs JOIN courses c ON c.id = rs.course_id
      WHERE rs.included = 0 AND rs.course_id IN (?)`,
    [visibleIds.length ? visibleIds : courseIds]
  );
  return courseIds.map((courseId) => ({
    courseId,
    students: students.filter((s) => s.courseId === courseId).map((s) => ({
      id: s.id,
      name: s.name,
      email: s.email,
      runs: Number(s.runs),
      included: s.included == null ? null : Number(s.included) === 1,
      leftOutElsewhere: elsewhere
        .filter((e) => e.userId === s.id && e.courseId !== courseId)
        .map((e) => [e.name, e.section].filter(Boolean).join(' §')),
    })),
  }));
}

const idSet = (value) => new Set((Array.isArray(value) ? value : []).map(Number).filter((n) => Number.isInteger(n) && n > 0));

/**
 * Save what was decided for one class. A student who was already left out stays
 * out unless they are named in putBack too, so a page opened before somebody
 * else left them out cannot bring their data back.
 */
async function saveChoices(db, req, { courseId, include, leaveOut, putBack }) {
  const [{ students }] = await listStudents(db, [courseId]);
  const [yes, no, back] = [idSet(include), idSet(leaveOut), idSet(putBack)];
  const first = []; // never decided about: must not overwrite a decision made meanwhile
  const rows = [];
  const changed = { leftOut: [], putBack: [] };
  for (const s of students) {
    if (no.has(s.id)) {
      if (s.included === false) continue;
      rows.push([courseId, s.id, 0, req.user.id]);
      changed.leftOut.push(s.id);
    } else if (yes.has(s.id)) {
      const row = [courseId, s.id, 1, req.user.id];
      if (s.included === null) first.push(row);
      if (s.included === false && back.has(s.id)) {
        rows.push(row);
        changed.putBack.push(s.id);
      }
    }
  }
  if (!rows.length && !first.length) return;
  if (rows.length) {
    await db.query(
      `INSERT INTO research_students (course_id, user_id, included, decided_by) VALUES ?
       ON DUPLICATE KEY UPDATE included = VALUES(included), decided_by = VALUES(decided_by)`,
      [rows]
    );
  }
  if (first.length) {
    await db.query('INSERT IGNORE INTO research_students (course_id, user_id, included, decided_by) VALUES ?', [first]);
  }
  await recordAuditEvent('research_students_set', { req, courseId, details: { ...changed, decided: rows.length + first.length } });
}

module.exports = { ReviewNeeded, classesToReview, leftOut, decidedLeftOut, listStudents, saveChoices };
