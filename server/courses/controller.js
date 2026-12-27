// /courses/controller.js
const bcrypt = require("bcrypt");
const db = require("../db");
const { openTestRun } = require('./testStudent');
const { inferActivityTypeFromActivity, inferAuthoredModeFromActivity, inferTypesForList } = require('../utils/activityType');
const { ensureDemoModeSchema } = require('../utils/demoModeSchema');
const { ensureEndedAtSchema } = require('../utils/instanceEnded');

async function tableHasColumn(conn, tableName, columnName) {
  const [rows] = await conn.query(
    `SELECT 1 FROM information_schema.columns
      WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?
      LIMIT 1`,
    [tableName, columnName],
  );
  return rows.length > 0;
}

async function deleteRowsIfPresent(conn, tableName, columnName, value) {
  if (!(await tableHasColumn(conn, tableName, columnName))) return;
  await conn.query(`DELETE FROM ${tableName} WHERE ${columnName} = ?`, [value]);
}

// GET all courses
async function getAllCourses(req, res) {
  const user = req.user;
  const userId = user?.id;
  const role = user?.role;

  try {
    await ensureDemoModeSchema();
    let coursesQuery = `
      SELECT DISTINCT c.*, pc.name AS class_name, pc.demo_mode AS class_demo_mode, u.name AS instructor_name
      FROM courses c
      LEFT JOIN pogil_classes pc ON c.class_id = pc.id
      LEFT JOIN users u ON c.instructor_id = u.id
      LEFT JOIN course_enrollments ce ON c.id = ce.course_id
    `;

    let whereClause = '';
    let params = [];

    if (role !== 'root') {
      whereClause = `
        WHERE c.instructor_id = ? OR ce.student_id = ?
      `;
      params = [userId, userId];
    }

    const [courses] = await db.query(`${coursesQuery} ${whereClause} ORDER BY year DESC, semester ASC`, params);
    res.json(courses.map(course => ({ ...course })));

  } catch (err) {
    console.error("Error fetching courses:", err);
    res.status(500).json({ error: "Database error" });
  }
}

// POST create a new course
async function createCourse(req, res) {
  const { name, code, section, semester, year, instructor_id, class_id } =
    req.body;

  const conn = await db.getConnection(); // get manual connection so we can use transaction

  try {
    await conn.beginTransaction();

    // 1. Create the course
    const [result] = await conn.query(
      `INSERT INTO courses
       (name, code, section, semester, year, instructor_id, class_id)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [name, code, section, semester, year, instructor_id, class_id || null]
    );

    const courseId = result.insertId;

    // 2. Auto-enroll the instructor in the new course
    await conn.query(
      `INSERT INTO course_enrollments (student_id, course_id) VALUES (?, ?)`,
      [instructor_id, courseId]
    );

    await conn.commit();

    res.status(201).json({ success: true, courseId });
  } catch (err) {
    await conn.rollback();

    const isDuplicateCourse =
      err?.code === 'ER_DUP_ENTRY' &&
      String(err?.message || '').includes('unique_course');

    if (isDuplicateCourse) {
      return res.status(409).json({
        error: "An instance with that join code, section, semester, and year already exists",
      });
    }

    console.error(
      "❌ Error creating course or enrolling instructor:",
      err.message
    );
    res.status(500).json({ error: "Failed to create course" });
  } finally {
    conn.release();
  }
}

async function getCourseEnrollments(req, res) {
  const { courseId } = req.params;
  const userId = req.user?.id; // Add this line
  try {
    await ensureDemoModeSchema();
    const [rows] = await db.query(
      `SELECT 
         c.id, c.name, c.code, c.section, c.semester, c.year,
         c.class_id, pc.name AS class_name, pc.demo_mode AS class_demo_mode,
         u.name AS instructor_name
       FROM course_enrollments ce
       JOIN courses c ON ce.course_id = c.id
       LEFT JOIN pogil_classes pc ON c.class_id = pc.id
       LEFT JOIN users u ON c.instructor_id = u.id
       WHERE ce.student_id = ?`,
      [userId]
    );

    res.json(rows);
  } catch (err) {
    console.error("❌ Failed to get enrollments:", err);
    res.status(500).json({ error: "Failed to retrieve enrollments" });
  }
}

// PUT update a course's own fields. Instructor and class are not editable here.
async function updateCourse(req, res) {
  const user = req.user;
  const courseId = req.params.id;
  if (!user) return res.status(401).json({ error: "Not signed in" });

  const name = String(req.body?.name ?? '').trim();
  const code = String(req.body?.code ?? '').trim();
  const section = String(req.body?.section ?? '').trim();
  const semester = String(req.body?.semester ?? '').trim().toLowerCase();
  const year = Number.parseInt(req.body?.year, 10);

  if (!name || !code || !section || !['fall', 'spring', 'summer'].includes(semester) || !Number.isFinite(year)) {
    return res.status(400).json({ error: "Please fill in all instance details." });
  }

  try {
    const [rows] = await db.query("SELECT instructor_id FROM courses WHERE id = ?", [courseId]);
    if (!rows.length) return res.status(404).json({ error: "Instance not found" });

    const isOwner = user.id === rows[0].instructor_id;
    const isAdmin = user.role === "root" || user.role === "creator";
    if (!isOwner && !isAdmin) return res.status(403).json({ error: "Unauthorized" });

    await db.query(
      `UPDATE courses SET name = ?, code = ?, section = ?, semester = ?, year = ? WHERE id = ?`,
      [name, code, section, semester, year, courseId]
    );
    res.json({ success: true });
  } catch (err) {
    if (err?.code === 'ER_DUP_ENTRY' && String(err?.message || '').includes('unique_course')) {
      return res.status(409).json({
        error: "An instance with that join code, section, semester, and year already exists",
      });
    }
    console.error("❌ Error updating course:", err);
    res.status(500).json({ error: "Failed to update instance" });
  }
}

// DELETE a course
async function deleteCourse(req, res) {
  const user = req.user;
  const courseId = req.params.id;

  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    // Step 1: Get the course's instructor ID
    const [result] = await conn.query(
      "SELECT instructor_id FROM courses WHERE id = ?",
      [courseId]
    );

    if (result.length === 0) {
      await conn.rollback();
      return res.status(404).json({ error: "Instance not found" });
    }

    const course = result[0];

    // Step 2: Check if user is allowed to delete
    const isOwner = user.id === course.instructor_id;
    const isAdmin = user.role === "root" || user.role === "creator";

    if (!isOwner && !isAdmin) {
      await conn.rollback();
      return res
        .status(403)
        .json({ error: "Unauthorized to delete this instance" });
    }

    // Step 3: Delete activity instances before their parent course.  Courses
    // can contain submitted test/lab attempts, so remove their dependent rows
    // in a safe order instead of relying on every deployment having cascades.
    const [instanceRows] = await conn.query(
      'SELECT id FROM activity_instances WHERE course_id = ? FOR UPDATE',
      [courseId],
    );
    const instanceIds = instanceRows.map((row) => Number(row.id)).filter(Number.isFinite);

    if (instanceIds.length) {
      const responseIds = (await conn.query(
        'SELECT id FROM responses WHERE activity_instance_id IN (?)',
        [instanceIds],
      ))[0].map((row) => Number(row.id)).filter(Number.isFinite);

      for (const [tableName, columnName] of [
        ['activity_heartbeats', 'activity_instance_id'],
        ['event_log', 'activity_instance_id'],
        ['response_drafts', 'activity_instance_id'],
        ['followups', 'activity_instance_id'],
        ['feedback', 'activity_instance_id'],
        ['audit_log', 'activity_instance_id'],
      ]) {
        if (await tableHasColumn(conn, tableName, columnName)) {
          await conn.query(`DELETE FROM ${tableName} WHERE ${columnName} IN (?)`, [instanceIds]);
        }
      }

      if (responseIds.length) {
        for (const [tableName, columnName] of [['followups', 'response_id'], ['feedback', 'response_id']]) {
          if (await tableHasColumn(conn, tableName, columnName)) {
            await conn.query(`DELETE FROM ${tableName} WHERE ${columnName} IN (?)`, [responseIds]);
          }
        }
      }

      await conn.query('DELETE FROM responses WHERE activity_instance_id IN (?)', [instanceIds]);
      await conn.query('DELETE FROM group_members WHERE activity_instance_id IN (?)', [instanceIds]);
      await conn.query('DELETE FROM activity_instances WHERE id IN (?)', [instanceIds]);
    }

    await deleteRowsIfPresent(conn, 'audit_log', 'course_id', courseId);
    await conn.query('DELETE FROM course_enrollments WHERE course_id = ?', [courseId]);
    // Its test student has nothing left to belong to.
    if (await tableHasColumn(conn, 'test_students', 'user_id')) {
      await conn.query('DELETE FROM users WHERE id IN (SELECT user_id FROM test_students WHERE course_id = ?)', [courseId]);
    }
    await conn.query("DELETE FROM courses WHERE id = ?", [courseId]);
    await conn.commit();
    res.json({ success: true });
  } catch (err) {
    try { await conn.rollback(); } catch { /* no-op */ }
    console.error("Error deleting course:", err);
    res.status(500).json({ error: "Delete failed" });
  } finally {
    conn.release();
  }
}

// The class library's activities as this user sees them in one course. Used by
// the activities page and by the class page (overview.js).
async function listCourseActivities(courseId, user) {
  const userId = user.id;
  const role = user.role;
  try { await ensureEndedAtSchema(); } catch (err) { console.error('ended_at schema:', err); }

  // Students are filtered after activity type inference so demos remain visible
  // even before they have any instances/groups.
  const studentHaving = '';
  // Group 0 holds sandbox runs, which is where the test student works.
  const ownRun = user.testCourseId ? '' : 'AND COALESCE(ai2.group_number, 1) <> 0';
  const [rows] = await db.query(
    `
  SELECT 
  a.id AS activity_id,
  a.name AS activity_name,
  a.title AS activity_title,
  a.order_index AS activity_index,
  a.is_test AS is_test,
  a.sheet_url AS sheet_url,
  a.source_type AS source_type,
  a.content_text AS content_text,
  COALESCE(pc.demo_mode, 0) AS class_demo_mode,

  -- instance id
  (
    SELECT ai2.id
    FROM activity_instances ai2
    JOIN group_members gm ON gm.activity_instance_id = ai2.id
    WHERE ai2.activity_id = a.id
      AND ai2.course_id = c.id
      ${ownRun}
      AND gm.student_id = ?
    LIMIT 1
  ) AS instance_id,

  -- submitted_at
  (
    SELECT ai2.submitted_at
    FROM activity_instances ai2
    JOIN group_members gm ON gm.activity_instance_id = ai2.id
    WHERE ai2.activity_id = a.id
      AND ai2.course_id = c.id
      ${ownRun}
      AND gm.student_id = ?
    LIMIT 1
  ) AS submitted_at,

  -- instance_status (keep for now, but no longer primary)
  (
    SELECT ai2.status
    FROM activity_instances ai2
    JOIN group_members gm ON gm.activity_instance_id = ai2.id
    WHERE ai2.activity_id = a.id
      AND ai2.course_id = c.id
      ${ownRun}
      AND gm.student_id = ?
    LIMIT 1
  ) AS instance_status,

  -- 🔥 NEW: progress_status (source of truth)
  (
    SELECT ai2.progress_status
    FROM activity_instances ai2
    JOIN group_members gm ON gm.activity_instance_id = ai2.id
    WHERE ai2.activity_id = a.id
      AND ai2.course_id = c.id
      ${ownRun}
      AND gm.student_id = ?
    LIMIT 1
  ) AS progress_status,

  -- 🔥 NEW: completed_groups
  (
    SELECT ai2.completed_groups
    FROM activity_instances ai2
    JOIN group_members gm ON gm.activity_instance_id = ai2.id
    WHERE ai2.activity_id = a.id
      AND ai2.course_id = c.id
      ${ownRun}
      AND gm.student_id = ?
    LIMIT 1
  ) AS completed_groups,

  -- 🔥 NEW: total_groups
  (
    SELECT ai2.total_groups
    FROM activity_instances ai2
    JOIN group_members gm ON gm.activity_instance_id = ai2.id
    WHERE ai2.activity_id = a.id
      AND ai2.course_id = c.id
      ${ownRun}
      AND gm.student_id = ?
    LIMIT 1
  ) AS total_groups,

  -- Ended - incomplete (everyone left before finishing; research/autoEnd.js)
  (
    SELECT ai2.ended_at
    FROM activity_instances ai2
    JOIN group_members gm ON gm.activity_instance_id = ai2.id
    WHERE ai2.activity_id = a.id
      AND ai2.course_id = c.id
      ${ownRun}
      AND gm.student_id = ?
    LIMIT 1
  ) AS ended_at,

  COUNT(ai.id) AS group_count,
  MAX(ai.status = 'in_progress') AS is_ready,
  MAX(COALESCE(ai.hidden, 0)) AS hidden

  FROM pogil_activities a
  JOIN courses c ON a.class_id = c.class_id
  LEFT JOIN pogil_classes pc ON pc.id = c.class_id
  LEFT JOIN activity_instances ai
  ON ai.activity_id = a.id
   AND ai.course_id = c.id
   AND COALESCE(ai.group_number, 1) <> 0
  WHERE c.id = ?
  GROUP BY a.id, a.name, a.title, a.order_index, a.is_test
  ${studentHaving}
  ORDER BY a.order_index ASC
  `,
    [
      userId, // instance_id
      userId, // submitted_at
      userId, // instance_status
      userId, // progress_status
      userId, // completed_groups
      userId, // total_groups
      userId, // ended_at
      courseId
    ]
  );

  const activities = await Promise.all(rows.map(async (row) => {
    const { activityType, authoredMode } = await inferTypesForList(row);
    const isTest = activityType === 'test';
    const is_test = row.is_test; // 1 / 0 / null
    const status = (row.progress_status || '').toLowerCase();
    const tg = Number(row.total_groups || 0);
    const cg = Number(row.completed_groups || 0);

    let student_status = 'not_started';

    if (status === 'completed' || (tg > 0 && cg >= tg)) {
      student_status = 'complete';
    } else if (row.ended_at) {
      student_status = 'ended';
    } else if (status === 'not_started' || (!status && cg === 0)) {
      student_status = 'not_started';
    } else {
      student_status = 'in_progress';
    }
    const isComplete = student_status === 'complete';

    return {
      activity_id: row.activity_id,
      activity_name: row.activity_name,
      title: row.activity_title || row.activity_name,
      order_index: row.activity_index,

      is_test,
      activity_type: activityType,
      authored_mode: authoredMode,
      isTest,
      isTestKnown: true,

      instance_id: row.instance_id || null,
      submitted_at: row.submitted_at || null,
      instance_status: row.instance_status || null,

      student_status,
      is_complete: isComplete,

      is_ready: !!row.is_ready,
      has_groups: row.group_count > 0,
      hidden: !!row.hidden,
      class_demo_mode: Boolean(row.class_demo_mode),
    };
  }));

  const visibleActivities = role === 'student'
    ? activities.filter(
        (activity) =>
      !activity.hidden &&
      (activity.activity_type === 'demo'
        || activity.activity_type === 'playground'
        || activity.activity_type === 'assignment'
        || activity.has_groups
        || activity.class_demo_mode)
      )
    : activities;

  return visibleActivities;
}

// GET activities for a course
async function getCourseActivities(req, res) {
  if (!req.user?.id) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  try {
    res.json(await listCourseActivities(req.params.courseId, req.user));
  } catch (err) {
    console.error("❌ Error fetching activities for course:", err);
    res.status(500).json({ error: "Failed to fetch activities" });
  }
}

// Resolve a stable course/activity URL without trusting an instance ID from
// WordPress, Moodle, or the browser. The membership row is the authorization
// boundary: a student can only be sent to an instance that includes them.
async function resolveStudentActivityLaunch(req, res) {
  const courseId = Number(req.params.courseId);
  const activityId = Number(req.params.activityId);
  const user = req.user;

  if (!courseId || !activityId) {
    return res.status(400).json({ error: 'A course and activity are required.' });
  }
  if (!user?.id) {
    return res.status(401).json({ error: 'Please sign in to open this activity.' });
  }

  try {
    const [[courseActivity]] = await db.query(
      `SELECT a.id, a.title, a.is_test, a.content_text, a.source_type, a.sheet_url
         FROM courses c
         JOIN pogil_activities a ON a.class_id = c.class_id
        WHERE c.id = ? AND a.id = ?`,
      [courseId, activityId],
    );
    if (!courseActivity) {
      return res.status(404).json({ error: 'This activity is not available in this course.' });
    }

    if (user.role !== 'student') {
      // Mirror the same routing logic CourseActivitiesPage uses for instructors:
      // tests → test-setup, groups → view-groups
      const isTest = (await inferActivityTypeFromActivity(courseActivity)) === 'test';
      const destination = isTest
        ? `/test-setup/${courseId}/${activityId}`
        : `/view-groups/${courseId}/${activityId}`;
      return res.json({
        destination,
        activity_title: courseActivity.title,
      });
    }

    if (user.testCourseId) {
      if (user.testCourseId !== courseId) return res.status(403).json({ error: 'You are viewing another class as a student.' });
      const { status, error, instanceId } = await openTestRun(user, activityId);
      if (error) return res.status(status).json({ error });
      return res.json({ destination: `/run/${instanceId}`, instance_id: instanceId, activity_title: courseActivity.title });
    }

    const [[enrollment]] = await db.query(
      'SELECT 1 AS enrolled FROM course_enrollments WHERE course_id = ? AND student_id = ?',
      [courseId, user.id],
    );
    if (!enrollment) {
      return res.status(403).json({ error: 'You are not enrolled in the course for this activity.' });
    }

    const [[instance]] = await db.query(
      `SELECT ai.id AS instance_id
         FROM activity_instances ai
         JOIN group_members gm ON gm.activity_instance_id = ai.id
        WHERE ai.course_id = ?
          AND ai.activity_id = ?
          AND gm.student_id = ?
          AND COALESCE(ai.group_number, 1) <> 0
          AND COALESCE(ai.hidden, 0) = 0
        ORDER BY ai.id DESC
        LIMIT 1`,
      [courseId, activityId, user.id],
    );
    if (!instance?.instance_id) {
      return res.status(409).json({
        error: 'This activity is not ready for you yet. Your instructor may still need to activate it or assign you to a group.',
      });
    }

    return res.json({
      destination: `/run/${Number(instance.instance_id)}`,
      instance_id: Number(instance.instance_id),
      activity_title: courseActivity.title,
    });
  } catch (err) {
    console.error('resolveStudentActivityLaunch error:', err);
    return res.status(500).json({ error: 'Could not open this activity.' });
  }
}



// GET all courses a user is enrolled in
async function getUserEnrollments(req, res) {
  const { userId } = req.params;
  //console.log("getUserEnrollments", userId);

  try {
    const [rows] = await db.query(
      `SELECT 
     c.id, c.name, c.code, c.section, c.semester, c.year,
     c.instructor_id,
     u.name AS instructor_name,
     pc.name AS class_name
   FROM course_enrollments ce
   JOIN courses c ON ce.course_id = c.id
   LEFT JOIN users u ON c.instructor_id = u.id
   LEFT JOIN pogil_classes pc ON c.class_id = pc.id
   WHERE ce.student_id = ?`,
      [userId]
    );
    //console.log("getUserEnrollments:", rows);

    res.json(rows.map(r => ({ ...r }))); // ✅ Flatten enrollment rows
  } catch (err) {
    console.error("Error fetching enrolled courses:", err);
    res.status(500).json({ error: "Failed to load joined instances" });
  }
}

// POST enroll in a course by course code
async function enrollByCode(req, res) {
  if (req.user?.testCourseId) return res.status(403).json({ error: 'The test student cannot join classes.' });
  const { userId, code } = req.body;
  console.log("enrollByCode:", userId, code);

  try {
    const [courses] = await db.query(`SELECT * FROM courses WHERE code = ?`, [
      code,
    ]);
    console.log("Courses:", courses);

    if (!Array.isArray(courses) || courses.length === 0) {
      return res.status(404).json({ error: "Join code not found" });
    }

    const course = { ...courses[0] }; // ✅ Flatten single course immediately

    const [enrollments] = await db.query(
      `SELECT * FROM course_enrollments WHERE student_id = ? AND course_id = ?`,
      [userId, course.id]
    );
    console.log("Enrollments:", enrollments);

    if (enrollments.length > 0) {
      return res.status(400).json({ error: "Already joined this instance" });
    }

    // Enroll the user
    await db.query(
      `INSERT INTO course_enrollments (student_id, course_id) VALUES (?, ?)`,
      [userId, course.id]
    );

    res.status(201).json({
      success: true,
      newCourse: {
        id: course.id,
        name: course.name,
        code: course.code,
        section: course.section,
        semester: course.semester,
        year: course.year,
      },
    });
  } catch (err) {
    console.error("Error enrolling in course:", err);
    res.status(500).json({ error: "Failed to join instance" });
  }
}

async function getStudentsForCourse(req, res) {
  const { courseId } = req.params;

  try {
    const [students] = await db.query(
      `SELECT u.id, u.name, u.email, u.role
   FROM course_enrollments ce
   JOIN users u ON ce.student_id = u.id
   WHERE ce.course_id = ?`,
      [courseId]
    );

    res.json(students);
  } catch (err) {
    console.error("❌ Failed to fetch students for course:", err);
    res.status(500).json({ error: "Failed to fetch students" });
  }
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// POST add students to a course. Body: { students: [{ name, email, password }] }.
// New accounts are created with the given password; existing accounts are reused
// as-is (their password is not changed). Already-enrolled students are skipped.
async function addStudentsToCourse(req, res) {
  const { courseId } = req.params;
  const user = req.user;
  if (!user) return res.status(401).json({ error: "Not signed in" });

  const [courseRows] = await db.query(`SELECT instructor_id FROM courses WHERE id = ?`, [courseId]);
  if (!courseRows.length) return res.status(404).json({ error: "Instance not found" });

  const isOwner = user.id === courseRows[0].instructor_id;
  const isAdmin = user.role === 'root' || user.role === 'creator';
  if (!isOwner && !isAdmin) return res.status(403).json({ error: "Unauthorized" });

  const input = Array.isArray(req.body?.students) ? req.body.students : [];
  if (input.length === 0) return res.status(400).json({ error: "No students provided" });
  if (input.length > 1000) return res.status(400).json({ error: "Too many students (max 1000)" });

  const results = [];
  const seen = new Set();
  try {
    for (const row of input) {
      const name = String(row?.name || '').replace(/\s+/g, ' ').trim();
      const email = String(row?.email || '').trim().toLowerCase();
      const password = typeof row?.password === 'string' ? row.password : '';

      if (!name || !EMAIL_RE.test(email)) {
        results.push({ name, email, status: 'invalid', error: 'Name and a valid email are required' });
        continue;
      }
      if (seen.has(email)) {
        results.push({ name, email, status: 'duplicate', error: 'Listed more than once' });
        continue;
      }
      seen.add(email);

      let studentId;
      let created = false;
      const [existing] = await db.query(`SELECT id FROM users WHERE email = ?`, [email]);
      if (existing.length) {
        studentId = existing[0].id;
      } else {
        if (!password) {
          results.push({ name, email, status: 'invalid', error: 'A password is required for a new account' });
          continue;
        }
        const hash = await bcrypt.hash(password, 10);
        const [ins] = await db.query(
          `INSERT INTO users (name, email, password_hash, role, created_by) VALUES (?, ?, ?, 'student', ?)`,
          [name, email, hash, user.id]
        );
        studentId = ins.insertId;
        created = true;
      }

      const [enr] = await db.query(
        `INSERT IGNORE INTO course_enrollments (student_id, course_id) VALUES (?, ?)`,
        [studentId, courseId]
      );
      results.push({
        name,
        email,
        id: studentId,
        status: enr.affectedRows ? 'added' : 'already_enrolled',
        created,
      });
    }
  } catch (err) {
    console.error("❌ Failed to add students to course:", err);
    return res.status(500).json({ error: "Failed to add students", results });
  }

  res.json({ results });
}

async function unenrollStudentFromCourse(req, res) {
  const { courseId, studentId } = req.params;
  const user = req.user;

  // Check permissions
  const [result] = await db.query(
    `SELECT instructor_id FROM courses WHERE id = ?`,
    [courseId]
  );

  if (!result.length) {
    return res.status(404).json({ error: "Instance not found" });
  }

  const course = result[0];
  const isOwner = user.id === course.instructor_id;
  const isAdmin = user.role === 'root' || user.role === 'creator';

  if (!isOwner && !isAdmin) {
    return res.status(403).json({ error: "Unauthorized" });
  }

  // Remove enrollment
  await db.query(
    `DELETE FROM course_enrollments WHERE student_id = ? AND course_id = ?`,
    [studentId, courseId]
  );

  res.json({ success: true });
}

async function getCourseInfo(req, res) {
  const { courseId } = req.params;

  try {
    await ensureDemoModeSchema();
    const [rows] = await db.query(
      `SELECT c.id, c.name, c.code, c.section, c.semester, c.year, c.instructor_id,
              c.class_id, pc.name AS class_name, pc.demo_mode AS class_demo_mode
       FROM courses c
       LEFT JOIN pogil_classes pc ON c.class_id = pc.id
       WHERE c.id = ?`,
      [courseId]
    );
    console.log("getCourseInfo for courseId:", courseId, "Result:", rows);

    if (rows.length === 0) {
      return res.status(404).json({ error: "Instance not found" });
    }

    res.json(rows[0]);
  } catch (err) {
    console.error("❌ Error fetching course info:", err);
    res.status(500).json({ error: "Failed to get instance info" });
  }
}

async function getCourseProgress(req, res) {
  try { await ensureEndedAtSchema(); } catch (err) { console.error('ended_at schema:', err); }
  const { courseId } = req.params;

  try {
    // 1) Get enrolled students
    const [studentsRows] = await db.query(
      `SELECT u.id, u.name, u.email
       FROM course_enrollments ce
       JOIN users u ON ce.student_id = u.id
       WHERE ce.course_id = ?`,
      [courseId]
    );

    // 2) Activities for this course's class; the type filter below drops tests.
    //    (The is_test column can be stale, so it is not used.)
    const [allNonTestRows] = await db.query(
      `SELECT id, name, title, is_test, content_text, source_type, sheet_url
       FROM pogil_activities
       WHERE class_id = (
         SELECT class_id FROM courses WHERE id = ?
       )
       ORDER BY order_index`,
      [courseId]
    );

    // Filter to group-mode activities using the same utility the API uses
    const activitiesRows = [];
    for (const row of allNonTestRows) {
      const aType = await inferActivityTypeFromActivity(row);
      if (aType === 'group' || aType === 'playground') {
        activitiesRows.push(row);
      }
    }

    if (activitiesRows.length === 0) {
      return res.json({ activities: [], students: studentsRows.map(s => ({
        id: s.id, name: s.name, email: s.email,
        completeCount: 0, partialCount: 0, progress: {}
      })) });
    }

    const activityIds = activitiesRows.map(a => a.id);

    // 3) Pull all non-test instances for this course and these activities.
    //    No timestamp-matching subquery — handle dedup in JS.
    const placeholders = activityIds.map(() => '?').join(',');
    const [instanceRows] = await db.query(
      `SELECT
         ai.activity_id,
         ai.total_groups,
         ai.completed_groups,
         ai.progress_status,
         ai.ended_at,
         gm.student_id
       FROM activity_instances ai
       JOIN group_members gm ON gm.activity_instance_id = ai.id
       WHERE ai.course_id = ?
         AND ai.activity_id IN (${placeholders})
      `,
      [courseId, ...activityIds]
    );

    // 4) Build per-student structure
    const progressByStudent = new Map();
    for (const s of studentsRows) {
      progressByStudent.set(s.id, {
        id: s.id,
        name: s.name,
        email: s.email,
        completeCount: 0,
        partialCount: 0,
        progress: {}
      });
    }

    const statusRank = { not_started: 0, in_progress: 1, completed: 2 };

    function betterProgress(a, b) {
      if (!a) return b;
      if (!b) return a;
      const ra = statusRank[a.status] ?? 0;
      const rb = statusRank[b.status] ?? 0;
      if (rb > ra) return b;
      if (rb < ra) return a;
      if ((b.completedGroups || 0) > (a.completedGroups || 0)) return b;
      return a;
    }

    // 5) Fill per-student per-activity (keep best progress across multiple instances)
    for (const row of instanceRows) {
      const { student_id, activity_id, total_groups, completed_groups, progress_status, ended_at } = row;
      const student = progressByStudent.get(student_id);
      if (!student) continue;

      const cg = Number(completed_groups || 0);
      const tg = Number(total_groups || 0);
      const status =
        progress_status ||
        (tg > 0 && cg >= tg ? 'completed' : cg > 0 ? 'in_progress' : 'not_started');

      // ended: Ended - incomplete (everyone left before finishing)
      const entry = { status, completedGroups: cg, totalGroups: tg, ended: !!ended_at && status !== 'completed' };
      student.progress[activity_id] = betterProgress(student.progress[activity_id], entry);
    }

    // 6) Ensure every activity has an entry and compute complete/partial counts
    for (const student of progressByStudent.values()) {
      for (const a of activitiesRows) {
        let prog = student.progress[a.id];
        if (!prog) {
          prog = { status: 'not_started', completedGroups: 0, totalGroups: 0 };
          student.progress[a.id] = prog;
        }
        if (prog.status === 'completed') student.completeCount += 1;
        else if (prog.status === 'in_progress') student.partialCount += 1;
      }
    }

    res.json({
      activities: activitiesRows.map(a => ({ id: a.id, name: a.name, title: a.title, isTest: false })),
      students: Array.from(progressByStudent.values()),
    });
  } catch (err) {
    console.error("❌ Failed to load progress:", err);
    res.status(500).json({ error: "Failed to get student progress" });
  }
}

// GET test results for a course (only test activities)
// Shape:
// {
//   tests: [{ id, name }],
//   students: [
//     {
//       id, name, email,
//       scores: {
//         [testId]: { status, pointsEarned, pointsPossible }
//       }
//     }
//   ]
// }
async function getCourseTestResults(req, res) {
  const { courseId } = req.params;

  try {
    // 1) Enrolled students
    const [studentsRows] = await db.query(
      `SELECT u.id, u.name, u.email
       FROM course_enrollments ce
       JOIN users u ON ce.student_id = u.id
       WHERE ce.course_id = ?`,
      [courseId]
    );

    // 2) Test activities for this course's class. The activity's own \mode
    //    decides, as on the course activities page: the is_test column is only
    //    refreshed when an instance's groups are counted, so many tests never
    //    have it set and dropped out of this report.
    const [classRows] = await db.query(
      `SELECT id, name, title, is_test, content_text, source_type, sheet_url
       FROM pogil_activities
       WHERE class_id = (
         SELECT class_id FROM courses WHERE id = ?
       )
       ORDER BY order_index`,
      [courseId]
    );
    const testsRows = [];
    for (const row of classRows) {
      if ((await inferActivityTypeFromActivity(row)) === 'test') testsRows.push(row);
    }

    if (testsRows.length === 0) {
      return res.json({ tests: [], students: [] });
    }
    const testIds = testsRows.map((t) => t.id);

    // 3) Pull LATEST cached test instance scores for this course (one row per student x test)
    const [instanceRows] = await db.query(
      `
  SELECT
    ai.activity_id,
    ai.points_earned,
    ai.points_possible,
    ai.progress_status,
    gm.student_id,
    ai.id AS instance_id
  FROM activity_instances ai
  JOIN pogil_activities a ON a.id = ai.activity_id
  JOIN group_members gm   ON gm.activity_instance_id = ai.id
  JOIN (
    SELECT
      gm2.student_id,
      ai2.activity_id,
      MAX(COALESCE(ai2.graded_at, ai2.submitted_at, ai2.start_time)) AS last_ts,
      MAX(ai2.id) AS last_id
    FROM activity_instances ai2
    JOIN group_members gm2   ON gm2.activity_instance_id = ai2.id
    WHERE ai2.course_id = ?
      AND ai2.activity_id IN (?)
    GROUP BY gm2.student_id, ai2.activity_id
  ) latest
    ON latest.student_id = gm.student_id
   AND latest.activity_id = ai.activity_id
   AND COALESCE(ai.graded_at, ai.submitted_at, ai.start_time) = latest.last_ts
   AND ai.id = latest.last_id
  WHERE ai.course_id = ?
    AND ai.activity_id IN (?)
  `,
      [courseId, testIds, courseId, testIds]
    );


    // 4) Build per-student structure
    const resultsByStudent = new Map();
    for (const s of studentsRows) {
      resultsByStudent.set(s.id, {
        id: s.id,
        name: s.name,
        email: s.email,
        // testId -> { status, pointsEarned, pointsPossible }
        scores: {}
      });
    }

    const statusRank = {
      not_started: 0,
      in_progress: 1,
      completed: 2,
    };

    /*function betterScore(a, b) {
      if (!a) return b;
      if (!b) return a;

      const ra = statusRank[a.status] ?? 0;
      const rb = statusRank[b.status] ?? 0;

      if (rb > ra) return b;
      if (rb < ra) return a;

      // Same status: prefer the one with higher pointsEarned
      const aEarned = a.pointsEarned ?? 0;
      const bEarned = b.pointsEarned ?? 0;
      if (bEarned > aEarned) return b;

      // As a tie-breaker, prefer higher pointsPossible (fully graded)
      const aPossible = a.pointsPossible ?? 0;
      const bPossible = b.pointsPossible ?? 0;
      if (bPossible > aPossible) return b;

      return a;
    }*/

    // 5) Fill per-student per-test from LATEST instance rows (no "best score" merging)
    for (const row of instanceRows) {
      const {
        student_id,
        activity_id,
        points_earned,
        points_possible,
        progress_status,
      } = row;

      const student = resultsByStudent.get(student_id);
      if (!student) continue;

      let status = progress_status || 'not_started';

      // If we have pointsPossible > 0, treat as completed (graded)
      if (!status || status === 'in_progress') {
        if (points_possible && Number(points_possible) > 0) {
          status = 'completed';
        } else if (points_earned && Number(points_earned) > 0) {
          status = 'in_progress';
        } else {
          status = 'not_started';
        }
      }

      student.scores[activity_id] = {
        status,
        pointsEarned: points_earned != null ? Number(points_earned) : null,
        pointsPossible: points_possible != null ? Number(points_possible) : null,
      };
    }


    // 6) Ensure every test has a slot for every student
    for (const student of resultsByStudent.values()) {
      for (const t of testsRows) {
        const testId = t.id;
        if (!student.scores[testId]) {
          student.scores[testId] = {
            status: 'not_started',
            pointsEarned: null,
            pointsPossible: null,
          };
        }
      }
    }

    res.json({
      tests: testsRows.map(t => ({
        id: t.id,
        name: t.name,
        title: t.title,
      })),
      students: Array.from(resultsByStudent.values()),
    });
  } catch (err) {
    console.error("❌ Failed to load test results:", err);
    res.status(500).json({ error: "Failed to get test results" });
  }
}

// PUT /api/courses/:courseId/activities/:activityId/hidden
// Body: { hidden: true/false }
async function setCourseActivityHidden(req, res) {
  const { courseId, activityId } = req.params;
  const hidden = req.body?.hidden ? 1 : 0;

  const role = req.user?.role;
  if (!['instructor', 'root', 'creator'].includes(role)) {
    return res.status(403).json({ error: 'Forbidden' });
  }

  try {
    const [result] = await db.query(
      `UPDATE activity_instances
       SET hidden = ?
       WHERE course_id = ? AND activity_id = ?`,
      [hidden, courseId, activityId]
    );

    return res.json({ ok: true, hidden: !!hidden, affected: result.affectedRows || 0 });
  } catch (err) {
    console.error('❌ setCourseActivityHidden:', err);
    return res.status(500).json({ error: 'Failed to update hidden flag' });
  }
}

// /courses/controller.js
async function getGroupsConfigForActivity(req, res) {
  const { courseId, sourceActivityId } = req.params;

  // permission: instructor/root/creator only (or whatever you want)
  const role = req.user?.role;
  if (!['instructor', 'root', 'creator'].includes(role)) {
    return res.status(403).json({ error: 'Forbidden' });
  }

  try {
    const [rows] = await db.query(
      `
      SELECT
        ai.id AS instance_id,
        ai.group_number,
        gm.student_id,
        gm.role
      FROM activity_instances ai
      JOIN group_members gm ON gm.activity_instance_id = ai.id
      WHERE ai.course_id = ?
        AND ai.activity_id = ?
        AND COALESCE(ai.active_rotation_mode, '') <> 'sandbox'
        AND ai.group_number IS NOT NULL
      ORDER BY ai.group_number ASC, gm.id ASC
      `,
      [courseId, sourceActivityId]
    );

    if (rows.length === 0) {
      return res.status(404).json({
        error: "No saved groups found for that activity in this instance."
      });
    }

    // group by instance_id -> members[]
    const byInstance = new Map();
    for (const r of rows) {
      if (!byInstance.has(r.instance_id)) byInstance.set(r.instance_id, []);
      byInstance.get(r.instance_id).push({
        student_id: r.student_id,
        role: r.role || null,
      });
    }

    const groups = Array.from(byInstance.values()).map((members) => ({ members }));

    return res.json({ groups });
  } catch (err) {
    console.error('❌ getGroupsConfigForActivity:', err);
    return res.status(500).json({ error: 'Failed to load group config' });
  }
}



// GET hw results for a course (assignment activities — is_test = 0, assignment_due_at set)
// Shape mirrors getCourseTestResults
async function getCourseHWResults(req, res) {
  const { courseId } = req.params;

  try {
    // 1) Enrolled students
    const [studentsRows] = await db.query(
      `SELECT u.id, u.name, u.email
       FROM course_enrollments ce
       JOIN users u ON ce.student_id = u.id
       WHERE ce.course_id = ?`,
      [courseId]
    );

    // 2) Assignment-mode activities, filtered by type in JS (the is_test
    //    column can be stale, so it is not used)
    const [allNonTestHwRows] = await db.query(
      `SELECT id, name, title, is_test, content_text, source_type, sheet_url
       FROM pogil_activities
       WHERE class_id = (
         SELECT class_id FROM courses WHERE id = ?
       )
       ORDER BY order_index`,
      [courseId]
    );

    // Filter to assignment-mode activities using the same utility the API uses
    const hwRows = [];
    for (const row of allNonTestHwRows) {
      const aType = await inferActivityTypeFromActivity(row);
      // Practice runs as an assignment but is not graded work.
      if (aType === 'assignment' && (await inferAuthoredModeFromActivity(row)) !== 'practice') {
        hwRows.push(row);
      }
    }

    if (hwRows.length === 0) {
      return res.json({ activities: [], students: [] });
    }

    const activityIds = hwRows.map(a => a.id);
    const placeholders = activityIds.map(() => '?').join(',');


    // 3) Pull instances for these assignment activities via group_members.
    //    Assignment instances are created via group_members (same as group activities).
    const [instanceRows] = await db.query(
      `SELECT
         ai.activity_id,
         ai.points_earned,
         ai.points_possible,
         ai.progress_status,
         gm.student_id,
         ai.id AS instance_id
       FROM activity_instances ai
       JOIN group_members gm ON gm.activity_instance_id = ai.id
       WHERE ai.course_id = ?
         AND ai.activity_id IN (${placeholders})
       ORDER BY ai.id DESC
      `,
      [courseId, ...activityIds]
    );

    // 4) Build per-student structure (keep first/latest seen per student+activity)
    const resultsByStudent = new Map();
    for (const s of studentsRows) {
      resultsByStudent.set(s.id, { id: s.id, name: s.name, email: s.email, scores: {} });
    }

    for (const row of instanceRows) {
      const { student_id, activity_id, points_earned, points_possible, progress_status } = row;
      const student = resultsByStudent.get(student_id);
      if (!student) continue;
      // First seen = highest id = latest instance (ORDER BY id DESC)
      if (student.scores[activity_id]) continue;

      let status = progress_status || 'not_started';
      if (status === 'in_progress' || !status) {
        if (points_possible && Number(points_possible) > 0) status = 'completed';
        else if (points_earned && Number(points_earned) > 0) status = 'in_progress';
        else status = 'not_started';
      }

      student.scores[activity_id] = {
        status,
        pointsEarned: points_earned != null ? Number(points_earned) : null,
        pointsPossible: points_possible != null ? Number(points_possible) : null,
      };
    }

    // 5) Ensure every activity has a slot for every student
    for (const student of resultsByStudent.values()) {
      for (const hw of hwRows) {
        if (!student.scores[hw.id]) {
          student.scores[hw.id] = { status: 'not_started', pointsEarned: null, pointsPossible: null };
        }
      }
    }

    res.json({
      activities: hwRows.map(a => ({ id: a.id, name: a.name, title: a.title })),
      students: Array.from(resultsByStudent.values()),
    });
  } catch (err) {
    console.error("❌ Failed to load HW results:", err);
    res.status(500).json({ error: "Failed to get HW results" });
  }
}



module.exports = {
  listCourseActivities,
  getAllCourses,
  createCourse,
  deleteCourse,
  getCourseActivities,
  resolveStudentActivityLaunch,
  getUserEnrollments,
  enrollByCode,
  getCourseEnrollments,
  updateCourse,
  getStudentsForCourse,
  addStudentsToCourse,
  unenrollStudentFromCourse,
  getCourseInfo,
  getCourseProgress,
  getCourseTestResults,
  getCourseHWResults,
  setCourseActivityHidden,
  getGroupsConfigForActivity,
};
