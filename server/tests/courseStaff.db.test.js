'use strict';

// Who helps teach a class (courses/staff.js, migration 033): what a
// co-instructor and a TA may do there, that it counts in that class only, and
// who may change the list.

const assert = require('node:assert/strict');
const http = require('node:http');
const test = require('node:test');
const express = require('express');

process.env.OPENAI_API_KEY = process.env.OPENAI_API_KEY || 'test-key';

const db = require('../db');
const { runAccess } = require('../middleware/access');
const { studentView } = require('../courses/testStudent');

const tag = `staff-${process.pid}-${Date.now()}`;
const people = {};
const ids = {};
let base;
let server;

async function call(who, method, route, body, headers = {}) {
  const res = await fetch(`${base}/api/${route}`, {
    method,
    headers: { 'content-type': 'application/json', connection: 'close', 'x-test-user': String(people[who].id), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}
const status = async (...args) => (await call(...args)).status;
const staffPath = (id = '') => `courses/${ids.course}/staff${id && `/${id}`}`;
const appoint = (who, role) =>
  db.query('REPLACE INTO course_staff (course_id, user_id, role) VALUES (?, ?, ?)', [ids.course, people[who].id, role]);

async function addUser(name, role) {
  const email = `${name}-${tag}@example.com`;
  const [r] = await db.query('INSERT INTO users (name, email, password_hash, role) VALUES (?, ?, ?, ?)', [name, email, 'x', role]);
  people[name] = { id: r.insertId, name, email, role };
}

async function addActivity(title, mode, order) {
  const [r] = await db.query(
    `INSERT INTO pogil_activities (name, title, source_type, content_text, class_id, order_index) VALUES (?, ?, 'local', ?, ?, ?)`,
    [`${title}-${tag}`, title, `\\title{${title}}\n\\mode{${mode}}\n\\questiongroup{One}\n\\question{Why?}\n\\textresponse{3}\n\\endquestion\n\\endquestiongroup\n`, ids.cls, order]
  );
  return r.insertId;
}

async function addRun(courseId, activityId, number, student, fields = {}) {
  const [r] = await db.query('INSERT INTO activity_instances SET ?', [{
    course_id: courseId, activity_id: activityId, group_number: number, status: 'in_progress', active_rotation_mode: 'submit', ...fields,
  }]);
  await db.query('INSERT INTO group_members (activity_instance_id, student_id) VALUES (?, ?)', [r.insertId, people[student].id]);
  return r.insertId;
}

test.before(async () => {
  for (const [name, role] of [
    ['teacher', 'instructor'], ['colleague', 'instructor'], ['joiner', 'instructor'], ['creator', 'creator'],
    ['ana', 'student'], ['ben', 'student'], ['tara', 'student'], ['cole', 'student'], ['new', 'student'],
  ]) await addUser(name, role);
  ids.cls = (await db.query('INSERT INTO pogil_classes (name, created_by) VALUES (?, ?)', [tag, people.creator.id]))[0].insertId;
  const addCourse = async (n) => (await db.query(
    `INSERT INTO courses (name, code, section, semester, year, instructor_id, class_id) VALUES (?, ?, '1', 'fall', 2026, ?, ?)`,
    [`${tag}-${n}`, `${tag}-${n}`.slice(-40), people.teacher.id, ids.cls]
  ))[0].insertId;
  ids.course = await addCourse(1);
  ids.other = await addCourse(2);
  const enroll = (course, who) => db.query('INSERT INTO course_enrollments (course_id, student_id) VALUES (?, ?)', [course, people[who].id]);
  for (const who of ['ana', 'ben', 'joiner']) await enroll(ids.course, who);
  await enroll(ids.other, 'tara'); // a TA here, a student there
  ids.loops = await addActivity('Loops', 'group', 1);
  ids.quiz = await addActivity('Quiz', 'test', 2);
  ids.later = await addActivity('Later', 'group', 3);
  ids.run = await addRun(ids.course, ids.loops, 1, 'ana');
  ids.handedIn = await addRun(ids.course, ids.quiz, 1, 'ana', { submitted_at: '2026-10-01 10:00:00' });
  ids.otherRun = await addRun(ids.other, ids.loops, 1, 'tara');
  ids.strangeRun = await addRun(ids.other, ids.loops, 2, 'ben');
  await appoint('tara', 'ta');
  await appoint('cole', 'co-instructor');

  const app = express();
  app.use(express.json());
  app.use(async (req, _res, next) => {
    const [[user]] = await db.query('SELECT id, name, email, role FROM users WHERE id = ?', [req.get('x-test-user')]);
    req.user = user;
    next();
  });
  app.use('/api', studentView);
  for (const [path, dir] of [
    ['courses', 'courses'], ['users', 'users'], ['groups', 'groups'], ['responses', 'responses'], ['classes', 'classes'],
    ['activities', 'activities'], ['activity-instances', 'activity_instances'], ['ai-models', 'ai_models'], ['research', 'research'],
  ]) app.use(`/api/${path}`, require(`../${dir}/routes`));
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  server?.closeAllConnections?.();
  if (server) await new Promise((resolve) => server.close(resolve));
  const courses = [ids.course, ids.other];
  const [runs] = await db.query('SELECT id FROM activity_instances WHERE course_id IN (?)', [courses]);
  if (runs.length) {
    for (const table of ['response_drafts', 'responses', 'group_members']) {
      await db.query(`DELETE FROM ${table} WHERE activity_instance_id IN (?)`, [runs.map((r) => r.id)]);
    }
    await db.query('DELETE FROM activity_instances WHERE course_id IN (?)', [courses]);
  }
  await db.query('DELETE FROM users WHERE id IN (SELECT user_id FROM test_students WHERE course_id IN (?))', [courses]);
  await db.query('DELETE FROM course_enrollments WHERE course_id IN (?)', [courses]);
  await db.query('DELETE FROM courses WHERE id IN (?)', [courses]);
  await db.query('DELETE FROM pogil_activities WHERE class_id = ?', [ids.cls]);
  await db.query('DELETE FROM pogil_classes WHERE id = ?', [ids.cls]);
  await db.query('DELETE FROM users WHERE id IN (?)', [Object.values(people).map((p) => p.id)]);
  await db.end();
});

const NEW_DATE = { due_at: '2040-01-01T10:00:00Z' };

test('a TA sees the class and its work, and runs and grades it', async () => {
  const allowed = [
    ['GET', `courses/${ids.course}/students`], ['GET', `courses/${ids.course}/progress`],
    ['GET', `courses/${ids.course}/test-results`], ['GET', `courses/${ids.course}/hw-results`],
    ['GET', `courses/${ids.course}/activities/${ids.loops}/settings`], ['GET', staffPath()],
    ['GET', `activity-instances/by-activity/${ids.course}/${ids.loops}`],
    ['GET', `activity-instances/${ids.run}`], ['GET', `activity-instances/${ids.run}/responses`],
    ['GET', `groups/instance/${ids.run}`], ['GET', `groups/${ids.loops}/${ids.course}/available-students`],
    ['GET', `ai-models/${ids.course}/${ids.loops}`], ['GET', `activities/${ids.quiz}/source`], ['GET', `users/${people.ana.id}`],
    ['POST', `activity-instances/by-activity/${ids.course}/${ids.loops}/timer-pause`, { paused: true }],
    ['POST', `activity-instances/by-activity/${ids.course}/${ids.loops}/active-rotation-mode`, { mode: 'group' }],
    ['POST', `activity-instances/${ids.run}/reopen-ended`, { minutes: 10 }],
    ['POST', `activity-instances/${ids.handedIn}/mark-reviewed`],
    ['POST', `groups/${ids.run}/add-member`, { studentId: people.ben.id }],
  ];
  for (const [method, route, body] of allowed) {
    const result = await call('tara', method, route, body);
    assert.ok(result.status < 300, `${method} ${route}: ${result.status} ${JSON.stringify(result.body)}`);
  }
  assert.equal((await call('tara', 'GET', `activity-instances/${ids.run}/my-role`)).body.role, 'ta');
  assert.equal((await call('ana', 'GET', `activity-instances/${ids.run}/my-role`)).body.role, null);
});

test('a TA cannot change the class, its schedule, its students or its staff, or delete work', async () => {
  const refused = [
    ['PUT', `courses/${ids.course}`, { name: 'x', code: 'x', section: '1', semester: 'fall', year: 2026 }],
    ['DELETE', `courses/${ids.course}`],
    ['POST', `courses/${ids.course}/students`, { students: [{ name: 'X', email: `x-${tag}@example.com`, password: 'x' }] }],
    ['DELETE', `courses/${ids.course}/unenroll/${people.ben.id}`],
    ['PUT', `courses/${ids.course}/activities/${ids.loops}/hidden`, { hidden: true }],
    ['PUT', `courses/${ids.course}/activities/${ids.loops}/settings`, NEW_DATE],
    ['POST', `courses/${ids.course}/units`, { name: 'Week 1' }],
    ['POST', staffPath(), { email: people.new.email, role: 'ta' }],
    ['PUT', staffPath(people.tara.id), { role: 'co-instructor' }],
    ['DELETE', staffPath(people.cole.id)],
    ['DELETE', `activity-instances/${ids.run}`], ['DELETE', `activity-instances/${ids.run}/responses`],
    ['POST', `activity-instances/${ids.handedIn}/reopen`, { minutes: 5 }],
    ['POST', `activity-instances/${ids.handedIn}/test-settings`, {}],
    ['PATCH', `activity-instances/${ids.run}/assignment-due-at`, { assignmentDueAt: NEW_DATE.due_at }],
    ['POST', 'activity-instances/setup-groups', { courseId: ids.course, activityId: ids.later, groups: [] }],
    ['PUT', `ai-models/${ids.course}/${ids.loops}`, { model: 'x' }],
    ['PUT', `activities/${ids.loops}/source`, { content: 'x' }],
    ['GET', 'activities'], ['GET', 'research/courses'],
  ];
  for (const [method, route, body] of refused) {
    assert.equal(await status('tara', method, route, body), 403, `${method} ${route}`);
  }
});

test('the role counts in that class only', async () => {
  assert.equal((await call('tara', 'GET', `courses/${ids.other}/overview`)).body.course.my_role, 'student');
  assert.equal(await status('tara', 'GET', `courses/${ids.other}/students`), 403);
  assert.equal(await runAccess(people.tara, ids.otherRun), 'member');
  assert.equal(await runAccess(people.tara, ids.strangeRun), 'none');
  assert.equal(await status('cole', 'GET', `courses/${ids.other}/overview`), 403);
  // Naming a run of each class in one request does not carry the role over.
  assert.equal(await status('tara', 'POST', 'responses/draft', {
    instanceId: ids.otherRun, activity_instance_id: ids.run, answered_by_user_id: people.ben.id, question_id: '1a', response: 'x',
  }), 403);
  // An instructor's account that is a TA here is no more than that here.
  await appoint('colleague', 'ta');
  assert.equal(await status('colleague', 'GET', `courses/${ids.course}/students`), 200);
  assert.equal(await status('colleague', 'PUT', `courses/${ids.course}/activities/${ids.loops}/hidden`, { hidden: true }), 403);
  assert.equal(await status('colleague', 'DELETE', `activity-instances/${ids.run}`), 403);
  await db.query('DELETE FROM course_staff WHERE user_id = ?', [people.colleague.id]);
});

test('class pages say what each person may do', async () => {
  const part = async (who) => {
    const { my_role, can_manage, can_edit, can_staff, can_research, code } = (await call(who, 'GET', `courses/${ids.course}/overview`)).body.course;
    return { my_role, can_manage, can_edit, can_staff, can_research, code: !!code };
  };
  const full = { my_role: 'instructor', can_manage: true, can_edit: true, can_staff: true, can_research: true, code: true };
  assert.deepEqual(await part('teacher'), full);
  assert.deepEqual(await part('creator'), full);
  assert.deepEqual(await part('cole'), { ...full, my_role: 'co-instructor', can_staff: false, can_research: false });
  assert.deepEqual(await part('tara'), { ...full, my_role: 'ta', can_manage: false, can_edit: false, can_staff: false, can_research: false });
  assert.deepEqual(await part('joiner'), { ...full, can_edit: false, can_staff: false, can_research: false });
  assert.equal((await part('ana')).my_role, 'student');

  const mine = (await call('tara', 'GET', 'courses/mine')).body;
  assert.deepEqual(mine.map((c) => [c.id, c.my_role]).sort((a, b) => a[0] - b[0]), [[ids.course, 'ta'], [ids.other, 'student']]);
  // Work that is not set up yet is there for a TA, not for a student.
  const seen = async (who) => (await call(who, 'GET', `courses/${ids.course}/overview`)).body.activities.map((a) => a.title);
  assert.ok((await seen('tara')).includes('Later'));
  assert.ok(!(await seen('ana')).includes('Later'));

  const launch = async (who, activity) => (await call(who, 'GET', `courses/${ids.course}/activities/${activity}/launch`)).body.destination;
  assert.equal(await launch('tara', ids.quiz), `/view-tests/${ids.course}/${ids.quiz}`);
  assert.equal(await launch('cole', ids.quiz), `/test-setup/${ids.course}/${ids.quiz}`);
});

test('a co-instructor changes the class, but not its staff, and cannot delete it', async () => {
  assert.equal(await status('cole', 'PUT', `courses/${ids.course}/activities/${ids.loops}/hidden`, { hidden: false }), 200);
  assert.equal(await status('cole', 'POST', `courses/${ids.course}/units`, { name: 'Week 1' }), 200);
  const { name, code } = (await call('cole', 'GET', `courses/${ids.course}/info`)).body;
  assert.equal(await status('cole', 'PUT', `courses/${ids.course}`, { name, code, section: '1', semester: 'fall', year: 2026 }), 200);
  assert.equal(await status('cole', 'DELETE', `courses/${ids.course}/unenroll/${people.new.id}`), 200);
  assert.equal(await status('cole', 'POST', staffPath(), { email: people.new.email, role: 'ta' }), 403);
  assert.equal(await status('cole', 'DELETE', staffPath(people.tara.id)), 403);
  assert.equal(await status('cole', 'DELETE', `courses/${ids.course}`), 403);
  // An instructor who only joined still cannot change the details.
  assert.equal(await status('joiner', 'PUT', `courses/${ids.course}`, { name, code, section: '1', semester: 'fall', year: 2026 }), 403);
});

test('a TA can view the class as a student', async () => {
  const headers = { 'x-view-as-student': String(ids.course) };
  assert.equal((await call('tara', 'GET', `courses/${ids.course}/overview`, null, headers)).body.course.my_role, 'student');
  assert.equal(await status('ana', 'GET', `courses/${ids.course}/overview`, null, headers), 403);
  assert.equal(await status('tara', 'GET', `courses/${ids.other}/overview`, null, { 'x-view-as-student': String(ids.other) }), 403);
});

test('the instructor keeps the list', async () => {
  const roles = (body) => Object.fromEntries(body.staff.map((p) => [p.name, p.role]));
  const first = await call('teacher', 'GET', staffPath());
  assert.deepEqual(roles(first.body), { teacher: 'instructor', cole: 'co-instructor', tara: 'ta', joiner: 'joined' });
  assert.equal(first.body.can_staff, true);

  const add = (email, role) => call('teacher', 'POST', staffPath(), { email, role });
  assert.equal((await add(`nobody-${tag}@example.com`, 'ta')).status, 404);
  assert.equal((await add(people.new.email, 'owner')).status, 400);
  assert.equal((await add(people.teacher.email, 'ta')).status, 409);
  assert.equal((await add(people.creator.email, 'ta')).status, 409);
  assert.match((await add(people.ana.email, 'ta')).body.error, /work in this class/);

  // Someone who only joined as a student stops being one.
  await db.query('INSERT INTO course_enrollments (course_id, student_id) VALUES (?, ?)', [ids.course, people.new.id]);
  assert.equal(roles((await add(people.new.email, 'ta')).body).new, 'ta');
  const students = async () => (await call('teacher', 'GET', `courses/${ids.course}/students`)).body.map((s) => s.name);
  assert.ok(!(await students()).includes('new'));
  const [[{ code }]] = await db.query('SELECT code FROM courses WHERE id = ?', [ids.course]);
  assert.equal(await status('new', 'POST', 'courses/enroll-by-code', { userId: people.new.id, code }), 400);
  const again = await call('teacher', 'POST', `courses/${ids.course}/students`, { students: [{ name: 'new', email: people.new.email, password: '' }] });
  assert.equal(again.body.results[0].status, 'staff');

  assert.equal(roles((await call('teacher', 'PUT', staffPath(people.new.id), { role: 'co-instructor' })).body).new, 'co-instructor');
  assert.equal(roles((await call('teacher', 'PUT', staffPath(people.joiner.id), { role: 'ta' })).body).joiner, 'ta');
  assert.equal(await status('joiner', 'PUT', `courses/${ids.course}/activities/${ids.loops}/hidden`, { hidden: true }), 403);
  assert.equal(await status('teacher', 'PUT', staffPath(people.ana.id), { role: 'ta' }), 404);

  for (const who of ['new', 'joiner']) {
    assert.equal(await status('teacher', 'DELETE', staffPath(people[who].id)), 200);
    assert.equal(await status(who, 'GET', `courses/${ids.course}/overview`), 403);
  }
  assert.equal(await status('teacher', 'DELETE', staffPath(people.teacher.id)), 404);
});
