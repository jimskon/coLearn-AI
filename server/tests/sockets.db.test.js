'use strict';

// Who may join a run's live updates, and send and receive them.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const session = require('express-session');
const { io: connectClient } = require('socket.io-client');
const db = require('../db');
const { attachSockets } = require('../sockets');

const PREFIX = `sockets-${process.pid}-${Date.now()}`;
const ORIGIN = 'https://colearn.example';
const ids = { users: [], classes: [], courses: [], activities: [], instances: [] };
const w = {};
const open = new Set();
let seq = 0;
let live; // the running server

async function insert(kind, table, row) {
  const [result] = await db.query(`INSERT INTO ${table} SET ?`, [row]);
  ids[kind].push(result.insertId);
  return result.insertId;
}

async function user(role, domain = 'example.com') {
  seq += 1;
  const email = `${PREFIX}-${seq}@${domain}`;
  const id = await insert('users', 'users', { name: `${role} ${seq}`, email, password_hash: 'not-used', role });
  return { id, role, email };
}

async function courseWithRun(instructorId, demo = 0) {
  seq += 1;
  const classId = await insert('classes', 'pogil_classes', { name: `${PREFIX}-class-${seq}`, demo_mode: demo });
  const courseId = await insert('courses', 'courses', {
    name: `${PREFIX}-course-${seq}`, code: `${PREFIX}-${seq}`, section: 'A', semester: 'fall', year: 2026,
    instructor_id: instructorId, class_id: classId,
  });
  const activityId = await insert('activities', 'pogil_activities', {
    name: `${PREFIX}-activity-${seq}`, title: 'Loops', class_id: classId, created_by: instructorId,
    source_type: 'local', content_text: '\\title{Loops}',
  });
  return insert('instances', 'activity_instances', { activity_id: activityId, course_id: courseId, group_number: 1 });
}

const addToGroup = (instanceId, u) =>
  db.query('INSERT INTO group_members (activity_instance_id, student_id) VALUES (?, ?)', [instanceId, u.id]);

/** A server with its own in-memory sessions: starting another is a restart. */
async function startServer(port = 0) {
  const app = express();
  const sessionMiddleware = session({ secret: 'test', resave: false, saveUninitialized: false });
  app.use(sessionMiddleware);
  app.post('/login/:id', (req, res) => {
    req.session.userId = Number(req.params.id);
    res.json({ ok: true });
  });
  app.use('/api/auth', require('../auth/routes'));
  const server = http.createServer(app);
  const io = attachSockets(server, {
    sessionMiddleware,
    isAllowedOrigin: (origin) => !origin || origin === ORIGIN,
  });
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  return {
    port: server.address().port,
    url: `http://127.0.0.1:${server.address().port}`,
    stop: () => new Promise((resolve) => { io.close(resolve); server.closeAllConnections?.(); }),
  };
}

async function login(u) {
  const res = await fetch(`${live.url}/login/${u.id}`, { method: 'POST', headers: { Connection: 'close' } });
  return res.headers.get('set-cookie').split(';')[0];
}

function client(cookie, { origin = ORIGIN, ...options } = {}) {
  const socket = connectClient(live.url, {
    transports: ['websocket'],
    forceNew: true,
    reconnectionDelay: 50,
    reconnectionDelayMax: 100,
    extraHeaders: { ...(cookie ? { Cookie: cookie } : {}), ...(origin ? { Origin: origin } : {}) },
    ...options,
  });
  socket.received = [];
  socket.onAny((event, msg) => socket.received.push({ event, ...msg }));
  open.add(socket);
  return socket;
}

const once = (socket, event) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`no ${event} within 3 s`)), 3000);
  socket.once(event, (value) => { clearTimeout(timer); resolve(value); });
});
const join = (socket, instanceId) => socket.timeout(3000).emitWithAck('instance:join', { instanceId });
const pause = (ms = 150) => new Promise((resolve) => setTimeout(resolve, ms));

async function signedIn(u, instanceId) {
  const socket = client(await login(u));
  await once(socket, 'connect');
  if (instanceId) assert.deepEqual(await join(socket, instanceId), { ok: true, userId: u.id, demoGuest: u === w.guest });
  return socket;
}

test.before(async () => {
  await db.query(`CREATE TABLE IF NOT EXISTS group_members (
    id INT AUTO_INCREMENT PRIMARY KEY, activity_instance_id INT NOT NULL, student_id INT NOT NULL,
    role VARCHAR(32) DEFAULT NULL, connected TINYINT(1) NOT NULL DEFAULT 0, last_heartbeat DATETIME NULL,
    UNIQUE KEY uniq_group_member (activity_instance_id, student_id))`);
  await db.query(`CREATE TABLE IF NOT EXISTS group_activity_slices (
    activity_instance_id INT NOT NULL, slice_start DATETIME NOT NULL, user_id INT NOT NULL,
    edits TINYINT UNSIGNED NOT NULL DEFAULT 0, runs TINYINT UNSIGNED NOT NULL DEFAULT 0,
    submits TINYINT UNSIGNED NOT NULL DEFAULT 0, sandbox TINYINT UNSIGNED NOT NULL DEFAULT 0,
    ai_waits TINYINT UNSIGNED NOT NULL DEFAULT 0,
    PRIMARY KEY (activity_instance_id, slice_start, user_id))`);

  w.teacher = await user('instructor');
  w.otherTeacher = await user('instructor');
  w.member = await user('student');
  w.partner = await user('student');
  w.outsider = await user('student');
  w.guest = await user('student', 'colearn-ai.demo');
  w.run = await courseWithRun(w.teacher.id);
  w.otherRun = await courseWithRun(w.otherTeacher.id);
  w.demoRun = await courseWithRun(w.teacher.id, 1);
  await addToGroup(w.run, w.member);
  await addToGroup(w.run, w.partner);
  await addToGroup(w.otherRun, w.outsider);
  await addToGroup(w.demoRun, w.guest);
  live = await startServer();
});

test.afterEach(() => {
  for (const socket of open) socket.disconnect();
  open.clear();
});

test.after(async () => {
  await live?.stop();
  for (const name of ['io', 'emitInstanceState', 'emitResponsePatch', 'emitAiTurn', 'emitAIPatch', 'endLiveSession', 'endLiveAccess']) {
    delete global[name];
  }
  if (ids.instances.length) {
    for (const table of ['group_activity_slices', 'group_members']) {
      await db.query(`DELETE FROM ${table} WHERE activity_instance_id IN (?)`, [ids.instances]);
    }
    await db.query('DELETE FROM activity_instances WHERE id IN (?)', [ids.instances]);
  }
  for (const [kind, table] of [['courses', 'courses'], ['activities', 'pogil_activities'], ['classes', 'pogil_classes'], ['users', 'users']]) {
    if (ids[kind].length) await db.query(`DELETE FROM ${table} WHERE id IN (?)`, [ids[kind]]);
  }
  await db.end();
});

test('without a login nobody can connect, so nobody can join', async () => {
  for (const cookie of [null, 'connect.sid=s%3Amade-up.signature']) {
    const socket = client(cookie);
    const err = await once(socket, 'connect_error');
    assert.equal(err.data?.code, 'signed-out');
    assert.equal(socket.connected, false);
  }
});

test('other websites cannot connect, even with a login', async () => {
  const cookie = await login(w.member);
  const socket = client(cookie, { origin: 'https://elsewhere.example', reconnection: false });
  await once(socket, 'connect_error');
  assert.equal(socket.connected, false);

  const polling = client(cookie, { origin: 'https://elsewhere.example', reconnection: false, transports: ['polling'] });
  await once(polling, 'connect_error');
  assert.equal(polling.connected, false);
});

test('group members and the instructor get live updates, under the sender\'s own id', async () => {
  const member = await signedIn(w.member, w.run);
  const partner = await signedIn(w.partner, w.run);
  const teacher = await signedIn(w.teacher, w.run);

  // The page sends the run number from its address, so as text.
  const typed = Promise.all([partner, teacher].map((watcher) => once(watcher, 'response:update')));
  member.emit('response:update', { instanceId: String(w.run), responseKey: '1a', value: 'typed', answeredBy: w.partner.id });
  for (const msg of await typed) {
    assert.equal(msg.value, 'typed');
    assert.equal(msg.answeredBy, w.member.id, 'the claimed id is ignored');
  }
  member.emit('response:upsert', { instanceId: w.run, key: '1b', value: 'more', answeredBy: w.partner.id });
  assert.equal((await once(partner, 'response:patch')).answeredBy, w.member.id);
  member.emit('feedback:update', { instanceId: w.run, responseKey: '1acode1', feedback: 'Check the loop.' });
  assert.equal((await once(teacher, 'feedback:update')).feedback, 'Check the loop.');

  global.emitInstanceState(String(w.run), { activeStudentId: w.partner.id });
  assert.deepEqual((await once(teacher, 'instance:state')).patch, { activeStudentId: w.partner.id });
  await pause();
  assert.deepEqual(member.received.map((m) => m.event), ['instance:state'], 'nothing echoes to the sender');
  const [rows] = await db.query('SELECT DISTINCT user_id FROM group_activity_slices WHERE activity_instance_id = ?', [w.run]);
  assert.deepEqual(rows.map((r) => r.user_id), [w.member.id], 'typing is recorded for the real sender');
});

test('a TA of the class gets live updates until they are removed', async () => {
  const ta = await user('student');
  const [[{ course_id: courseId }]] = await db.query('SELECT course_id FROM activity_instances WHERE id = ?', [w.run]);
  await db.query("INSERT INTO course_staff (course_id, user_id, role) VALUES (?, ?, 'ta')", [courseId, ta.id]);
  const member = await signedIn(w.member, w.run);
  const watcher = await signedIn(ta, w.run);
  assert.deepEqual(await join(watcher, w.otherRun), { ok: false, code: 'forbidden' });
  const typed = once(watcher, 'response:update');
  member.emit('response:update', { instanceId: w.run, responseKey: '1a', value: 'typed' });
  assert.equal((await typed).value, 'typed');

  global.endLiveAccess(w.run, ta.id); // what removing them does (courses/staff.js)
  const before = watcher.received.length;
  member.emit('response:update', { instanceId: w.run, responseKey: '1a', value: 'private' });
  await pause();
  assert.equal(watcher.received.length, before);
});

test('people outside the group cannot join, listen, or send', async () => {
  const member = await signedIn(w.member, w.run);
  for (const outsider of [w.outsider, w.otherTeacher, w.guest]) {
    const socket = await signedIn(outsider);
    assert.deepEqual(await join(socket, w.run), { ok: false, code: 'forbidden' });
    assert.deepEqual(await socket.timeout(3000).emitWithAck('joinRoom', w.run), { ok: false, code: 'forbidden' });
    for (const event of ['response:update', 'response:upsert', 'feedback:update']) {
      socket.emit(event, { instanceId: w.run, responseKey: '1a', key: '1a', value: 'fake', feedback: 'fake', answeredBy: w.member.id });
    }
    member.emit('response:update', { instanceId: w.run, responseKey: '1a', value: 'private' });
    global.emitInstanceState(w.run, { total: 5 });
    await pause();
    assert.deepEqual(socket.received, []);
  }
  assert.ok(member.received.every((m) => m.event === 'instance:state'), 'no fake message arrived');

  const missing = await signedIn(w.outsider);
  assert.deepEqual(await join(missing, 2147480000), { ok: false, code: 'forbidden' });
});

test('someone with access who has not joined cannot send', async () => {
  const partner = await signedIn(w.partner, w.run);
  const member = await signedIn(w.member);
  member.emit('response:update', { instanceId: w.run, responseKey: '1a', value: 'not joined' });
  await pause();
  assert.deepEqual(partner.received, []);

  await join(member, w.run);
  member.emit('instance:leave', { instanceId: w.run });
  member.emit('response:update', { instanceId: w.run, responseKey: '1a', value: 'left' });
  await pause();
  assert.deepEqual(partner.received, []);
});

test('messages sent right behind the join arrive, in order', async () => {
  const partner = await signedIn(w.partner, w.run);
  const member = client(await login(w.member)); // not connected yet: everything below is queued
  member.emit('instance:join', { instanceId: w.run });
  for (const value of ['a', 'ab', 'abc']) {
    member.emit('response:update', { instanceId: w.run, responseKey: '1a', value });
  }
  await once(member, 'connect');
  await pause();
  assert.deepEqual(partner.received.map((m) => m.value), ['a', 'ab', 'abc']);
});

test('a demo guest gets live updates in their own demo run', async () => {
  const guest = await signedIn(w.guest, w.demoRun);
  const teacher = await signedIn(w.teacher, w.demoRun);
  guest.emit('response:update', { instanceId: w.demoRun, responseKey: '1a', value: 'hello' });
  assert.equal((await once(teacher, 'response:update')).answeredBy, w.guest.id);
});

test('malformed messages do not stop the server', async () => {
  const member = await signedIn(w.member, w.run);
  for (const event of ['instance:join', 'instance:leave', 'joinRoom', 'response:update', 'response:upsert', 'feedback:update']) {
    member.emit(event);
    member.emit(event, null);
    member.emit(event, { instanceId: { toString: 1 } });
    member.emit(event, { instanceId: w.run, responseKey: { toString: 1 }, key: { toString: 1 } });
  }
  assert.equal((await join(member, `${w.run} or 1`)).code, 'bad-id');
  assert.equal((await join(member, w.run)).ok, true);
});

test('logging out, or leaving the group, ends live updates', async () => {
  const cookie = await login(w.member);
  const member = client(cookie);
  await once(member, 'connect');
  await join(member, w.run);
  const partner = await signedIn(w.partner, w.run);

  global.endLiveAccess(String(w.run), String(w.partner.id));
  partner.emit('response:update', { instanceId: w.run, responseKey: '1a', value: 'removed' });
  global.emitInstanceState(w.run, { total: 6 });
  await pause();
  assert.deepEqual(partner.received, []);
  assert.deepEqual(member.received.map((m) => m.event), ['instance:state']);

  const ended = once(member, 'disconnect');
  await fetch(`${live.url}/api/auth/logout`, { method: 'POST', headers: { Cookie: cookie, Connection: 'close' } });
  assert.equal(await ended, 'io server disconnect');
  assert.equal(partner.connected, true, 'other people stay connected');
  member.connect();
  assert.equal((await once(member, 'connect_error')).data?.code, 'signed-out');
});

test('after a restart the old login is refused, and a new one joins again', async () => {
  const headers = { Cookie: await login(w.member), Origin: ORIGIN };
  const member = client(null, { extraHeaders: headers });
  await once(member, 'connect');
  await join(member, w.run);
  // As useRunActivitySync does: join first, ahead of anything typed while offline.
  member.on('disconnect', () => member.emit('instance:join', { instanceId: w.run }));

  let refusal = null; // set by the restarted server, not by attempts while it was down
  member.on('connect_error', (err) => { if (err.data) refusal = err.data.code; });
  await live.stop();
  live = await startServer(live.port);
  for (let i = 0; i < 30 && !refusal; i += 1) await pause(100);
  assert.equal(refusal, 'signed-out');

  const partner = await signedIn(w.partner, w.run);
  member.emit('response:update', { instanceId: w.run, responseKey: '1a', value: 'typed while signed out' });
  headers.Cookie = await login(w.member);
  member.connect();
  assert.equal((await once(partner, 'response:update')).value, 'typed while signed out');
});
