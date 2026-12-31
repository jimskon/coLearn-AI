const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const net = require('node:net');
const path = require('node:path');
const test = require('node:test');

const bcrypt = require('bcrypt');
const { io } = require('socket.io-client');
const db = require('../db');

const email = `cookie-${Date.now()}-${Math.random().toString(16).slice(2)}@example.com`;
const password = 'CookiePassword123';

test.after(async () => {
  await db.query('DELETE FROM users WHERE email = ?', [email]);
  await db.end();
});

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer().once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

// Starts the real server (index.js) against the test database.
async function startServer(t, env) {
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(__dirname, '../index.js')], {
    env: {
      ...process.env,
      DOTENV_OVERRIDE: 'false', // keep the test database name, not server/.env's
      LISTEN_HOST: '127.0.0.1',
      PORT: String(port),
      OPENAI_API_KEY: 'test-key',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => child.kill());
  child.stderr.resume();
  await new Promise((resolve, reject) => {
    child.once('exit', (code) => reject(new Error(`server exited with ${code}`)));
    let output = '';
    child.stdout.on('data', (chunk) => {
      output += chunk;
      if (output.includes(`running on 127.0.0.1:${port}`)) resolve();
    });
  });
  return `http://127.0.0.1:${port}`;
}

test('session cookie: Secure behind https nginx, usable over plain local http', async (t) => {
  await db.query('INSERT INTO users (name, email, password_hash) VALUES (?, ?, ?)',
    ['Cookie User', email, await bcrypt.hash(password, 10)]);
  const base = await startServer(t, { NODE_ENV: 'production', SESSION_SECRET: 'cookie-test-secret' });

  async function login(headers) {
    const response = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify({ email, password }),
    });
    assert.equal(response.status, 200);
    return response.headers.get('set-cookie');
  }
  const whoami = (cookie, headers) => fetch(`${base}/api/auth/whoami`, {
    headers: { Cookie: cookie.split(';')[0], ...headers },
  });

  const https = { 'X-Forwarded-Proto': 'https' };
  const secureCookie = await login(https);
  assert.match(secureCookie, /; Secure/);
  assert.match(secureCookie, /; HttpOnly/);
  assert.equal((await whoami(secureCookie, https)).status, 200);

  // Live updates read the same Secure cookie; without it they are refused.
  const connect = (cookie) => new Promise((resolve) => {
    const socket = io(base, {
      transports: ['websocket'],
      reconnection: false,
      forceNew: true,
      extraHeaders: { ...https, ...(cookie ? { Cookie: cookie.split(';')[0] } : {}) },
    });
    const done = (result) => { socket.close(); resolve(result); };
    socket.once('connect', () => done('connected'));
    socket.once('connect_error', (err) => done(err.data?.code || err.message));
  });
  assert.equal(await connect(secureCookie), 'connected');
  assert.equal(await connect(null), 'signed-out');

  const localCookie = await login({});
  assert.doesNotMatch(localCookie, /Secure/);
  assert.equal((await whoami(localCookie, {})).status, 200);
});
