'use strict';

// View as student. An instructor can look at a class as one of its students:
// a browser tab in this view sends the class id with every request, and the
// server then handles the request as the class's test student. The student
// only ever has access to that one class (middleware/access.js).
//
// The test student is not enrolled, and its runs are sandbox runs (group 0), so
// rosters, results, grades, statistics and research leave them out.

const crypto = require('crypto');
const db = require('../db');
const { courseAccess, isStaff, readId } = require('../middleware/access');
const { inferActivityTypeFromActivity, openToStudents } = require('../utils/activityType');
const { ensureSandboxOwnerSchema } = require('../utils/sandboxOwnerSchema');
const { classItem, classItems, closedReason } = require('./schedule');

const HEADER = 'X-View-As-Student';

// What a run takes over from the runs of the real students.
const SCHEDULE_FIELDS = [
  'test_start_at', 'test_duration_minutes', 'locked_before_start', 'locked_after_end',
  'test_focus_enforcement', 'test_access_code', 'assignment_due_at',
];
const COPIED_FIELDS = [...SCHEDULE_FIELDS, 'total_groups', 'randomize_order'];
const REAL_RUN = "COALESCE(ai.group_number, 1) <> 0 AND COALESCE(ai.active_rotation_mode, '') <> 'sandbox'";

const pick = (row, fields) =>
  Object.fromEntries(fields.filter((f) => row && row[f] !== undefined).map((f) => [f, row[f]]));

async function findTestStudent(courseId) {
  const [[row]] = await db.query(
    `SELECT u.id, u.name, u.email, u.role, c.name AS testCourseName
       FROM test_students t
       JOIN users u ON u.id = t.user_id
       JOIN courses c ON c.id = t.course_id
      WHERE t.course_id = ?`,
    [courseId]
  );
  return row ? { ...row, testCourseId: courseId } : null;
}

async function createTestStudent(courseId) {
  // Not a password hash, so no password can ever match.
  const [{ insertId }] = await db.query(
    "INSERT INTO users (name, email, password_hash, role) VALUES ('Test Student', ?, 'no-login', 'student')",
    [`test-student-${courseId}-${crypto.randomBytes(6).toString('hex')}@colearn-ai.test`]
  );
  const [added] = await db.query(
    'INSERT IGNORE INTO test_students (course_id, user_id) VALUES (?, ?)',
    [courseId, insertId]
  );
  // Another request was first.
  if (!added.affectedRows) await db.query('DELETE FROM users WHERE id = ?', [insertId]);
}

/** The test student that `user` acts as in this class, or null when they do not run the class. */
async function studentViewUser(user, rawCourseId) {
  const courseId = readId(rawCourseId);
  if (!courseId || !isStaff(user)) return null;
  if ((await courseAccess(user, courseId)) !== 'manager') return null;
  const known = await findTestStudent(courseId);
  if (known) return known;
  const [[course]] = await db.query('SELECT id FROM courses WHERE id = ?', [courseId]);
  if (!course) return null;
  await createTestStudent(courseId);
  return findTestStudent(courseId);
}

/** Express: after the session's user is known, switch to the test student if the tab asks for it. */
async function studentView(req, res, next) {
  const courseId = req.get(HEADER);
  if (!courseId || !req.user) return next();
  try {
    const student = await studentViewUser(req.user, courseId);
    // Never carry on as the instructor: the page believes it is a student's.
    if (!student) return res.status(403).json({ error: 'You cannot view this class as a student.' });
    req.user = student;
    return next();
  } catch (err) {
    console.error('❌ student view failed:', err);
    return res.status(500).json({ error: 'Could not open the student view.' });
  }
}

/**
 * For activities the test student has not opened: the first real run, whose
 * settings it would get, with the class's dates (that student may have their own).
 */
async function upcomingRuns(courseId) {
  const [rows] = await db.query(
    `SELECT ai.* FROM activity_instances ai
       JOIN (SELECT MIN(ai.id) AS id FROM activity_instances ai
              WHERE ai.course_id = ? AND ${REAL_RUN} GROUP BY ai.activity_id) first ON first.id = ai.id`,
    [courseId]
  );
  const items = await classItems(db, courseId);
  return new Map(rows.map((row) => {
    const item = items.get(row.activity_id);
    const dates = row.test_start_at
      ? { test_start_at: item.opens_at, test_duration_minutes: item.minutes }
      : { assignment_due_at: item.due_at };
    return [row.activity_id, { ...row, ...dates }];
  }));
}

/**
 * The test student's own run of an activity, made when first opened. It is open
 * whenever it would be for a student: set up and not hidden, or a demo.
 * Returns { instanceId } or { status, error }.
 */
async function openTestRun(student, activityId) {
  const courseId = student.testCourseId;
  await ensureSandboxOwnerSchema();
  const [[activity]] = await db.query(
    `SELECT a.*, COALESCE(pc.demo_mode, 0) AS demo_class
       FROM courses c
       JOIN pogil_activities a ON a.class_id = c.class_id
       LEFT JOIN pogil_classes pc ON pc.id = c.class_id
      WHERE c.id = ? AND a.id = ?`,
    [courseId, activityId]
  );
  if (!activity) return { status: 404, error: 'This activity is not in this class.' };

  const item = await classItem(db, courseId, activityId);
  const model = (await upcomingRuns(courseId)).get(activityId);
  const activityType = await inferActivityTypeFromActivity(activity);
  const open = openToStudents({
    activityType,
    setUp: !!model,
    hidden: item.hidden,
    demoClass: Number(activity.demo_class) === 1,
  });
  if (!open || closedReason(item, { timed: activityType === 'test' })) {
    return { status: 409, error: 'Students cannot open this activity yet.' };
  }

  const conn = await db.getConnection();
  const lock = `testRun:${courseId}:${activityId}`;
  try {
    const [[{ got }]] = await conn.query('SELECT GET_LOCK(?, 5) AS got', [lock]);
    if (!got) return { status: 409, error: 'This activity is being opened. Try again.' };

    const [[run]] = await conn.query(
      `SELECT id, submitted_at FROM activity_instances
        WHERE course_id = ? AND activity_id = ? AND sandbox_owner_id = ? ORDER BY id LIMIT 1`,
      [courseId, activityId, student.id]
    );
    if (run) {
      // The instructor may have moved the test or the due date since.
      const schedule = pick(model, SCHEDULE_FIELDS);
      if (!run.submitted_at && Object.keys(schedule).length) {
        await conn.query('UPDATE activity_instances SET ? WHERE id = ?', [schedule, run.id]);
      }
      return { instanceId: run.id };
    }

    const [{ insertId }] = await conn.query('INSERT INTO activity_instances SET ?', [{
      ...pick(model, COPIED_FIELDS),
      course_id: courseId,
      activity_id: activityId,
      status: 'in_progress',
      group_number: 0,
      progress_status: 'not_started',
      active_student_id: student.id,
      sandbox_owner_id: student.id,
      active_rotation_mode: 'sandbox',
    }]);
    await conn.query(
      'INSERT INTO group_members (activity_instance_id, student_id, role) VALUES (?, ?, NULL)',
      [insertId, student.id]
    );
    return { instanceId: insertId };
  } finally {
    await conn.query('DO RELEASE_LOCK(?)', [lock]).catch(() => {});
    conn.release();
  }
}

// POST /api/courses/:courseId/activities/:activityId/try
async function tryActivity(req, res) {
  if (!req.user.testCourseId) return res.status(403).json({ error: 'Only for the student view.' });
  try {
    const { status, error, instanceId } = await openTestRun(req.user, Number(req.params.activityId));
    return error ? res.status(status).json({ error }) : res.json({ instanceId });
  } catch (err) {
    console.error('❌ tryActivity:', err);
    return res.status(500).json({ error: 'Could not open this activity.' });
  }
}

// DELETE /api/courses/:courseId/test-work: start over with an empty test student.
async function clearTestWork(req, res) {
  if (!req.user.testCourseId) return res.status(403).json({ error: 'Only for the student view.' });
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const [runs] = await conn.query(
      'SELECT id FROM activity_instances WHERE course_id = ? AND sandbox_owner_id = ? FOR UPDATE',
      [req.user.testCourseId, req.user.id]
    );
    const ids = runs.map((r) => r.id);
    if (ids.length) {
      // Everything else about a run goes with it (ON DELETE CASCADE).
      for (const table of ['response_drafts', 'responses', 'group_members']) {
        await conn.query(`DELETE FROM ${table} WHERE activity_instance_id IN (?)`, [ids]);
      }
      await conn.query('DELETE FROM activity_instances WHERE id IN (?)', [ids]);
    }
    await conn.commit();
    return res.json({ cleared: ids.length });
  } catch (err) {
    await conn.rollback().catch(() => {});
    console.error('❌ clearTestWork:', err);
    return res.status(500).json({ error: 'The test work could not be cleared.' });
  } finally {
    conn.release();
  }
}

module.exports = {
  HEADER, studentView, studentViewUser, upcomingRuns, openTestRun, tryActivity, clearTestWork,
};
