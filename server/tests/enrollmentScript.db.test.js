// scripts/enrollStudentsByCourseCode.js, run as a person would: no server, no login.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');
const test = require('node:test');

const db = require('../db');

const tag = `enroll-script-${Date.now()}`;
const code = `${tag}-code`;
const emails = [1, 2, 3].map((i) => `${tag}${i}@example.test`);
let classId;
let courseId;

function run(answers) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(__dirname, '../scripts/enrollStudentsByCourseCode.js')], { env: process.env });
    const left = [...answers];
    let out = '';
    const read = (chunk) => {
      out += chunk;
      if (left.length && /: $/.test(out)) child.stdin.write(`${left.shift()}\n`);
    };
    child.stdout.on('data', read);
    child.stderr.on('data', read);
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, out }));
  });
}

test.before(async () => {
  const [c] = await db.query('INSERT INTO pogil_classes (name) VALUES (?)', [tag]);
  classId = c.insertId;
  const [r] = await db.query("INSERT INTO courses (name, code, section, semester, year, class_id) VALUES (?, ?, '1', 'fall', 2026, ?)", [tag, code, classId]);
  courseId = r.insertId;
});

test.after(async () => {
  await db.query('DELETE FROM course_enrollments WHERE course_id = ?', [courseId]);
  await db.query('DELETE FROM courses WHERE id = ?', [courseId]);
  await db.query('DELETE FROM pogil_classes WHERE id = ?', [classId]);
  await db.query('DELETE FROM users WHERE email IN (?)', [emails]);
  await db.end();
});

test('a wrong join code stops before any account is made, and shows the codes there are', async () => {
  const { status, out } = await run([`${tag}-wrong`, `${tag}@example.test`, '3']);
  assert.equal(status, 1);
  assert.match(out, /No class has the join code/);
  assert.ok(out.includes(code));
  const [[{ n }]] = await db.query('SELECT COUNT(*) AS n FROM users WHERE email IN (?)', [emails]);
  assert.equal(Number(n), 0);
});

test('students are created and enrolled once, however often it runs', async () => {
  const answers = [code, `${tag}@example.test`, '3'];
  const first = await run(answers);
  assert.equal(first.status, 0, first.out);
  assert.match(first.out, /3 enrolled, 0 already/);
  const second = await run(answers);
  assert.match(second.out, /0 enrolled, 3 already/);
  const [[{ n }]] = await db.query('SELECT COUNT(*) AS n FROM course_enrollments WHERE course_id = ?', [courseId]);
  assert.equal(Number(n), 3);
});
