// Data for the class-first pages: the class picker and one class's page.
const db = require('../db');
const { listCourseActivities } = require('./controller');
const { isStaff } = require('../middleware/access');
const { filterAccessibleCourses } = require('../research/access');
const { upcomingRuns } = require('./testStudent');
const { ensureDemoModeSchema } = require('../utils/demoModeSchema');

// Work that was handed in and is not yet marked as reviewed. Only tests and
// assignments are ever submitted; practice runs are never reviewed.
const TO_REVIEW = `ai.submitted_at IS NOT NULL AND COALESCE(ai.review_complete, 0) = 0
  AND COALESCE(a.content_text, '') NOT LIKE '%\\\\\\\\mode{practice}%'`;

function courseSummary(row, user) {
  const staff = isStaff(user);
  return {
    id: row.id,
    name: row.name,
    section: row.section,
    semester: row.semester,
    year: row.year,
    class_id: row.class_id,
    class_name: row.class_name,
    demo: Number(row.class_demo_mode) === 1,
    instructor_name: row.instructor_name,
    my_role: staff ? 'instructor' : 'student',
    // Only for the people who run the class.
    ...(staff ? {
      code: row.code,
      student_count: Number(row.student_count || 0),
      to_review: Number(row.to_review || 0),
      can_edit: user.role !== 'instructor' || Number(row.instructor_id) === Number(user.id),
    } : {}),
  };
}

const COURSE_COLUMNS = `
  c.id, c.name, c.code, c.section, c.semester, c.year, c.class_id, c.instructor_id,
  pc.name AS class_name, COALESCE(pc.demo_mode, 0) AS class_demo_mode, u.name AS instructor_name,
  (SELECT COUNT(*) FROM course_enrollments e JOIN users s ON s.id = e.student_id
    WHERE e.course_id = c.id AND s.role = 'student') AS student_count,
  (SELECT COUNT(*) FROM activity_instances ai JOIN pogil_activities a ON a.id = ai.activity_id
    WHERE ai.course_id = c.id AND COALESCE(ai.group_number, 1) <> 0 AND ${TO_REVIEW}) AS to_review`;
const COURSE_JOINS = `
  FROM courses c
  LEFT JOIN pogil_classes pc ON pc.id = c.class_id
  LEFT JOIN users u ON u.id = c.instructor_id`;

// GET /api/courses/mine: the classes the signed-in user teaches or has joined.
async function getMyCourses(req, res) {
  try {
    await ensureDemoModeSchema();
    const [rows] = await db.query(
      `SELECT ${COURSE_COLUMNS} ${COURSE_JOINS}
        WHERE c.instructor_id = ? OR c.id = ?
           OR EXISTS (SELECT 1 FROM course_enrollments ce WHERE ce.course_id = c.id AND ce.student_id = ?)
        ORDER BY c.name, c.section`,
      [req.user.id, req.user.testCourseId || 0, req.user.id]
    );
    res.json(rows.map((row) => courseSummary(row, req.user)));
  } catch (err) {
    console.error('❌ getMyCourses:', err);
    res.status(500).json({ error: 'Failed to load your classes' });
  }
}

/** Per activity: how many groups there are and how far they have come. */
async function staffCounts(courseId) {
  const [rows] = await db.query(
    `SELECT ai.activity_id,
            COUNT(*) AS runs,
            SUM(ai.progress_status = 'completed') AS finished,
            SUM(ai.progress_status = 'in_progress') AS working,
            SUM(ai.submitted_at IS NOT NULL) AS submitted,
            SUM(${TO_REVIEW}) AS to_review,
            MAX(ai.assignment_due_at) AS due_at,
            MAX(ai.test_start_at) AS opens_at,
            MAX(ai.test_duration_minutes) AS minutes
       FROM activity_instances ai
       JOIN pogil_activities a ON a.id = ai.activity_id
      WHERE ai.course_id = ? AND COALESCE(ai.group_number, 1) <> 0
      GROUP BY ai.activity_id`,
    [courseId]
  );
  return new Map(rows.map((r) => [r.activity_id, {
    runs: Number(r.runs),
    finished: Number(r.finished || 0),
    working: Number(r.working || 0),
    submitted: Number(r.submitted || 0),
    to_review: Number(r.to_review || 0),
    due_at: r.due_at,
    opens_at: r.opens_at,
    minutes: Number(r.minutes || 0),
  }]));
}

/** What a student may know of a run. A score is sent only once the instructor has reviewed it. */
function runForStudent(r) {
  const reviewed = Number(r.review_complete) === 1;
  return {
    group_number: r.group_number,
    members: Number(r.members),
    role: r.role || null,
    completed_groups: Number(r.completed_groups || 0),
    total_groups: Number(r.total_groups || 0),
    submitted: !!r.submitted_at,
    reviewed,
    score: reviewed && r.points_earned != null && Number(r.points_possible) > 0
      ? { earned: Number(r.points_earned), possible: Number(r.points_possible) }
      : null,
    due_at: r.assignment_due_at,
    opens_at: r.test_start_at,
    minutes: Number(r.test_duration_minutes || 0),
    reopen_until: r.test_reopen_until,
  };
}

/** The student's own runs, by run id. The test student's are sandbox runs (group 0). */
async function studentRuns(courseId, user) {
  const [rows] = await db.query(
    `SELECT ai.id, ai.group_number, ai.completed_groups, ai.total_groups, ai.submitted_at,
            ai.review_complete, ai.points_earned, ai.points_possible,
            ai.assignment_due_at, ai.test_start_at, ai.test_duration_minutes, ai.test_reopen_until,
            gm.role,
            (SELECT COUNT(*) FROM group_members m WHERE m.activity_instance_id = ai.id) AS members
       FROM activity_instances ai
       JOIN group_members gm ON gm.activity_instance_id = ai.id
      WHERE ai.course_id = ? AND gm.student_id = ?
        ${user.testCourseId ? '' : 'AND COALESCE(ai.group_number, 1) <> 0'}`,
    [courseId, user.id]
  );
  return new Map(rows.map((r) => [r.id, runForStudent(r)]));
}

/**
 * The test student gets a run when it opens an activity. Until then the card
 * shows the settings that run will have.
 */
async function testStudentCards(courseId, runs) {
  const upcoming = await upcomingRuns(courseId);
  return (a) => {
    const model = upcoming.get(a.activity_id);
    const waiting = model && {
      ...runForStudent({}),
      total_groups: Number(model.total_groups || 0),
      members: 1,
      due_at: model.assignment_due_at,
      opens_at: model.test_start_at,
      minutes: Number(model.test_duration_minutes || 0),
    };
    return {
      run: runs.get(a.instance_id) || waiting || null,
      can_try: a.has_groups || a.class_demo_mode || ['demo', 'playground'].includes(a.activity_type),
    };
  };
}

// GET /api/courses/:courseId/overview: the class and its activities.
async function getCourseOverview(req, res) {
  const courseId = Number(req.params.courseId);
  const { user } = req;
  try {
    await ensureDemoModeSchema();
    const [[row]] = await db.query(`SELECT ${COURSE_COLUMNS} ${COURSE_JOINS} WHERE c.id = ?`, [courseId]);
    if (!row) return res.status(404).json({ error: 'Class not found' });

    const activities = await listCourseActivities(courseId, user);
    const staff = isStaff(user);
    const extra = staff ? await staffCounts(courseId) : await studentRuns(courseId, user);
    const testCards = user.testCourseId ? await testStudentCards(courseId, extra) : null;
    const course = courseSummary(row, user);
    // Staff who only joined the class can open it, but not its research.
    if (staff) course.can_research = (await filterAccessibleCourses(db, user, [courseId])).length > 0;

    res.json({
      course,
      activities: activities.map((a) => ({
        activity_id: a.activity_id,
        title: a.title,
        activity_type: a.activity_type,
        authored_mode: a.authored_mode,
        hidden: a.hidden,
        has_groups: a.has_groups,
        instance_id: a.instance_id,
        student_status: a.student_status,
        ...(staff
          ? { counts: extra.get(a.activity_id) || null }
          : testCards ? testCards(a) : { run: extra.get(a.instance_id) || null }),
      })),
    });
  } catch (err) {
    console.error('❌ getCourseOverview:', err);
    res.status(500).json({ error: 'Failed to load this class' });
  }
}

module.exports = { getMyCourses, getCourseOverview };
