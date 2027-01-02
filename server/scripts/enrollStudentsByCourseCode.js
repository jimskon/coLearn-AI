// server/scripts/enrollStudentsByCourseCode.js
// Given a course code, generate (or reuse) N demo students and enroll them.
// - If student exists, reuse.
// - Else insert directly into the DB (no email verification step).
// - Ensure role is "student".
// - Enroll is idempotent (ignore already-enrolled).
//
// Run with: node server/scripts/enrollStudentsByCourseCode.js

const bcrypt = require('bcrypt');
const readline = require('readline');
const db = require('../db');
const { findCourse, enrollUser } = require('./enrollment');

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

const PASSWORD = process.env.DEMO_PASSWORD || 'KenyonAI';   // Shared demo password

let PASSWORD_HASH = null;

function prompt(q) {
  return new Promise(resolve => rl.question(q, resolve));
}

function getRandomName() {
  const first = ["James","Mary","John","Patricia","Robert","Jennifer","Michael","Linda","William","Elizabeth",
    "David","Barbara","Richard","Susan","Joseph","Jessica","Thomas","Sarah","Charles","Karen",
    "Christopher","Nancy","Daniel","Lisa","Matthew","Betty","Anthony","Margaret","Donald","Sandra",
    "Mark","Ashley","Paul","Kimberly","Steven","Emily","Andrew","Donna","Kenneth","Michelle",
    "George","Dorothy","Joshua","Carol","Kevin","Amanda","Brian","Melissa","Edward","Deborah"
  ];
  const last = ["Smith","Johnson","Williams","Brown","Jones","Garcia","Miller","Davis","Rodriguez","Martinez",
    "Hernandez","Lopez","Gonzalez","Wilson","Anderson","Thomas","Taylor","Moore","Jackson","Martin",
    "Lee","Perez","Thompson","White","Harris","Sanchez","Clark","Ramirez","Lewis","Robinson",
    "Walker","Young","Allen","King","Wright","Scott","Torres","Nguyen","Hill","Flores",
    "Green","Adams","Nelson","Baker","Hall","Rivera","Campbell","Mitchell","Carter","Roberts"
  ];
  return `${first[Math.floor(Math.random() * first.length)]} ${last[Math.floor(Math.random() * last.length)]}`;
}

// ---------------- user helpers ----------------

async function getUserByEmail(email) {
  const [[user]] = await db.query(
    'SELECT id, name, email, role FROM users WHERE email = ?',
    [email]
  );
  return user || null;
}

async function ensureRole(user, desiredRole) {
  if (!user?.id) return user;
  if (user.role !== desiredRole) {
    console.log(`→ Updating role for ${user.email} from ${user.role} to ${desiredRole}`);
    await db.query('UPDATE users SET role = ? WHERE id = ?', [desiredRole, user.id]);
    return { ...user, role: desiredRole };
  }
  return user;
}

// Insert directly into the DB. /auth/register only creates the user when the
// server runs with AUTH_DEV_AUTO_VERIFY=true; otherwise it emails a confirmation
// code and leaves the user in pending_users.
async function registerOrReuseUser(email, name, desiredRole) {
  console.log(`\n=== Creating ${desiredRole} ${email} (or reusing) ===`);

  const existing = await getUserByEmail(email);
  if (existing) {
    console.log(`✔ Reused existing user ${email} (id ${existing.id})`);
    return ensureRole(existing, desiredRole);
  }

  const [result] = await db.query(
    'INSERT INTO users (name, email, password_hash, role) VALUES (?, ?, ?, ?)',
    [name, email, PASSWORD_HASH, desiredRole]
  );
  // Clear any stale signup left by an earlier run through /auth/register.
  await db.query('DELETE FROM pending_users WHERE email = ?', [email]);

  console.log(`✔ Created user ${email} with id ${result.insertId}`);
  return { id: result.insertId, name, email, role: desiredRole };
}

function makeEmailFromTemplate(template, i) {
  // Supports:
  //  - "demo-student@demo.local" -> demo-student1@demo.local, demo-student2@...
  //  - "demo-student+{i}@demo.local" -> demo-student+1@demo.local, ...
  if (template.includes('{i}')) return template.replaceAll('{i}', String(i));
  return template.replace('@', `${i}@`);
}

async function main() {
  try {
    console.log('=== Enroll Demo Students into Existing Course Code (idempotent) ===');

    const courseCode = (await prompt('\nCourse code to enroll into (must already exist): ')).trim();
    if (!courseCode) throw new Error('Course code is required.');
    const course = await findCourse(courseCode); // before any account is made

    const studentTemplate = (await prompt('\nStudent email template (e.g., demo-student@demo.local OR demo-student+{i}@demo.local): ')).trim();
    if (!studentTemplate.includes('@')) {
      throw new Error('Student email template must include an "@".');
    }

    const numStudentsStr = await prompt('Number of demo students to create/enroll (e.g., 6): ');
    const numStudents = Math.max(1, parseInt(numStudentsStr, 10) || 4);

    PASSWORD_HASH = await bcrypt.hash(PASSWORD, 10);

    // 1) Create/reuse students
    const students = [];
    for (let i = 1; i <= numStudents; i++) {
      const email = makeEmailFromTemplate(studentTemplate, i);
      const student = await registerOrReuseUser(email, getRandomName(), 'student');
      students.push(student);
    }

    // 2) Enroll students
    console.log(`\n=== Enrolling ${students.length} students into ${course.name} (${course.code}) ===`);
    let added = 0;
    for (const s of students) {
      if (await enrollUser(course.id, s.id)) added += 1;
    }
    console.log(`✔ ${added} enrolled, ${students.length - added} already in the class`);

    console.log('\n🎉 Done.');
    console.log(`All demo accounts use password: ${PASSWORD}`);
    console.log('Students:');
    for (const s of students) {
      console.log(`  ${s.email}`);
    }

  } catch (error) {
    console.error('\n❌ Error:', error.message);
    process.exitCode = 1;
  } finally {
    rl.close();
    await db.end();
  }
}

main();
