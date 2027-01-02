'use strict';

// Fingerprints of past work, taken before and after an upgrade and compared,
// so an upgrade that changes how any past run reads is stopped before the
// app restarts. A fingerprint holds counts and hashes only, never answers.
//
// Per run (activity instance):
//   row        the columns that describe the run (who, when, status, score)
//   responses  count and hash of every stored answer row
//   drafts     count and hash of unsaved answers
//   members    count and hash of its group members and their roles
// Per activity: hash of its text and source.
// Per research run: hash of the reconstruction the research pages compute
// from that run, so a change in how answers are read shows up even when no
// stored row changed.
// Per table: row count.

const crypto = require('crypto');

const FORMAT = 'colearn-fingerprint/v1';

// The columns that describe a past run. Columns that change in ordinary use
// (live timers, heartbeats) are left out; any of these missing from a
// database is skipped.
const INSTANCE_COLUMNS = [
  'activity_id', 'course_id', 'group_number', 'start_time', 'progress_status',
  'active_rotation_mode', 'points_earned', 'points_possible', 'submitted_at',
  'graded_at', 'review_complete', 'submitted_by_user_id', 'submitted_late',
  'sandbox_owner_id', 'hidden', 'test_start_at', 'test_duration_minutes', 'ended_at',
];
const ACTIVITY_COLUMNS = ['name', 'title', 'class_id', 'is_test', 'source_type', 'sheet_url', 'content_text'];

// Sections whose changes block an upgrade, and what they hold.
const SECTIONS = {
  instances: 'run',
  activities: 'activity',
  research: 'research run',
};

/** JSON with sorted keys; Maps, Sets and Dates written in a fixed form. */
function stableStringify(value) {
  const canon = (v) => {
    if (v === undefined || typeof v === 'function' || typeof v === 'symbol') return undefined;
    if (v === null) return null;
    if (typeof v === 'number') return Number.isFinite(v) ? v : String(v);
    if (typeof v === 'bigint') return v.toString();
    if (v instanceof Date) return Number.isNaN(v.getTime()) ? 'Invalid Date' : v.toISOString();
    if (v instanceof Map) {
      return {
        __map: [...v.entries()]
          .map(([k, x]) => [JSON.stringify(canon(k)), canon(x)])
          .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)),
      };
    }
    if (v instanceof Set) {
      return { __set: [...v].map((x) => JSON.stringify(canon(x))).sort() };
    }
    if (Array.isArray(v)) return v.map((x) => (canon(x) === undefined ? null : canon(x)));
    if (typeof v === 'object') {
      const out = {};
      for (const key of Object.keys(v).sort()) {
        const c = canon(v[key]);
        if (c !== undefined) out[key] = c;
      }
      return out;
    }
    return v;
  };
  return JSON.stringify(canon(value));
}

function hash(value) {
  return crypto.createHash('sha256').update(typeof value === 'string' ? value : stableStringify(value)).digest('hex');
}

// One row's fields as a single binary string, for SHA2 in SQL. Every field is
// cast to binary so columns with different collations can be joined.
function sqlRowDigest(columns) {
  const parts = columns.map((c) => `COALESCE(CAST(${c} AS BINARY), X'00')`);
  return `SHA2(CONCAT_WS(X'1F', ${parts.join(', ')}), 256)`;
}

// Order-independent hash of many rows: XOR of the first 64 bits of each row's
// SHA2. Row ids are part of each row, so moved or reordered answers still
// change it.
function sqlSetDigest(columns) {
  return `LPAD(HEX(BIT_XOR(CAST(CONV(LEFT(${sqlRowDigest(columns)}, 16), 16, 10) AS UNSIGNED))), 16, '0')`;
}

async function existingColumns(db, table, wanted) {
  const [rows] = await db.query(
    'SELECT column_name AS name FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ?',
    [table]
  );
  const have = new Set(rows.map((r) => r.name || r.NAME || r.COLUMN_NAME));
  return wanted.filter((c) => have.has(c));
}

async function tableExists(db, table) {
  const [[row]] = await db.query(
    'SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = ?',
    [table]
  );
  return Number(row.n) > 0;
}

async function tableCounts(db) {
  const [tables] = await db.query(
    "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = DATABASE() AND table_type = 'BASE TABLE' ORDER BY table_name"
  );
  const counts = {};
  for (const t of tables) {
    const name = t.name || t.NAME || t.TABLE_NAME;
    const [[row]] = await db.query(`SELECT COUNT(*) AS n FROM \`${name}\``);
    counts[name] = Number(row.n);
  }
  return counts;
}

async function groupedDigest(db, table, keyColumn, columns) {
  const [rows] = await db.query(
    `SELECT ${keyColumn} AS k, COUNT(*) AS n, ${sqlSetDigest(columns)} AS h FROM ${table} GROUP BY ${keyColumn}`
  );
  const out = new Map();
  for (const r of rows) out.set(String(r.k), { n: Number(r.n), h: r.h });
  return out;
}

async function researchRuns(db, { log }) {
  // Loaded here so the rest of this module has no app dependencies.
  const { loadResearchTrace } = require('../research/trace');
  const { buildRuns, parseOptions } = require('../research/service');
  const options = parseOptions({});
  const [courses] = await db.query('SELECT id FROM courses ORDER BY id');
  const runs = {};
  const unavailableActivities = new Set();
  for (const { id } of courses) {
    const trace = await loadResearchTrace(db, { courseIds: [id] });
    for (const a of trace.activities.values()) if (!a.meta?.available) unavailableActivities.add(String(a.id));
    for (const run of buildRuns(trace, options.reconstruct)) {
      runs[String(run.instanceId)] = {
        activityId: String(run.activityId),
        status: run.status,
        h: hash({ status: run.status, groupSize: run.groupSize, rec: run.rec }),
      };
    }
    log?.(`research: course ${id}`);
  }
  return { runs, unavailableActivities: [...unavailableActivities].sort((a, b) => a - b) };
}

/**
 * Take a fingerprint of the database. db must be a single mysql2 promise
 * connection, not a pool: the row hashes are taken in UTC on that connection
 * so TIMESTAMP columns read the same whatever the server's time zone.
 */
async function snapshotDatabase(db, { research = true, log = null, appVersion = null } = {}) {
  const [[{ tz }]] = await db.query('SELECT @@session.time_zone AS tz');
  await db.query("SET time_zone = '+00:00'");
  let stored;
  try {
    stored = await storedDigests(db, { log });
  } finally {
    await db.query('SET time_zone = ?', [tz]);
  }

  // Research reads the database the way the app does, in the session's own zone.
  let researchSection = null;
  if (research) {
    log?.('research');
    researchSection = await researchRuns(db, { log });
  }
  return { format: FORMAT, createdAt: new Date().toISOString(), appVersion, ...stored, research: researchSection };
}

async function storedDigests(db, { log }) {
  const [[{ name: database }]] = await db.query('SELECT DATABASE() AS name');
  const instanceCols = await existingColumns(db, 'activity_instances', INSTANCE_COLUMNS);
  const activityCols = await existingColumns(db, 'pogil_activities', ACTIVITY_COLUMNS);

  log?.('table counts');
  const tables = await tableCounts(db);

  log?.('runs');
  const [instanceRows] = await db.query(
    `SELECT id, ${sqlRowDigest(['id', ...instanceCols])} AS h FROM activity_instances ORDER BY id`
  );
  const responseColumns = ['id', 'question_id', 'response_type', 'response', 'answered_by_user_id', 'submit_id', 'UNIX_TIMESTAMP(submitted_at)'];
  const responses = await groupedDigest(db, 'responses', 'activity_instance_id', responseColumns);
  const drafts = (await tableExists(db, 'response_drafts'))
    ? await groupedDigest(db, 'response_drafts', 'activity_instance_id', ['question_id', 'response_type', 'response', 'answered_by_user_id'])
    : new Map();
  const members = await groupedDigest(db, 'group_members', 'activity_instance_id', ['student_id', 'role']);
  const empty = { n: 0, h: null };

  const instances = {};
  const instanceIds = new Set(instanceRows.map((r) => String(r.id)));
  for (const r of instanceRows) {
    const id = String(r.id);
    instances[id] = {
      row: r.h,
      responses: responses.get(id) || empty,
      drafts: drafts.get(id) || empty,
      members: members.get(id) || empty,
    };
  }
  // Answers whose run no longer exists still belong to past work.
  for (const [id, v] of responses) {
    if (!instanceIds.has(id)) instances[id] = { row: null, responses: v, drafts: drafts.get(id) || empty, members: members.get(id) || empty };
  }

  log?.('activities');
  const [activityRows] = await db.query(
    `SELECT id, ${sqlRowDigest(['id', ...activityCols])} AS h FROM pogil_activities ORDER BY id`
  );
  const activities = {};
  for (const r of activityRows) activities[String(r.id)] = r.h;

  return {
    database,
    columns: { instances: instanceCols, activities: activityCols },
    tables,
    instances,
    activities,
  };
}

/**
 * Compare two fingerprints. Returns { failures, notes }: failures are past
 * work that changed or disappeared; notes are things that were added (new
 * tables, rows, runs) and do not by themselves mean past work changed.
 */
function compareFingerprints(before, after) {
  const failures = [];
  const notes = [];
  if (before.format !== FORMAT || after.format !== FORMAT) {
    failures.push(`Unknown fingerprint format (${before.format} / ${after.format}).`);
    return { failures, notes };
  }
  const sameCols = (a, b) => stableStringify(a) === stableStringify(b);
  if (!sameCols(before.columns, after.columns)) {
    notes.push('The fingerprinted columns differ between the two; rows are compared on different columns, so expect every row to differ.');
  }

  for (const [table, n] of Object.entries(before.tables || {})) {
    const m = after.tables?.[table];
    if (m === undefined) failures.push(`table ${table}: gone (had ${n} rows)`);
    else if (m < n) failures.push(`table ${table}: ${n} rows before, ${m} after`);
    else if (m > n) notes.push(`table ${table}: ${n} rows before, ${m} after`);
  }
  for (const table of Object.keys(after.tables || {})) {
    if (!(table in (before.tables || {}))) notes.push(`table ${table}: new (${after.tables[table]} rows)`);
  }

  const compareMap = (section, a = {}, b = {}, describe) => {
    for (const [key, va] of Object.entries(a)) {
      const vb = b[key];
      if (vb === undefined) {
        failures.push(`${SECTIONS[section]} ${key}: gone`);
        continue;
      }
      const diffs = describe(va, vb);
      if (diffs.length) failures.push(`${SECTIONS[section]} ${key}: ${diffs.join('; ')}`);
    }
    const added = Object.keys(b).filter((key) => !(key in a));
    if (added.length) notes.push(`${added.length} new ${SECTIONS[section]}(s): ${added.slice(0, 10).join(', ')}${added.length > 10 ? ', …' : ''}`);
  };

  compareMap('instances', before.instances, after.instances, (a, b) => {
    const d = [];
    if (a.row !== b.row) d.push('run row changed');
    for (const part of ['responses', 'drafts', 'members']) {
      if (a[part].n !== b[part].n) d.push(`${part} ${a[part].n} → ${b[part].n}`);
      else if (a[part].h !== b[part].h) d.push(`${part} changed`);
    }
    return d;
  });
  compareMap('activities', before.activities, after.activities, (a, b) => (a === b ? [] : ['text or source changed']));

  if (before.research && after.research) {
    const unavailable = new Set([...(before.research.unavailableActivities || []), ...(after.research.unavailableActivities || [])]);
    const unverified = [];
    compareMap('research', before.research.runs, after.research.runs, (a, b) => {
      if (a.h === b.h) return [];
      if (unavailable.has(a.activityId)) {
        unverified.push(a.activityId);
        return [];
      }
      return [a.status === b.status ? 'reconstruction changed' : `status ${a.status} → ${b.status}`];
    });
    if (unverified.length) {
      notes.push(`research runs of activities whose text could not be read differ (activities ${[...new Set(unverified)].join(', ')}); not counted as failures`);
    }
  } else if (before.research || after.research) {
    notes.push('Only one fingerprint includes research runs; research was not compared.');
  }

  return { failures, notes };
}

module.exports = {
  FORMAT,
  INSTANCE_COLUMNS,
  ACTIVITY_COLUMNS,
  stableStringify,
  hash,
  sqlRowDigest,
  sqlSetDigest,
  snapshotDatabase,
  compareFingerprints,
};
