// server/groups/controller.js
const db = require('../db');
const { TURN_REASONS, recordTurnChange } = require('../utils/turnEvents');
const { inferActivityTypeFromActivity } = require('../utils/activityType');
const { classItem, closedReason } = require('../courses/schedule');

// Priority order for roles
const ROLES = ['facilitator', 'analyst', 'qc', 'spokesperson'];

/**
 * Helpers
 */

// Returns the activity type string: 'test', 'assignment', 'activity', etc.
async function getActivityType(conn, activityId) {
  const [[row]] = await conn.query(
    `SELECT COALESCE(is_test, 0) AS is_test, sheet_url, source_type, content_text
       FROM pogil_activities
      WHERE id = ?`,
    [activityId]
  );
  return inferActivityTypeFromActivity(row || {});
}

// Convenience wrappers kept for backward compatibility with any future callers.
async function isTestActivity(conn, activityId) {
  return (await getActivityType(conn, activityId)) === 'test';
}

// Create a new instance for a test (group of 1, no roles)
// The time comes from the class's settings; the rest is copied from an existing instance.
async function createNewTestInstance(conn, activityId, courseId) {
  // next group_number
  const [[{ next_num }]] = await conn.query(
    // Sandboxes are not groups. Counting them made the first real group come
    // out numbered 13 on an activity whose author had previewed it a dozen
    // times.
    `SELECT COALESCE(MAX(group_number), 0) + 1 AS next_num
       FROM activity_instances
      WHERE activity_id = ? AND course_id = ?
        AND COALESCE(active_rotation_mode, '') <> 'sandbox'
        AND COALESCE(group_number, 1) <> 0`,
    [activityId, courseId]
  );

  const item = await classItem(conn, courseId, activityId);
  const [[tmpl]] = await conn.query(
    `SELECT locked_before_start, locked_after_end, total_groups
       FROM activity_instances
      WHERE activity_id = ? AND course_id = ?
        AND COALESCE(active_rotation_mode, '') <> 'sandbox'
      ORDER BY id ASC
      LIMIT 1`,
    [activityId, courseId]
  );

  const [ins] = await conn.query(
    `INSERT INTO activity_instances
       (activity_id, course_id, status, group_number, total_groups,
        test_start_at, test_duration_minutes, locked_before_start, locked_after_end)
     VALUES (?, ?, 'in_progress', ?, ?, ?, ?, ?, ?)`,
    [
      activityId,
      courseId,
      next_num,
      tmpl?.total_groups ?? 1,
      item.opens_at,
      item.minutes ?? 0,
      tmpl?.locked_before_start ?? 0,
      tmpl?.locked_after_end ?? 0,
    ]
  );

  return { id: ins.insertId, groupNumber: next_num };
}

// Create a new instance for an assignment (group of 1, due when the class's settings say).
async function createNewAssignmentInstance(conn, activityId, courseId) {
  // next group_number (excluding sandboxes)
  const [[{ next_num }]] = await conn.query(
    `SELECT COALESCE(MAX(group_number), 0) + 1 AS next_num
       FROM activity_instances
      WHERE activity_id = ? AND course_id = ?
        AND COALESCE(active_rotation_mode, '') <> 'sandbox'
        AND COALESCE(group_number, 1) <> 0`,
    [activityId, courseId]
  );

  const item = await classItem(conn, courseId, activityId);
  const [[tmpl]] = await conn.query(
    `SELECT total_groups
       FROM activity_instances
      WHERE activity_id = ? AND course_id = ?
        AND COALESCE(active_rotation_mode, '') <> 'sandbox'
      ORDER BY id ASC
      LIMIT 1`,
    [activityId, courseId]
  );

  const [ins] = await conn.query(
    `INSERT INTO activity_instances
       (activity_id, course_id, status, group_number, total_groups, assignment_due_at)
     VALUES (?, ?, 'in_progress', ?, ?, ?)`,
    [
      activityId,
      courseId,
      next_num,
      tmpl?.total_groups ?? 1,
      item.due_at,
    ]
  );

  return { id: ins.insertId, groupNumber: next_num };
}

async function isDemoCourse(conn, courseId) {
  const [[row]] = await conn.query(
    `SELECT COALESCE(pc.demo_mode, 0) AS demo_mode
       FROM courses c
       LEFT JOIN pogil_classes pc ON pc.id = c.class_id
      WHERE c.id = ?
      LIMIT 1`,
    [courseId]
  );
  return Number(row?.demo_mode) === 1;
}

async function pruneInactiveDemoMembers(conn, activityId, courseId) {
  await conn.query(
    `DELETE gm
       FROM group_members gm
       JOIN activity_instances ai ON ai.id = gm.activity_instance_id
      WHERE ai.activity_id = ?
        AND ai.course_id = ?
        AND ai.status = 'in_progress'
        AND (
          (
            gm.last_heartbeat IS NULL
            AND ai.start_time < DATE_SUB(NOW(), INTERVAL 2 MINUTE)
          )
          OR (
            gm.last_heartbeat IS NOT NULL
            AND gm.last_heartbeat < DATE_SUB(NOW(), INTERVAL 2 MINUTE)
          )
        )`,
    [activityId, courseId]
  );

  await conn.query(
    `DELETE FROM activity_instances
      WHERE activity_id = ?
        AND course_id = ?
        AND status = 'in_progress'
        AND id NOT IN (
          SELECT activity_instance_id
            FROM (
              SELECT DISTINCT gm.activity_instance_id
                FROM group_members gm
            ) AS active_groups
        )`,
    [activityId, courseId]
  );
}

// helper: which existing instance has space (<maxSize)?
async function pickGroupWithSpace(conn, activityId, courseId, maxSize = 4) {
  const [rows] = await conn.query(
    `
    SELECT ai.id AS activity_instance_id, ai.group_number, COUNT(gm.id) AS size
      FROM activity_instances ai
      LEFT JOIN group_members gm ON gm.activity_instance_id = ai.id
     WHERE ai.activity_id = ? AND ai.course_id = ? AND ai.status = 'in_progress'
       -- An author's sandbox looks like an empty group with room to spare, so
       -- without this a real student could be added straight into it.
       AND COALESCE(ai.active_rotation_mode, '') <> 'sandbox'
       AND COALESCE(ai.group_number, 1) <> 0
     GROUP BY ai.id
     ORDER BY size ASC, ai.group_number ASC
    `,
    [activityId, courseId]
  );

  const spot = rows.find((r) => Number(r.size) < maxSize);
  return spot
    ? { id: spot.activity_instance_id, groupNumber: spot.group_number }
    : null;
}

async function createNewGroup(conn, activityId, courseId) {
  const [[{ next_num }]] = await conn.query(
    // Sandboxes are not groups. Counting them made the first real group come
    // out numbered 13 on an activity whose author had previewed it a dozen
    // times.
    `SELECT COALESCE(MAX(group_number), 0) + 1 AS next_num
       FROM activity_instances
      WHERE activity_id = ? AND course_id = ?
        AND COALESCE(active_rotation_mode, '') <> 'sandbox'
        AND COALESCE(group_number, 1) <> 0`,
    [activityId, courseId]
  );

  const [res] = await conn.query(
    `INSERT INTO activity_instances (activity_id, course_id, status, group_number)
     VALUES (?, ?, 'in_progress', ?)`,
    [activityId, courseId, next_num]
  );

  return { id: res.insertId, groupNumber: next_num };
}

async function nextOpenRole(conn, activityInstanceId) {
  const [rows] = await conn.query(
    `SELECT role FROM group_members WHERE activity_instance_id = ?`,
    [activityInstanceId]
  );

  const used = new Set(rows.map((r) => r.role).filter(Boolean));

  for (const role of ROLES) {
    if (!used.has(role)) return role;
  }

  // All 4 roles used -> extra students get no role
  return '';
}

/**
 * Route handlers
 */

// GET /api/groups/instance/:id
// One activity_instance = one group
async function getGroupsByInstance(req, res) {
  const { id: instanceId } = req.params;

  try {
    const [rows] = await db.query(
      `
      SELECT
        gm.student_id,
        gm.role,
        u.name AS student_name,
        u.email AS student_email,
        ai.group_number
      FROM group_members gm
      JOIN users u ON gm.student_id = u.id
      JOIN activity_instances ai ON gm.activity_instance_id = ai.id
      WHERE gm.activity_instance_id = ?
      ORDER BY u.name
      `,
      [instanceId]
    );

    if (!rows.length) {
      return res.json({ groups: [] });
    }

    const group = {
      group_number: rows[0].group_number,
      members: rows.map((row) => ({
        student_id: row.student_id,
        name: row.student_name,
        email: row.student_email,
        role: row.role,
      })),
    };

    return res.json({ groups: [group] });
  } catch (err) {
    console.error('❌ Failed to fetch group members:', err);
    return res.status(500).json({ error: 'Failed to fetch group members' });
  }
}

// GET /api/groups/:activityId/:courseId/available-students
async function getAvailableStudents(req, res) {
  const { activityId, courseId } = req.params;

  try {
    const [rows] = await db.query(
      `
      SELECT u.id, u.name, u.email, u.role
        FROM course_enrollments ce
        JOIN users u ON u.id = ce.student_id
       WHERE ce.course_id = ?
         AND u.id NOT IN (
           SELECT gm.student_id
             FROM group_members gm
             JOIN activity_instances ai ON ai.id = gm.activity_instance_id
            WHERE ai.activity_id = ? AND ai.course_id = ? AND ai.status = 'in_progress'
         )
       ORDER BY u.name
      `,
      [courseId, activityId, courseId]
    );

    return res.json({ students: rows });
  } catch (err) {
    console.error('getAvailableStudents error:', err);
    return res.status(500).json({ error: 'Failed to fetch available students' });
  }
}

// GET /api/groups/:activityId/:courseId/active-students
async function getActiveStudentsInActivity(req, res) {
  const { activityId, courseId } = req.params;

  try {
    const [rows] = await db.query(
      `
      SELECT gm.student_id AS id, u.name, u.email, gm.role,
             ai.id AS activity_instance_id, ai.group_number
        FROM group_members gm
        JOIN users u ON u.id = gm.student_id
        JOIN activity_instances ai ON ai.id = gm.activity_instance_id
       WHERE ai.activity_id = ? AND ai.course_id = ? AND ai.status = 'in_progress'
         AND COALESCE(ai.active_rotation_mode, '') <> 'sandbox'
       ORDER BY ai.group_number, u.name
      `,
      [activityId, courseId]
    );

    return res.json({ students: rows });
  } catch (err) {
    console.error('getActiveStudentsInActivity error:', err);
    return res.status(500).json({ error: 'Failed to fetch active students' });
  }
}

// POST /api/groups/:activityId/:courseId/smart-add  { studentId }
async function smartAddStudent(req, res) {
  const { activityId, courseId } = req.params;
  const { studentId } = req.body;

  if (!studentId) return res.status(400).json({ error: 'studentId is required' });

  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();

    // enrolled?
    const [[enrolled]] = await conn.query(
      `SELECT 1 AS ok FROM course_enrollments WHERE course_id = ? AND student_id = ? LIMIT 1`,
      [courseId, studentId]
    );
    if (!enrolled) {
      await conn.rollback();
      return res.status(400).json({ error: 'Student is not enrolled in this course' });
    }

    // already assigned to this activity?
    const [[present]] = await conn.query(
      `
      SELECT 1 AS ok
        FROM group_members gm
        JOIN activity_instances ai ON ai.id = gm.activity_instance_id
       WHERE gm.student_id = ?
         AND ai.activity_id = ?
         AND ai.course_id = ?
         AND ai.status = 'in_progress'
       LIMIT 1
      `,
      [studentId, activityId, courseId]
    );
    if (present) {
      await conn.rollback();
      return res.status(409).json({ error: 'Student already in a group for this activity' });
    }

    const activityType = await getActivityType(conn, activityId);
    const testMode = activityType === 'test';
    const assignmentMode = activityType === 'assignment';
    // Students join groups themselves only in demo classes.
    const closed = req.user?.role === 'student'
      && closedReason(await classItem(conn, courseId, activityId), { timed: testMode });
    if (closed) {
      await conn.rollback();
      return res.status(409).json(closed);
    }
    const demoCourse = !testMode && !assignmentMode && await isDemoCourse(conn, courseId);

    let group;
    let role = null;
    let cleanRole = null;

    if (testMode) {
      // Tests always receive a private instance with no role.
      group = await createNewTestInstance(conn, activityId, courseId);
    } else if (assignmentMode) {
      // Assignments also receive a private instance with no role.
      group = await createNewAssignmentInstance(conn, activityId, courseId);
    } else {
      if (demoCourse) {
        await pruneInactiveDemoMembers(conn, activityId, courseId);
      }

      // NORMAL ACTIVITY: try to place into a group with space, else create new
      group = await pickGroupWithSpace(conn, activityId, courseId, demoCourse ? 2 : 4);
      if (!group) group = await createNewGroup(conn, activityId, courseId);

      role = await nextOpenRole(conn, group.id);
      cleanRole =
        role && ['facilitator', 'analyst', 'qc', 'spokesperson'].includes(role)
          ? role
          : null;
    }

    await conn.query(
      `INSERT INTO group_members (activity_instance_id, student_id, role)
       VALUES (?, ?, ?)`,
      [group.id, studentId, cleanRole]
    );

    await conn.commit();
    return res
      .status(201)
      .json({ ok: true, activityInstanceId: group.id, groupNumber: group.groupNumber, role });
  } catch (err) {
    await conn.rollback();
    console.error('smartAddStudent error:', err);
    return res.status(500).json({ error: 'Failed to add student' });
  } finally {
    conn.release();
  }
}

// DELETE /api/groups/:activityInstanceId/remove/:studentId
async function removeStudentFromGroup(req, res) {
  const { activityInstanceId, studentId } = req.params;

  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();

    // Block removal if the group has already started
    const [[inst]] = await conn.query(
      `SELECT progress_status FROM activity_instances WHERE id = ?`,
      [activityInstanceId]
    );
    if (!inst) {
      await conn.rollback();
      return res.status(404).json({ error: 'Activity instance not found' });
    }
    if (inst.progress_status !== 'not_started') {
      await conn.rollback();
      return res.status(409).json({ error: 'Cannot remove a student from a group that has already started' });
    }

    const [delRes] = await conn.query(
      `DELETE FROM group_members WHERE activity_instance_id = ? AND student_id = ?`,
      [activityInstanceId, studentId]
    );

    if (delRes.affectedRows === 0) {
      await conn.rollback();
      return res.status(404).json({ error: 'Student not found in that group' });
    }

    const [[{ remaining }]] = await conn.query(
      `SELECT COUNT(*) AS remaining FROM group_members WHERE activity_instance_id = ?`,
      [activityInstanceId]
    );

    // If group is empty, delete the instance
    if (Number(remaining) === 0) {
      await conn.query(`DELETE FROM activity_instances WHERE id = ?`, [activityInstanceId]);
    }

    await conn.commit();
    global.endLiveAccess?.(activityInstanceId, studentId);
    return res.json({ ok: true });
  } catch (err) {
    await conn.rollback();
    console.error('removeStudentFromGroup error:', err);
    return res.status(500).json({ error: 'Failed to remove student' });
  } finally {
    conn.release();
  }
}

// POST /api/groups/:activityId/:courseId/add-solo  { studentId }
async function addSoloStudent(req, res) {
  const { activityId, courseId } = req.params;
  const { studentId } = req.body;

  if (!studentId) return res.status(400).json({ error: 'studentId is required' });

  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();

    // enrolled?
    const [[enrolled]] = await conn.query(
      `SELECT 1 AS ok FROM course_enrollments WHERE course_id = ? AND student_id = ? LIMIT 1`,
      [courseId, studentId]
    );
    if (!enrolled) {
      await conn.rollback();
      return res.status(400).json({ error: 'Student is not enrolled in this course' });
    }

    // already assigned to this activity?
    const [[present]] = await conn.query(
      `
      SELECT 1 AS ok
        FROM group_members gm
        JOIN activity_instances ai ON ai.id = gm.activity_instance_id
       WHERE gm.student_id = ?
         AND ai.activity_id = ?
         AND ai.course_id = ?
         AND ai.status = 'in_progress'
       LIMIT 1
      `,
      [studentId, activityId, courseId]
    );
    if (present) {
      await conn.rollback();
      return res.status(409).json({ error: 'Student already in a group for this activity' });
    }

    const activityType = await getActivityType(conn, activityId);
    const testMode = activityType === 'test';
    const assignmentMode = activityType === 'assignment';

    // Always create a brand-new instance for solo
    const group = testMode
      ? await createNewTestInstance(conn, activityId, courseId)
      : assignmentMode
      ? await createNewAssignmentInstance(conn, activityId, courseId)
      : await createNewGroup(conn, activityId, courseId);

    // Add member (no role)
    await conn.query(
      `INSERT INTO group_members (activity_instance_id, student_id, role)
       VALUES (?, ?, NULL)`,
      [group.id, studentId]
    );

    // Make them active (nice UX)
    await conn.query(
      `UPDATE activity_instances SET active_student_id = ? WHERE id = ?`,
      [studentId, group.id]
    );

    await conn.commit();
    recordTurnChange(req, group.id, null, studentId, TURN_REASONS.SOLO_JOIN);
    return res
      .status(201)
      .json({ ok: true, activityInstanceId: group.id, groupNumber: group.groupNumber });
  } catch (err) {
    await conn.rollback();
    console.error('❌ addSoloStudent failed:', err);
    return res.status(500).json({ error: 'Failed to create group of one' });
  } finally {
    conn.release();
  }
}


// POST /api/groups/:instanceId/add-member  { studentId }
// Adds a student directly to a specific existing group instance.
async function addMemberToInstance(req, res) {
  const { instanceId } = req.params;
  const { studentId } = req.body;

  if (!instanceId || !studentId) {
    return res.status(400).json({ error: 'instanceId and studentId required' });
  }

  const conn = await db.getConnection();
  try {
    // Verify the instance exists and get its activity/course for permission check
    const [[inst]] = await conn.query(
      `SELECT id, activity_id, course_id, progress_status FROM activity_instances WHERE id = ?`,
      [instanceId]
    );
    if (!inst) {
      return res.status(404).json({ error: 'Activity instance not found' });
    }

    // Check student is enrolled in this course
    const [[enroll]] = await conn.query(
      `SELECT student_id FROM course_enrollments WHERE student_id = ? AND course_id = ? LIMIT 1`,
      [studentId, inst.course_id]
    );
    if (!enroll) {
      return res.status(400).json({ error: 'Student is not enrolled in this course' });
    }

    // Block move if either the target group or the student's current group has started
    if (inst.progress_status !== 'not_started') {
      return res.status(409).json({ error: 'Cannot move a student into a group that has already started' });
    }

    const [[currentInst]] = await conn.query(
      `SELECT ai.progress_status
         FROM group_members gm
         JOIN activity_instances ai ON ai.id = gm.activity_instance_id
        WHERE gm.student_id = ?
          AND ai.activity_id = ?
          AND ai.course_id = ?
          AND COALESCE(ai.active_rotation_mode, '') <> 'sandbox'
        LIMIT 1`,
      [studentId, inst.activity_id, inst.course_id]
    );
    if (currentInst && currentInst.progress_status !== 'not_started') {
      return res.status(409).json({ error: 'Cannot move a student who is already in a started group' });
    }

    // Remove from any other group in this activity first
    await conn.query(
      `DELETE gm FROM group_members gm
       JOIN activity_instances ai ON ai.id = gm.activity_instance_id
       WHERE gm.student_id = ?
         AND ai.activity_id = ?
         AND ai.course_id = ?
         AND COALESCE(ai.active_rotation_mode, '') <> 'sandbox'`,
      [studentId, inst.activity_id, inst.course_id]
    );

    // Insert into the target instance
    await conn.query(
      `INSERT IGNORE INTO group_members (activity_instance_id, student_id, role) VALUES (?, ?, NULL)`,
      [instanceId, studentId]
    );

    return res.json({ ok: true });
  } catch (err) {
    console.error('addMemberToInstance error:', err);
    return res.status(500).json({ error: 'Failed to add member to group' });
  } finally {
    conn.release();
  }
}

module.exports = {
  addMemberToInstance,
  getGroupsByInstance,
  getAvailableStudents,
  getActiveStudentsInActivity,
  smartAddStudent,
  addSoloStudent,
  removeStudentFromGroup,
};
