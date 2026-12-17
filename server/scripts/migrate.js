#!/usr/bin/env node
'use strict';

// Database migrations: apply the files in migrations/ once each, in order.
//
//   node scripts/migrate.js status     what is applied, pending or changed
//   node scripts/migrate.js up         apply every pending migration
//   node scripts/migrate.js up --dry-run
//
// The database comes from server/.env; DB_NAME (and the other DB_* variables)
// set in the environment win, so a copy can be migrated with
//   DB_NAME=csits_copy node scripts/migrate.js up

const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');

require('dotenv').config({ path: path.join(__dirname, '..', '.env'), override: false });

const { migrateUp, migrationStatus } = require('../utils/migrationRunner');

function appVersion() {
  try {
    return fs.readFileSync(path.join(__dirname, '..', '..', 'VERSION'), 'utf8').trim() || null;
  } catch {
    return null;
  }
}

function dbConfig() {
  const config = {
    host: process.env.DB_HOST || 'localhost',
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
  };
  if (!config.database) throw new Error('DB_NAME is not set (server/.env or the environment).');
  return config;
}

async function main() {
  const [command = 'status', ...rest] = process.argv.slice(2);
  const dryRun = rest.includes('--dry-run');
  const config = dbConfig();
  const conn = await mysql.createConnection({ ...config, dateStrings: true, timezone: 'Z' });
  const log = (line) => console.log(line);
  try {
    if (command === 'status') {
      const s = await migrationStatus(conn);
      console.log(`Database ${config.database}: ${s.applied.length} applied, ${s.pending.length} pending.`);
      if (!s.tableExists) console.log('No schema_migrations table yet: the first "up" runs every migration, as migrations/run-all.sh does.');
      for (const m of s.pending) console.log(`  pending  ${m.id}`);
      for (const m of s.changed) console.log(`  changed  ${m.id} (file differs from what was applied)`);
      for (const id of s.missing) console.log(`  missing  ${id} (recorded, no file)`);
      return 0;
    }
    if (command === 'up') {
      console.log(`Database ${config.database}${dryRun ? ' (dry run)' : ''}`);
      const done = await migrateUp(conn, { dbConfig: config, appVersion: appVersion(), dryRun, log });
      if (!dryRun && done.length) console.log(`Applied ${done.length} migration(s).`);
      return 0;
    }
    console.error(`Unknown command "${command}". Use status or up [--dry-run].`);
    return 2;
  } finally {
    await conn.end();
  }
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(`Migration failed: ${err.message}`);
    process.exit(1);
  }
);
