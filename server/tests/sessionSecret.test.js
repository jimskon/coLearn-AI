const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const test = require('node:test');

const { resolveSessionSecret } = require('../utils/sessionSecret');

test('a real secret is used as it is', () => {
  assert.equal(resolveSessionSecret({ NODE_ENV: 'production', SESSION_SECRET: 'long-random-value' }), 'long-random-value');
});

test('production refuses a missing or example secret', () => {
  for (const SESSION_SECRET of [undefined, '', '  ', 'supersecret', 'replace_with_a_long_random_secret', 'replace_me']) {
    assert.throws(() => resolveSessionSecret({ NODE_ENV: 'production', SESSION_SECRET }), /SESSION_SECRET/);
  }
});

test('elsewhere a missing secret becomes a random one, never a fixed word', (t) => {
  t.mock.method(console, 'warn', () => {});
  const first = resolveSessionSecret({});
  assert.match(first, /^[0-9a-f]{64}$/);
  assert.notEqual(first, resolveSessionSecret({}));
  assert.match(resolveSessionSecret({ SESSION_SECRET: 'supersecret' }), /^[0-9a-f]{64}$/);
});

test('the server does not start in production without a secret', () => {
  const run = spawnSync(process.execPath, [path.join(__dirname, '../index.js')], {
    env: { ...process.env, NODE_OPTIONS: '', DOTENV_OVERRIDE: 'false', NODE_ENV: 'production', SESSION_SECRET: '', PORT: '0' },
    encoding: 'utf8',
    timeout: 20000,
  });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /SESSION_SECRET is not set/);
});
