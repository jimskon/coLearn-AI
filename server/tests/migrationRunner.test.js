const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  MIGRATIONS_DIR,
  discoverMigrations,
  planMigrations,
  splitSqlStatements,
  migrateUp,
} = require('../utils/migrationRunner');

function tempDir(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'colearn-migrations-'));
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
  return dir;
}

// A stand-in for a mysql2 connection that keeps schema_migrations in memory.
function fakeConn(applied = []) {
  const rows = applied.map((r) => ({ ...r }));
  const log = [];
  let lockHeld = false;
  return {
    rows,
    log,
    async query(sql, params = []) {
      const s = sql.replace(/\s+/g, ' ').trim();
      log.push(s);
      if (s.startsWith('CREATE TABLE IF NOT EXISTS schema_migrations')) return [{}];
      if (s.startsWith('SELECT GET_LOCK')) {
        const got = lockHeld ? 0 : 1;
        lockHeld = true;
        return [[{ got }]];
      }
      if (s.startsWith('SELECT RELEASE_LOCK')) {
        lockHeld = false;
        return [[{}]];
      }
      if (s.startsWith('SELECT id, checksum')) return [rows.map((r) => ({ ...r }))];
      if (s.startsWith('INSERT INTO schema_migrations')) {
        rows.push({ id: params[0], checksum: params[1], duration_ms: params[2], app_version: params[3] });
        return [{}];
      }
      if (s === 'FAIL') throw new Error('statement failed');
      return [{}];
    },
    async beginTransaction() { log.push('BEGIN'); },
    async commit() { log.push('COMMIT'); },
    async rollback() { log.push('ROLLBACK'); },
  };
}

test('the repository migrations have unique numbers and run in number order', () => {
  const migrations = discoverMigrations(MIGRATIONS_DIR);
  assert.ok(migrations.length >= 27);
  const numbers = migrations.map((m) => m.number);
  assert.deepEqual(numbers, [...numbers].sort((a, b) => a - b));
  assert.equal(new Set(numbers).size, numbers.length);
  assert.equal(migrations[0].id, '001_2025-01-04_migration_add_test_support');
  // db.sh and run-all.sh are helpers, not migrations.
  assert.ok(!migrations.some((m) => /db|run-all/.test(m.id) && !/^\d{3}_/.test(m.id)));
});

test('discovers .sh, .sql and .js files and ignores everything else', () => {
  const dir = tempDir({
    '002_b.sql': 'SELECT 1;',
    '001_a.sh': 'echo hi',
    '003_c.js': 'module.exports = { up: async () => {} };',
    'README.md': '# notes',
    'db.sh': '',
    '04_short.sql': 'SELECT 1;',
  });
  const found = discoverMigrations(dir);
  assert.deepEqual(found.map((m) => [m.id, m.kind]), [['001_a', 'sh'], ['002_b', 'sql'], ['003_c', 'js']]);
  assert.match(found[0].checksum, /^[0-9a-f]{64}$/);
});

test('refuses two migrations with the same number', () => {
  const dir = tempDir({ '005_one.sql': 'SELECT 1;', '005_two.sql': 'SELECT 2;' });
  assert.throws(() => discoverMigrations(dir), /share number 005/);
});

test('plans pending, changed and missing migrations', () => {
  const migrations = [
    { id: '001_a', checksum: 'x' },
    { id: '002_b', checksum: 'y' },
    { id: '003_c', checksum: 'z' },
  ];
  const plan = planMigrations(migrations, [
    { id: '001_a', checksum: 'x' },
    { id: '002_b', checksum: 'OLD' },
    { id: '000_gone', checksum: 'q' },
  ]);
  assert.deepEqual(plan.pending.map((m) => m.id), ['003_c']);
  assert.deepEqual(plan.changed.map((m) => m.id), ['002_b']);
  assert.deepEqual(plan.missing, ['000_gone']);
});

test('splits SQL on semicolons outside quotes and comments', () => {
  const sql = [
    '-- a comment; with a semicolon',
    "CREATE TABLE t (a VARCHAR(10) COMMENT 'x;y');",
    '/* block; comment */ INSERT INTO t VALUES (\'it\\\'s; fine\');',
    '# hash comment;',
    'UPDATE t SET a = "q;r"',
  ].join('\n');
  assert.deepEqual(splitSqlStatements(sql), [
    "CREATE TABLE t (a VARCHAR(10) COMMENT 'x;y')",
    "INSERT INTO t VALUES ('it\\'s; fine')",
    'UPDATE t SET a = "q;r"',
  ]);
  assert.throws(() => splitSqlStatements("SELECT 'open"), /Unterminated/);
});

test('applies pending .sql and .js migrations once each and records them', async () => {
  const marker = path.join(os.tmpdir(), `colearn-js-migration-${process.pid}-${Date.now()}`);
  const dir = tempDir({
    '001_first.sql': 'CREATE TABLE a (id INT);\nINSERT INTO a VALUES (1);',
    '002_second.js': `module.exports = { up: async (conn) => { await conn.query('SELECT 42'); require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran'); } };`,
  });
  const migrations = discoverMigrations(dir);
  const conn = fakeConn();
  const lines = [];
  const done = await migrateUp(conn, { migrations, appVersion: '2.3.0', log: (l) => lines.push(l) });
  assert.deepEqual(done, ['001_first', '002_second']);
  assert.deepEqual(conn.rows.map((r) => [r.id, r.app_version]), [['001_first', '2.3.0'], ['002_second', '2.3.0']]);
  assert.ok(conn.log.includes('CREATE TABLE a (id INT)'));
  assert.ok(conn.log.includes('INSERT INTO a VALUES (1)'));
  assert.ok(conn.log.includes('SELECT 42'));
  assert.equal(fs.readFileSync(marker, 'utf8'), 'ran');
  fs.unlinkSync(marker);

  // A second run finds nothing to do.
  const again = await migrateUp(conn, { migrations, log: (l) => lines.push(l) });
  assert.deepEqual(again, []);
  assert.ok(lines.includes('Nothing to apply.'));
});

test('a dry run applies and records nothing', async () => {
  const dir = tempDir({ '001_first.sql': 'CREATE TABLE a (id INT);' });
  const conn = fakeConn();
  const lines = [];
  const done = await migrateUp(conn, { migrations: discoverMigrations(dir), dryRun: true, log: (l) => lines.push(l) });
  assert.deepEqual(done, []);
  assert.equal(conn.rows.length, 0);
  assert.ok(!conn.log.includes('CREATE TABLE a (id INT)'));
  assert.ok(lines.includes('would apply 001_first'));
});

test('a failing migration stops the run, rolls back and is not recorded', async () => {
  const dir = tempDir({
    '001_ok.sql': 'SELECT 1;',
    '002_bad.sql': 'SELECT 2;\nFAIL;',
    '003_later.sql': 'SELECT 3;',
  });
  const conn = fakeConn();
  await assert.rejects(migrateUp(conn, { migrations: discoverMigrations(dir) }), /statement failed/);
  assert.deepEqual(conn.rows.map((r) => r.id), ['001_ok']);
  assert.ok(conn.log.includes('ROLLBACK'));
  assert.ok(!conn.log.includes('SELECT 3'));
  // The lock is released even after a failure.
  assert.equal(conn.log.at(-1), 'SELECT RELEASE_LOCK(?)');
});

test('does not run again a migration whose file changed, and says so', async () => {
  const dir = tempDir({ '001_first.sql': 'SELECT 1;' });
  const conn = fakeConn([{ id: '001_first', checksum: 'something-else' }]);
  const lines = [];
  const done = await migrateUp(conn, { migrations: discoverMigrations(dir), log: (l) => lines.push(l) });
  assert.deepEqual(done, []);
  assert.ok(lines.some((l) => /001_first changed since it was applied/.test(l)));
});

test('refuses to run while another run holds the lock', async () => {
  const conn = fakeConn();
  await conn.query('SELECT GET_LOCK(?, 10) AS got');
  await assert.rejects(migrateUp(conn, { migrations: [] }), /holds the lock/);
});
