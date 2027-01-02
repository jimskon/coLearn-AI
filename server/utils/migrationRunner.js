'use strict';

// Applies the files in migrations/ to a database once each, in order, and
// records every one it applies in schema_migrations.
//
// A migration is a file named NNN_description.ext in migrations/:
//   .sh   a bash script that sources migrations/db.sh (the original kind)
//   .sql  SQL statements, run on one connection
//   .js   a module exporting `async up(conn)`, given a mysql2 connection
//
// The runner takes a database lock, so two runs cannot overlap. A migration
// that fails stops the run; the ones before it stay recorded.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const MIGRATIONS_DIR = path.join(__dirname, '..', '..', 'migrations');
const FILE_PATTERN = /^(\d{3})_[A-Za-z0-9._-]+\.(sh|sql|js)$/;
const LOCK_NAME = 'colearn_ai_migrations';

const CREATE_TABLE = `
  CREATE TABLE IF NOT EXISTS schema_migrations (
    id VARCHAR(191) NOT NULL PRIMARY KEY,
    checksum CHAR(64) NOT NULL,
    applied_at DATETIME NOT NULL,
    duration_ms INT UNSIGNED NOT NULL DEFAULT 0,
    app_version VARCHAR(32) NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`;

function checksum(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

/** The migration files in a directory, in the order they apply. */
function discoverMigrations(dir = MIGRATIONS_DIR) {
  const files = fs.readdirSync(dir).filter((name) => FILE_PATTERN.test(name));
  const byNumber = new Map();
  for (const name of files) {
    const number = name.slice(0, 3);
    if (byNumber.has(number)) {
      throw new Error(`Two migrations share number ${number}: ${byNumber.get(number)} and ${name}`);
    }
    byNumber.set(number, name);
  }
  return files
    .sort()
    .map((name) => {
      const file = path.join(dir, name);
      const ext = path.extname(name).slice(1);
      return {
        id: name.slice(0, -(ext.length + 1)),
        number: Number(name.slice(0, 3)),
        kind: ext,
        file,
        checksum: checksum(fs.readFileSync(file)),
      };
    });
}

/**
 * Compare the files with what the database has recorded.
 * pending: not yet applied, in order. changed: applied, but the file differs
 * from what was applied. missing: recorded, but no file has that id.
 */
function planMigrations(migrations, appliedRows) {
  const applied = new Map(appliedRows.map((row) => [row.id, row]));
  const ids = new Set(migrations.map((m) => m.id));
  return {
    pending: migrations.filter((m) => !applied.has(m.id)),
    changed: migrations.filter((m) => applied.has(m.id) && applied.get(m.id).checksum !== m.checksum),
    missing: appliedRows.filter((row) => !ids.has(row.id)).map((row) => row.id),
    applied: migrations.filter((m) => applied.has(m.id)),
  };
}

/** Split a .sql file into statements: ; at the end of a line, outside quotes and comments. */
function splitSqlStatements(text) {
  const statements = [];
  let current = '';
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];
    if (quote) {
      current += ch;
      if (ch === '\\' && quote !== '`') {
        current += next ?? '';
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '-' && next === '-' && /\s/.test(text[i + 2] ?? ' ')) {
      while (i < text.length && text[i] !== '\n') i += 1;
      current += '\n';
      continue;
    }
    if (ch === '#') {
      while (i < text.length && text[i] !== '\n') i += 1;
      current += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end === -1 ? text.length : end + 1;
      current += ' ';
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === ';') {
      if (current.trim()) statements.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  if (quote) throw new Error('Unterminated quote in SQL migration');
  if (current.trim()) statements.push(current.trim());
  return statements;
}

function runShellMigration(migration, dbConfig) {
  return new Promise((resolve, reject) => {
    const child = spawn('bash', [migration.file], {
      cwd: path.dirname(migration.file),
      stdio: ['ignore', 'inherit', 'inherit'],
      env: {
        ...process.env,
        // migrations/db.sh uses these instead of reading server/.env.
        COLEARN_MIGRATE_ENV: '1',
        DB_HOST: dbConfig.host,
        DB_PORT: String(dbConfig.port || 3306),
        DB_USER: dbConfig.user,
        DB_PASSWORD: dbConfig.password || '',
        DB_NAME: dbConfig.database,
      },
    });
    child.on('error', reject);
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`${path.basename(migration.file)} exited with code ${code}`))));
  });
}

async function applyMigration(conn, migration, dbConfig) {
  if (migration.kind === 'sh') {
    await runShellMigration(migration, dbConfig);
    return;
  }
  if (migration.kind === 'sql') {
    // MariaDB commits DDL (CREATE, ALTER) at once; the transaction only
    // covers data statements.
    const statements = splitSqlStatements(fs.readFileSync(migration.file, 'utf8'));
    await conn.beginTransaction();
    try {
      for (const sql of statements) await conn.query(sql);
      await conn.commit();
    } catch (err) {
      await conn.rollback().catch(() => {});
      throw err;
    }
    return;
  }
  if (migration.kind === 'js') {
    const mod = require(migration.file);
    if (typeof mod.up !== 'function') throw new Error(`${path.basename(migration.file)} does not export up(conn)`);
    await mod.up(conn);
    return;
  }
  throw new Error(`Unknown migration kind: ${migration.kind}`);
}

async function ensureTable(conn) {
  await conn.query(CREATE_TABLE);
}

async function readApplied(conn) {
  const [rows] = await conn.query('SELECT id, checksum, applied_at, duration_ms, app_version FROM schema_migrations ORDER BY id');
  return rows;
}

async function withLock(conn, fn) {
  const [[{ got }]] = await conn.query('SELECT GET_LOCK(?, 10) AS got', [LOCK_NAME]);
  if (Number(got) !== 1) throw new Error('Another migration run holds the lock; try again when it finishes.');
  try {
    return await fn();
  } finally {
    await conn.query('SELECT RELEASE_LOCK(?)', [LOCK_NAME]).catch(() => {});
  }
}

/**
 * Apply every pending migration, in order. Returns the ids applied.
 * log: called with one line per step.
 */
async function migrateUp(conn, { dbConfig, appVersion = null, migrations = discoverMigrations(), dryRun = false, log = () => {} } = {}) {
  await ensureTable(conn);
  return withLock(conn, async () => {
    const plan = planMigrations(migrations, await readApplied(conn));
    for (const id of plan.missing) log(`warning: ${id} is recorded but its file is gone`);
    for (const m of plan.changed) log(`warning: ${m.id} changed since it was applied; it is not run again`);
    if (!plan.pending.length) {
      log('Nothing to apply.');
      return [];
    }
    const done = [];
    for (const m of plan.pending) {
      if (dryRun) {
        log(`would apply ${m.id}`);
        continue;
      }
      log(`applying ${m.id}`);
      const started = Date.now();
      await applyMigration(conn, m, dbConfig);
      await conn.query(
        'INSERT INTO schema_migrations (id, checksum, applied_at, duration_ms, app_version) VALUES (?, ?, UTC_TIMESTAMP(), ?, ?)',
        [m.id, m.checksum, Date.now() - started, appVersion]
      );
      done.push(m.id);
    }
    return done;
  });
}

async function migrationStatus(conn, { migrations = discoverMigrations() } = {}) {
  const [[{ exists }]] = await conn.query(
    "SELECT COUNT(*) AS `exists` FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'schema_migrations'"
  );
  const appliedRows = Number(exists) ? await readApplied(conn) : [];
  return { tableExists: Number(exists) > 0, appliedRows, ...planMigrations(migrations, appliedRows) };
}

module.exports = {
  MIGRATIONS_DIR,
  discoverMigrations,
  planMigrations,
  splitSqlStatements,
  migrateUp,
  migrationStatus,
  checksum,
};
