'use strict';

// Who helps teach a class (table course_staff, migration 033): co-instructors
// and teaching assistants. What each may do is checked by middleware/access.js;
// the list is kept by the class's own instructor and by administrators.

const db = require('../db');
const {
  COURSE_ACCESS_COLUMNS, accessInCourse, isDemoGuest, isStaff, readId,
} = require('../middleware/access');
const { filterAccessibleCourses } = require('../research/access');
const { recordAuditEvent } = require('../utils/auditLogger');
const { ensureDemoModeSchema } = require('../utils/demoModeSchema');

const ROLES = ['co-instructor', 'ta'];
const REAL_RUN = "COALESCE(ai.group_number, 1) <> 0 AND COALESCE(ai.active_rotation_mode, '') <> 'sandbox'";
const INSTRUCTOR_ACCOUNTS = "('instructor', 'creator', 'root')";

class Refused extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const isAdmin = (user) => user.role === 'root' || user.role === 'creator';
const owns = (user, course) => isStaff(user) && (isAdmin(user) || Number(course.instructor_id) === Number(user.id));

/** 'co-instructor', 'ta', or null. */
async function staffRole(courseId, userId, conn = db) {
  const [[row]] = await conn.query('SELECT role FROM course_staff WHERE course_id = ? AND user_id = ?', [courseId, userId]);
  return row?.role || null;
}

/** May change the class's details and its students: its instructor, co-instructors and administrators. */
async function mayEditCourse(user, course) {
  return owns(user, course) || (await staffRole(course.id, user.id)) === 'co-instructor';
}

/** What `user` is and may do in a class. `course` has COURSE_ACCESS_COLUMNS. */
function partIn(user, course) {
  const access = accessInCourse(user, course);
  if (access !== 'manager' && access !== 'assistant') return { my_role: 'student' };
  const helps = isDemoGuest(user) ? null : course.staff_role;
  return {
    my_role: access === 'assistant' ? 'ta' : helps === 'co-instructor' ? helps : 'instructor',
    can_manage: access === 'manager',
    can_edit: owns(user, course) || (access === 'manager' && helps === 'co-instructor'),
    can_staff: owns(user, course) && !isDemoGuest(user),
  };
}

/** The same, for a page that knows only the class's id. */
async function myPart(user, { id }) {
  await ensureDemoModeSchema();
  const [[course]] = await db.query(
    `SELECT ${COURSE_ACCESS_COLUMNS} FROM courses c LEFT JOIN pogil_classes pc ON pc.id = c.class_id WHERE c.id = ?`,
    [user.id, user.id, id]
  );
  const part = partIn(user, course);
  if (part.my_role !== 'student') part.can_research = (await filterAccessibleCourses(db, user, [id])).length > 0;
  return part;
}

const handle = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (err) {
    if (err instanceof Refused) return res.status(err.status).json({ error: err.message });
    console.error('❌ teaching staff:', err);
    return res.status(500).json({ error: 'The teaching staff could not be read or changed.' });
  }
  return undefined;
};

async function findCourse(req) {
  const [[course]] = await db.query('SELECT id, instructor_id FROM courses WHERE id = ?', [readId(req.params.courseId) || 0]);
  if (!course) throw new Refused(404, 'Class not found.');
  return course;
}

async function courseToStaff(req) {
  const course = await findCourse(req);
  if (!owns(req.user, course)) throw new Refused(403, 'Only the class’s own instructor can change its teaching staff.');
  return course;
}

/**
 * The instructor first, then who helps. `joined`: an instructor's account that
 * joined with the class code, which lets it run the class without being listed.
 */
async function sendStaff(res, user, course) {
  const [people] = await db.query(
    `SELECT u.id, u.name, u.email, 'instructor' AS role, 0 AS place FROM users u WHERE u.id = ?
      UNION ALL
     SELECT u.id, u.name, u.email, cs.role, 1 FROM course_staff cs JOIN users u ON u.id = cs.user_id
      WHERE cs.course_id = ?
      UNION ALL
     SELECT u.id, u.name, u.email, 'joined', 2 FROM course_enrollments ce JOIN users u ON u.id = ce.student_id
      WHERE ce.course_id = ? AND u.role IN ${INSTRUCTOR_ACCOUNTS} AND u.id <> ?
        AND NOT EXISTS (SELECT 1 FROM course_staff cs WHERE cs.course_id = ce.course_id AND cs.user_id = u.id)
      ORDER BY place, name`,
    [course.instructor_id, course.id, course.id, course.instructor_id || 0]
  );
  res.json({
    staff: people.map(({ id, name, email, role }) => ({ id, name, email, role })),
    can_staff: owns(user, course) && !isDemoGuest(user),
  });
}

/** Give `person` a role in the class. They stop being one of its students. */
async function setRole(req, course, person, role) {
  if (!ROLES.includes(role)) throw new Refused(400, 'Choose co-instructor or teaching assistant.');
  if (Number(person.id) === Number(course.instructor_id)) throw new Refused(409, `${person.name} is this class’s instructor.`);
  if (role === 'ta' && isAdmin(person)) throw new Refused(409, `${person.name} can already run every class.`);

  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    if (!isStaff(person)) {
      const [[work]] = await conn.query(
        `SELECT 1 AS found FROM group_members gm JOIN activity_instances ai ON ai.id = gm.activity_instance_id
          WHERE gm.student_id = ? AND ai.course_id = ? AND ${REAL_RUN} LIMIT 1`,
        [person.id, course.id]
      );
      if (work) throw new Refused(409, `${person.name} has work in this class as a student, so they cannot also help teach it.`);
    }
    await conn.query(
      `INSERT INTO course_staff (course_id, user_id, role, added_by) VALUES (?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE role = VALUES(role)`,
      [course.id, person.id, role, req.user.id]
    );
    await conn.query('DELETE FROM course_enrollments WHERE course_id = ? AND student_id = ?', [course.id, person.id]);
    await conn.commit();
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
  await recordAuditEvent('course_staff_set', { req, courseId: course.id, details: { personId: person.id, role } });
}

/** Someone who is on the list now, other than the instructor. */
async function listedPerson(course, rawId) {
  const [[person]] = await db.query(
    `SELECT u.id, u.name, u.email, u.role FROM users u
      WHERE u.id = ? AND u.id <> ? AND (
        EXISTS (SELECT 1 FROM course_staff cs WHERE cs.course_id = ? AND cs.user_id = u.id)
        OR (u.role IN ${INSTRUCTOR_ACCOUNTS}
            AND EXISTS (SELECT 1 FROM course_enrollments ce WHERE ce.course_id = ? AND ce.student_id = u.id)))`,
    [readId(rawId) || 0, course.instructor_id || 0, course.id, course.id]
  );
  if (!person) throw new Refused(404, 'That person does not help teach this class.');
  return person;
}

// GET /api/courses/:courseId/staff
const listStaff = handle(async (req, res) => sendStaff(res, req.user, await findCourse(req)));

// POST /api/courses/:courseId/staff { email, role }
const addStaff = handle(async (req, res) => {
  const course = await courseToStaff(req);
  const email = String(req.body?.email || '').trim();
  if (!email) throw new Refused(400, 'Enter the person’s email.');
  const [[person]] = await db.query(
    `SELECT id, name, email, role FROM users u WHERE email = ?
        AND NOT EXISTS (SELECT 1 FROM test_students t WHERE t.user_id = u.id)`,
    [email]
  );
  if (!person || isDemoGuest(person)) {
    throw new Refused(404, 'There is no account with that email. Ask them to register first, then add them here.');
  }
  await setRole(req, course, person, req.body?.role);
  await sendStaff(res, req.user, course);
});

// PUT /api/courses/:courseId/staff/:userId { role }
const changeStaff = handle(async (req, res) => {
  const course = await courseToStaff(req);
  await setRole(req, course, await listedPerson(course, req.params.userId), req.body?.role);
  await sendStaff(res, req.user, course);
});

// DELETE /api/courses/:courseId/staff/:userId: they no longer have the class at all.
const removeStaff = handle(async (req, res) => {
  const course = await courseToStaff(req);
  const person = await listedPerson(course, req.params.userId);
  await db.query('DELETE FROM course_staff WHERE course_id = ? AND user_id = ?', [course.id, person.id]);
  await db.query('DELETE FROM course_enrollments WHERE course_id = ? AND student_id = ?', [course.id, person.id]);
  const [runs] = await db.query('SELECT id FROM activity_instances WHERE course_id = ?', [course.id]);
  for (const run of runs) global.endLiveAccess?.(run.id, person.id);
  await recordAuditEvent('course_staff_removed', { req, courseId: course.id, details: { personId: person.id } });
  await sendStaff(res, req.user, course);
});

module.exports = { staffRole, mayEditCourse, partIn, myPart, listStaff, addStaff, changeStaff, removeStaff };
