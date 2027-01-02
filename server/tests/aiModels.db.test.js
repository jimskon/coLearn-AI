'use strict';

// The AI model of an activity: who may see and change it, and the use shown
// beside it (ai_models/routes.js, ai/usage.js, migration 028).

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

Object.assign(process.env, {
  OPENAI_API_KEY: 'test-key',
  ANTHROPIC_API_KEY: 'unit-anthropic', // only its presence matters: no call is made here
  AI_PROVIDER: 'anthropic',
  AI_MODEL: 'claude-opus-5-6',
  AI_MODEL_CHOICES: 'claude-opus-5-6,claude-sonnet-5-6',
  AI_MONTHLY_BUDGET: '1000000',
});

const express = require('express');
const db = require('../db');
const usage = require('../ai/usage');

const ids = {};
let server;
let base;
let currentUser;

const insert = async (sql, params) => (await db.query(sql, params))[0].insertId;
const tag = `ai-models-${process.pid}-${Date.now()}`;

async function request(method, courseId, activityId, body) {
  const res = await fetch(`${base}/api/ai-models/${courseId}/${activityId}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
}

test.before(async () => {
  const sql = fs.readFileSync(path.join(__dirname, '../../migrations/028_2026-12-25_add_ai_usage.sql'), 'utf8')
    .replace(/^--.*$/gm, '');
  // Twice: the migration must be safe to repeat.
  for (let i = 0; i < 2; i += 1) {
    for (const statement of sql.split(/;\s*\n/).map((s) => s.trim()).filter(Boolean)) await db.query(statement);
  }

  const user = (name, role) => insert(
    'INSERT INTO users (name, email, password_hash, role) VALUES (?, ?, ?, ?)',
    [name, `${name}-${tag}@example.test`, 'x', role]
  );
  ids.instructor = await user('teacher', 'instructor');
  ids.other = await user('other', 'instructor');
  ids.student = await user('student', 'student');
  ids.class = await insert('INSERT INTO pogil_classes (name, created_by) VALUES (?, ?)', [tag, ids.instructor]);
  ids.activity = await insert('INSERT INTO pogil_activities (name, title, class_id) VALUES (?, ?, ?)', [tag, tag, ids.class]);
  ids.course = await insert(
    "INSERT INTO courses (name, code, section, semester, year, instructor_id, class_id) VALUES (?, ?, '1', 'fall', 2026, ?, ?)",
    [tag, tag.slice(-12), ids.instructor, ids.class]
  );
  ids.run = await insert('INSERT INTO activity_instances (activity_id, course_id, group_number) VALUES (?, ?, 1)', [ids.activity, ids.course]);

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = currentUser; next(); });
  app.use('/api/ai-models', require('../ai_models/routes'));
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await db.query('DELETE FROM ai_usage WHERE course_id = ?', [ids.course]);
  await db.query('DELETE FROM audit_log WHERE course_id = ?', [ids.course]);
  await db.query('DELETE FROM activity_instances WHERE id = ?', [ids.run]);
  await db.query('DELETE FROM courses WHERE id = ?', [ids.course]);
  await db.query('DELETE FROM pogil_activities WHERE id = ?', [ids.activity]);
  await db.query('DELETE FROM pogil_classes WHERE id = ?', [ids.class]);
  await db.query('DELETE FROM users WHERE id IN (?)', [[ids.instructor, ids.other, ids.student]]);
  await db.end?.();
});

const as = (id, role) => { currentUser = { id, role, email: `${role}@example.test` }; };

test('students and instructors of other courses are refused', async () => {
  for (const [id, role] of [[ids.student, 'student'], [ids.other, 'instructor']]) {
    as(id, role);
    assert.equal((await request('GET', ids.course, ids.activity)).status, 403);
    assert.equal((await request('PUT', ids.course, ids.activity, { model: 'claude-sonnet-5-6' })).status, 403);
  }
});

test('the instructor sees the default, changes it, and runs use the new one', async () => {
  as(ids.instructor, 'instructor');
  const before = await request('GET', ids.course, ids.activity);
  assert.equal(before.status, 200);
  assert.equal(before.body.model.model, 'claude-opus-5-6');
  assert.equal(before.body.canChange, true);
  assert.equal(await usage.modelForRun(ids.run), 'claude-opus-5-6');

  const after = await request('PUT', ids.course, ids.activity, { model: 'claude-sonnet-5-6' });
  assert.equal(after.status, 200);
  assert.equal(after.body.model.label, 'Claude Sonnet 5.6');
  assert.equal(await usage.modelForRun(ids.run), 'claude-sonnet-5-6');

  const [events] = await db.query("SELECT details FROM audit_log WHERE event_type = 'ai_model_changed' AND course_id = ?", [ids.course]);
  assert.equal(events.length, 1);
});

test('a model that is not offered is refused', async () => {
  as(ids.instructor, 'instructor');
  assert.equal((await request('PUT', ids.course, ids.activity, { model: 'claude-fable-5-2' })).status, 400);
});

test('use is added up for the activity, each run, and the month', async () => {
  as(ids.instructor, 'instructor');
  const call = { model: 'claude-opus-5-6', provider: 'anthropic', instanceId: ids.run, inputTokens: 5000, outputTokens: 500 };
  await usage.recordUsage({ ...call, job: 'answer_check' });
  await usage.recordUsage({ ...call, job: 'ai_block' });
  await usage.recordUsage({ job: 'code_check', model: 'claude-opus-5-6', provider: 'anthropic', instanceId: ids.run, outcome: 'error' });

  const { body } = await request('GET', ids.course, ids.activity);
  assert.deepEqual(body.usage.total, { checks: 1, tokens: 11000, cost: 0.06, costIncomplete: false });
  assert.deepEqual(body.usage.runs[ids.run], body.usage.total);
  assert.ok(body.month.cost >= 0.06);
  assert.equal(body.month.state, 'ok');
});

test('a demo visitor sees neither the month nor a menu, and cannot change the model', async () => {
  await db.query('UPDATE pogil_classes SET demo_mode = 1 WHERE id = ?', [ids.class]);
  currentUser = { id: ids.other, role: 'instructor', email: 'guest@colearn-ai.demo' };
  const { status, body } = await request('GET', ids.course, ids.activity);
  assert.equal(status, 200);
  assert.equal(body.month, null);
  assert.equal(body.canChange, false);
  assert.equal((await request('PUT', ids.course, ids.activity, { model: 'claude-opus-5-6' })).status, 403);
});
