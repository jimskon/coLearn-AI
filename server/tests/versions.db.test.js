'use strict';

// Saved versions of activities (activities/versions.js, migration 031): every
// save is kept, a group stays on the version it started with, and past work
// reads the same after the activity changes.

const assert = require('node:assert/strict');
const http = require('node:http');
const test = require('node:test');
const express = require('express');

const db = require('../db');
const { up } = require('../../migrations/031_2026-12-28_add_activity_versions');
const { loadResearchTrace } = require('../research/trace');
const { liveForActivity } = require('../research/live');

const tag = `versions-${process.pid}-${Date.now()}`;
const people = {};
const ids = {};
let base;
let server;

const insert = async (table, row) => (await db.query(`INSERT INTO ${table} SET ?`, [row]))[0].insertId;
const markup = (title, question, mode = 'group') => [
  `\\title{${title}}`, `\\mode{${mode}}`, '\\questiongroup{Start}', `\\question{${question}}`, '\\textresponse{2}',
  '\\sampleresponses{ok}', '\\feedbackprompt{ok}', '\\followupprompt{none}', '\\endquestion', '\\endquestiongroup',
].join('\n');

async function call(user, method, route, body) {
  const res = await fetch(`${base}/api/${route}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-test-user': String(people[user].id) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

async function addUser(name, role) {
  const email = `${name}-${tag}@example.com`;
  people[name] = { id: await insert('users', { name, email, password_hash: 'x', role }), name, email, role };
}

const addActivity = (title, text) => insert('pogil_activities', {
  name: `${title}-${tag}`, title, source_type: 'local', content_text: text, class_id: ids.cls, order_index: 1,
});

async function addRun(activityId, student, fields = {}) {
  const run = await insert('activity_instances', {
    course_id: ids.course, activity_id: activityId, group_number: 1, status: 'in_progress',
    active_rotation_mode: 'submit', progress_status: 'in_progress', ...fields,
  });
  await insert('group_members', { activity_instance_id: run, student_id: people[student].id, role: 'analyst' });
  return run;
}

const answer = (run, student, questionId = '1a', response = 'x') => insert('responses', {
  activity_instance_id: run, question_id: questionId, response_type: 'text', response, answered_by_user_id: people[student].id,
});

const revisionOf = async (id) =>
  (await db.query('SELECT source_revision FROM pogil_activities WHERE id = ?', [id]))[0][0].source_revision;
const save = async (id, text, user = 'teacher') =>
  call(user, 'PUT', `activities/${id}/source`, { text, expected_revision: await revisionOf(id) });
const shown = async (user, run) => (await call(user, 'GET', `activity-instances/${run}/preview-doc`)).body.lines?.join('\n') || '';
const versionOf = async (run) => (await db.query(
  'SELECT v.version_number AS n FROM activity_instances ai LEFT JOIN activity_versions v ON v.id = ai.activity_version_id WHERE ai.id = ?', [run]
))[0][0].n;
const history = async (id, user = 'teacher') => (await call(user, 'GET', `activities/${id}/versions`)).body;

test.before(async () => {
  await db.query(`ALTER TABLE activity_instances
    ADD COLUMN IF NOT EXISTS submitted_at DATETIME NULL, ADD COLUMN IF NOT EXISTS completed_groups INT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS total_groups INT NOT NULL DEFAULT 0, ADD COLUMN IF NOT EXISTS test_start_at DATETIME NULL,
    ADD COLUMN IF NOT EXISTS progress_status VARCHAR(32) NOT NULL DEFAULT 'not_started',
    ADD COLUMN IF NOT EXISTS ended_at DATETIME NULL, ADD COLUMN IF NOT EXISTS sandbox_owner_id INT NULL,
    ADD COLUMN IF NOT EXISTS graded_at DATETIME NULL, ADD COLUMN IF NOT EXISTS review_complete TINYINT(1) NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS reviewed_at DATETIME NULL, ADD COLUMN IF NOT EXISTS points_earned DECIMAL(10,2) NULL,
    ADD COLUMN IF NOT EXISTS points_possible DECIMAL(10,2) NULL`);
  // The answer tables, for when this file runs by itself.
  const answers = `activity_instance_id INT NOT NULL, question_id VARCHAR(64) NOT NULL,
    response_type VARCHAR(32) NOT NULL DEFAULT 'text', response MEDIUMTEXT NULL, answered_by_user_id INT NULL`;
  await db.query(`CREATE TABLE IF NOT EXISTS responses (id INT AUTO_INCREMENT PRIMARY KEY, submit_id CHAR(36) NULL, ${answers})`);
  await db.query(`CREATE TABLE IF NOT EXISTS response_drafts (id INT AUTO_INCREMENT PRIMARY KEY, ${answers},
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, UNIQUE KEY uniq_draft (activity_instance_id, question_id))`);
  await db.query(`CREATE TABLE IF NOT EXISTS group_members (id INT AUTO_INCREMENT PRIMARY KEY, activity_instance_id INT NOT NULL,
    student_id INT NOT NULL, role VARCHAR(32) NULL, connected TINYINT(1) NOT NULL DEFAULT 0, last_heartbeat DATETIME NULL)`);
  await db.query('ALTER TABLE responses ADD COLUMN IF NOT EXISTS submitted_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP');

  await addUser('teacher', 'instructor');
  await addUser('colleague', 'instructor');
  await addUser('ana', 'student');
  await addUser('ben', 'student');
  await addUser('cy', 'student');
  ids.cls = await insert('pogil_classes', { name: tag, created_by: people.teacher.id });
  ids.course = await insert('courses', {
    name: tag, code: tag.slice(-40), section: '1', semester: 'fall', year: 2026, instructor_id: people.teacher.id, class_id: ids.cls,
  });
  for (const s of ['ana', 'ben', 'cy']) await insert('course_enrollments', { course_id: ids.course, student_id: people[s].id });

  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.user = Object.values(people).find((p) => String(p.id) === req.headers['x-test-user']) || null;
    req.session = { userId: req.user?.id };
    next();
  });
  app.use('/api/activities', require('../activities/routes'));
  app.use('/api/activity-instances', require('../activity_instances/routes'));
  server = http.createServer(app).listen(0, '127.0.0.1');
  await new Promise((resolve) => { server.once('listening', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  server?.closeAllConnections();
  await new Promise((resolve) => { server ? server.close(resolve) : resolve(); });
  const [runs] = await db.query('SELECT id FROM activity_instances WHERE course_id = ?', [ids.course]);
  const runIds = [...runs.map((r) => r.id), 0];
  for (const table of ['responses', 'response_drafts', 'group_members']) {
    await db.query(`DELETE FROM ${table} WHERE activity_instance_id IN (?)`, [runIds]);
  }
  await db.query('DELETE FROM activity_instances WHERE course_id = ?', [ids.course]);
  await db.query('DELETE FROM course_enrollments WHERE course_id = ?', [ids.course]);
  await db.query('DELETE FROM courses WHERE id = ?', [ids.course]);
  await db.query('DELETE FROM pogil_activities WHERE class_id = ?', [ids.cls]);
  await db.query('DELETE FROM pogil_classes WHERE id = ?', [ids.cls]);
  await db.query('DELETE FROM users WHERE id IN (?)', [Object.values(people).map((p) => p.id)]);
  await db.end();
});

test('the migration keeps today\'s text and puts only groups with work on it; running it again changes nothing', async () => {
  const id = await addActivity('Past', markup('Past', 'Old question'));
  const demo = await addActivity('Demo', markup('Demo', 'Old demo', 'demo'));
  const worked = await addRun(id, 'ana');
  await answer(worked, 'ana');
  const untouched = await addRun(id, 'ben', { group_number: 2 });
  const sandbox = await addRun(id, 'cy', { group_number: 0, active_rotation_mode: 'sandbox', sandbox_owner_id: people.teacher.id });
  await answer(sandbox, 'cy');
  const played = await addRun(demo, 'ana');
  await answer(played, 'ana');

  const conn = await db.getConnection();
  try { await up(conn); await up(conn); } finally { conn.release(); }

  assert.equal(await versionOf(worked), 1);
  for (const run of [untouched, sandbox, played]) assert.equal(await versionOf(run), null);
  const [versions] = await db.query('SELECT version_number, content_text, origin FROM activity_versions WHERE activity_id = ?', [id]);
  assert.deepEqual(versions.map((v) => ({ ...v })), [{ version_number: 1, content_text: markup('Past', 'Old question'), origin: 'existing' }]);
  Object.assign(ids, { past: id, worked, untouched, demo, played });
});

test('a group stays on the version it started with; one that has not started gets the new text', async () => {
  const before = await loadResearchTrace(db, { courseIds: [ids.course], activityId: ids.past });
  const saved = await save(ids.past, markup('Past', 'New question'));
  assert.equal(saved.status, 200);
  assert.equal(saved.body.version, 2);

  assert.match(await shown('ana', ids.worked), /Old question/);
  assert.match(await shown('teacher', ids.worked), /Old question/, 'the instructor reviews what the group saw');

  // Looking at a run as its instructor does not start it.
  assert.match(await shown('teacher', ids.untouched), /New question/);
  assert.equal(await versionOf(ids.untouched), null);
  assert.match(await shown('ben', ids.untouched), /New question/);
  assert.equal(await versionOf(ids.untouched), 2);

  // Demos follow the activity even after a student has used them.
  await save(ids.demo, markup('Demo', 'New demo', 'demo'));
  assert.match(await shown('ana', ids.played), /New demo/);
  assert.equal(await versionOf(ids.played), null);

  const after = await loadResearchTrace(db, { courseIds: [ids.course], activityId: ids.past });
  const run = (trace) => trace.instances.find((i) => i.id === ids.worked);
  assert.equal(run(after).meta.sourceText, run(before).meta.sourceText);
  assert.equal(run(after).versionNumber, 1);
  assert.equal(after.instances.find((i) => i.id === ids.untouched).versionNumber, 2);
  assert.match(after.activities.get(ids.past).meta.sourceText, /New question/);
  assert.equal((await liveForActivity(db, ids.course, ids.past)).groups.length, 2);
});

test('research reads a database from before versions, as an upgrade does before it migrates', async () => {
  const before = { query: (sql, params) => db.query(sql.replaceAll('activity_version_id', 'not_there_yet'), params) };
  await assert.rejects(before.query('SELECT activity_version_id FROM activity_instances'), { code: 'ER_BAD_FIELD_ERROR' });
  const trace = await loadResearchTrace(before, { courseIds: [ids.course], activityId: ids.past });
  assert.equal(trace.instances.length, 2);
  for (const i of trace.instances) {
    assert.equal(i.versionNumber, null);
    assert.match(i.meta.sourceText, /New question/);
  }
});

test('saving the same text adds nothing; a stale save changes nothing', async () => {
  assert.equal((await save(ids.past, markup('Past', 'New question'))).body.version, 2);
  const stale = await call('teacher', 'PUT', `activities/${ids.past}/source`, { text: markup('Past', 'Lost'), expected_revision: 0 });
  assert.equal(stale.status, 409);
  assert.deepEqual((await history(ids.past)).versions.map((v) => [v.number, v.origin, v.savedBy, v.groups]),
    [[2, 'editor', 'teacher', 1], [1, 'existing', null, 1]]);
  const { savedAt } = (await history(ids.past)).versions[0];
  assert.ok(Math.abs(Date.now() - savedAt) < 60000, 'the time is an epoch time, whatever the server\'s time zone');
});

test('an older version can be read and restored, which makes a new version', async () => {
  const old = await call('teacher', 'GET', `activities/${ids.past}/versions/1`);
  assert.match(old.body.text, /Old question/);
  assert.equal((await call('teacher', 'GET', `activities/${ids.past}/versions/99`)).status, 404);
  assert.equal((await call('ana', 'GET', `activities/${ids.past}/versions`)).status, 403);

  const stale = await call('teacher', 'POST', `activities/${ids.past}/versions/1/restore`, { expected_revision: 0 });
  assert.equal(stale.status, 409);
  const restored = await call('teacher', 'POST', `activities/${ids.past}/versions/1/restore`, { expected_revision: await revisionOf(ids.past) });
  assert.equal(restored.status, 200);
  assert.equal(restored.body.version, 3);
  assert.equal(restored.body.source_revision, await revisionOf(ids.past));
  const { versions } = await history(ids.past);
  assert.deepEqual([versions[0].number, versions[0].origin, versions[0].restoredFrom], [3, 'restore', 1]);
  assert.match(await shown('ben', ids.untouched), /New question/, 'groups at work are not moved by a restore');
});

test('while someone else is editing, nobody else can restore', async () => {
  await db.query('REPLACE INTO activity_edit_locks (activity_id, user_id, lease_token, acquired_at, expires_at) VALUES (?, ?, ?, NOW(3), NOW(3) + INTERVAL 2 MINUTE)',
    [ids.past, people.colleague.id, 'x'.repeat(36)]);
  const res = await call('teacher', 'POST', `activities/${ids.past}/versions/2/restore`, { expected_revision: await revisionOf(ids.past) });
  assert.equal(res.status, 423);
  await db.query('DELETE FROM activity_edit_locks WHERE activity_id = ?', [ids.past]);
});

test('an instructor can move a class\'s working groups, but never finished group work', async () => {
  await db.query("UPDATE activity_instances SET progress_status = 'completed' WHERE id = ?", [ids.worked]);
  const { groups_behind: behind } = await history(ids.past);
  assert.deepEqual(behind.map((c) => [c.courseId, c.working, c.finishedTests]), [[ids.course, 1, 0]]);
  assert.deepEqual((await history(ids.past, 'colleague')).groups_behind, [], 'only for classes the user runs');

  const body = { courseId: ids.course, which: 'working' };
  assert.equal((await call('colleague', 'POST', `activities/${ids.past}/move-groups`, body)).status, 403);
  assert.equal((await call('teacher', 'POST', `activities/${ids.past}/move-groups`, { courseId: ids.course, which: 'all' })).status, 400);
  const moved = await call('teacher', 'POST', `activities/${ids.past}/move-groups`, body);
  assert.deepEqual([moved.body.moved, moved.body.version, moved.body.groups_behind], [1, 3, []]);
  assert.equal(await versionOf(ids.untouched), 3);
  assert.equal(await versionOf(ids.worked), 1);
});

test('finished tests can be moved, to regrade them with a corrected key', async () => {
  const quiz = await addActivity('Quiz', markup('Quiz', 'Wrong key', 'test'));
  const run = await addRun(quiz, 'ana', { test_start_at: '2026-12-01 10:00:00' });
  await shown('ana', run);
  await db.query("UPDATE activity_instances SET submitted_at = NOW(), progress_status = 'completed' WHERE id = ?", [run]);
  const saved = await save(quiz, markup('Quiz', 'Right key', 'test'));
  assert.deepEqual(saved.body.groups_behind.map((c) => [c.working, c.finishedTests]), [[0, 1]]);
  assert.equal((await call('teacher', 'POST', `activities/${quiz}/move-groups`, { courseId: ids.course, which: 'finishedTests' })).body.moved, 1);
  assert.match(await shown('teacher', run), /Right key/);
});

test('clearing a practice test starts it over on the current version', async () => {
  const practice = await addActivity('Practice', markup('Practice', 'First', 'practice'));
  const run = await addRun(practice, 'ana');
  assert.match(await shown('ana', run), /First/);
  await save(practice, markup('Practice', 'Second', 'practice'));
  assert.match(await shown('ana', run), /First/);
  assert.equal((await call('ana', 'POST', `activity-instances/${run}/practice-reset`)).status, 200);
  assert.match(await shown('ana', run), /Second/);
});

test('students opening together settle on one version', async () => {
  const id = await addActivity('Together', markup('Together', 'Only'));
  const runs = [await addRun(id, 'ana'), await addRun(id, 'ben', { group_number: 2 }), await addRun(id, 'cy', { group_number: 3 })];
  const texts = await Promise.all([shown('ana', runs[0]), shown('ben', runs[1]), shown('cy', runs[2])]);
  for (const t of texts) assert.match(t, /Only/);
  for (const run of runs) assert.equal(await versionOf(run), 1);
  assert.equal((await history(id)).versions.length, 1);
});
