'use strict';

// View as student (courses/testStudent.js, migration 030): who may use it, what
// the test student sees and can do, and that its work stays out of the class's.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const test = require('node:test');
const express = require('express');

const db = require('../db');
const { studentView } = require('../courses/testStudent');

const tag = `studentview-${process.pid}-${Date.now()}`;
const people = {};
const ids = {};
let base;
let server;

async function call(user, route, { as = ids.course, method = 'GET', body } = {}) {
  const res = await fetch(`${base}/api/${route}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(user ? { 'x-test-user': String(user.id) } : {}),
      ...(as ? { 'x-view-as-student': String(as) } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

async function addUser(name, role) {
  const email = `${name}-${tag}@example.com`;
  const [r] = await db.query('INSERT INTO users (name, email, password_hash, role) VALUES (?, ?, ?, ?)', [name, email, 'x', role]);
  people[name] = { id: r.insertId, name, email, role };
}

async function addActivity(title, mode) {
  const [r] = await db.query(
    `INSERT INTO pogil_activities (name, title, source_type, content_text, class_id, order_index) VALUES (?, ?, 'local', ?, ?, 1)`,
    [`${title}-${tag}`, title, `\\title{${title}}\n\\mode{${mode}}\n`, ids.cls]
  );
  return r.insertId;
}

const addRun = async (activityId, fields = {}) => (await db.query('INSERT INTO activity_instances SET ?', [{
  course_id: ids.course, activity_id: activityId, group_number: 1, status: 'in_progress', active_rotation_mode: 'submit', ...fields,
}]))[0].insertId;

const sandboxRuns = async () =>
  (await db.query('SELECT * FROM activity_instances WHERE course_id = ? AND group_number = 0 ORDER BY id', [ids.course]))[0];

test.before(async () => {
  await db.query('ALTER TABLE activity_instances ADD COLUMN IF NOT EXISTS sandbox_owner_id INT(11) DEFAULT NULL');
  const sql = fs.readFileSync(path.join(__dirname, '../../migrations/030_2026-12-26_add_test_students.sql'), 'utf8').replace(/^--.*$/gm, '');
  for (const statement of sql.split(';').map((s) => s.trim()).filter(Boolean)) await db.query(statement);

  await addUser('teacher', 'instructor');
  await addUser('stranger', 'instructor');
  await addUser('ana', 'student');
  ids.cls = (await db.query('INSERT INTO pogil_classes (name, created_by) VALUES (?, ?)', [tag, people.teacher.id]))[0].insertId;
  const addCourse = async (n) => (await db.query(
    `INSERT INTO courses (name, code, section, semester, year, instructor_id, class_id) VALUES (?, ?, '1', 'fall', 2026, ?, ?)`,
    [`${tag}-${n}`, `${tag}-${n}`.slice(-40), people.teacher.id, ids.cls]
  ))[0].insertId;
  ids.course = await addCourse(1);
  ids.other = await addCourse(2);
  await db.query('INSERT INTO course_enrollments (course_id, student_id) VALUES (?, ?)', [ids.course, people.ana.id]);

  ids.group = await addActivity('Loops', 'group');
  ids.quiz = await addActivity('Quiz', 'test');
  ids.hidden = await addActivity('Hidden', 'group');
  ids.unset = [];
  for (const mode of ['group', 'assignment', 'practice', 'test']) ids.unset.push(await addActivity(`Not set up: ${mode}`, mode));
  ids.play = await addActivity('Play', 'playground');
  ids.anaRun = await addRun(ids.group, { total_groups: 5, completed_groups: 3 });
  await db.query('INSERT INTO group_members (activity_instance_id, student_id, role) VALUES (?, ?, ?)', [ids.anaRun, people.ana.id, 'analyst']);
  ids.quizRun = await addRun(ids.quiz, {
    test_start_at: '2030-01-01 10:00:00', test_duration_minutes: 30, locked_before_start: 1, total_groups: 1, points_earned: 7,
  });
  await addRun(ids.hidden, { hidden: 1 });

  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.user = Object.values(people).find((p) => String(p.id) === req.headers['x-test-user']) || null;
    req.session = { userId: req.user?.id };
    next();
  });
  app.use('/api', studentView);
  app.use('/api/auth', require('../auth/routes'));
  app.use('/api/courses', require('../courses/routes'));
  app.use('/api/groups', require('../groups/routes'));
  app.use('/api/activity-instances', require('../activity_instances/routes'));
  server = http.createServer(app).listen(0, '127.0.0.1');
  await new Promise((resolve) => { server.once('listening', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  server?.closeAllConnections();
  await new Promise((resolve) => { server ? server.close(resolve) : resolve(); });
  const courses = [ids.course, ids.other];
  const [testers] = await db.query('SELECT user_id FROM test_students WHERE course_id IN (?)', [courses]);
  await db.query('DELETE FROM group_members WHERE activity_instance_id IN (SELECT id FROM activity_instances WHERE course_id IN (?))', [courses]);
  await db.query('DELETE FROM activity_instances WHERE course_id IN (?)', [courses]);
  await db.query('DELETE FROM course_enrollments WHERE course_id IN (?)', [courses]);
  await db.query('DELETE FROM courses WHERE id IN (?)', [courses]);
  await db.query('DELETE FROM pogil_activities WHERE class_id = ?', [ids.cls]);
  await db.query('DELETE FROM pogil_classes WHERE id = ?', [ids.cls]);
  await db.query('DELETE FROM users WHERE id IN (?)', [[...Object.values(people).map((p) => p.id), ...testers.map((t) => t.user_id), 0]]);
  await db.end();
});

test('only the people who run the class can view it as a student', async () => {
  for (const name of ['stranger', 'ana']) {
    assert.equal((await call(people[name], 'auth/whoami')).status, 403, name);
  }
  assert.equal((await call(null, 'auth/whoami')).status, 401);
  assert.equal((await call(people.teacher, 'auth/whoami', { as: 'abc' })).status, 403);

  // Two requests at once still make one test student.
  const [one, two] = await Promise.all([call(people.teacher, 'auth/whoami'), call(people.teacher, 'auth/whoami')]);
  assert.equal(one.status, 200);
  assert.equal(one.body.role, 'student');
  assert.equal(one.body.student_view.course_id, ids.course);
  assert.notEqual(one.body.id, people.teacher.id);
  assert.equal(one.body.id, two.body.id);
  ids.tester = one.body.id;

  assert.equal((await call(people.teacher, 'auth/whoami', { as: null })).body.id, people.teacher.id);
});

test('the test student has a student\'s access, to this class only', async () => {
  assert.equal((await call(people.teacher, `courses/${ids.course}/students`)).status, 403);
  assert.equal((await call(people.teacher, `courses/${ids.course}/progress`)).status, 403);
  assert.equal((await call(people.teacher, `courses/${ids.other}/overview`)).status, 403);
  const mine = await call(people.teacher, 'courses/mine');
  assert.deepEqual(mine.body.map((c) => [c.id, c.my_role]), [[ids.course, 'student']]);
  assert.ok(!('code' in mine.body[0]));
  const joins = await call(people.teacher, 'courses/enroll-by-code', { method: 'POST', body: { userId: ids.tester, code: 'any' } });
  assert.equal(joins.status, 403);
  const group = await call(people.teacher, `groups/${ids.group}/${ids.course}/smart-add`, { method: 'POST', body: { studentId: ids.tester } });
  assert.equal(group.status, 403);
});

test('it sees what students see, and its work stays its own', async () => {
  const look = async () => (await call(people.teacher, `courses/${ids.course}/overview`)).body.activities;
  const open = (id) => call(people.teacher, `courses/${ids.course}/activities/${id}/try`, { method: 'POST' });

  const before = await look();
  assert.deepEqual(before.map((a) => a.title).sort(), ['Loops', 'Play', 'Quiz']);
  assert.ok(before.every((a) => a.can_try && !a.instance_id && !('counts' in a)));
  const quiz = before.find((a) => a.activity_id === ids.quiz);
  assert.deepEqual([quiz.run.opens_at, quiz.run.minutes, quiz.run.submitted, quiz.run.score], ['2030-01-01 10:00:00', 30, false, null]);
  assert.equal(before.find((a) => a.activity_id === ids.group).run.completed_groups, 0, 'not the real group\'s progress');

  assert.equal((await open(ids.hidden)).status, 409);
  for (const id of ids.unset) assert.equal((await open(id)).status, 409);
  assert.equal((await open(999999999)).status, 404);

  const [first, again] = [await open(ids.group), await open(ids.group)];
  assert.equal(first.status, 200);
  assert.equal(first.body.instanceId, again.body.instanceId);
  assert.equal((await open(ids.play)).status, 200);
  assert.equal((await open(ids.quiz)).status, 200);

  const runs = await sandboxRuns();
  assert.equal(runs.length, 3);
  assert.ok(runs.every((r) => r.sandbox_owner_id === ids.tester && r.active_rotation_mode === 'sandbox' && r.active_student_id === ids.tester));
  const quizRun = runs.find((r) => r.activity_id === ids.quiz);
  assert.equal(quizRun.test_start_at, '2030-01-01 10:00:00');
  assert.equal(quizRun.locked_before_start, 1);
  assert.ok(!Number(quizRun.points_earned), 'settings are copied, not work');

  // The instructor moves the quiz: opening it again brings the new time.
  await db.query("UPDATE activity_instances SET test_start_at = '2030-02-02 09:00:00' WHERE id = ?", [ids.quizRun]);
  await open(ids.quiz);
  assert.equal((await sandboxRuns()).find((r) => r.activity_id === ids.quiz).test_start_at, '2030-02-02 09:00:00');

  await db.query("UPDATE activity_instances SET completed_groups = 5, progress_status = 'completed' WHERE id = ?", [first.body.instanceId]);
  const loops = (await look()).find((a) => a.activity_id === ids.group);
  assert.equal(loops.instance_id, first.body.instanceId);
  assert.equal(loops.student_status, 'complete');

  // Changing how the class's groups take turns leaves it a sandbox run.
  const turns = await call(people.teacher, `activity-instances/by-activity/${ids.course}/${ids.group}/active-rotation-mode`,
    { as: null, method: 'POST', body: { mode: 'group' } });
  assert.equal(turns.body.updated, 1);
  assert.ok((await sandboxRuns()).every((r) => r.active_rotation_mode === 'sandbox'));

  // Nothing of it reaches the instructor's or a real student's pages.
  const staff = (await call(people.teacher, `courses/${ids.course}/overview`, { as: null })).body;
  assert.equal(staff.course.student_count, 1);
  assert.equal(staff.activities.find((a) => a.activity_id === ids.group).counts.runs, 1);
  assert.equal(staff.activities.find((a) => a.activity_id === ids.play).counts, null);
  const roster = await call(people.teacher, `courses/${ids.course}/students`, { as: null });
  assert.ok(!JSON.stringify(roster.body).includes('Test Student'));
  const active = await call(people.teacher, `groups/${ids.group}/${ids.course}/active-students`, { as: null });
  assert.deepEqual(active.body.students.map((s) => s.id), [people.ana.id]);
  const ana = (await call(people.ana, `courses/${ids.course}/overview`, { as: null })).body.activities;
  assert.equal(ana.find((a) => a.activity_id === ids.group).instance_id, ids.anaRun);
  assert.ok(ana.every((a) => !('can_try' in a)));
  assert.deepEqual(ana.map((a) => a.title).sort(), ['Loops', 'Play', 'Quiz'], 'the same activities as the test student');
});

test('starting over clears only the test student\'s work', async () => {
  const refuse = [
    await call(people.teacher, `courses/${ids.course}/test-work`, { as: null, method: 'DELETE' }),
    await call(people.ana, `courses/${ids.course}/test-work`, { as: null, method: 'DELETE' }),
    await call(people.ana, `courses/${ids.course}/activities/${ids.play}/try`, { as: null, method: 'POST' }),
  ];
  assert.deepEqual(refuse.map((r) => r.status), [403, 403, 403]);

  const cleared = await call(people.teacher, `courses/${ids.course}/test-work`, { method: 'DELETE' });
  assert.deepEqual(cleared.body, { cleared: 3 });
  assert.equal((await sandboxRuns()).length, 0);
  const [[{ n }]] = await db.query('SELECT COUNT(*) AS n FROM activity_instances WHERE course_id = ?', [ids.course]);
  assert.equal(Number(n), 3, 'the class\'s own runs are untouched');
});

test('deleting the class deletes its test student', async () => {
  const tester = (await call(people.teacher, 'auth/whoami', { as: ids.other })).body.id;
  assert.equal((await call(people.teacher, `courses/${ids.other}`, { as: null, method: 'DELETE' })).status, 200);
  const [left] = await db.query('SELECT id FROM users WHERE id = ?', [tester]);
  assert.equal(left.length, 0);
});
