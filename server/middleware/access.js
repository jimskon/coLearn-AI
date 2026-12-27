'use strict';

// Who may use which API route. Route files combine requireAuth with the checks
// below, so controllers can assume the caller may see the course, class,
// activity, or run (activity instance) they name.
//
//   root        everything
//   creator     any course, class, or activity
//   instructor  any class or activity; courses they teach, whose class they
//               created, or which they have joined
//   student     courses they joined, and runs whose group they are in
//   demo guest  (any role) only classes marked as demo classes
//   test student  only the class it belongs to (courses/testStudent.js)
//
// Every check answers 401 without a login and 403 when the user may not. An id
// that names nothing is passed on for staff, so the controller sends its 404.

const db = require('../db');
const { ensureDemoModeSchema } = require('../utils/demoModeSchema');

const STAFF_ROLES = new Set(['instructor', 'creator', 'root']);
// Guest accounts made by /api/auth/demo/*, whatever their role.
const DEMO_GUEST_EMAIL = /@colearn-ai\.demo$/i;

function isStaff(user) {
  return STAFF_ROLES.has(user?.role);
}

function isDemoGuest(user) {
  return DEMO_GUEST_EMAIL.test(String(user?.email || ''));
}

function sameId(a, b) {
  return a != null && b != null && Number(a) === Number(b);
}

// undefined: not given. null: given but not a whole number, which MySQL might
// still read as an id ('5abc' matches 5), so it must not be passed on.
function readId(value) {
  if (value === undefined || value === null || value === '') return undefined;
  const text = String(value).trim();
  return /^\d+$/.test(text) ? Number(text) : null;
}

function unauthorized(res) {
  res.status(401).json({ error: 'Unauthorized. Please log in.' });
}

function forbidden(res, error = 'You do not have access to this.') {
  res.status(403).json({ error });
}

function badId(res) {
  res.status(400).json({ error: 'Invalid id.' });
}

/** Wraps an async check(req, res) that returns true to continue. */
function guard(check) {
  return async (req, res, next) => {
    if (!req.user) return unauthorized(res);
    let ok;
    try {
      ok = await check(req, res);
    } catch (err) {
      console.error('❌ access check failed:', err);
      return res.status(500).json({ error: 'Could not check access.' });
    }
    return ok ? next() : undefined;
  };
}

// ---------- lookups ----------

/** 'manager', 'member', 'none', or null when the course does not exist (root: always 'manager'). */
async function courseAccess(user, courseId) {
  if (user.role === 'root') return 'manager';
  if (user.testCourseId) return sameId(user.testCourseId, courseId) ? 'member' : 'none';
  await ensureDemoModeSchema();
  const [[course]] = await db.query(
    `SELECT c.instructor_id, pc.created_by AS class_owner_id,
            COALESCE(pc.demo_mode, 0) AS demo_mode,
            EXISTS (SELECT 1 FROM course_enrollments ce
                     WHERE ce.course_id = c.id AND ce.student_id = ?) AS joined
       FROM courses c
       LEFT JOIN pogil_classes pc ON pc.id = c.class_id
      WHERE c.id = ?`,
    [user.id, courseId]
  );
  if (!course) return null;
  const joined = Number(course.joined) === 1;
  if (!isStaff(user)) return joined ? 'member' : 'none';
  if (isDemoGuest(user)) return Number(course.demo_mode) === 1 ? 'manager' : 'none';
  if (user.role === 'creator') return 'manager';
  return joined || sameId(course.instructor_id, user.id) || sameId(course.class_owner_id, user.id)
    ? 'manager'
    : 'none';
}

/** 'manager', 'member', 'none', or null when the run does not exist (root: always 'manager'). */
async function runAccess(user, instanceId) {
  if (user.role === 'root') return 'manager';
  // ai.*: sandbox_owner_id is added on first use, so it may not exist yet.
  const [[run]] = await db.query(
    `SELECT ai.*,
            EXISTS (SELECT 1 FROM group_members gm
                     WHERE gm.activity_instance_id = ai.id AND gm.student_id = ?) AS in_group
       FROM activity_instances ai
      WHERE ai.id = ?`,
    [user.id, instanceId]
  );
  if (!run) return null;
  const inGroup = Number(run.in_group) === 1;
  if (!isStaff(user)) return inGroup ? 'member' : 'none';
  // A staff member's own sandbox or preview run may sit in a colleague's course.
  if (inGroup || sameId(run.sandbox_owner_id, user.id)) return 'manager';
  return (await courseAccess(user, run.course_id)) === 'manager' ? 'manager' : 'none';
}

async function isDemoClass(classId) {
  await ensureDemoModeSchema();
  const [[row]] = await db.query('SELECT demo_mode FROM pogil_classes WHERE id = ?', [classId]);
  return Number(row?.demo_mode) === 1;
}

// ---------- role checks ----------

const requireStaff = guard(async (req, res) => {
  if (isStaff(req.user)) return true;
  forbidden(res, 'Instructor, creator, or root access required');
  return false;
});

/** Staff with a real account: demo guests are refused. */
const requireRealStaff = guard(async (req, res) => {
  if (isStaff(req.user) && !isDemoGuest(req.user)) return true;
  forbidden(res, 'Instructor, creator, or root access required');
  return false;
});

/** Create, edit, or delete classes themselves. */
const requireClassAdmin = guard(async (req, res) => {
  if (['creator', 'root'].includes(req.user.role) && !isDemoGuest(req.user)) return true;
  forbidden(res, 'Creator or root access required');
  return false;
});

/** The user named in the route (or body) must be the caller; root may name anyone. */
function requireSelf(getUserId) {
  return guard(async (req, res) => {
    if (req.user.role === 'root' || sameId(readId(getUserId(req)), req.user.id)) return true;
    forbidden(res);
    return false;
  });
}

// ---------- courses ----------

function requireCourse(allowed, getCourseId) {
  return guard(async (req, res) => {
    const courseId = readId(getCourseId(req));
    if (courseId === null) { badId(res); return false; }
    // Not given: the controller reports the missing field.
    const access = courseId === undefined ? null : await courseAccess(req.user, courseId);
    if (access === null ? isStaff(req.user) : allowed.includes(access)) return true;
    forbidden(res, 'You do not have access to this course.');
    return false;
  });
}

const courseParam = (req) => req.params.courseId ?? req.params.id;

/** Teaches or manages the course. */
const requireCourseManager = (getCourseId = courseParam) => requireCourse(['manager'], getCourseId);
/** Manages the course or has joined it. */
const requireCourseMember = (getCourseId = courseParam) => requireCourse(['manager', 'member'], getCourseId);

/**
 * Put a student into a group: course managers may add anyone; a student may
 * add only themselves, and only in a demo class.
 */
const requireGroupJoin = guard(async (req, res) => {
  const courseId = readId(req.params.courseId);
  if (!courseId) { badId(res); return false; }
  const access = await courseAccess(req.user, courseId);
  if (access === 'manager' || (access === null && isStaff(req.user))) return true;
  // The test student never sits in a real group.
  if (access === 'member' && !req.user.testCourseId && sameId(readId(req.body?.studentId), req.user.id)) {
    const [[row]] = await db.query('SELECT class_id FROM courses WHERE id = ?', [courseId]);
    if (await isDemoClass(row?.class_id)) return true;
  }
  forbidden(res, 'Only an instructor can add students to groups.');
  return false;
});

// ---------- runs (activity instances) ----------

const RUN_PARAMS = ['instanceId', 'activityInstanceId', 'id'];
const RUN_BODY_FIELDS = ['instanceId', 'activity_instance_id'];
const ACTOR_BODY_FIELDS = [
  'userId', 'user_id', 'studentId',
  'answeredBy', 'answered_by_user_id', 'answeredByUserId',
];

function requireRun({ allowed, ids, checkActor }) {
  return guard(async (req, res) => {
    // Every id given must pass: controllers differ in which field they read.
    for (const raw of ids(req)) {
      const instanceId = readId(raw);
      if (instanceId === null) { badId(res); return false; }
      if (!instanceId) continue; // not given (or 0, "no run"): the controller decides
      const access = await runAccess(req.user, instanceId);
      if (access === null ? !isStaff(req.user) : !allowed.includes(access)) {
        forbidden(res, 'You do not have access to this activity.');
        return false;
      }
    }
    if (checkActor && !isStaff(req.user)) {
      for (const field of ACTOR_BODY_FIELDS) {
        const value = req.body?.[field];
        if (value === undefined || value === null || value === '') continue;
        if (!sameId(readId(value), req.user.id)) {
          forbidden(res, 'You can only do this as yourself.');
          return false;
        }
      }
    }
    return true;
  });
}

const runParam = (req) => [RUN_PARAMS.map((name) => req.params[name]).find((v) => v !== undefined)];
const runBody = (req) => RUN_BODY_FIELDS.map((name) => req.body?.[name]);

/** In the run's group, or manages its course. Students may act only as themselves. */
const requireRunMember = requireRun({ allowed: ['manager', 'member'], ids: runParam, checkActor: true });
/** The same, for routes that name the run in the body. */
const requireRunMemberInBody = requireRun({ allowed: ['manager', 'member'], ids: runBody, checkActor: true });
/** Manages the run's course (or owns the sandbox run). */
const requireRunManager = requireRun({ allowed: ['manager'], ids: runParam, checkActor: false });

// ---------- classes and activities (authoring) ----------

/** Staff; demo guests only inside demo classes. */
function requireClassEditor(getClassId = (req) => req.params.classId ?? req.params.id) {
  return guard(async (req, res) => {
    if (isStaff(req.user)) {
      if (!isDemoGuest(req.user)) return true;
      const classId = readId(getClassId(req));
      if (classId && await isDemoClass(classId)) return true;
    }
    forbidden(res, 'Instructor, creator, or root access required');
    return false;
  });
}

function requireActivityEditor(getActivityId = (req) => req.params.activityId ?? req.params.id) {
  return guard(async (req, res) => {
    if (isStaff(req.user)) {
      if (!isDemoGuest(req.user)) return true;
      const activityId = readId(getActivityId(req));
      if (activityId) {
        const [[row]] = await db.query('SELECT class_id FROM pogil_activities WHERE id = ?', [activityId]);
        if (row && await isDemoClass(row.class_id)) return true;
      }
    }
    forbidden(res, 'Instructor, creator, or root access required');
    return false;
  });
}

module.exports = {
  readId,
  isStaff,
  isDemoGuest,
  courseAccess,
  runAccess,
  requireStaff,
  requireRealStaff,
  requireClassAdmin,
  requireSelf,
  requireCourseManager,
  requireCourseMember,
  requireGroupJoin,
  requireRunMember,
  requireRunMemberInBody,
  requireRunManager,
  requireClassEditor,
  requireActivityEditor,
};
