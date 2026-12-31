const assert = require('node:assert/strict');
const http = require('node:http');
const Module = require('node:module');
const test = require('node:test');

delete process.env.AUTH_DEV_PASSWORDLESS_LOGIN;
process.env.AUTH_DEV_AUTO_VERIFY = 'false';

const bcrypt = require('bcrypt');
const express = require('express');
const session = require('express-session');

const db = require('../db');

const RESET_REPLY = 'If that email has an account, a reset code has been sent to it.';
const REGISTER_REPLY = 'If that email is not registered yet, a confirmation code has been sent to it.';

function uniqueEmail(prefix) {
  return `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2)}@example.com`;
}

const created = {
  users: new Set(),
  pendingUsers: new Set(),
  userEmails: new Set(),
  pendingEmails: new Set(),
};

function remember(kind, id) {
  const numericId = Number(id);
  if (Number.isFinite(numericId)) created[kind].add(numericId);
  return numericId;
}

async function cleanupCreatedRows() {
  const pendingIds = [...created.pendingUsers];
  const userIds = [...created.users];
  const pendingEmails = [...created.pendingEmails];
  const userEmails = [...created.userEmails];

  if (pendingIds.length) await db.query(`DELETE FROM pending_users WHERE id IN (?)`, [pendingIds]);
  if (pendingEmails.length) await db.query(`DELETE FROM pending_users WHERE email IN (?)`, [pendingEmails]);
  if (userIds.length) await db.query(`DELETE FROM users WHERE id IN (?)`, [userIds]);
  if (userEmails.length) await db.query(`DELETE FROM users WHERE email IN (?)`, [userEmails]);
}

async function ensureSchema() {
  await db.query(`
    CREATE TABLE IF NOT EXISTS users (
      id INT AUTO_INCREMENT PRIMARY KEY,
      name TEXT NOT NULL,
      email VARCHAR(255) NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      role ENUM('root','creator','instructor','student','grader') NOT NULL DEFAULT 'student',
      created_by INT DEFAULT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS pending_users (
      id INT AUTO_INCREMENT PRIMARY KEY,
      name TEXT NOT NULL,
      email VARCHAR(255) NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      code VARCHAR(16) NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
}

function makeJsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function loadAuthRoutes({ sentMail, relayFetch, mailDeliveryMode = 'direct' } = {}) {
  const authRoutesPath = require.resolve('../auth/routes');
  const mailDeliveryPath = require.resolve('../utils/mailDelivery');
  const originalEnv = {
    EMAIL_USER: process.env.EMAIL_USER,
    EMAIL_PASS: process.env.EMAIL_PASS,
    MAIL_DELIVERY_MODE: process.env.MAIL_DELIVERY_MODE,
    REMOTE_MAIL_URL: process.env.REMOTE_MAIL_URL,
    REMOTE_MAIL_RELAY_ID: process.env.REMOTE_MAIL_RELAY_ID,
    REMOTE_MAIL_SECRET: process.env.REMOTE_MAIL_SECRET,
    REMOTE_MAIL_TIMEOUT_MS: process.env.REMOTE_MAIL_TIMEOUT_MS,
    CLIENT_ORIGIN: process.env.CLIENT_ORIGIN,
  };
  const originalRelayFetch = globalThis.__colearnMailRelayFetch;

  process.env.MAIL_DELIVERY_MODE = mailDeliveryMode;
  process.env.CLIENT_ORIGIN = 'https://colearn-ai.com';

  if (mailDeliveryMode === 'remote') {
    delete process.env.EMAIL_USER;
    delete process.env.EMAIL_PASS;
    process.env.REMOTE_MAIL_URL = 'https://colearn-ai.com/mail-relay';
    process.env.REMOTE_MAIL_RELAY_ID = 'main-prod';
    process.env.REMOTE_MAIL_SECRET = 'test-remote-secret';
    process.env.REMOTE_MAIL_TIMEOUT_MS = '10000';
    globalThis.__colearnMailRelayFetch = async (url, options) => {
      if (typeof relayFetch === 'function') {
        return relayFetch({ url, options });
      }
      return makeJsonResponse(202, { ok: true, queued: true, messageId: 'relay-test-id' });
    };
  } else {
    process.env.EMAIL_USER = 'test@example.com';
    process.env.EMAIL_PASS = 'test-pass';
    delete process.env.REMOTE_MAIL_URL;
    delete process.env.REMOTE_MAIL_RELAY_ID;
    delete process.env.REMOTE_MAIL_SECRET;
    delete process.env.REMOTE_MAIL_TIMEOUT_MS;
    delete globalThis.__colearnMailRelayFetch;
  }

  const originalLoad = Module._load;
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === 'nodemailer') {
      return {
        createTransport: () => ({
          sendMail: async (payload) => {
            if (typeof sentMail === 'function') {
              await sentMail(payload);
            }
            return { accepted: [payload.to] };
          },
        }),
      };
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  delete require.cache[authRoutesPath];
  delete require.cache[mailDeliveryPath];
  const authRoutes = require(authRoutesPath);

  return {
    authRoutes,
    restore() {
      Module._load = originalLoad;
      delete require.cache[authRoutesPath];
      delete require.cache[mailDeliveryPath];
      for (const [key, value] of Object.entries(originalEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      if (originalRelayFetch === undefined) delete globalThis.__colearnMailRelayFetch;
      else globalThis.__colearnMailRelayFetch = originalRelayFetch;
    },
  };
}

function createTestServer({ sentMail, relayFetch, mailDeliveryMode } = {}) {
  const { authRoutes, restore } = loadAuthRoutes({ sentMail, relayFetch, mailDeliveryMode });
  const app = express();
  app.set('trust proxy', 'loopback'); // as in index.js
  app.use(express.json());
  app.use(session({
    secret: 'test-secret',
    resave: false,
    saveUninitialized: false,
  }));
  app.use('/api/auth', authRoutes);

  const server = http.createServer(app);
  server.keepAliveTimeout = 1;

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        close: () =>
          new Promise((closeResolve) => {
            server.close(() => {
              restore();
              closeResolve();
            });
            server.closeIdleConnections?.();
          }),
      });
    });
  });
}

async function requestJsonWithServer(baseUrl, path, { method = 'POST', body, headers = {} } = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      Connection: 'close',
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const responseBody = await response.json();
  return {
    status: response.status,
    headers: response.headers,
    body: responseBody,
  };
}

async function requestJson(path, { method = 'POST', body, headers = {}, sentMail, relayFetch, mailDeliveryMode } = {}) {
  const server = await createTestServer({ sentMail, relayFetch, mailDeliveryMode });
  try {
    return await requestJsonWithServer(server.baseUrl, path, { method, body, headers });
  } finally {
    await server.close();
  }
}

async function createVerifiedUser({ name = 'Lifecycle User', email = uniqueEmail('lifecycle'), password = 'StartPassword123' } = {}) {
  created.userEmails.add(email);
  const passwordHash = await bcrypt.hash(password, 10);
  let result;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      [result] = await db.query(
        'INSERT INTO users (name, email, password_hash) VALUES (?, ?, ?)',
        [name, email, passwordHash]
      );
      break;
    } catch (err) {
      if (err?.code !== 'ER_LOCK_DEADLOCK' || attempt === 2) {
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
    }
  }
  return {
    id: remember('users', result.insertId),
    name,
    email,
    password,
  };
}

async function createPendingUser({ name, email, passwordHash, code }) {
  created.pendingEmails.add(email);
  const [result] = await db.query(
    'INSERT INTO pending_users (name, email, password_hash, code) VALUES (?, ?, ?, ?)',
    [name, email, passwordHash, code]
  );
  return remember('pendingUsers', result.insertId);
}

function extractLastSixDigitCode(text) {
  const match = String(text || '').match(/\b(\d{6})\b/);
  return match ? match[1] : null;
}

test.after(async () => {
  await cleanupCreatedRows();
  await db.end();
});

test('verify promotes a pending user into users and removes the pending row', async () => {
  await ensureSchema();

  const email = uniqueEmail('pending');
  created.userEmails.add(email);
  const passwordHash = await bcrypt.hash('PendingPassword123', 10);

  await createPendingUser({
    name: 'Pending User',
    email,
    passwordHash,
    code: '123456',
  });

  const response = await requestJson('/api/auth/verify', {
    body: { email, code: '123456' },
  });

  assert.equal(response.status, 201);
  assert.equal(response.body.name, 'Pending User');
  assert.equal(response.body.email, email);
  assert.equal(response.body.role, 'student');

  const [users] = await db.query('SELECT id, email FROM users WHERE email = ?', [email]);
  assert.equal(users.length, 1);

  const [pending] = await db.query('SELECT id FROM pending_users WHERE email = ?', [email]);
  assert.equal(pending.length, 0);
});

test('verify rejects an incorrect code without creating a user', async () => {
  await ensureSchema();

  const email = uniqueEmail('wrong-code');
  created.userEmails.add(email);
  const passwordHash = await bcrypt.hash('PendingPassword123', 10);

  await createPendingUser({
    name: 'Wrong Code User',
    email,
    passwordHash,
    code: '654321',
  });

  const response = await requestJson('/api/auth/verify', {
    body: { email, code: '000000' },
  });

  assert.equal(response.status, 400);
  assert.deepEqual(response.body, { error: 'Invalid or expired code.' });

  const [users] = await db.query('SELECT id FROM users WHERE email = ?', [email]);
  assert.equal(users.length, 0);
});

test('register uses the remote relay when MAIL_DELIVERY_MODE=remote', async () => {
  await ensureSchema();

  const email = uniqueEmail('register-remote');
  const relayCalls = [];

  const response = await requestJson('/api/auth/register', {
    body: {
      name: 'Remote Relay User',
      email,
      password: 'RemotePassword123',
    },
    mailDeliveryMode: 'remote',
    relayFetch: async ({ url, options }) => {
      relayCalls.push({ url, options, body: JSON.parse(options.body) });
      return makeJsonResponse(202, { ok: true, queued: true, messageId: 'relay-register-id' });
    },
  });

  assert.equal(response.status, 200);
  assert.deepEqual(response.body, { message: REGISTER_REPLY });
  assert.equal(relayCalls.length, 1);
  assert.equal(relayCalls[0].url, 'https://colearn-ai.com/mail-relay/v1/send-code');
  assert.equal(relayCalls[0].body.recipientEmail, email);
  assert.equal(relayCalls[0].body.purpose, 'register');
  assert.equal(relayCalls[0].body.relayId, 'main-prod');
  assert.equal(relayCalls[0].body.appUrl, 'https://colearn-ai.com');
  assert.match(relayCalls[0].body.code, /^\d{6}$/);
  assert.equal(relayCalls[0].options.headers['x-relay-id'], 'main-prod');
  assert.match(relayCalls[0].options.headers['x-relay-signature'], /^[a-f0-9]{64}$/);

  const [pending] = await db.query('SELECT id FROM pending_users WHERE email = ?', [email]);
  assert.equal(pending.length, 1);
  created.pendingEmails.add(email);
});

test('request-reset uses the remote relay when MAIL_DELIVERY_MODE=remote', async () => {
  await ensureSchema();

  const user = await createVerifiedUser({ email: uniqueEmail('request-reset-remote') });
  const relayCalls = [];

  const response = await requestJson('/api/auth/request-reset', {
    body: { email: user.email },
    mailDeliveryMode: 'remote',
    relayFetch: async ({ url, options }) => {
      relayCalls.push({ url, options, body: JSON.parse(options.body) });
      return makeJsonResponse(202, { ok: true, queued: true, messageId: 'relay-reset-id' });
    },
  });

  assert.equal(response.status, 200);
  assert.deepEqual(response.body, { message: RESET_REPLY });
  assert.equal(relayCalls.length, 1);
  assert.equal(relayCalls[0].url, 'https://colearn-ai.com/mail-relay/v1/send-code');
  assert.equal(relayCalls[0].body.recipientEmail, user.email);
  assert.equal(relayCalls[0].body.purpose, 'reset');
  assert.match(relayCalls[0].body.code, /^\d{6}$/);
});

test('request-reset emits a reset code for an existing user', async () => {
  await ensureSchema();

  const user = await createVerifiedUser({ email: uniqueEmail('request-reset') });
  const sent = [];

  const response = await requestJson('/api/auth/request-reset', {
    body: { email: user.email },
    sentMail: async (payload) => {
      sent.push(payload);
    },
  });

  assert.equal(response.status, 200);
  assert.deepEqual(response.body, { message: RESET_REPLY });

  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, user.email);
  const code = extractLastSixDigitCode(sent[0].text);
  assert.match(code || '', /^\d{6}$/);
});

test('reset-password accepts the emitted code, updates the password, and clears the code', async () => {
  await ensureSchema();

  const user = await createVerifiedUser({
    email: uniqueEmail('reset-success'),
    password: 'OldPassword123',
  });

  const sent = [];
  const server = await createTestServer({
    sentMail: async (payload) => {
      sent.push(payload);
    },
  });
  try {
    const requestReset = await requestJsonWithServer(server.baseUrl, '/api/auth/request-reset', {
      method: 'POST',
      body: { email: user.email },
    });

    assert.equal(requestReset.status, 200);
    const resetCode = extractLastSixDigitCode(sent[0]?.text);
    assert.match(resetCode || '', /^\d{6}$/);

    const reset = await requestJsonWithServer(server.baseUrl, '/api/auth/reset-password', {
      method: 'POST',
      body: {
        email: user.email,
        code: resetCode,
        newPassword: 'NewPassword456',
      },
    });

    assert.equal(reset.status, 200);
    assert.deepEqual(reset.body, { message: 'Password reset successful.' });

    const login = await requestJsonWithServer(server.baseUrl, '/api/auth/login', {
      method: 'POST',
      body: {
        email: user.email,
        password: 'NewPassword456',
      },
    });

    assert.equal(login.status, 200);
    assert.equal(login.body.name, user.name);

    const staleCode = await requestJsonWithServer(server.baseUrl, '/api/auth/reset-password', {
      method: 'POST',
      body: {
        email: user.email,
        code: resetCode,
        newPassword: 'AnotherPassword789',
      },
    });

    assert.equal(staleCode.status, 400);
    assert.deepEqual(staleCode.body, { error: 'Invalid or expired code.' });
  } finally {
    await server.close();
  }
});

test('reset-password rejects an invalid code and leaves the old password working', async () => {
  await ensureSchema();

  const user = await createVerifiedUser({
    email: uniqueEmail('reset-invalid'),
    password: 'OriginalPassword123',
  });

  const server = await createTestServer({
    sentMail: async () => ({ accepted: true }),
  });
  try {
    const requestReset = await requestJsonWithServer(server.baseUrl, '/api/auth/request-reset', {
      method: 'POST',
      body: { email: user.email },
    });
    assert.equal(requestReset.status, 200);

    const badReset = await requestJsonWithServer(server.baseUrl, '/api/auth/reset-password', {
      method: 'POST',
      body: {
        email: user.email,
        code: '000000',
        newPassword: 'ShouldNotWork456',
      },
    });

    assert.equal(badReset.status, 400);
    assert.deepEqual(badReset.body, { error: 'Invalid or expired code.' });

    const login = await requestJsonWithServer(server.baseUrl, '/api/auth/login', {
      method: 'POST',
      body: {
        email: user.email,
        password: 'OriginalPassword123',
      },
    });

    assert.equal(login.status, 200);
    assert.equal(login.body.name, user.name);
  } finally {
    await server.close();
  }
});

// Moves the clock the codes and limits use. The database clock is not affected.
function advanceClock(t, minutes) {
  const later = Date.now() + minutes * 60 * 1000;
  t.mock.method(Date, 'now', () => later);
}

// A server that collects the mails it would have sent.
async function startMailServer(t) {
  const sent = [];
  const server = await createTestServer({ sentMail: async (mail) => { sent.push(mail); } });
  t.after(() => server.close());
  return {
    sent,
    lastCode: () => extractLastSixDigitCode(sent.at(-1)?.text),
    post: (path, body, headers) => requestJsonWithServer(server.baseUrl, `/api/auth/${path}`, { body, headers }),
  };
}

function wrongCode(code) {
  return code === '111111' ? '222222' : '111111';
}

test('request-reset gives the same reply for registered and unknown emails', async (t) => {
  await ensureSchema();
  const { post, sent } = await startMailServer(t);
  const user = await createVerifiedUser({ email: uniqueEmail('same-reply') });
  const unknown = uniqueEmail('nobody');

  // The fourth request in a row runs into the limit: that must match as well.
  for (const expectedStatus of [200, 200, 200, 429]) {
    const known = await post('request-reset', { email: user.email });
    const other = await post('request-reset', { email: unknown });
    assert.equal(known.status, expectedStatus);
    assert.equal(other.status, expectedStatus);
    assert.deepEqual(other.body, known.body);
  }
  assert.deepEqual(sent.map((mail) => mail.to), [user.email, user.email, user.email]);

  const knownReset = await post('reset-password', { email: user.email, code: '000000', newPassword: 'x' });
  const otherReset = await post('reset-password', { email: unknown, code: '000000', newPassword: 'x' });
  assert.equal(knownReset.status, 400);
  assert.equal(otherReset.status, 400);
  assert.deepEqual(otherReset.body, knownReset.body);
});

test('request-reset gives the same reply when the mail cannot be sent', async (t) => {
  await ensureSchema();
  const user = await createVerifiedUser({ email: uniqueEmail('mail-down') });
  t.mock.method(console, 'error', () => {});

  const response = await requestJson('/api/auth/request-reset', {
    body: { email: user.email },
    sentMail: async () => { throw new Error('mail server down'); },
  });
  assert.equal(response.status, 200);
  assert.deepEqual(response.body, { message: RESET_REPLY });
});

test('a reset code expires after 15 minutes', async (t) => {
  await ensureSchema();
  const { post, lastCode } = await startMailServer(t);
  const user = await createVerifiedUser({ email: uniqueEmail('reset-expiry') });

  await post('request-reset', { email: user.email });
  advanceClock(t, 16);
  const late = await post('reset-password', { email: user.email, code: lastCode(), newPassword: 'NewPassword456' });
  assert.equal(late.status, 400);
  assert.deepEqual(late.body, { error: 'Invalid or expired code.' });
  t.mock.restoreAll();

  const login = await post('login', { email: user.email, password: user.password });
  assert.equal(login.status, 200);
});

test('a reset code still works just before it expires', async (t) => {
  await ensureSchema();
  const { post, lastCode } = await startMailServer(t);
  const user = await createVerifiedUser({ email: uniqueEmail('reset-in-time') });

  await post('request-reset', { email: user.email });
  advanceClock(t, 14);
  const reset = await post('reset-password', { email: user.email, code: lastCode(), newPassword: 'NewPassword456' });
  assert.equal(reset.status, 200);
});

test('five wrong guesses use up a reset code, and a new code works again', async (t) => {
  await ensureSchema();
  const { post, lastCode } = await startMailServer(t);
  const user = await createVerifiedUser({ email: uniqueEmail('reset-guesses') });
  const guess = (code) => post('reset-password', { email: user.email, code, newPassword: 'NewPassword456' });

  await post('request-reset', { email: user.email });
  const code = lastCode();
  for (let i = 0; i < 5; i += 1) assert.equal((await guess(wrongCode(code))).status, 400);
  const tooLate = await guess(code);
  assert.equal(tooLate.status, 400);
  assert.deepEqual(tooLate.body, { error: 'Invalid or expired code.' });

  await post('request-reset', { email: user.email });
  assert.equal((await guess(lastCode())).status, 200);
});

test('reset codes go to the address on the account and count per account', async (t) => {
  await ensureSchema();
  const { post, sent } = await startMailServer(t);
  const user = await createVerifiedUser({ email: uniqueEmail('spelling') });
  // The database treats these as the same address.
  const spellings = [user.email, user.email.toUpperCase(), user.email.replace('spelling', 'spélling'), user.email.replace('spelling', 'spellíng')];
  const [matches] = await db.query('SELECT id FROM users WHERE email = ?', [spellings[2]]);

  for (const email of spellings) assert.equal((await post('request-reset', { email })).status, 200);
  assert.ok(sent.every((mail) => mail.to === user.email));
  assert.equal(sent.length, matches.length ? 3 : 2);
});

test('code requests are limited per network address, generously', async (t) => {
  await ensureSchema();
  const { post } = await startMailServer(t);
  const from = (ip) => post('request-reset', { email: uniqueEmail('ip') }, { 'X-Forwarded-For': ip });

  for (let i = 0; i < 200; i += 1) assert.equal((await from('192.0.2.1')).status, 200);
  assert.equal((await from('192.0.2.1')).status, 429);
  assert.equal((await from('192.0.2.2')).status, 200);
});

test('codes and emails must be text, so they cannot change the query', async (t) => {
  await ensureSchema();
  const { post } = await startMailServer(t);
  const email = uniqueEmail('object-code');
  await createPendingUser({ name: 'Object Code', email, passwordHash: 'x', code: '123456' });

  assert.equal((await post('verify', { email, code: { code: 1 } })).status, 400);
  assert.equal((await post('verify', { email: { email: 1 }, code: '123456' })).status, 400);
  assert.equal((await post('request-reset', { email: { email: 1 } })).status, 400);
  assert.equal((await post('reset-password', { email: { email: 1 }, code: '123456', newPassword: 'x' })).status, 400);
  assert.equal((await post('register', { name: 'x', email: { email: 1 }, password: 'x' })).status, 400);

  const [users] = await db.query('SELECT id FROM users WHERE email = ?', [email]);
  assert.equal(users.length, 0);
});

test('a registration code expires after 15 minutes', async (t) => {
  await ensureSchema();
  const { post, lastCode } = await startMailServer(t);
  const email = uniqueEmail('register-expiry');
  created.pendingEmails.add(email);
  created.userEmails.add(email);

  assert.equal((await post('register', { name: 'Late', email, password: 'Password123' })).status, 200);
  const setAge = (minutes) => db.query(
    'UPDATE pending_users SET created_at = NOW() - INTERVAL ? MINUTE WHERE email = ?', [minutes, email]);

  await setAge(16);
  const late = await post('verify', { email, code: lastCode() });
  assert.equal(late.status, 400);
  assert.deepEqual(late.body, { error: 'Invalid or expired code.' });

  await setAge(14);
  assert.equal((await post('verify', { email, code: lastCode() })).status, 201);
});

test('five wrong guesses use up a registration code, and a new code works again', async (t) => {
  await ensureSchema();
  const { post, lastCode } = await startMailServer(t);
  const email = uniqueEmail('register-guesses');
  created.pendingEmails.add(email);
  created.userEmails.add(email);
  const register = () => post('register', { name: 'Guess', email, password: 'Password123' });

  await register();
  const code = lastCode();
  for (let i = 0; i < 5; i += 1) assert.equal((await post('verify', { email, code: wrongCode(code) })).status, 400);
  assert.equal((await post('verify', { email, code })).status, 400);

  await register();
  assert.equal((await post('verify', { email, code: lastCode() })).status, 201);
});

test('registration codes are limited per email', async (t) => {
  await ensureSchema();
  const { post, sent } = await startMailServer(t);
  const email = uniqueEmail('register-limit');
  created.pendingEmails.add(email);
  const register = () => post('register', { name: 'Again', email, password: 'Password123' });

  for (let i = 0; i < 3; i += 1) assert.equal((await register()).status, 200);
  const blocked = await register();
  assert.equal(blocked.status, 429);
  assert.match(blocked.body.error, /^Too many codes requested\. Try again in 15 minutes\.$/);
  assert.equal(sent.length, 3);
});

test('register gives the same reply for registered and new emails', async (t) => {
  await ensureSchema();
  const { post, sent } = await startMailServer(t);
  const user = await createVerifiedUser({ email: uniqueEmail('already-here') });
  const fresh = uniqueEmail('brand-new');
  created.pendingEmails.add(fresh);
  created.pendingEmails.add(user.email);

  for (const expectedStatus of [200, 200, 200, 429]) {
    const known = await post('register', { name: 'X', email: user.email, password: 'Password123' });
    const other = await post('register', { name: 'X', email: fresh, password: 'Password123' });
    assert.equal(known.status, expectedStatus);
    assert.equal(other.status, expectedStatus);
    assert.deepEqual(known.body, other.body);
  }
  assert.deepEqual(sent.map((mail) => mail.to), [fresh, fresh, fresh]);

  const knownVerify = await post('verify', { email: user.email, code: '000000' });
  const otherVerify = await post('verify', { email: fresh, code: '000000' });
  assert.equal(knownVerify.status, 400);
  assert.deepEqual(knownVerify.body, otherVerify.body);
});
