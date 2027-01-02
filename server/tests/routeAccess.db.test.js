'use strict';

// Who may read and change courses, runs, groups, responses, users and classes:
// no login 401, the wrong user 403, the right user still gets the data.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const db = require('../db');

process.env.OPENAI_API_KEY = process.env.OPENAI_API_KEY || 'test-key';

const PREFIX = `access-${process.pid}-${Date.now()}`;
const ids = { users: [], classes: [], courses: [], activities: [], instances: [] };
let seq = 0;
let server;
let baseUrl;
let currentUser = null;
const w = {}; // the people, courses, and runs used below

async function insert(kind, table, row) {
  const [result] = await db.query(`INSERT INTO ${table} SET ?`, [row]);
  ids[kind].push(result.insertId);
  return result.insertId;
}

async function user(role, domain = 'example.com') {
  seq += 1;
  const email = `${PREFIX}-${seq}@${domain}`;
  const id = await insert('users', 'users', { name: `${role} ${seq}`, email, password_hash: 'not-used', role });
  return { id, role, email, name: `${role} ${seq}` };
}

async function courseWithRun({ instructorId, demo = 0 }) {
  seq += 1;
  const classId = await insert('classes', 'pogil_classes', { name: `${PREFIX}-class-${seq}`, demo_mode: demo });
  const courseId = await insert('courses', 'courses', {
    name: `${PREFIX}-course-${seq}`, code: `${PREFIX}-${seq}`, section: 'A', semester: 'fall', year: 2026,
    instructor_id: instructorId, class_id: classId,
  });
  const activityId = await insert('activities', 'pogil_activities', {
    name: `${PREFIX}-activity-${seq}`, title: 'Loops', class_id: classId, created_by: instructorId,
    source_type: 'local', content_text: '\\title{Loops}\n\\questiongroup{One}\n\\question{Why?}\n\\endquestion\n\\endquestiongroup',
  });
  const instanceId = await insert('instances', 'activity_instances', {
    activity_id: activityId, course_id: courseId, group_number: 1,
  });
  return { classId, courseId, activityId, instanceId };
}

const enroll = (courseId, u) =>
  db.query('INSERT INTO course_enrollments (course_id, student_id) VALUES (?, ?)', [courseId, u.id]);
const join = (instanceId, u) =>
  db.query('INSERT INTO group_members (activity_instance_id, student_id) VALUES (?, ?)', [instanceId, u.id]);

async function call(as, method, path, body) {
  currentUser = as;
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Connection: 'close' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, body: json };
}

/** Each [who, expected status]; 'ok' means any 2xx. */
async function expectStatuses(method, path, body, cases) {
  for (const [label, as, expected] of cases) {
    const { status } = await call(as, method, path, body);
    const good = expected === 'ok' ? status >= 200 && status < 300 : status === expected;
    assert.ok(good, `${method} ${path} as ${label}: expected ${expected}, got ${status}`);
  }
}

test.before(async () => {
  await db.query(`CREATE TABLE IF NOT EXISTS group_members (
    id INT AUTO_INCREMENT PRIMARY KEY, activity_instance_id INT NOT NULL, student_id INT NOT NULL,
    role VARCHAR(32) DEFAULT NULL, connected TINYINT(1) NOT NULL DEFAULT 0, last_heartbeat DATETIME NULL,
    UNIQUE KEY uniq_group_member (activity_instance_id, student_id))`);
  await db.query(`CREATE TABLE IF NOT EXISTS responses (
    id INT AUTO_INCREMENT PRIMARY KEY, activity_instance_id INT NOT NULL, question_id VARCHAR(64) NOT NULL,
    submit_id CHAR(36) NULL, response_type VARCHAR(32) NOT NULL DEFAULT 'text', response MEDIUMTEXT NULL,
    answered_by_user_id INT NULL, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    KEY idx_resp_instance_qid (activity_instance_id, question_id, id))`);
  await db.query(`CREATE TABLE IF NOT EXISTS response_drafts (
    id INT AUTO_INCREMENT PRIMARY KEY, activity_instance_id INT NOT NULL, question_id VARCHAR(64) NOT NULL,
    response_type VARCHAR(32) NOT NULL DEFAULT 'text', response MEDIUMTEXT NULL, answered_by_user_id INT NOT NULL,
    updated_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY uniq_draft (activity_instance_id, question_id))`);

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { if (currentUser) req.user = currentUser; next(); });
  app.use('/api/courses', require('../courses/routes'));
  app.use('/api/classes', require('../classes/routes'));
  app.use('/api/users', require('../users/routes'));
  app.use('/api/groups', require('../groups/routes'));
  app.use('/api/responses', require('../responses/routes'));
  app.use('/api/activities', require('../activities/routes'));
  app.use('/api/activity-instances', require('../activity_instances/routes'));
  app.use('/api/ai', require('../ai/routes'));
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  w.root = await user('root');
  w.creator = await user('creator');
  w.teacher = await user('instructor');
  w.otherTeacher = await user('instructor');
  w.member = await user('student');
  w.classmate = await user('student'); // in the course, not in the group
  w.stranger = await user('student');
  w.guestStudent = await user('student', 'colearn-ai.demo');
  w.guestCreator = await user('creator', 'colearn-ai.demo');
  w.guestTeacher = await user('instructor', 'colearn-ai.demo');

  w.real = await courseWithRun({ instructorId: w.teacher.id });
  w.demo = await courseWithRun({ instructorId: w.teacher.id, demo: 1 });
  await enroll(w.real.courseId, w.member);
  await enroll(w.real.courseId, w.classmate);
  await join(w.real.instanceId, w.member);
  await enroll(w.demo.courseId, w.guestStudent);
});

test.after(async () => {
  server?.closeAllConnections?.();
  if (server) await new Promise((resolve) => server.close(resolve));
  const [runs] = ids.courses.length
    ? await db.query('SELECT id FROM activity_instances WHERE course_id IN (?)', [ids.courses])
    : [[]];
  const instanceIds = [...new Set([...ids.instances, ...runs.map((r) => r.id)])];
  if (instanceIds.length) {
    for (const table of ['response_drafts', 'responses', 'group_members']) {
      await db.query(`DELETE FROM ${table} WHERE activity_instance_id IN (?)`, [instanceIds]);
    }
    await db.query('DELETE FROM activity_instances WHERE id IN (?)', [instanceIds]);
  }
  if (ids.courses.length) {
    await db.query('DELETE FROM course_enrollments WHERE course_id IN (?)', [ids.courses]);
    await db.query('DELETE FROM courses WHERE id IN (?)', [ids.courses]);
  }
  if (ids.activities.length) await db.query('DELETE FROM pogil_activities WHERE id IN (?)', [ids.activities]);
  if (ids.classes.length) await db.query('DELETE FROM pogil_classes WHERE id IN (?)', [ids.classes]);
  if (ids.users.length) await db.query('DELETE FROM users WHERE id IN (?)', [ids.users]);
  await db.end();
});

test('course rosters and results are for the people who run the course', async () => {
  for (const page of ['students', 'test-results', 'hw-results', 'progress']) {
    await expectStatuses('GET', `/api/courses/${w.real.courseId}/${page}`, undefined, [
      ['nobody', null, 401],
      ['a student in the course', w.member, 403],
      ['another instructor', w.otherTeacher, 403],
      ['a demo creator', w.guestCreator, 403],
      ['the instructor', w.teacher, 'ok'],
      ['a creator', w.creator, 'ok'],
      ['root', w.root, 'ok'],
    ]);
  }
  const roster = await call(w.teacher, 'GET', `/api/courses/${w.real.courseId}/students`);
  const listed = JSON.stringify(roster.body);
  assert.ok(listed.includes(w.member.email) && listed.includes(w.classmate.email));
});

test('course pages are for its students and instructors', async () => {
  for (const page of ['info', 'activities']) {
    await expectStatuses('GET', `/api/courses/${w.real.courseId}/${page}`, undefined, [
      ['nobody', null, 401],
      ['a student in no course', w.stranger, 403],
      ['a student in the course', w.member, 'ok'],
      ['the instructor', w.teacher, 'ok'],
    ]);
  }
});

test('students can list and join courses only for themselves', async () => {
  for (const base of ['/api/courses', '/api/classes']) {
    await expectStatuses('GET', `${base}/user/${w.member.id}/enrollments`, undefined, [
      ['nobody', null, 401],
      ['another student', w.stranger, 403],
      ['the student', w.member, 'ok'],
      ['root', w.root, 'ok'],
    ]);
  }
  const code = `${PREFIX}-${w.real.courseId}`;
  await expectStatuses('POST', '/api/courses/enroll-by-code', { userId: w.member.id, code }, [
    ['nobody', null, 401],
    ['another student', w.stranger, 403],
  ]);
});

test('only the people who run a course can change its students', async () => {
  const path = `/api/courses/${w.real.courseId}/unenroll/${w.classmate.id}`;
  await expectStatuses('DELETE', path, undefined, [
    ['nobody', null, 401],
    ['a student', w.member, 403],
    ['another instructor', w.otherTeacher, 403],
  ]);
  const [[{ n }]] = await db.query(
    'SELECT COUNT(*) AS n FROM course_enrollments WHERE course_id = ? AND student_id = ?',
    [w.real.courseId, w.classmate.id]
  );
  assert.equal(Number(n), 1);
  await expectStatuses('POST', '/api/courses', {}, [['nobody', null, 401], ['a student', w.member, 403]]);
});

test('a run can be read by its group and its instructor', async () => {
  const run = w.real.instanceId;
  for (const path of [
    `/api/activity-instances/${run}`,
    `/api/activity-instances/${run}/responses`,
    `/api/activity-instances/${run}/groups`,
    `/api/responses/${run}`,
    `/api/groups/instance/${run}`,
  ]) {
    await expectStatuses('GET', path, undefined, [
      ['nobody', null, 401],
      ['a classmate in another group', w.classmate, 403],
      ['another instructor', w.otherTeacher, 403],
      ['a demo creator', w.guestCreator, 403],
      ['a group member', w.member, 'ok'],
      ['the instructor', w.teacher, 'ok'],
      ['a creator', w.creator, 'ok'],
    ]);
  }
});

test('answers can be saved only by the group, each as themselves', async () => {
  const draft = (u) => ({ instanceId: w.real.instanceId, questionId: '1a', responseText: 'mine', answeredBy: u.id });
  await expectStatuses('POST', '/api/responses', draft(w.member), [
    ['nobody', null, 401],
    ['a classmate in another group', w.classmate, 403],
    ['a group member', w.member, 'ok'],
  ]);
  // A second run id in the body does not get around the check.
  const other = { ...draft(w.stranger), activity_instance_id: w.real.instanceId, instanceId: undefined };
  await expectStatuses('POST', '/api/responses', other, [['a stranger', w.stranger, 403]]);
  await expectStatuses('POST', '/api/responses', draft(w.classmate), [['a member as someone else', w.member, 403]]);
  await expectStatuses('POST', '/api/ai/evaluate-response', { ...draft(w.stranger), studentAnswer: 'x' }, [
    ['nobody', null, 401],
    ['a stranger', w.stranger, 403],
  ]);
});

test('students cannot run staff actions on their own run', async () => {
  const run = w.real.instanceId;
  for (const [method, path] of [
    ['DELETE', `/api/activity-instances/${run}`],
    ['DELETE', `/api/activity-instances/${run}/responses`],
    ['POST', `/api/activity-instances/${run}/reopen`],
    ['POST', `/api/activity-instances/${run}/test-settings`],
    ['POST', `/api/activity-instances/${run}/force-advance`],
    ['GET', `/api/activity-instances/${run}/enrolled-students`],
    ['GET', `/api/activity-instances/by-activity/${w.real.courseId}/${w.real.activityId}`],
    ['GET', `/api/groups/${w.real.activityId}/${w.real.courseId}/available-students`],
    ['POST', `/api/groups/${run}/add-member`],
    ['DELETE', `/api/groups/${run}/remove/${w.member.id}`],
  ]) {
    await expectStatuses(method, path, method === 'POST' ? {} : undefined, [
      ['nobody', null, 401],
      ['a group member', w.member, 403],
      ['another instructor', w.otherTeacher, 403],
    ]);
  }
  await expectStatuses('GET', `/api/activity-instances/by-activity/${w.real.courseId}/${w.real.activityId}`, undefined, [
    ['the instructor', w.teacher, 'ok'],
  ]);
});

test('users see themselves; group members see only each other\'s names', async () => {
  const path = `/api/users/${w.member.id}`;
  await expectStatuses('GET', path, undefined, [
    ['nobody', null, 401],
    ['a stranger', w.stranger, 403],
    ['a demo creator', w.guestCreator, 403],
  ]);
  assert.equal((await call(w.member, 'GET', path)).body.email, w.member.email);
  assert.equal((await call(w.teacher, 'GET', path)).body.email, w.member.email);

  await join(w.real.instanceId, w.classmate);
  try {
    const mate = await call(w.classmate, 'GET', path);
    assert.equal(mate.status, 200);
    assert.deepEqual(Object.keys(mate.body).sort(), ['id', 'name']);
  } finally {
    await db.query('DELETE FROM group_members WHERE activity_instance_id = ? AND student_id = ?', [
      w.real.instanceId, w.classmate.id,
    ]);
  }
  await expectStatuses('GET', '/api/users/admin/users', undefined, [
    ['nobody', null, 401], ['an instructor', w.teacher, 403], ['root', w.root, 'ok'],
  ]);
});

test('classes and activity source are for staff; the class list shows others only names', async () => {
  for (const as of [null, w.member, w.guestCreator]) {
    const list = await call(as, 'GET', '/api/classes');
    assert.equal(list.status, 200);
    const row = list.body.find((c) => c.id === w.real.classId);
    assert.deepEqual(Object.keys(row).sort(), ['id', 'name']);
  }
  const full = await call(w.teacher, 'GET', '/api/classes');
  assert.ok('demo_mode' in full.body.find((c) => c.id === w.real.classId));

  for (const path of [
    `/api/classes/${w.real.classId}/activities`,
    `/api/classes/${w.real.classId}/creator-draft/${w.real.activityId}/question-names`,
    `/api/activities/${w.real.activityId}/source`,
  ]) {
    await expectStatuses('GET', path, undefined, [
      ['nobody', null, 401],
      ['a student', w.member, 403],
      ['a demo creator', w.guestCreator, 403],
      ['an instructor', w.teacher, 'ok'],
      ['a creator', w.creator, 'ok'],
    ]);
  }
  await expectStatuses('DELETE', `/api/classes/${w.real.classId}`, undefined, [
    ['nobody', null, 401], ['a student', w.member, 403], ['an instructor', w.teacher, 403],
    ['a demo creator', w.guestCreator, 403],
  ]);
});

test('demo guests keep the demo classes', async () => {
  for (const path of ['activities', `creator-draft/${w.demo.activityId}/question-names`]) {
    await expectStatuses('GET', `/api/classes/${w.demo.classId}/${path}`, undefined, [
      ['a demo creator', w.guestCreator, 'ok'],
    ]);
  }
  // A demo class id does not open an activity from another class.
  await expectStatuses(
    'GET',
    `/api/classes/${w.demo.classId}/creator-draft/${w.real.activityId}/question-names`,
    undefined,
    [['a demo creator', w.guestCreator, 404]]
  );
  await expectStatuses('GET', `/api/courses/${w.demo.courseId}/progress`, undefined, [
    ['a demo instructor', w.guestTeacher, 'ok'], ['a demo student', w.guestStudent, 403],
  ]);

  const joinPath = `/api/groups/${w.demo.activityId}/${w.demo.courseId}/smart-add`;
  await expectStatuses('POST', joinPath, { studentId: w.guestStudent.id }, [
    ['nobody', null, 401], ['a stranger', w.stranger, 403], ['the demo student', w.guestStudent, 'ok'],
  ]);
  // In a real course only an instructor places students.
  await expectStatuses(
    'POST',
    `/api/groups/${w.real.activityId}/${w.real.courseId}/smart-add`,
    { studentId: w.classmate.id },
    [['a student in the course', w.classmate, 403], ['the instructor', w.teacher, 'ok']]
  );
});

test('ids that are not numbers are refused', async () => {
  await expectStatuses('GET', `/api/responses/${w.real.instanceId}abc`, undefined, [
    ['a student', w.stranger, 400], ['the instructor', w.teacher, 400],
  ]);
});
