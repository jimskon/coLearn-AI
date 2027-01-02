const assert = require('node:assert/strict');
const http = require('node:http');
const test = require('node:test');

const express = require('express');

const courseRoutes = require('../courses/routes');
const db = require('../db');

function uniqueValue(prefix) {
  return `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

const created = {
  users: new Set(),
  classes: new Set(),
  courses: new Set(),
};

function remember(kind, id) {
  const numericId = Number(id);
  if (Number.isFinite(numericId)) created[kind].add(numericId);
  return numericId;
}

async function cleanupCreatedRows() {
  const courseIds = [...created.courses];
  const classIds = [...created.classes];
  const userIds = [...created.users];

  if (courseIds.length) {
    await db.query(`DELETE FROM course_enrollments WHERE course_id IN (?)`, [courseIds]);
    await db.query(`DELETE FROM group_members WHERE activity_instance_id IN
      (SELECT id FROM activity_instances WHERE course_id IN (?))`, [courseIds]);
    await db.query(`DELETE FROM activity_instances WHERE course_id IN (?)`, [courseIds]);
    await db.query(`DELETE FROM courses WHERE id IN (?)`, [courseIds]);
  }
  if (classIds.length) {
    await db.query(`DELETE FROM pogil_activities WHERE class_id IN (?)`, [classIds]);
    await db.query(`DELETE FROM pogil_classes WHERE id IN (?)`, [classIds]);
  }
  if (userIds.length) {
    await db.query(`DELETE FROM users WHERE id IN (?)`, [userIds]);
  }
}

async function createUser(role = 'student') {
  const email = `${uniqueValue(role)}@example.com`;
  const [result] = await db.query(
    'INSERT INTO users (name, email, password_hash, role) VALUES (?, ?, ?, ?)',
    [`${role} user`, email, 'not-used', role]
  );
  return {
    id: remember('users', result.insertId),
    name: `${role} user`,
    email,
    role,
  };
}

async function createClassRecord() {
  const [result] = await db.query(
    'INSERT INTO pogil_classes (name, description, demo_mode, created_by) VALUES (?, ?, ?, ?)',
    [uniqueValue('Course Class'), 'Class for course route tests', 0, null]
  );
  return remember('classes', result.insertId);
}

function createTestServer(user) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = user;
    next();
  });
  app.use('/api/courses', courseRoutes);

  const server = http.createServer(app);
  server.keepAliveTimeout = 1;

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        close: () =>
          new Promise((closeResolve) => {
            server.close(closeResolve);
            server.closeIdleConnections?.();
          }),
      });
    });
  });
}

async function requestJson(user, path, { method = 'GET', body } = {}) {
  const server = await createTestServer(user);
  try {
    const response = await fetch(`${server.baseUrl}${path}`, {
      method,
      headers:
        body === undefined
          ? { Connection: 'close' }
          : { 'Content-Type': 'application/json', Connection: 'close' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const responseBody = response.status === 204 ? null : await response.json();
    return {
      status: response.status,
      body: responseBody,
    };
  } finally {
    await server.close();
  }
}

async function createCourse({ instructor, classId, code = uniqueValue('CS').toUpperCase() }) {
  const response = await requestJson(instructor, '/api/courses', {
    method: 'POST',
    body: {
      name: 'Intro to Collaborative Computing',
      code,
      section: 'A',
      semester: 'fall',
      year: 2026,
      instructor_id: instructor.id,
      class_id: classId,
    },
  });
  assert.equal(response.status, 201);
  assert.equal(response.body.success, true);
  assert.equal(typeof response.body.courseId, 'number');
  return remember('courses', response.body.courseId);
}

test.after(async () => {
  await cleanupCreatedRows();
  await db.end();
});

test('course routes create a course and auto-enroll the instructor', async () => {
  const instructor = await createUser('instructor');
  const classId = await createClassRecord();
  const code = uniqueValue('CS101').toUpperCase();

  const courseId = await createCourse({ instructor, classId, code });

  const info = await requestJson(instructor, `/api/courses/${courseId}/info`);
  assert.equal(info.status, 200);
  assert.equal(info.body.id, courseId);
  assert.equal(info.body.name, 'Intro to Collaborative Computing');
  assert.equal(info.body.code, code);
  assert.equal(info.body.instructor_id, instructor.id);

  const students = await requestJson(instructor, `/api/courses/${courseId}/students`);
  assert.equal(students.status, 200);
  assert.ok(students.body.some(student => student.id === instructor.id && student.role === 'instructor'));
});

test('course creation rejects duplicate code section semester and year', async () => {
  const instructor = await createUser('instructor');
  const classId = await createClassRecord();
  const code = uniqueValue('CS101').toUpperCase();
  const body = {
    name: 'Intro to Collaborative Computing',
    code,
    section: 'A',
    semester: 'fall',
    year: 2026,
    instructor_id: instructor.id,
    class_id: classId,
  };

  const created = await requestJson(instructor, '/api/courses', {
    method: 'POST',
    body,
  });
  assert.equal(created.status, 201);
  // Created directly rather than via createCourse(), so record it for cleanup.
  remember('courses', created.body.courseId);

  const duplicate = await requestJson(instructor, '/api/courses', {
    method: 'POST',
    body,
  });

  assert.equal(duplicate.status, 409);
  assert.deepEqual(duplicate.body, {
    error: 'An instance with that join code, section, semester, and year already exists',
  });
});

test('root user can list courses with class and instructor names', async () => {
  const root = await createUser('root');
  const instructor = await createUser('instructor');
  const classId = await createClassRecord();
  const code = uniqueValue('CS102').toUpperCase();

  const courseId = await createCourse({ instructor, classId, code });

  const list = await requestJson(root, '/api/courses');
  assert.equal(list.status, 200);

  const course = list.body.find(row => row.id === courseId);
  assert.ok(course);
  assert.equal(course.code, code);
  assert.equal(course.instructor_name, instructor.name);
  assert.match(course.class_name, /^Course Class-/);
  assert.equal(course.class_demo_mode, 0);
});

test('enroll-by-code enrolls a student, lists enrollment, and rejects duplicates', async () => {
  const instructor = await createUser('instructor');
  const student = await createUser('student');
  const classId = await createClassRecord();
  const code = uniqueValue('CS103').toUpperCase();
  const courseId = await createCourse({ instructor, classId, code });

  const enroll = await requestJson(student, '/api/courses/enroll-by-code', {
    method: 'POST',
    body: {
      userId: student.id,
      code,
    },
  });

  assert.equal(enroll.status, 201);
  assert.equal(enroll.body.success, true);
  assert.equal(enroll.body.newCourse.id, courseId);
  assert.equal(enroll.body.newCourse.code, code);

  const duplicate = await requestJson(student, '/api/courses/enroll-by-code', {
    method: 'POST',
    body: {
      userId: student.id,
      code,
    },
  });
  assert.equal(duplicate.status, 400);
  assert.deepEqual(duplicate.body, { error: 'Already joined this instance' });

  const enrollments = await requestJson(student, `/api/courses/user/${student.id}/enrollments`);
  assert.equal(enrollments.status, 200);
  assert.ok(enrollments.body.some(course => course.id === courseId && course.code === code));

  const students = await requestJson(instructor, `/api/courses/${courseId}/students`);
  assert.equal(students.status, 200);
  assert.ok(students.body.some(row => row.id === student.id && row.role === 'student'));
});

test('enroll-by-code returns 404 for an unknown course code', async () => {
  const student = await createUser('student');

  const response = await requestJson(student, '/api/courses/enroll-by-code', {
    method: 'POST',
    body: {
      userId: student.id,
      code: uniqueValue('MISSING').toUpperCase(),
    },
  });

  assert.equal(response.status, 404);
  assert.deepEqual(response.body, { error: 'Join code not found' });
});

test('course owner can unenroll a student from a course', async () => {
  const instructor = await createUser('instructor');
  const student = await createUser('student');
  const classId = await createClassRecord();
  const code = uniqueValue('CS104').toUpperCase();
  const courseId = await createCourse({ instructor, classId, code });

  const enroll = await requestJson(student, '/api/courses/enroll-by-code', {
    method: 'POST',
    body: {
      userId: student.id,
      code,
    },
  });
  assert.equal(enroll.status, 201);

  const remove = await requestJson(instructor, `/api/courses/${courseId}/unenroll/${student.id}`, {
    method: 'DELETE',
  });
  assert.equal(remove.status, 200);
  assert.deepEqual(remove.body, { success: true });

  const students = await requestJson(instructor, `/api/courses/${courseId}/students`);
  assert.equal(students.status, 200);
  assert.ok(!students.body.some(row => row.id === student.id));
});

test('non-owner cannot delete a course, but owner can delete it', async () => {
  const instructor = await createUser('instructor');
  const otherInstructor = await createUser('instructor');
  const classId = await createClassRecord();
  const courseId = await createCourse({ instructor, classId });

  const forbidden = await requestJson(otherInstructor, `/api/courses/${courseId}`, {
    method: 'DELETE',
  });
  assert.equal(forbidden.status, 403);
  assert.deepEqual(forbidden.body, { error: 'Unauthorized to delete this instance' });

  const remove = await requestJson(instructor, `/api/courses/${courseId}`, {
    method: 'DELETE',
  });
  assert.equal(remove.status, 200);
  assert.deepEqual(remove.body, { success: true });

  const info = await requestJson(instructor, `/api/courses/${courseId}/info`);
  assert.equal(info.status, 404);
  assert.deepEqual(info.body, { error: 'Instance not found' });
});

async function addActivity(classId, title, mode, order) {
  const [result] = await db.query(
    `INSERT INTO pogil_activities (name, title, source_type, content_text, class_id, order_index)
     VALUES (?, ?, 'local', ?, ?, ?)`,
    [uniqueValue('act'), title, `\\title{${title}}\n\\mode{${mode}}\n`, classId, order]
  );
  return result.insertId;
}

async function addRun(courseId, activityId, groupNumber, students, fields = {}) {
  const row = { course_id: courseId, activity_id: activityId, group_number: groupNumber, ...fields };
  const [result] = await db.query('INSERT INTO activity_instances SET ?', [row]);
  for (const student of students) {
    await db.query(
      'INSERT INTO group_members (activity_instance_id, student_id, role) VALUES (?, ?, ?)',
      [result.insertId, student.id, 'analyst']
    );
  }
  return result.insertId;
}

test('the class pages show staff the counts and students only their own work', async () => {
  const instructor = await createUser('instructor');
  const outsider = await createUser('student');
  const colleague = await createUser('instructor');
  const [ana, ben] = [await createUser('student'), await createUser('student')];
  const classId = await createClassRecord();
  const courseId = await createCourse({ instructor, classId });
  for (const s of [ana, ben, colleague]) {
    await db.query('INSERT INTO course_enrollments (course_id, student_id) VALUES (?, ?)', [courseId, s.id]);
  }

  const group = await addActivity(classId, 'Loops', 'group', 1);
  const quiz = await addActivity(classId, 'Quiz', 'test', 2);
  const practice = await addActivity(classId, 'Practice', 'practice', 3);
  const unused = await addActivity(classId, 'Not set up', 'group', 4);
  const hidden = await addActivity(classId, 'Hidden', 'group', 5);

  const groupRun = await addRun(courseId, group, 4, [ana, ben],
    { progress_status: 'in_progress', completed_groups: 2, total_groups: 5 });
  await addRun(courseId, group, 0, [instructor], { progress_status: 'completed' }); // sandbox: not counted
  const handedIn = { progress_status: 'completed', submitted_at: '2026-12-01 10:00:00', points_earned: 9, points_possible: 10 };
  await addRun(courseId, quiz, 1, [ana], { ...handedIn, review_complete: 1 });
  await addRun(courseId, quiz, 2, [ben], handedIn);
  await addRun(courseId, practice, 1, [ana], handedIn);
  await addRun(courseId, hidden, 1, [ana], { hidden: 1 });

  const mine = await requestJson(instructor, '/api/courses/mine');
  assert.equal(mine.status, 200);
  assert.equal(mine.body.length, 1);
  assert.equal(mine.body[0].my_role, 'instructor');
  assert.equal(mine.body[0].student_count, 2);
  assert.equal(mine.body[0].to_review, 1, 'neither reviewed nor practice work waits for review');
  assert.equal(mine.body[0].can_edit, true);

  const staff = await requestJson(instructor, `/api/courses/${courseId}/overview`);
  assert.equal(staff.status, 200);
  assert.equal(staff.body.course.can_research, true);
  const joined = await requestJson(colleague, `/api/courses/${courseId}/overview`);
  assert.equal(joined.body.course.my_role, 'instructor');
  assert.equal(joined.body.course.can_research, false, 'research stays with the people who own the class');
  const staffRow = (id) => staff.body.activities.find((a) => a.activity_id === id);
  assert.equal(staff.body.activities.length, 5);
  assert.equal(staffRow(group).counts.runs, 1);
  assert.equal(staffRow(group).counts.working, 1);
  assert.equal(staffRow(group).counts.finished, 0);
  assert.equal(staffRow(quiz).counts.submitted, 2);
  assert.equal(staffRow(quiz).counts.to_review, 1);
  assert.equal(staffRow(practice).authored_mode, 'practice');
  assert.equal(staffRow(practice).counts.to_review, 0);
  assert.equal(staffRow(unused).counts, null);
  assert.equal(staffRow(hidden).hidden, true);

  const anaMine = await requestJson(ana, '/api/courses/mine');
  assert.equal(anaMine.body[0].my_role, 'student');
  for (const field of ['code', 'student_count', 'to_review', 'can_edit']) {
    assert.ok(!(field in anaMine.body[0]), `${field} is only for staff`);
  }

  const anaView = await requestJson(ana, `/api/courses/${courseId}/overview`);
  assert.deepEqual(anaView.body.activities.map((a) => a.title), ['Loops', 'Quiz', 'Practice']);
  assert.ok(!('can_research' in anaView.body.course));
  const loops = anaView.body.activities[0];
  assert.equal(loops.instance_id, groupRun);
  assert.equal(loops.student_status, 'in_progress');
  assert.deepEqual(
    [loops.run.group_number, loops.run.members, loops.run.role, loops.run.completed_groups, loops.run.total_groups],
    [4, 2, 'analyst', 2, 5]
  );
  assert.ok(!('counts' in loops));
  assert.deepEqual(anaView.body.activities[1].run.score, { earned: 9, possible: 10 });

  const benView = await requestJson(ben, `/api/courses/${courseId}/overview`);
  const benQuiz = benView.body.activities.find((a) => a.activity_id === quiz);
  assert.equal(benQuiz.run.submitted, true);
  assert.deepEqual([benQuiz.run.score, benQuiz.run.reviewed], [{ earned: 9, possible: 10 }, false], 'the first grade, before the review');
  assert.equal(anaView.body.activities[1].run.reviewed, true);

  assert.deepEqual((await requestJson(outsider, '/api/courses/mine')).body, []);
  assert.equal((await requestJson(outsider, `/api/courses/${courseId}/overview`)).status, 403);
});
