// server/auth/routes.js
const express = require('express');
const bcrypt = require('bcrypt');
const crypto = require('node:crypto');
const pool = require('../db');
const router = express.Router();
const { sendCodeEmail } = require('../utils/mailDelivery');
const { ensureDemoModeSchema } = require('../utils/demoModeSchema');
const { recordAuditEvent } = require('../utils/auditLogger');
const { recordPresenceChange } = require('../utils/turnEvents');
const {
  CODE_TTL_MINUTES,
  EMAIL_REQUEST_LIMITS,
  IP_REQUEST_LIMITS,
  GUESS_LIMITS,
  generateCode,
  createLimiter,
  createResetCodes,
} = require('./codes');
// Matches PRESENCE_WINDOW_SEC in activity_instances/controller.js.
const LOGOUT_PRESENCE_WINDOW_SEC = 120;


// ===== Config =====
// Registration-only: skip email + code verification
const DEV_AUTO_VERIFY = String(process.env.AUTH_DEV_AUTO_VERIFY).toLowerCase() === 'true';

// Login-only: skip password verification
const DEV_PASSWORDLESS_LOGIN =
  String(process.env.AUTH_DEV_PASSWORDLESS_LOGIN).toLowerCase() === 'true';

console.log('[auth] DEV_AUTO_VERIFY =', DEV_AUTO_VERIFY);
console.log('[auth] DEV_PASSWORDLESS_LOGIN =', DEV_PASSWORDLESS_LOGIN, 'raw =', process.env.AUTH_DEV_PASSWORDLESS_LOGIN);

const DEMO_ACTIVE_WINDOW_MINUTES = 2;
const DEMO_GROUP_MAX_SIZE = 2;

const MAX_EMAIL_LENGTH = 255; // users.email and pending_users.email

const resetCodes = createResetCodes();
const emailRequests = createLimiter(EMAIL_REQUEST_LIMITS);
const ipRequests = createLimiter(IP_REQUEST_LIMITS);
const registrationGuesses = createLimiter(GUESS_LIMITS);

// These values must be text: older mysql2 versions (package.json allows them)
// expand an object in a query parameter into SQL.
function allText(...values) {
  return values.every((value) => typeof value === 'string');
}

// Milliseconds to wait before another code may be requested, 0 if allowed.
// Counted for any address, registered or not, so it says nothing about which.
function codeRequestWait(req, purpose, email) {
  const ip = String(req.ip || '');
  // Without a visitor address from nginx everyone looks like this machine.
  const isLocal = !ip || ip === '::1' || /^(::ffff:)?127\./.test(ip);
  const ipWait = isLocal ? 0 : ipRequests.hit(ip);
  return ipWait || emailRequests.hit(`${purpose}:${email.trim().toLowerCase()}`);
}

function rejectTooManyCodes(res, waitMs) {
  const minutes = Math.ceil(waitMs / 60000);
  const wait = minutes > 90
    ? `${Math.ceil(minutes / 60)} hours`
    : `${minutes} minute${minutes === 1 ? '' : 's'}`;
  res.setHeader('Retry-After', String(Math.ceil(waitMs / 1000)));
  return res.status(429).json({ error: `Too many codes requested. Try again in ${wait}.` });
}

// Sent after the reply, which must not depend on (or wait for) the mail: that
// would show whether the address is registered. Failures are only logged.
function sendCodeInBackground({ recipientEmail, purpose, code }) {
  sendCodeEmail({
    recipientEmail,
    purpose,
    code,
    requestId: `${purpose}-${Date.now()}`,
  }).catch((err) => console.error(`[auth] Could not send ${purpose} code:`, err));
}

async function createUserDirect({ name, email, password }) {
  const hashedPassword = await bcrypt.hash(password, 10);
  const conn = await pool.getConnection();
  try {
    const [exists] = await conn.query('SELECT id FROM users WHERE email = ?', [email]);
    if (exists.length > 0) {
      // mimic “duplicate” for caller
      return { duplicate: true, user: exists[0] };
    }
    const [result] = await conn.query(
      'INSERT INTO users (name, email, password_hash) VALUES (?, ?, ?)',
      [name, email, hashedPassword]
    );
    const id = result.insertId;
    const [rows] = await conn.query('SELECT id, name, email, role FROM users WHERE id = ?', [id]);
    return { user: rows[0] };
  } finally {
    conn.release();
  }
}

function normalizeDemoGuestName(rawName) {
  const cleaned = String(rawName || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);

  return cleaned || null;
}

function normalizeDemoCode(rawCode) {
  return String(rawCode || '').trim().toLowerCase();
}

async function createGuestDemoUser(conn, demoCode, requestedName = '', role = 'student') {
  const [result] = await conn.query(
    'INSERT INTO users (name, email, password_hash, role) VALUES (?, ?, ?, ?)',
    [
      'Demo Guest',
      `demo-${String(demoCode || 'guest').toLowerCase()}-${Date.now()}-${crypto.randomUUID()}@colearn-ai.demo`,
      await bcrypt.hash(crypto.randomUUID(), 10),
      role,
    ]
  );

  const guestId = Number(result.insertId);
  const guestName =
    normalizeDemoGuestName(requestedName) ||
    `Guest ${guestId}`;

  await conn.query('UPDATE users SET name = ? WHERE id = ?', [guestName, guestId]);

  return {
    id: guestId,
    name: guestName,
    role,
  };
}

async function findDemoCourseForCode(conn, demoCode) {
  const normalizedDemoCode = normalizeDemoCode(demoCode);
  const [courses] = await conn.query(
    `SELECT c.id, c.name, c.code, pc.id AS class_id, pc.name AS class_name
       FROM courses c
       JOIN pogil_classes pc ON pc.id = c.class_id
      WHERE LOWER(TRIM(c.code)) = ?
        AND pc.demo_mode = 1
      ORDER BY c.year DESC, c.created_at DESC, c.id DESC
      LIMIT 1`,
    [normalizedDemoCode]
  );

  return courses[0] || null;
}

async function findJoinableDemoSession(conn, courseId) {
  const [rows] = await conn.query(
    `
    SELECT
      ai.id AS instance_id,
      ai.activity_id,
      ai.group_number,
      c.id AS course_id,
      c.name AS course_name,
      a.title AS activity_title,
      COUNT(gm.id) AS group_size,
      SUM(
        CASE
          WHEN gm.last_heartbeat IS NOT NULL
           AND gm.last_heartbeat >= DATE_SUB(NOW(), INTERVAL ? MINUTE)
          THEN 1 ELSE 0
        END
      ) AS active_members,
      MAX(gm.last_heartbeat) AS last_heartbeat
    FROM activity_instances ai
    JOIN group_members gm ON gm.activity_instance_id = ai.id
    JOIN courses c ON c.id = ai.course_id
    LEFT JOIN pogil_activities a ON a.id = ai.activity_id
    WHERE ai.course_id = ?
      AND ai.status = 'in_progress'
    GROUP BY ai.id, ai.activity_id, ai.group_number, c.id, c.name, a.title
    HAVING active_members > 0
       AND active_members < ?
    ORDER BY active_members ASC, ai.group_number ASC, last_heartbeat DESC, ai.id ASC
    LIMIT 1
    `,
    [DEMO_ACTIVE_WINDOW_MINUTES, courseId, DEMO_GROUP_MAX_SIZE]
  );

  const row = rows[0];
  if (!row) return null;

  return {
    instanceId: Number(row.instance_id),
    activityId: Number(row.activity_id),
    activityTitle: row.activity_title || '',
    courseId: Number(row.course_id),
    courseName: row.course_name || '',
    groupNumber: Number(row.group_number) || null,
    groupSize: Number(row.group_size) || 0,
    activeMembers: Number(row.active_members) || 0,
    lastHeartbeat: row.last_heartbeat || null,
  };
}

router.get('/demo/student/context/:demoCode', async (req, res) => {
  const demoCode = normalizeDemoCode(req.params.demoCode);
  if (!demoCode) {
    return res.status(400).json({ error: 'Missing demoCode' });
  }

  try {
    await ensureDemoModeSchema();
    const conn = await pool.getConnection();
    try {
      const course = await findDemoCourseForCode(conn, demoCode);
      if (!course) {
        return res.status(404).json({ error: 'Demo not found for that code' });
      }

      const joinableSession = await findJoinableDemoSession(conn, course.id);

      return res.json({
        demoCode,
        course: {
          id: Number(course.id),
          name: course.name,
          code: course.code,
        },
        joinableSession,
      });
    } finally {
      conn.release();
    }
  } catch (err) {
    console.error('Demo student context error:', err);
    return res.status(500).json({ error: 'Failed to inspect demo session' });
  }
});

// ===================== REGISTER =====================
// POST /auth/register
// Dev mode: create directly; Prod: pending + email
router.post('/register', async (req, res) => {
  const { name, email, password } = req.body || {};
  if (!name || !email || !password) {
    return res.status(400).json({ error: 'Missing name/email/password' });
  }
  if (!allText(name, email, password) || email.length > MAX_EMAIL_LENGTH) {
    return res.status(400).json({ error: 'Invalid name/email/password' });
  }

  if (!DEV_AUTO_VERIFY) {
    const waitMs = codeRequestWait(req, 'register', email);
    if (waitMs) return rejectTooManyCodes(res, waitMs);
  }

  try {
    const conn = await pool.getConnection();
    try {
      if (DEV_AUTO_VERIFY) {
        // Dev bypass: insert directly
        const { duplicate, user } = await createUserDirect({ name, email, password });
        if (duplicate) {
          return res.status(409).json({ error: 'Email already registered' });
        }
        void recordAuditEvent('account_created', {
          req,
          userId: user.id,
          role: user.role,
          details: { auth_mode: 'dev_auto_verify', email },
        });
        // Return the created user (what your seeder expects)
        return res.status(201).json(user);
      }

      // ---- Normal path (pending + email) ----
      // The same reply whether or not the address has an account (hashing
      // first, so it takes as long); only a new address gets a code.
      const hashedPassword = await bcrypt.hash(password, 10);
      const reply = { message: 'If that email is not registered yet, a confirmation code has been sent to it.' };
      const [existing] = await conn.query('SELECT id FROM users WHERE email = ?', [email]);
      if (existing.length > 0) return res.status(200).json(reply);

      const code = generateCode();

      // Remove old pending entry if exists
      await conn.query('DELETE FROM pending_users WHERE email = ?', [email]);

      // Insert into pending_users
      await conn.query(
        'INSERT INTO pending_users (name, email, password_hash, code) VALUES (?, ?, ?, ?)',
        [name, email, hashedPassword, code]
      );

      res.status(200).json(reply);
      sendCodeInBackground({ recipientEmail: email, purpose: 'register', code });
      return undefined;
    } finally {
      conn.release();
    }
  } catch (err) {
    console.error('Registration error:', err);
    return res.status(500).json({ error: 'Registration failed' });
  }
});

// ===================== VERIFY =====================
// POST /auth/verify
router.post('/verify', async (req, res) => {
  const { email, code } = req.body || {};
  if (!email || !code) return res.status(400).json({ error: 'Missing email/code' });
  if (!allText(email, code)) return res.status(400).json({ error: 'Invalid email/code' });

  try {
    const conn = await pool.getConnection();
    try {
      const [rows] = await conn.query(
        `SELECT * FROM pending_users
          WHERE email = ? AND created_at > NOW() - INTERVAL ? MINUTE`,
        [email, CODE_TTL_MINUTES]
      );
      const pending = rows[0];

      // Every try counts, before the code is looked at. The row id is new for
      // each code, so asking for a new code gives new tries.
      if (!pending || registrationGuesses.hit(pending.id) || pending.code !== code.trim()) {
        return res.status(400).json({ error: 'Invalid or expired code.' });
      }

      const [result] = await conn.query(
        'INSERT INTO users (name, email, password_hash) VALUES (?, ?, ?)',
        [pending.name, pending.email, pending.password_hash]
      );
      await conn.query('DELETE FROM pending_users WHERE email = ?', [email]);

      // Return the created user for consistency
      const [created] = await conn.query('SELECT id, name, email, role FROM users WHERE id = ?', [result.insertId]);
      void recordAuditEvent('account_created', {
        req,
        userId: created[0].id,
        role: created[0].role,
        details: { auth_mode: 'pending_verify', email: created[0].email },
      });
      return res.status(201).json(created[0]);
    } finally {
      conn.release();
    }
  } catch (err) {
    console.error('Verification error:', err);
    return res.status(500).json({ error: 'Verification failed' });
  }
});

// ===================== LOGIN =====================
// POST /auth/login
router.post('/login', async (req, res) => {
  const { email, password } = req.body || {};
  
  if (!email) return res.status(400).json({ error: 'Missing email' });

  // Only require password if passwordless mode is OFF
  if (!DEV_PASSWORDLESS_LOGIN && !password) {
    return res.status(400).json({ error: 'Missing password' });
  }

  try {
    const conn = await pool.getConnection();
    try {
      const [rows] = await conn.query('SELECT * FROM users WHERE email = ?', [email]);
      if (rows.length === 0) return res.status(400).json({ error: 'Invalid email or password' });

      const user = rows[0];

      if (DEV_PASSWORDLESS_LOGIN) {
        console.warn(`⚠️ [auth] PASSWORDLESS LOGIN enabled; bypassing password for ${email}`);
      } else {
        const match = await bcrypt.compare(password, user.password_hash);
        if (!match) return res.status(400).json({ error: 'Invalid email or password' });
      }

      req.session.userId = user.id;
      void recordAuditEvent('user_login', {
        req,
        userId: user.id,
        role: user.role,
        details: { auth_mode: DEV_PASSWORDLESS_LOGIN ? 'passwordless' : 'password', email: user.email },
      });
      return res.status(200).json({ id: user.id, name: user.name, role: user.role });
    } finally {
      conn.release();
    }
  } catch (err) {
    console.error('Login error:', err);
    return res.status(500).json({ error: 'Login failed' });
  }
});

router.post('/demo/student', async (req, res) => {
  const demoCode = normalizeDemoCode(req.body?.demoCode);
  const guestName = String(req.body?.guestName || '');
  if (!demoCode) {
    return res.status(400).json({ error: 'Missing demoCode' });
  }

  try {
    await ensureDemoModeSchema();
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      const course = await findDemoCourseForCode(conn, demoCode);

      if (!course) {
        await conn.rollback();
        return res.status(404).json({ error: 'Demo not found for that code' });
      }

      const guest = await createGuestDemoUser(conn, demoCode, guestName, 'student');

      const joinableSession = await findJoinableDemoSession(conn, course.id);

      await conn.query(
        `INSERT INTO course_enrollments (student_id, course_id) VALUES (?, ?)`,
        [guest.id, course.id]
      );

      await conn.commit();

      req.session.userId = guest.id;
      req.session.demoMode = 'creator';
      void recordAuditEvent('account_created', {
        req,
        userId: guest.id,
        role: guest.role,
        details: { auth_mode: 'demo_student', demo_code: demoCode },
      });
      return res.status(201).json({
        user: guest,
        course: {
          id: Number(course.id),
          name: course.name,
          code: course.code,
        },
        joinableSession,
      });
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  } catch (err) {
    console.error('Demo student login error:', err);
    return res.status(500).json({ error: 'Failed to start demo student session' });
  }
});

router.post('/demo/creator', async (req, res) => {
  const demoCode = normalizeDemoCode(req.body?.demoCode);
  const guestName = String(req.body?.guestName || '');
  if (!demoCode) {
    return res.status(400).json({ error: 'Missing demoCode' });
  }

  try {
    await ensureDemoModeSchema();
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      const course = await findDemoCourseForCode(conn, demoCode);

      if (!course) {
        await conn.rollback();
        return res.status(404).json({ error: 'Demo not found for that code' });
      }

      const guest = await createGuestDemoUser(conn, demoCode, guestName, 'creator');

      await conn.commit();

      req.session.userId = guest.id;
      req.session.demoMode = 'creator';
      void recordAuditEvent('account_created', {
        req,
        userId: guest.id,
        role: guest.role,
        details: { auth_mode: 'demo_creator', demo_code: demoCode },
      });
      return res.status(201).json({
        user: guest,
        class: {
          id: Number(course.class_id),
          name: course.class_name,
        },
        course: {
          id: Number(course.id),
          name: course.name,
          code: course.code,
        },
      });
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  } catch (err) {
    console.error('Demo creator login error:', err);
    return res.status(500).json({ error: 'Failed to start creator demo session' });
  }
});

router.post('/demo/instructor', async (req, res) => {
  const demoCode = normalizeDemoCode(req.body?.demoCode);
  const guestName = String(req.body?.guestName || '');
  if (!demoCode) {
    return res.status(400).json({ error: 'Missing demoCode' });
  }

  try {
    await ensureDemoModeSchema();
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();

      const course = await findDemoCourseForCode(conn, demoCode);
      if (!course) {
        await conn.rollback();
        return res.status(404).json({ error: 'Demo not found for that code' });
      }

      const guest = await createGuestDemoUser(conn, demoCode, guestName, 'instructor');

      await conn.query(
        `INSERT INTO course_enrollments (student_id, course_id) VALUES (?, ?)`,
        [guest.id, course.id]
      );

      await conn.commit();

      req.session.userId = guest.id;
      req.session.demoMode = 'instructor';
      void recordAuditEvent('account_created', {
        req,
        userId: guest.id,
        role: guest.role,
        details: { auth_mode: 'demo_instructor', demo_code: demoCode },
      });

      return res.status(201).json({
        user: { ...guest, demo_mode: 'instructor' },
        class: {
          id: Number(course.class_id),
          name: course.class_name,
        },
        course: {
          id: Number(course.id),
          name: course.name,
          code: course.code,
        },
      });
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  } catch (err) {
    console.error('Demo instructor login error:', err);
    return res.status(500).json({ error: 'Failed to start instructor demo session' });
  }
});


// ===================== PASSWORD RESET =====================
// The same reply whether or not the address has an account.
router.post('/request-reset', async (req, res) => {
  const { email } = req.body || {};
  if (!email) return res.status(400).json({ error: 'Missing email' });
  if (!allText(email) || email.length > MAX_EMAIL_LENGTH) {
    return res.status(400).json({ error: 'Invalid email' });
  }

  const waitMs = codeRequestWait(req, 'reset', email);
  if (waitMs) return rejectTooManyCodes(res, waitMs);

  try {
    const [[user]] = await pool.query('SELECT id, email FROM users WHERE email = ?', [email]);

    res.status(200).json({ message: 'If that email has an account, a reset code has been sent to it.' });

    // The database matches addresses loosely (case, accents). So count per
    // account too, and mail the address on the account, not the one typed.
    if (user && !emailRequests.hit(`reset-user:${user.id}`)) {
      sendCodeInBackground({
        recipientEmail: user.email,
        purpose: 'reset',
        code: resetCodes.issue(user.id),
      });
    }
  } catch (err) {
    console.error('Error requesting reset code:', err);
    if (!res.headersSent) return res.status(500).json({ error: 'Failed to send reset code' });
  }
});

router.post('/reset-password', async (req, res) => {
  const { email, code, newPassword } = req.body || {};
  if (!email || !code || !newPassword) {
    return res.status(400).json({ error: 'Missing email/code/newPassword' });
  }
  if (!allText(email, code, newPassword)) {
    return res.status(400).json({ error: 'Invalid email/code/newPassword' });
  }

  try {
    const [[user]] = await pool.query('SELECT id FROM users WHERE email = ?', [email]);
    if (!user || !resetCodes.redeem(user.id, code.trim())) {
      return res.status(400).json({ error: 'Invalid or expired code.' });
    }

    const hashedPassword = await bcrypt.hash(newPassword, 10);
    await pool.query('UPDATE users SET password_hash = ? WHERE id = ?', [hashedPassword, user.id]);
    return res.status(200).json({ message: 'Password reset successful.' });
  } catch (err) {
    console.error('Reset error:', err);
    return res.status(500).json({ error: 'Password reset failed' });
  }
});

// ===================== SESSION HELPERS =====================
router.get('/whoami', async (req, res) => {
  const userId = req.session.userId;
  if (!userId) return res.status(401).json({ error: 'Not logged in' });
  if (req.user?.testCourseId) {
    const { id, name, email, role, testCourseId, testCourseName } = req.user;
    return res.json({ id, name, email, role, student_view: { course_id: testCourseId, course_name: testCourseName } });
  }

  try {
    const conn = await pool.getConnection();
    try {
      const [rows] = await conn.query('SELECT id, name, email, role FROM users WHERE id = ?', [userId]);
      if (rows.length === 0) return res.status(404).json({ error: 'User not found' });
      return res.json({ ...rows[0], demo_mode: req.session.demoMode || null });
    } finally {
      conn.release();
    }
  } catch (err) {
    console.error('whoami error:', err);
    return res.status(500).json({ error: 'Failed to fetch user' });
  }
});

router.post('/logout', async (req, res) => {
  // A student who logs out has left their groups: stop counting them as
  // present, so rotation never hands them the turn and a teammate takes it
  // over at their next check-in.
  const userId = Number(req.session?.userId || req.user?.id);
  if (userId) {
    try {
      // Runs they were in just now: each records a departure.
      const [present] = await pool.query(
        `SELECT gm.activity_instance_id AS instanceId
           FROM group_members gm
           JOIN activity_instances ai ON ai.id = gm.activity_instance_id
          WHERE gm.student_id = ? AND ai.progress_status <> 'completed'
            AND gm.last_heartbeat >= NOW() - INTERVAL ? SECOND`,
        [userId, LOGOUT_PRESENCE_WINDOW_SEC]
      );
      // Mark them away, keeping when they were last here (not NULL): research
      // timing and Ended - incomplete (research/autoEnd.js) both measure how
      // long everyone has been gone from it.
      await pool.query(
        `UPDATE group_members gm
           JOIN activity_instances ai ON ai.id = gm.activity_instance_id
            SET gm.last_heartbeat = LEAST(
                  COALESCE(gm.last_heartbeat, NOW()),
                  NOW() - INTERVAL ? SECOND
                ),
                gm.connected = FALSE
          WHERE gm.student_id = ? AND ai.progress_status <> 'completed'`,
        [LOGOUT_PRESENCE_WINDOW_SEC + 1, userId]
      );
      for (const { instanceId } of present) recordPresenceChange(req, instanceId, 'left');
    } catch (err) {
      console.error('Logout presence update failed:', err);
    }
  }

  const sessionId = req.sessionID;
  req.session.destroy(err => {
    if (err) {
      console.error('Logout error:', err);
      return res.status(500).json({ error: 'Logout failed' });
    }
    global.endLiveSession?.(sessionId); // other tabs of the same login
    res.clearCookie('connect.sid');
    return res.json({ message: 'Logged out' });
  });
});

module.exports = router;
