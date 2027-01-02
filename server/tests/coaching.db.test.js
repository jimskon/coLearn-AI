'use strict';

// Coaching of a run (coaching/, migration 029): the clock, what is stored, who
// may use it, and going on. The AI is a stand-in; its notes are set per test.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

Object.assign(process.env, {
  OPENAI_API_KEY: 'test-key',
  ANTHROPIC_API_KEY: 'unit-anthropic',
  AI_PROVIDER: 'anthropic',
  AI_MODEL: 'claude-opus-5-6',
  AI_FALLBACK_MODEL: '',
});

const express = require('express');
const db = require('../db');
const { __testHooks } = require('../ai/client');
const { clearCoaching } = require('../coaching/service');

const ids = {};
let server;
let base;
let currentUser;
let notes; // the AI's next notes, or null when it is down
let calls = 0;
let runs = 0;

const insert = async (sql, params) => (await db.query(sql, params))[0].insertId;
const tag = `coaching-${process.pid}-${Date.now()}`;
const plan = { sectionKey: 'section-1', sectionMinutes: 10, groupsInSection: 2, indexInSection: 0 };

const about = (status, extra = {}) => ({
  effort: 'real', ideas: [{ idea: 'Indexes start at 0.', main: true, status }], well_reasoned: false, asked: null, reply: null,
  good: 'You ran the code.', next: 'Which index printed apple?', review: 'You ran the code. Indexes start at 0.', ...extra,
});
const noted = (status, extra) => ({
  q1: about(status, extra), follow_up: 'What about a list of 100?', follow_up_question: 'q1',
});

async function call(method, route, body, user = ids.student) {
  currentUser = { id: user, role: user === ids.teacher ? 'instructor' : 'student' };
  const res = await fetch(`${base}/api/coaching/${route}`, {
    method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
}
const check = (run, extra = {}) => call('POST', `${run}/check`, {
  groupNum: 1, plan, questions: [{ qid: '1a', kind: 'text', questionText: 'What is the relationship?', answer: 'apple' }], ...extra,
});
const row = async (run, group = 1) =>
  (await db.query('SELECT * FROM coaching_groups WHERE activity_instance_id = ? AND group_num = ?', [run, group]))[0][0];
const setUsed = (run, seconds) =>
  db.query('UPDATE coaching_groups SET active_seconds = ? WHERE activity_instance_id = ?', [seconds, run]);

async function newRun() {
  runs += 1;
  const run = await insert(
    'INSERT INTO activity_instances (activity_id, course_id, group_number) VALUES (?, ?, ?)', [ids.activity, ids.course, runs]
  );
  for (const id of [ids.student, ids.partner]) {
    await db.query('INSERT INTO group_members (activity_instance_id, student_id, role, connected) VALUES (?, ?, ?, 1)',
      [run, id, id === ids.student ? 'facilitator' : 'analyst']);
  }
  return run;
}

test.before(async () => {
  const sql = fs.readFileSync(path.join(__dirname, '../../migrations/029_2026-12-25_add_coaching.sql'), 'utf8').replace(/^--.*$/gm, '');
  // Twice: the migration must be safe to repeat.
  for (let i = 0; i < 2; i += 1) {
    for (const statement of sql.split(/;\s*\n/).map((s) => s.trim()).filter(Boolean)) await db.query(statement);
  }
  __testHooks.clients.anthropic = {
    messages: {
      create: async () => {
        calls += 1;
        if (!notes) throw new Error('down');
        return { stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(notes) }], usage: { input_tokens: 1, output_tokens: 1 } };
      },
    },
  };

  const user = (name, role) => insert(
    'INSERT INTO users (name, email, password_hash, role) VALUES (?, ?, ?, ?)', [name, `${name}-${tag}@example.test`, 'x', role]
  );
  ids.teacher = await user('teacher', 'instructor');
  ids.student = await user('student', 'student');
  ids.partner = await user('partner', 'student');
  ids.stranger = await user('stranger', 'student');
  ids.class = await insert('INSERT INTO pogil_classes (name, created_by) VALUES (?, ?)', [tag, ids.teacher]);
  ids.activity = await insert('INSERT INTO pogil_activities (name, title, class_id) VALUES (?, ?, ?)', [tag, tag, ids.class]);
  ids.course = await insert(
    "INSERT INTO courses (name, code, section, semester, year, instructor_id, class_id) VALUES (?, ?, '1', 'fall', 2026, ?, ?)",
    [tag, tag.slice(-12), ids.teacher, ids.class]
  );

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = currentUser; next(); });
  app.use('/api/coaching', require('../coaching/routes'));
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await db.query('DELETE FROM activity_instances WHERE activity_id = ?', [ids.activity]);
  await db.query('DELETE FROM courses WHERE id = ?', [ids.course]);
  await db.query('DELETE FROM pogil_activities WHERE id = ?', [ids.activity]);
  await db.query('DELETE FROM pogil_classes WHERE id = ?', [ids.class]);
  await db.query('DELETE FROM users WHERE id IN (?)', [[ids.teacher, ids.student, ids.partner, ids.stranger]]);
  await db.end();
});

test('only the group and its teacher may use a run\'s coaching; previews are for staff', async () => {
  const run = await newRun();
  assert.equal((await call('GET', String(run), null, ids.stranger)).status, 403);
  assert.equal((await call('POST', `${run}/tick`, { groupNum: 1, plan }, ids.stranger)).status, 403);
  assert.equal((await call('GET', String(run))).status, 200);
  assert.equal((await call('GET', String(run), null, ids.teacher)).status, 200);
  assert.equal((await call('POST', 'preview', { groupNum: 1 })).status, 403);
  assert.equal((await check(run, { questions: [] })).status, 400);
  assert.equal((await check(run, { groupNum: 0 })).status, 400);
});

test('several pages at once start one clock, and it stops while paused', async () => {
  const run = await newRun();
  const all = await Promise.all(Array.from({ length: 8 }, (_, i) =>
    call('POST', `${run}/tick`, { groupNum: 1, plan, active: true }, i % 2 ? ids.student : ids.partner)));
  assert.deepEqual(all.map((r) => r.status), Array(8).fill(200));
  assert.equal(all[0].body.state.plannedSeconds, 300);
  assert.ok(Number((await row(run)).active_seconds) < 5);

  const back = () => db.query('UPDATE coaching_groups SET last_tick_at = last_tick_at - INTERVAL 20 SECOND WHERE activity_instance_id = ?', [run]);
  await back();
  await call('POST', `${run}/tick`, { groupNum: 1, plan });
  const used = Number((await row(run)).active_seconds);
  assert.ok(used >= 20 && used < 26, `used ${used}`);
  await db.query('UPDATE activity_instances SET section_timer_paused = 1 WHERE id = ?', [run]);
  await back();
  await call('POST', `${run}/tick`, { groupNum: 1, plan });
  assert.equal(Number((await row(run)).active_seconds), used);
});

test('the next question group gets what is left of the section', async () => {
  const run = await newRun();
  await call('POST', `${run}/tick`, { groupNum: 1, plan });
  await setUsed(run, 420);
  const { body } = await call('POST', `${run}/tick`, { groupNum: 2, plan: { ...plan, indexInSection: 1 } });
  assert.equal(body.state.plannedSeconds, 180);
});

test('open work: a nudge, then Continue once the time is up, then a review on leaving', async () => {
  const run = await newRun();
  notes = noted('missing');
  let { body } = await check(run);
  assert.deepEqual([body.advance, body.state.reply.kind, body.state.canContinue, body.open], [false, 'nudge', false, { '1a': true }]);

  // Neither the button nor the page can skip ahead of the server's clock.
  for (const trigger of ['continue', 'time']) {
    ({ body } = await check(run, { trigger }));
    assert.equal(body.advance, false);
  }

  await setUsed(run, 310);
  ({ body } = await check(run, { trigger: 'time' }));
  assert.deepEqual([body.advance, body.state.canContinue], [false, true]);
  ({ body } = await check(run, { trigger: 'continue' }));
  assert.deepEqual([body.advance, body.forced, body.state.reply.kind], [true, true, 'review']);
  assert.equal(body.state.reply.text, 'You ran the code. Indexes start at 0.');
  assert.equal((await row(run)).finished_by, 'continue');

  // Everything said is kept, and a page opened later still sees the review.
  const [[{ n }]] = await db.query('SELECT COUNT(*) AS n FROM coaching_replies WHERE activity_instance_id = ?', [run]);
  assert.equal(Number(n), 5);
  const { body: later } = await call('GET', String(run), null, ids.partner);
  assert.deepEqual([later.groups[0].finished, later.groups[0].reply.kind], [true, 'review']);
  assert.deepEqual([later.groups[0].questions['1a'].kind, later.groups[0].questions['1a'].earlier], ['review', ['Which index printed apple?']]);
});

test('each question keeps its own remarks, also for the other students, and a complete answer stays complete', async () => {
  const run = await newRun();
  const ask = (first, second) => check(run, {
    questions: [['1a', first], ['1b', second]].map(([qid, answer]) => ({ qid, kind: 'text', questionText: 'Why?', answer })),
  });
  notes = { ...noted('present'), q2: about('missing') };
  let { body } = await ask('it starts at 0', 'apple');
  assert.deepEqual(body.open, { '1a': false, '1b': true });
  assert.deepEqual([body.state.questions['1a'].text, body.state.questions['1b'].text], [null, 'Which index printed apple?']);

  // The AI changes its mind about an answer that did not change: the group is not sent back to it.
  notes = { ...noted('missing'), q2: about('missing', { next: 'Count from the start.' }) };
  ({ body } = await ask('it starts at 0', 'apple is the very first one in the list'));
  assert.deepEqual(body.open, { '1a': false, '1b': true });
  assert.deepEqual(body.state.questions['1b'].earlier, ['Which index printed apple?']);

  const { body: seen } = await call('GET', String(run), null, ids.partner);
  assert.equal(seen.groups[0].questions['1b'].text, 'Count from the start.');
  const { body: ticked } = await call('POST', `${run}/tick`, { groupNum: 1, plan }, ids.partner);
  assert.deepEqual(ticked.state.questions, seen.groups[0].questions);
  // The AI's own notes stay on the server.
  assert.doesNotMatch(JSON.stringify(seen), /Indexes start at 0/);

  const [rows] = await db.query('SELECT reply_text, notes FROM coaching_replies WHERE activity_instance_id = ? ORDER BY id', [run]);
  assert.deepEqual(rows.map((saved) => saved.reply_text), ['1b: Which index printed apple?', '1b: Count from the start.']);
  assert.equal(JSON.parse(rows[1].notes).told['1b'].earlier, undefined);
});

test('the extra time takes the group on', async () => {
  const run = await newRun();
  notes = noted('missing');
  await call('POST', `${run}/tick`, { groupNum: 1, plan });
  await setUsed(run, 365);
  const { body } = await check(run, { trigger: 'time' });
  assert.deepEqual([body.advance, body.state.reply.kind], [true, 'review']);
  assert.equal((await row(run)).finished_by, 'time');
});

test('a fast strong answer gets a question for somebody else, once, and no second AI call', async () => {
  const run = await newRun();
  notes = noted('present');
  let { body } = await check(run);
  assert.deepEqual([body.advance, body.state.reply.kind, body.state.canContinue], [false, 'follow_up', true]);
  assert.equal(body.state.reply.forName, 'partner');
  assert.deepEqual([body.state.questions['1a'].kind, body.state.questions['1a'].forName], ['follow_up', 'partner']);
  const before = calls;
  ({ body } = await check(run, { trigger: 'continue' }));
  assert.deepEqual([body.advance, body.state.reply], [true, { kind: 'praise', text: 'You ran the code.', forName: null }]);
  assert.deepEqual(body.state.questions['1a'].earlier, ['What about a list of 100?']);
  assert.equal(calls, before);
});

test('changing only the code beside a text answer counts as a change', async () => {
  notes = noted('present');
  const run = await newRun();
  const question = { qid: '1a', kind: 'text', questionText: 'Write it, then explain.', answer: 'an error', codeChanged: true };
  await check(run, { questions: [{ ...question, codeContext: 'x[4] = 1' }] });
  const before = calls;
  await check(run, { questions: [{ ...question, codeContext: 'x[3] = 1' }] });
  assert.equal(calls, before + 1);
});

test('a well reasoned answer is praised on the way out, unless praise is off', async () => {
  notes = noted('present', { well_reasoned: true });
  for (const [activityAiMode, kind] of [['positive', 'praise'], ['no-positive', undefined]]) {
    const run = await newRun();
    await check(run, { activityAiMode });
    const { body } = await check(run, { activityAiMode, trigger: 'continue' });
    assert.deepEqual([body.advance, body.state.reply?.kind], [true, kind]);
  }
});

test('without the AI the group can go on, and earlier notes are kept', async () => {
  const run = await newRun();
  notes = noted('missing');
  await check(run);
  notes = null;
  let { body } = await check(run);
  assert.deepEqual([body.advance, body.state.reply.kind, body.state.canContinue, body.open], [false, 'unavailable', true, {}]);
  assert.ok((await row(run)).notes);
  ({ body } = await check(run, { trigger: 'continue' }));
  assert.equal(body.advance, true);
});

test('an ended run gets no more coaching; clearing a run forgets it', async () => {
  const run = await newRun();
  notes = noted('missing');
  await check(run);
  await clearCoaching(db, [run]);
  assert.equal(await row(run), undefined);
  await db.query('UPDATE activity_instances SET ended_at = UTC_TIMESTAMP() WHERE id = ?', [run]);
  const { status } = await check(run);
  assert.ok(status >= 400 && status < 500, `status ${status}`);
});

test('notes that skip a question are asked for once more', async () => {
  const run = await newRun();
  const questions = ['1a', '1b'].map((qid) => ({ qid, kind: 'text', questionText: 'Why?', answer: 'apple' }));
  notes = noted('missing');
  const before = calls;
  const { body } = await check(run, { questions });
  assert.deepEqual([calls - before, body.state.reply.kind], [2, 'unavailable']);
});
