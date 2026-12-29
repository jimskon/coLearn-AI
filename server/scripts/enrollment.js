// Enrolling accounts from a script. POST /api/courses/enroll-by-code only lets
// people enroll themselves, so scripts write to the database directly.
const defaultDb = require('../db');

/** The class with this join code. Throws if there is none, naming the newest ones. */
async function findCourse(code, db = defaultDb) {
  const [[course]] = await db.query('SELECT id, name, code FROM courses WHERE code = ?', [code]);
  if (course) return course;
  const [recent] = await db.query("SELECT name, code FROM courses WHERE code <> '' ORDER BY id DESC LIMIT 8");
  const list = recent.map((c) => `\n    ${c.code}  (${c.name})`).join('');
  throw new Error(`No class has the join code "${code}".${list ? ` The newest classes are:${list}` : ''}`);
}

/** Enroll a user; false if already enrolled. */
async function enrollUser(courseId, userId, db = defaultDb) {
  const [result] = await db.query(
    'INSERT IGNORE INTO course_enrollments (student_id, course_id) VALUES (?, ?)',
    [userId, courseId]
  );
  return result.affectedRows > 0;
}

module.exports = { findCourse, enrollUser };
