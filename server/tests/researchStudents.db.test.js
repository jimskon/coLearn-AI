'use strict';

// Students who are not part of the research on a class (research/participants.js,
// migration 034): nothing is computed before everyone was decided about, and a
// student who is left out takes every run they were in along, for research only.

const assert = require('node:assert/strict');
const http = require('node:http');
const test = require('node:test');
const express = require('express');

process.env.RESEARCH_ID_SECRET = process.env.RESEARCH_ID_SECRET || 'a-secret-for-tests-only';

const db = require('../db');
const { pseudonym } = require('../research/pseudonym');
const { loadResearchTrace } = require('../research/trace');

const tag = `consent-${process.pid}-${Date.now()}`;
const people = {};
const ids = {};
let base;
let server;

async function call(who, method, route, body) {
  const res = await fetch(`${base}/api/${route}`, {
    method,
    headers: { 'content-type': 'application/json', connection: 'close', 'x-test-user': String(people[who].id) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* CSV */ }
  return { status: res.status, body: json, text };
}
const students = async (courseId = ids.course, who = 'teacher') =>
  (await call(who, 'POST', 'research/students', { courseIds: [courseId] })).body.classes[0];
const save = (choices, who = 'teacher') =>
  call(who, 'PUT', 'research/students', { classes: [{ courseId: ids.course, ...choices }] });
const metrics = (courseIds = [ids.course], who = 'teacher') => call(who, 'POST', 'research/metrics', { courseIds });
const all = (...names) => names.map((n) => people[n].id);

async function addUser(name, role) {
  const email = `${name}-${tag}@example.com`;
  const [r] = await db.query('INSERT INTO users (name, email, password_hash, role) VALUES (?, ?, ?, ?)', [name, email, 'x', role]);
  people[name] = { id: r.insertId, name, email, role };
}

async function addRun(courseId, number, members, answeredBy = members[0]) {
  const [r] = await db.query('INSERT INTO activity_instances SET ?', [{
    course_id: courseId, activity_id: ids.activity, group_number: number, status: 'in_progress', start_time: '2026-10-01 14:00:00',
  }]);
  for (const m of members) await db.query('INSERT INTO group_members (activity_instance_id, student_id) VALUES (?, ?)', [r.insertId, people[m].id]);
  const row = (key, response) => [r.insertId, `s-${r.insertId}`, key, response, people[answeredBy].id, '2026-10-01 14:05:00'];
  await db.query('INSERT INTO responses (activity_instance_id, submit_id, question_id, response, answered_by_user_id, submitted_at) VALUES ?', [[
    row('1a', `answer of ${members.join(' and ')}`), row('attempt:1', '{"groupNum":1,"unanswered":["1a (AI)"]}'),
    row('1aFM', 'Say more'), row('1state', 'inprogress'),
  ]]);
  return r.insertId;
}

test.before(async () => {
  // Columns of the real tables that the test database is created without.
  await db.query('ALTER TABLE responses ADD COLUMN IF NOT EXISTS submitted_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP');
  await db.query("ALTER TABLE activity_instances ADD COLUMN IF NOT EXISTS progress_status VARCHAR(32) NOT NULL DEFAULT 'not_started'");
  for (const [name, role] of [
    ['teacher', 'instructor'], ['stranger', 'instructor'], ['helper', 'student'], ['chief', 'root'],
    ['ana', 'student'], ['ben', 'student'], ['cai', 'student'], ['dee', 'student'], ['eva', 'student'],
  ]) await addUser(name, role);
  ids.cls = (await db.query('INSERT INTO pogil_classes (name, created_by) VALUES (?, ?)', [tag, people.teacher.id]))[0].insertId;
  const addCourse = async (n) => (await db.query(
    `INSERT INTO courses (name, code, section, semester, year, instructor_id, class_id) VALUES (?, ?, '1', 'fall', 2026, ?, ?)`,
    [`${tag}-${n}`, `${tag}-${n}`.slice(-40), people.teacher.id, ids.cls]
  ))[0].insertId;
  ids.course = await addCourse(1);
  ids.second = await addCourse(2);
  const enroll = (course, who) => db.query('INSERT INTO course_enrollments (course_id, student_id) VALUES (?, ?)', [course, people[who].id]);
  for (const who of ['ana', 'ben', 'cai', 'dee']) await enroll(ids.course, who);
  await enroll(ids.second, 'ana');
  await db.query("INSERT INTO course_staff (course_id, user_id, role) VALUES (?, ?, 'ta')", [ids.course, people.helper.id]);
  ids.activity = (await db.query(
    `INSERT INTO pogil_activities (name, title, source_type, content_text, class_id, order_index) VALUES (?, 'Loops', 'local', ?, ?, 1)`,
    [tag, '\\title{Loops}\n\\mode{group}\n\\questiongroup{One}\n\\question{Why?}\n\\textresponse{3}\n\\endquestion\n\\endquestiongroup\n', ids.cls]
  ))[0].insertId;
  ids.withAna = await addRun(ids.course, 1, ['ana', 'ben']);
  ids.without = await addRun(ids.course, 2, ['cai', 'dee']);
  // Ana answered here and was then taken out of the group.
  ids.anaLeft = await addRun(ids.course, 3, ['ben', 'cai'], 'ana');
  await addRun(ids.second, 1, ['ana']);

  const app = express();
  app.use(express.json());
  app.use(async (req, _res, next) => {
    req.user = Object.values(people).find((p) => String(p.id) === req.headers['x-test-user']);
    next();
  });
  app.use('/api/research', require('../research/routes'));
  app.use('/api/stats', require('../stats/routes'));
  server = http.createServer(app);
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  await new Promise((resolve) => { server.close(resolve); });
  const runs = 'SELECT id FROM activity_instances WHERE activity_id = ?';
  for (const table of ['responses', 'group_members']) {
    await db.query(`DELETE FROM ${table} WHERE activity_instance_id IN (${runs})`, [ids.activity]);
  }
  await db.query('DELETE FROM activity_instances WHERE activity_id = ?', [ids.activity]);
  await db.query('DELETE FROM courses WHERE class_id = ?', [ids.cls]);
  await db.query('DELETE FROM pogil_activities WHERE class_id = ?', [ids.cls]);
  await db.query('DELETE FROM pogil_classes WHERE id = ?', [ids.cls]);
  await db.query('DELETE FROM users WHERE id IN (?)', [Object.values(people).map((p) => p.id)]);
  await db.end();
});

test('nothing is computed or exported before every student was decided about', async () => {
  for (const r of [await metrics(), await call('teacher', 'POST', 'research/exports/question_attempts', { courseIds: [ids.course] }),
    await call('teacher', 'GET', `research/runs/${ids.without}`)]) {
    assert.equal(r.status, 409);
    assert.deepEqual([r.body.code, r.body.courseIds], ['review_students', [ids.course]]);
    assert.doesNotMatch(r.text, /answer of/);
  }
  const list = await students();
  assert.equal(list.needsReview, true);
  assert.deepEqual(list.students.map((s) => [s.name, s.included, s.runs]), [['ana', null, 1], ['ben', null, 2], ['cai', null, 2], ['dee', null, 1]]);

  // Deciding about some of them is not enough.
  assert.equal((await save({ include: all('ben', 'cai') })).status, 200);
  assert.equal((await metrics()).status, 409);
});

test('only people who may research a class see or change its list', async () => {
  for (const who of ['stranger', 'helper', 'ana']) {
    assert.equal((await call(who, 'POST', 'research/students', { courseIds: [ids.course] })).status, 403, who);
    assert.equal((await save({ leaveOut: all('ben') }, who)).status, 403, who);
  }
  assert.equal((await students()).students.find((s) => s.name === 'ben').included, true);
  // People who are not in the class are not added to its list.
  await save({ include: all('eva', 'stranger') });
  assert.equal((await students()).students.length, 4);
});

test('a student who is left out takes every run they were in along', async () => {
  const saved = await save({ include: all('ben', 'cai', 'dee'), leaveOut: all('ana') });
  assert.equal(saved.body.classes[0].needsReview, false);
  const result = (await metrics()).body;
  assert.equal(result.studentsLeftOut, 1);
  assert.equal(result.excluded.studentsLeftOut, 2); // also the run she had only answered in
  assert.equal(result.activities[0].runs, 1);

  for (const dataset of ['question_attempts', 'group_participation', 'student_longitudinal', 'feedback_revision_pairs', 'response_history']) {
    const { status, text } = await call('teacher', 'POST', `research/exports/${dataset}`, { courseIds: [ids.course] });
    assert.equal(status, 200, dataset);
    assert.ok(!text.includes(pseudonym('student', people.ana.id)), dataset);
    assert.ok(!text.includes('ana'), dataset);
    assert.ok(!text.includes(pseudonym('student', people.ben.id)), `${dataset}: ben was only in runs with ana's work`);
  }
  const longitudinal = await call('teacher', 'POST', 'research/exports/student_longitudinal', { courseIds: [ids.course] });
  assert.ok(longitudinal.text.includes(pseudonym('student', people.cai.id)));
  assert.equal((await call('teacher', 'GET', `research/runs/${ids.withAna}`)).body.included, false);
  assert.equal((await call('teacher', 'GET', `research/runs/${ids.without}`)).body.included, true);

  // The administrator's statistics page leaves them out too.
  const stats = (await call('chief', 'POST', 'stats/generate', { courseIds: [ids.course] })).body;
  assert.equal(stats.overall.groups.count, 1);
  assert.deepEqual(stats.overall.students, { enrolled: 3, participating: 2 });
});

test('teaching keeps every group', async () => {
  const summary = (await call('teacher', 'GET', `research/summary/${ids.course}/${ids.activity}`)).body;
  assert.equal(summary.groups.length, 3);
  const trace = await loadResearchTrace(db, { courseIds: [ids.course] });
  assert.equal(trace.instances.length, 3);
});

test('a page opened earlier cannot bring someone back by accident', async () => {
  await save({ include: all('ana', 'ben', 'cai', 'dee') });
  assert.equal((await students()).students.find((s) => s.name === 'ana').included, false);
  await save({ include: all('ana', 'ben', 'cai', 'dee'), putBack: all('ana') });
  assert.equal((await students()).students.find((s) => s.name === 'ana').included, true);
  assert.equal((await metrics()).body.excluded.studentsLeftOut, 0);
  await save({ leaveOut: all('ana') });
});

test('another class points out who was left out, and a new student is asked about', async () => {
  const second = await students(ids.second);
  assert.equal(second.needsReview, true);
  assert.deepEqual(second.students[0].leftOutElsewhere, [`${tag}-1 §1`]);
  assert.equal((await metrics([ids.course, ids.second])).status, 409);

  await db.query('INSERT INTO course_enrollments (course_id, student_id) VALUES (?, ?)', [ids.course, people.eva.id]);
  assert.equal((await metrics()).status, 409);
  await save({ include: all('eva') });
  assert.equal((await metrics()).status, 200);
  assert.equal((await metrics()).body.studentsLeftOut, 1);
});

test('what was decided is kept in the audit log, by id only', async () => {
  const [rows] = await db.query("SELECT details FROM audit_log WHERE event_type = 'research_students_set' AND course_id = ?", [ids.course]);
  assert.ok(rows.some((r) => JSON.parse(r.details).leftOut.includes(people.ana.id)));
  assert.doesNotMatch(JSON.stringify(rows), /example\.com/);
});
