'use strict';

// A class's schedule (courses/schedule.js, migration 032): units, and settings
// that hold before there are groups, reach the groups, and keep students out.

const assert = require('node:assert/strict');
const http = require('node:http');
const test = require('node:test');
const express = require('express');

const db = require('../db');
const { studentView } = require('../courses/testStudent');
const { classItem } = require('../courses/schedule');

const tag = `schedule-${process.pid}-${Date.now()}`;
const PAST = '2020-01-01 10:00:00';
const LATER = '2040-01-01 10:00:00';
const iso = (value) => `${value.replace(' ', 'T')}Z`;
const people = {};
const ids = {};
let base;
let server;

async function call(who, method, route, body, headers = {}) {
  const res = await fetch(`${base}/api/${route}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-test-user': String(people[who].id), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}
const set = (activityId, change, who = 'teacher') =>
  call(who, 'PUT', `courses/${ids.course}/activities/${activityId}/settings`, change);
const overview = async (who, headers) => (await call(who, 'GET', `courses/${ids.course}/overview`, null, headers)).body;
const titles = async (who) => (await overview(who)).activities.map((a) => a.title);
const runs = async (activityId) =>
  (await db.query('SELECT * FROM activity_instances WHERE course_id = ? AND activity_id = ? AND group_number > 0 ORDER BY group_number', [ids.course, activityId]))[0];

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

async function addRun(activityId, number, student, fields = {}) {
  const [r] = await db.query('INSERT INTO activity_instances SET ?', [{
    course_id: ids.course, activity_id: activityId, group_number: number, status: 'in_progress', active_rotation_mode: 'submit', ...fields,
  }]);
  await db.query('INSERT INTO group_members (activity_instance_id, student_id) VALUES (?, ?)', [r.insertId, people[student].id]);
  return r.insertId;
}

test.before(async () => {
  for (const [name, role] of [['teacher', 'instructor'], ['stranger', 'instructor'], ['ana', 'student'], ['ben', 'student'], ['cy', 'student']]) {
    await addUser(name, role);
  }
  ids.cls = (await db.query('INSERT INTO pogil_classes (name, created_by) VALUES (?, ?)', [tag, people.teacher.id]))[0].insertId;
  const addCourse = async (n) => (await db.query(
    `INSERT INTO courses (name, code, section, semester, year, instructor_id, class_id) VALUES (?, ?, '1', 'fall', 2026, ?, ?)`,
    [`${tag}-${n}`, `${tag}-${n}`.slice(-40), people.teacher.id, ids.cls]
  ))[0].insertId;
  ids.course = await addCourse(1);
  ids.other = await addCourse(2);
  for (const s of ['ana', 'ben', 'cy']) await db.query('INSERT INTO course_enrollments (course_id, student_id) VALUES (?, ?)', [ids.course, people[s].id]);
  ids.loops = await addActivity('Loops', 'group', 1);
  ids.lab = await addActivity('Lab', 'assignment', 2);
  ids.quiz = await addActivity('Quiz', 'test', 3);
  ids.play = await addActivity('Play', 'demo', 4);

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = Object.values(people).find((p) => String(p.id) === req.get('x-test-user'));
    next();
  });
  app.use(studentView);
  app.use('/api/courses', require('../courses/routes'));
  app.use('/api/groups', require('../groups/routes'));
  app.use('/api/activity-instances', require('../activity_instances/routes'));
  for (const name of ['activities', 'classes', 'responses', 'coaching']) app.use(`/api/${name}`, require(`../${name}/routes`));
  server = http.createServer(app);
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  await new Promise((resolve) => { server.close(resolve); });
  await db.query('DELETE gm FROM group_members gm JOIN activity_instances ai ON ai.id = gm.activity_instance_id WHERE ai.course_id = ?', [ids.course]);
  await db.query('DELETE FROM activity_instances WHERE course_id = ?', [ids.course]);
  await db.query('DELETE FROM courses WHERE id IN (?, ?)', [ids.course, ids.other]);
  const [[left]] = await db.query('SELECT (SELECT COUNT(*) FROM course_units WHERE course_id = ?) + (SELECT COUNT(*) FROM course_items WHERE course_id = ?) AS n', [ids.course, ids.course]);
  assert.equal(Number(left.n), 0, 'a class takes its schedule with it');
  await db.query('DELETE FROM pogil_activities WHERE class_id = ?', [ids.cls]);
  await db.query('DELETE FROM pogil_classes WHERE id = ?', [ids.cls]);
  await db.query('DELETE FROM users WHERE email LIKE ? OR email LIKE ?', [`%${tag}%`, `test-student-${ids.course}-%`]);
  await db.end();
});

test('only the people who run a class change its schedule', async () => {
  const course = `courses/${ids.course}`;
  for (const who of ['ana', 'stranger']) {
    assert.equal((await call(who, 'POST', `${course}/units`, { name: 'X' })).status, 403);
    assert.equal((await call(who, 'PUT', `${course}/units`, { unit_ids: [1] })).status, 403);
    assert.equal((await call(who, 'PUT', `${course}/units/1`, { name: 'X' })).status, 403);
    assert.equal((await call(who, 'DELETE', `${course}/units/1`)).status, 403);
    assert.equal((await call(who, 'PUT', `${course}/item-order`, { activity_ids: [ids.loops] })).status, 403);
    assert.equal((await call(who, 'GET', `${course}/activities/${ids.loops}/settings`)).status, 403);
    assert.equal((await set(ids.loops, { hidden: true }, who)).status, 403);
  }
});

test('units keep their order, and a class cannot use the units of another', async () => {
  const units = `courses/${ids.course}/units`;
  const one = (await call('teacher', 'POST', units, { name: ' Week 1 ' })).body.unit;
  const two = (await call('teacher', 'POST', units, { name: 'Week 2' })).body.unit;
  assert.equal(one.name, 'Week 1');
  assert.equal((await call('teacher', 'POST', units, { name: '  ' })).status, 400);
  assert.equal((await call('teacher', 'POST', units, { name: 'x'.repeat(121) })).status, 400);
  assert.equal((await call('teacher', 'PUT', units, { unit_ids: [two.id, one.id] })).status, 200);
  assert.equal((await call('teacher', 'PUT', units, { unit_ids: [two.id] })).status, 409, 'every unit must be named');
  assert.equal((await call('teacher', 'PUT', `${units}/${one.id}`, { name: 'Start' })).status, 200);
  assert.deepEqual((await overview('teacher')).units.map((u) => u.name), ['Week 2', 'Start']);

  const elsewhere = `courses/${ids.other}`;
  assert.equal((await call('teacher', 'DELETE', `${elsewhere}/units/${one.id}`)).status, 404);
  assert.equal((await call('teacher', 'PUT', `${elsewhere}/activities/${ids.loops}/settings`, { unit_id: one.id })).status, 404);

  await set(ids.play, { unit_id: one.id });
  await set(ids.quiz, { unit_id: two.id });
  await set(ids.lab, { unit_id: two.id });
  assert.deepEqual(await titles('teacher'), ['Lab', 'Quiz', 'Play', 'Loops'], 'in a unit as in the library, without a unit last');
  assert.equal((await call('teacher', 'PUT', `courses/${ids.course}/item-order`, { unit_id: two.id, activity_ids: [ids.quiz, ids.lab] })).status, 200);
  assert.deepEqual(await titles('teacher'), ['Quiz', 'Lab', 'Play', 'Loops']);
  assert.deepEqual((await overview('ana')).units, [{ id: one.id, name: 'Start' }], 'a unit with nothing to see yet is not shown');

  assert.equal((await call('teacher', 'DELETE', `${units}/${two.id}`)).status, 200);
  assert.deepEqual(await titles('teacher'), ['Play', 'Loops', 'Lab', 'Quiz'], 'deleting a unit keeps its activities');
  assert.deepEqual((await overview('teacher')).activities.map((a) => a.unit_id), [one.id, null, null, null]);
});

test('settings are checked before they are saved', async () => {
  for (const [activity, change] of [
    [ids.loops, {}], [ids.loops, { opens_at: 'soon' }], [ids.loops, { due_at: iso(LATER) }], [ids.lab, { minutes: 5 }],
    [ids.quiz, { minutes: 0 }], [ids.quiz, { minutes: 1.5 }], [ids.quiz, { minutes: 'x' }], [ids.lab, { opens_at: iso(LATER), due_at: iso(PAST) }],
  ]) assert.equal((await set(activity, change)).status, 400, JSON.stringify(change));
  assert.equal((await set(999999999, { hidden: true })).status, 404);
  const lab = await classItem(db, ids.course, ids.lab);
  assert.deepEqual([lab.opens_at, lab.due_at], [null, null], 'a refused change leaves nothing behind');
});

test('an activity can be hidden, and dated, before there are groups', async () => {
  assert.deepEqual(await titles('ana'), ['Play']);
  assert.equal((await call('teacher', 'PUT', `courses/${ids.course}/activities/${ids.play}/hidden`, { hidden: true })).body.hidden, true);
  assert.deepEqual(await titles('ana'), []);
  const demo = `activity-instances/by-activity/${ids.course}/${ids.play}/demo-instance`;
  assert.equal((await call('ana', 'POST', demo)).status, 403);
  await set(ids.play, { hidden: false, opens_at: iso(LATER) });
  const [card] = (await overview('ana')).activities;
  assert.deepEqual([card.title, card.opens_at], ['Play', LATER]);
  assert.equal((await call('ana', 'POST', demo)).status, 403);
  await set(ids.play, { opens_at: iso(PAST) });
  assert.equal((await overview('ana')).activities[0].opens_at, null);
  assert.equal((await call('ana', 'POST', demo)).status, 201);
});

test('the dates set in advance are used when the class is set up', async () => {
  await set(ids.lab, { due_at: iso(LATER) });
  const groups = [{ members: [{ student_id: people.ana.id }] }, { members: [{ student_id: people.ben.id }] }];
  const made = await call('teacher', 'POST', 'activity-instances/setup-groups', { courseId: ids.course, activityId: ids.lab, groups });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  assert.deepEqual((await runs(ids.lab)).map((r) => r.assignment_due_at), [LATER, LATER]);

  const quiz = await call('teacher', 'POST', 'activity-instances/setup-groups', {
    courseId: ids.course, activityId: ids.quiz, selectedStudentIds: [people.ana.id, people.ben.id],
    testStartAt: iso(LATER), testDurationMinutes: 40, lockedBeforeStart: true,
  });
  assert.equal(quiz.status, 200, JSON.stringify(quiz.body));
  const item = (await call('teacher', 'GET', `courses/${ids.course}/activities/${ids.quiz}/settings`)).body;
  assert.deepEqual([item.opens_at, item.minutes, item.own_dates], [LATER, 40, 0], 'the setup page changes the schedule');
});

test('a change reaches the groups, except those with their own dates or finished work', async () => {
  const [anaLab, benLab] = await runs(ids.lab);
  await db.query('UPDATE activity_instances SET assignment_due_at = ? WHERE id = ?', ['2041-05-05 10:00:00', benLab.id]);
  assert.equal((await set(ids.lab, { due_at: iso('2040-02-02 10:00:00') })).body.item.own_dates, 1);
  assert.deepEqual((await runs(ids.lab)).map((r) => r.assignment_due_at), ['2040-02-02 10:00:00', '2041-05-05 10:00:00']);
  await db.query('UPDATE activity_instances SET submitted_at = ? WHERE id = ?', [PAST, anaLab.id]);
  await set(ids.lab, { due_at: iso('2040-03-03 10:00:00') });
  assert.equal((await runs(ids.lab))[0].assignment_due_at, '2040-02-02 10:00:00', 'handed-in work keeps its due date');

  const [anaQuiz, benQuiz] = await runs(ids.quiz);
  await db.query('UPDATE activity_instances SET test_duration_minutes = 80 WHERE id = ?', [benQuiz.id]);
  assert.equal((await set(ids.quiz, { opens_at: iso('2040-04-04 10:00:00'), minutes: 50 })).status, 200);
  assert.deepEqual((await runs(ids.quiz)).map((r) => [r.test_start_at, r.test_duration_minutes]),
    [['2040-04-04 10:00:00', 50], [LATER, 80]], 'extra time stays');
  assert.equal((await set(ids.quiz, { opens_at: null })).status, 400, 'a test that is set up needs a time');
  assert.equal((await classItem(db, ids.course, ids.quiz)).opens_at, '2040-04-04 10:00:00');
  assert.ok(anaQuiz.id);

  // Someone added later gets the class's dates, also when the first student has their own.
  await db.query('UPDATE activity_instances SET test_duration_minutes = 99 WHERE id = ?', [anaQuiz.id]);
  for (const id of [ids.quiz, ids.lab]) assert.equal((await call('teacher', 'POST', `groups/${id}/${ids.course}/smart-add`, { studentId: people.cy.id })).status, 201);
  assert.deepEqual([(await runs(ids.quiz))[2].test_start_at, (await runs(ids.quiz))[2].test_duration_minutes], ['2040-04-04 10:00:00', 50]);
  assert.equal((await runs(ids.lab))[2].assignment_due_at, '2040-03-03 10:00:00');
});

test('a class whose dates were set on its groups shows those', async () => {
  const old = await addActivity('Old lab', 'assignment', 9);
  await addRun(old, 1, 'ana', { assignment_due_at: PAST, hidden: 1 });
  await addRun(old, 2, 'ben', { assignment_due_at: LATER });
  await addRun(old, 3, 'cy', { assignment_due_at: LATER });
  const row = (await overview('teacher')).activities.find((a) => a.activity_id === old);
  assert.deepEqual([row.due_at, row.own_dates, row.hidden], [LATER, 1, true]);
  await set(old, { hidden: false });
  assert.deepEqual((await runs(old)).map((r) => [r.hidden, r.assignment_due_at]), [[0, PAST], [0, LATER], [0, LATER]], 'only what was changed changes');
  assert.equal((await classItem(db, ids.course, old)).due_at, LATER);
});

test('before the opening date a group activity stays closed to students, by every way in', async () => {
  const run = await addRun(ids.loops, 1, 'ana');
  const ways = () => Promise.all([
    call('ana', 'GET', `activity-instances/${run}`),
    call('ana', 'GET', `activity-instances/${run}/preview-doc`),
    call('ana', 'GET', `courses/${ids.course}/activities/${ids.loops}/launch`),
  ]);
  const statuses = async () => (await ways()).map((r) => r.status);
  assert.deepEqual(await statuses(), [200, 200, 200]);
  await set(ids.loops, { opens_at: iso(LATER) });
  const refused = await ways();
  assert.deepEqual(refused.map((r) => r.status), [403, 403, 409]);
  for (const r of refused) assert.equal(r.body.opens_at, LATER);
  assert.equal((await call('teacher', 'GET', `activity-instances/${run}`)).status, 200);

  const asStudent = { 'x-view-as-student': String(ids.course) };
  const tryIt = () => call('teacher', 'POST', `courses/${ids.course}/activities/${ids.loops}/try`, null, asStudent);
  assert.equal((await tryIt()).status, 409);
  await db.query("UPDATE activity_instances SET progress_status = 'completed' WHERE id = ?", [run]);
  assert.deepEqual(await statuses(), [200, 200, 200], 'finished work can still be read');
  await set(ids.loops, { opens_at: iso(PAST) });
  assert.equal((await tryIt()).status, 200);

  // A test's page opens early and waits there for its start.
  const [quiz] = await runs(ids.quiz);
  assert.equal((await call('ana', 'GET', `activity-instances/${quiz.id}`)).status, 200);
});

test('a test\'s questions stay on the server until it starts', async () => {
  const quiz = await addActivity('Midterm', 'test', 10);
  await db.query("UPDATE pogil_activities SET sheet_url = 'https://docs.google.com/document/d/midterm' WHERE id = ?", [quiz]);
  const run = await addRun(quiz, 1, 'ana', { test_start_at: LATER, test_duration_minutes: 30, total_groups: 1 });
  const at = `activity-instances/${run}`;
  const questions = (who = 'ana', headers) => call(who, 'GET', `${at}/preview-doc`, null, headers);
  const startsAt = (time, more = {}) => db.query('UPDATE activity_instances SET ? WHERE id = ?', [{ test_start_at: time, ...more }, run]);

  // Whatever a student asks for, the question is not in the answer.
  const reads = [
    at, `${at}/preview-doc`, `${at}/responses`, `${at}/responses/history`, `${at}/groups`, `${at}/active-student`, `${at}/refresh-groups`,
    `courses/${ids.course}/activities/${quiz}/launch`, `courses/${ids.course}/overview`, `courses/${ids.course}/activities`,
    `groups/instance/${run}`, `activities/${quiz}`, `activities/${quiz}/source`, `activities/${quiz}/versions`, `activities/${quiz}/versions/1`,
    `classes/${ids.cls}/activities`, `responses/${run}`, `responses/${run}/group`, `coaching/${run}`,
  ];
  for (const route of reads) {
    const { body } = await call('ana', 'GET', route);
    assert.doesNotMatch(JSON.stringify(body), /Why\?|docs\.google\.com/, route);
  }
  const refused = await questions();
  assert.equal(refused.status, 403);
  assert.deepEqual([refused.body.opens_at, 'lines' in refused.body], [LATER, false]);

  // The page itself opens, and knows what time it is on the server.
  const page = await call('ana', 'GET', at);
  assert.deepEqual([page.status, page.body.test_start_at], [200, LATER]);
  assert.ok(Math.abs(page.body.server_now - Date.now()) < 5000);
  assert.equal((await call('ana', 'GET', `courses/${ids.course}/activities/${quiz}/launch`)).status, 200);

  // Handing in an empty test would finish the run, and so open it.
  const handIn = { studentId: people.ana.id, answers: {}, questions: [] };
  for (const [route, body] of [
    ['submit-test', handIn], ['submit-assignment', handIn],
    ['submit-group', { studentId: people.ana.id, groupNum: 1, attempt: { canAdvance: true, answers: { '1a': 'x', '1aS': 'complete' } } }],
  ]) {
    const early = await call('ana', 'POST', `${at}/${route}`, body);
    assert.deepEqual([early.status, early.body.opens_at], [403, LATER], route);
  }
  await call('ana', 'POST', 'responses/mark-complete', { instanceId: run });
  assert.equal((await questions()).status, 403);

  // Staff are not kept waiting; the class's test student is.
  assert.match((await questions('teacher')).body.lines.join(), /Why\?/);
  assert.match((await call('teacher', 'GET', at)).body.sheet_url, /midterm/);
  const asStudent = { 'x-view-as-student': String(ids.course) };
  await set(quiz, { opens_at: iso(LATER), minutes: 30 });
  const tried = await call('teacher', 'POST', `courses/${ids.course}/activities/${quiz}/try`, null, asStudent);
  assert.equal(tried.status, 200, 'its page opens too');
  assert.equal((await call('teacher', 'GET', `activity-instances/${tried.body.instanceId}/preview-doc`, null, asStudent)).status, 403);

  // From the start on, and afterwards, they can be read.
  const now = new Date(Date.now() - 1000).toISOString().slice(0, 19).replace('T', ' ');
  await startsAt(now);
  const started = await questions();
  assert.equal(started.status, 200);
  assert.match(started.body.lines.join(), /Why\?/);

  // After the end, only for a student who has answers there to hand in.
  const start = '2026-01-05 10:00:00';
  await startsAt(start);
  const closed = await questions();
  assert.deepEqual([closed.status, closed.body.closed_at, 'lines' in closed.body], [403, '2026-01-05T10:30:00.000Z', false]);
  assert.equal((await questions('teacher')).status, 200);
  assert.equal((await call('ana', 'GET', at)).status, 200, 'its page says so');
  await db.query("INSERT INTO response_drafts (activity_instance_id, question_id, response, answered_by_user_id) VALUES (?, '1a', 'x', ?)", [run, people.ana.id]);
  assert.equal((await questions()).status, 200, 'answers to hand in');
  await db.query('DELETE FROM response_drafts WHERE activity_instance_id = ?', [run]);

  await startsAt(PAST, { test_reopen_until: LATER });
  assert.equal((await questions()).status, 200, 'reopened');
  await startsAt(LATER, { submitted_at: PAST, test_reopen_until: null });
  assert.equal((await questions()).status, 200, 'handed in');
  await startsAt(LATER, { submitted_at: null });
  assert.equal((await questions()).status, 403, 'moved to later');
});

test('a test with an access code gives its questions out once the code is entered', async () => {
  const quiz = await addActivity('Coded', 'test', 11);
  const now = new Date(Date.now() - 60_000).toISOString().slice(0, 19).replace('T', ' ');
  const run = await addRun(quiz, 1, 'ana', { test_start_at: now, test_duration_minutes: 30, total_groups: 1, test_access_code: 'ABC234' });
  const at = `activity-instances/${run}`;
  const questions = (who = 'ana', headers) => call(who, 'GET', `${at}/preview-doc`, null, headers);
  const enter = (code, who = 'ana') => call(who, 'POST', `${at}/verify-access-code`, { code });
  const entered = async () => (await call('ana', 'GET', at)).body.code_entered;
  const setRun = (row) => db.query('UPDATE activity_instances SET ? WHERE id = ?', [row, run]);

  const refused = await questions();
  assert.deepEqual([refused.status, refused.body.code_required, 'lines' in refused.body], [403, true, false]);
  const page = await call('ana', 'GET', at);
  assert.deepEqual([page.status, page.body.has_access_code, page.body.code_entered], [200, true, false]);
  assert.doesNotMatch(JSON.stringify(page.body), /ABC234|test_code_entered_at/);

  // Handing in would finish the run, and so open it.
  for (const route of ['submit-test', 'submit-assignment', 'submit-group']) {
    const early = await call('ana', 'POST', `${at}/${route}`, { studentId: people.ana.id, groupNum: 1, answers: {}, questions: [] });
    assert.deepEqual([early.status, early.body.code_required], [403, true], route);
  }
  await db.query("INSERT INTO response_drafts (activity_instance_id, question_id, response, answered_by_user_id) VALUES (?, '1a', 'x', ?)", [run, people.ana.id]);
  assert.equal((await questions()).status, 403, 'having written something is not the code');

  // Only the right code, and only from the student whose test it is.
  assert.equal((await enter('ZZZZZZ')).status, 403);
  assert.equal((await enter('ABC234', 'ben')).status, 403);
  assert.match((await questions('teacher')).body.lines.join(), /Why\?/, 'staff need none');
  assert.equal((await enter('ABC234', 'teacher')).status, 200);
  assert.equal(await entered(), false, 'staff do not enter it for the student');
  assert.equal((await enter('abc234')).status, 200);
  assert.equal(await entered(), true);
  assert.match((await questions()).body.lines.join(), /Why\?/);

  // Before the start the code opens nothing.
  await setRun({ test_start_at: LATER });
  assert.equal((await questions()).body.opens_at, LATER);

  // It is for taking the test, not for looking at it after that.
  await setRun({ test_start_at: now, submitted_at: now, test_code_entered_at: null });
  assert.equal((await questions()).status, 200, 'handed in');
  const reopened = await call('teacher', 'POST', `${at}/reopen`, { minutes: 20 });
  assert.equal(reopened.status, 200);
  assert.equal((await questions()).body.code_required, true, 'reopened');
  assert.equal((await enter('ABC234')).status, 200);
  assert.equal((await questions()).status, 200);
  await setRun({ test_start_at: '2026-01-05 10:00:00', test_reopen_until: null, test_code_entered_at: null });
  assert.equal((await questions()).status, 200, 'over, with answers to hand in');
  await db.query('DELETE FROM response_drafts WHERE activity_instance_id = ?', [run]);
  assert.ok((await questions()).body.closed_at, 'over, without answers');

  // The class's test student enters it too.
  const asStudent = { 'x-view-as-student': String(ids.course) };
  await setRun({ test_start_at: now });
  await set(quiz, { opens_at: iso(now), minutes: 30 });
  const tried = await call('teacher', 'POST', `courses/${ids.course}/activities/${quiz}/try`, null, asStudent);
  const own = `activity-instances/${tried.body.instanceId}`;
  assert.equal((await call('teacher', 'GET', `${own}/preview-doc`, null, asStudent)).body.code_required, true);
  assert.equal((await call('teacher', 'POST', `${own}/verify-access-code`, { code: 'ABC234' }, asStudent)).status, 200);
  assert.equal((await call('teacher', 'GET', `${own}/preview-doc`, null, asStudent)).status, 200);
});

test('an open test page is told when its start is moved', async () => {
  const [quiz] = await runs(ids.quiz);
  const told = [];
  const before = global.emitInstanceState;
  global.emitInstanceState = (id, patch) => told.push([id, patch]);
  try {
    const moved = await call('teacher', 'POST', `activity-instances/${quiz.id}/test-settings`, { testStartAt: iso(LATER), testDurationMinutes: 25 });
    assert.equal(moved.status, 200);
  } finally {
    global.emitInstanceState = before;
  }
  assert.deepEqual(told, [[quiz.id, { test_start_at: LATER, test_duration_minutes: 25, test_reopen_until: null }]]);
});
