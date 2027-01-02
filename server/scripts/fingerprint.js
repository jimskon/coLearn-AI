#!/usr/bin/env node
'use strict';

// Fingerprints of past work, for checking that an upgrade changed none of it.
//
//   node scripts/fingerprint.js snapshot [--out FILE] [--no-research]
//   node scripts/fingerprint.js compare BEFORE.json AFTER.json
//
// snapshot writes counts and hashes (never answers) to FILE, by default
// ~/colearn-fingerprints/<database>-<time>.json, outside the app checkout.
// compare exits 1 if any past run, answer, activity text or research
// reconstruction changed or disappeared, 0 otherwise.
//
// The database comes from server/.env; DB_* variables in the environment win.

const fs = require('fs');
const os = require('os');
const path = require('path');
const mysql = require('mysql2/promise');

require('dotenv').config({ path: path.join(__dirname, '..', '.env'), override: false });

const { snapshotDatabase, compareFingerprints } = require('../utils/fingerprint');

function argValue(args, name) {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : null;
}

function appVersion() {
  try {
    return fs.readFileSync(path.join(__dirname, '..', '..', 'VERSION'), 'utf8').trim() || null;
  } catch {
    return null;
  }
}

async function snapshot(args) {
  const database = process.env.DB_NAME;
  if (!database) throw new Error('DB_NAME is not set (server/.env or the environment).');
  const conn = await mysql.createConnection({
    host: process.env.DB_HOST || 'localhost',
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database,
    // As the app's pool reads them (server/db.js), so research sees the same values.
    dateStrings: true,
    timezone: 'Z',
  });
  const started = Date.now();
  try {
    const fp = await snapshotDatabase(conn, {
      research: !args.includes('--no-research'),
      appVersion: appVersion(),
      log: args.includes('--quiet') ? null : (line) => console.error(`  ${line}`),
    });
    const stamp = fp.createdAt.replace(/[:.]/g, '-');
    const out = argValue(args, '--out') || path.join(os.homedir(), 'colearn-fingerprints', `${database}-${stamp}.json`);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, JSON.stringify(fp));
    const runs = Object.keys(fp.instances).length;
    const researchRuns = fp.research ? Object.keys(fp.research.runs).length : 0;
    console.log(`Fingerprint of ${database}: ${runs} runs, ${Object.keys(fp.activities).length} activities, ${researchRuns} research runs, ${((Date.now() - started) / 1000).toFixed(1)} s.`);
    console.log(out);
    return 0;
  } finally {
    await conn.end();
  }
}

function compare(args) {
  const [beforeFile, afterFile] = args.filter((a) => !a.startsWith('--'));
  if (!beforeFile || !afterFile) throw new Error('compare needs two fingerprint files.');
  const before = JSON.parse(fs.readFileSync(beforeFile, 'utf8'));
  const after = JSON.parse(fs.readFileSync(afterFile, 'utf8'));
  const { failures, notes } = compareFingerprints(before, after);
  for (const note of notes) console.log(`note: ${note}`);
  if (failures.length) {
    console.log(`${failures.length} difference(s) in past work:`);
    for (const f of failures.slice(0, 200)) console.log(`  ${f}`);
    if (failures.length > 200) console.log(`  … and ${failures.length - 200} more`);
    return 1;
  }
  console.log('Past work is unchanged.');
  return 0;
}

const [command, ...args] = process.argv.slice(2);
const run = command === 'snapshot' ? snapshot(args)
  : command === 'compare' ? Promise.resolve().then(() => compare(args))
  : Promise.resolve().then(() => {
    console.error('Usage: fingerprint.js snapshot [--out FILE] [--no-research] | compare BEFORE.json AFTER.json');
    return 2;
  });

run.then(
  (code) => process.exit(code),
  (err) => {
    console.error(`Fingerprint failed: ${err.message}`);
    process.exit(1);
  }
);
