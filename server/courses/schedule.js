'use strict';

// A class's schedule: its units, and what it has set for each activity (unit,
// order, visibility, opening and due dates, a test's time limit). See migration 032.
//
// The class's values are kept apart from the groups' (activity_instances), so
// they can be set before there are groups. Each group still carries its own test
// time and due date, because one student may get extra time: a change here
// reaches the groups that had the class's old value and leaves the others alone.

const db = require('../db');
const { readId } = require('../middleware/access');
const { inferTypesForList } = require('../utils/activityType');

const NOTHING_SET = { unit_id: null, position: null, hidden: false, opens_at: null, due_at: null, minutes: null };
const REAL_RUN = "COALESCE(ai.group_number, 1) <> 0 AND COALESCE(ai.active_rotation_mode, '') <> 'sandbox'";
const MAX_NAME = 120;
const MAX_MINUTES = 7 * 24 * 60;

class Refused extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const isTimed = (run) => !!run.test_start_at && Number(run.test_duration_minutes) > 0;
const testTime = (startAt, minutes) => `${startAt || ''}|${Number(minutes) || 0}`;

/** A time as the database gives it (UTC), in milliseconds. */
const msOf = (time) => Date.parse(`${time.replace(' ', 'T')}Z`);

/** Whether an opening date is still to come. */
function notOpenYet(opensAt, now = Date.now()) {
  return !!opensAt && msOf(opensAt) > now;
}

/** The value most of the groups have. */
function mostCommon(rows, valueOf) {
  const counts = new Map();
  for (const row of rows) counts.set(valueOf(row), (counts.get(valueOf(row)) || 0) + Number(row.n));
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
}

/**
 * What the class has set, by activity id. For an activity nothing was set for
 * here, it is what its groups have. own_dates counts the unfinished groups
 * whose dates differ from the class's.
 */
async function classItems(conn, courseId, activityId = null) {
  const only = activityId ? 'AND activity_id = ?' : '';
  const params = activityId ? [courseId, activityId] : [courseId];
  const [saved] = await conn.query(
    `SELECT activity_id, unit_id, position, hidden, opens_at, due_at, minutes
       FROM course_items WHERE course_id = ? ${only}`,
    params
  );
  const [runs] = await conn.query(
    `SELECT activity_id, test_start_at, test_duration_minutes, assignment_due_at,
            COALESCE(hidden, 0) AS hidden, submitted_at IS NOT NULL AS submitted, COUNT(*) AS n
       FROM activity_instances ai
      WHERE course_id = ? ${only} AND ${REAL_RUN}
      GROUP BY activity_id, test_start_at, test_duration_minutes, assignment_due_at, COALESCE(hidden, 0), submitted_at IS NOT NULL`,
    params
  );
  const runsOf = new Map();
  for (const run of runs) runsOf.set(run.activity_id, [...(runsOf.get(run.activity_id) || []), run]);

  const items = new Map(saved.map(({ activity_id: id, ...item }) => [id, { ...item, hidden: Number(item.hidden) === 1 }]));
  for (const [id, group] of runsOf) {
    const timed = group.filter(isTimed);
    if (!items.has(id)) {
      const [opensAt, minutes] = (mostCommon(timed, (r) => testTime(r.test_start_at, r.test_duration_minutes)) || '|').split('|');
      items.set(id, {
        ...NOTHING_SET,
        hidden: group.some((r) => Number(r.hidden) === 1),
        opens_at: opensAt || null,
        minutes: Number(minutes) || null,
        due_at: mostCommon(group, (r) => r.assignment_due_at),
      });
    }
    const item = items.get(id);
    item.own_dates = group
      .filter((r) => !Number(r.submitted) && (isTimed(r)
        ? testTime(r.test_start_at, r.test_duration_minutes) !== testTime(item.opens_at, item.minutes)
        : (r.assignment_due_at || null) !== item.due_at))
      .reduce((sum, r) => sum + Number(r.n), 0);
  }
  return items;
}

/** What the class has set for one activity. */
async function classItem(conn, courseId, activityId) {
  return (await classItems(conn, courseId, Number(activityId))).get(Number(activityId)) || { ...NOTHING_SET };
}

/** Saves the class's values for one activity. The groups are not touched. */
async function storeItem(conn, courseId, activityId, change) {
  const item = { ...(await classItem(conn, courseId, activityId)), ...change };
  const values = [item.unit_id, item.position, item.hidden ? 1 : 0, item.opens_at, item.due_at, item.minutes];
  await conn.query(
    `INSERT INTO course_items (course_id, activity_id, unit_id, position, hidden, opens_at, due_at, minutes)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE unit_id = VALUES(unit_id), position = VALUES(position), hidden = VALUES(hidden),
       opens_at = VALUES(opens_at), due_at = VALUES(due_at), minutes = VALUES(minutes)`,
    [courseId, activityId, ...values]
  );
  return item;
}

/**
 * Changes the class's values for one activity and passes them on to its groups.
 * Finished work keeps the dates it was done under.
 * Returns the new values and the open pages to tell: [{ id, patch }].
 */
async function changeItem(conn, courseId, activityId, change) {
  const before = await classItem(conn, courseId, activityId);
  const after = await storeItem(conn, courseId, activityId, change);
  const told = [];

  if ('hidden' in change) {
    // The groups' own flag is what earlier versions of the app read.
    await conn.query('UPDATE activity_instances SET hidden = ? WHERE course_id = ? AND activity_id = ?', [after.hidden ? 1 : 0, courseId, activityId]);
  }
  if (!['opens_at', 'due_at', 'minutes'].some((field) => field in change)) return { item: after, told };

  const [runs] = await conn.query(
    `SELECT ai.id, ai.test_start_at, ai.test_duration_minutes, ai.test_reopen_until, ai.assignment_due_at
       FROM activity_instances ai
      WHERE ai.course_id = ? AND ai.activity_id = ? AND ai.submitted_at IS NULL AND ${REAL_RUN} FOR UPDATE`,
    [courseId, activityId]
  );
  for (const run of runs) {
    let patch = null;
    if (isTimed(run)) {
      const hadClassTime = testTime(run.test_start_at, run.test_duration_minutes) === testTime(before.opens_at, before.minutes);
      if (!after.opens_at || !after.minutes) {
        throw new Refused(400, 'This test is set up, so it needs an opening time and a time limit.');
      }
      if (hadClassTime && !run.test_reopen_until) {
        patch = { test_start_at: after.opens_at, test_duration_minutes: after.minutes };
      }
    } else if ((run.assignment_due_at || null) === before.due_at && before.due_at !== after.due_at) {
      patch = { assignment_due_at: after.due_at };
    }
    if (!patch) continue;
    await conn.query('UPDATE activity_instances SET ? WHERE id = ?', [patch, run.id]);
    told.push({ id: run.id, patch });
  }
  return { item: after, told };
}

// ---------- may a student open it now? ----------

/** Why students may not open an activity now, or null. A test opens by its own clock, on its page. */
function closedReason({ hidden, opens_at: opensAt }, { timed = false } = {}) {
  if (hidden) return { error: 'This activity is currently hidden.' };
  if (!timed && notOpenYet(opensAt)) return { error: 'This activity is not open yet.', opens_at: opensAt };
  return null;
}

/** When a timed test ends, in milliseconds. */
function testEnd(run) {
  const end = msOf(run.test_start_at) + Number(run.test_duration_minutes) * 60_000;
  return run.test_reopen_until ? Math.max(end, msOf(run.test_reopen_until)) : end;
}

/**
 * The same for one run. Finished work can always be looked at again.
 * A test's page opens early and waits there for the start. Its questions do
 * not: anything that gives them out, or takes answers, asks with { questions: true }.
 * After the end they are only for students who have answers there: their page
 * hands those in. Anyone else would hand in an empty test.
 * The access code of a test is for taking it: until the end, the student has to
 * enter it first. Nobody needs it to look at a test they handed in.
 */
async function runClosedReason(conn, instanceId, { questions = false } = {}) {
  const [[run]] = await conn.query(
    `SELECT COALESCE(ci.hidden, ai.hidden, 0) AS hidden, ci.opens_at,
            ai.test_start_at, ai.test_duration_minutes, ai.test_reopen_until, ai.submitted_at, ai.progress_status,
            ai.test_access_code IS NOT NULL AND ai.test_code_entered_at IS NULL AS needs_code,
            EXISTS (SELECT 1 FROM response_drafts d WHERE d.activity_instance_id = ai.id)
              OR EXISTS (SELECT 1 FROM responses r WHERE r.activity_instance_id = ai.id) AS has_answers
       FROM activity_instances ai
       LEFT JOIN course_items ci ON ci.course_id = ai.course_id AND ci.activity_id = ai.activity_id
      WHERE ai.id = ?`,
    [instanceId]
  );
  if (!run) return null;
  const finished = !!run.submitted_at || run.progress_status === 'completed';
  const timed = isTimed(run);
  const opensAt = timed ? run.test_start_at : run.opens_at;
  const closed = closedReason({ hidden: Number(run.hidden) === 1, opens_at: finished ? null : opensAt }, { timed: timed && !questions });
  if (closed || !questions || finished) return closed;
  if (timed && Date.now() >= testEnd(run)) {
    return Number(run.has_answers) ? null : { error: 'This test is closed.', closed_at: new Date(testEnd(run)).toISOString() };
  }
  return Number(run.needs_code) ? { error: 'Enter the access code of this test first.', code_required: true } : null;
}

// ---------- routes ----------

function readDate(value, name) {
  if (value === null || value === '') return null;
  const date = new Date(value);
  if (typeof value !== 'string' || Number.isNaN(date.getTime()) || date.getUTCFullYear() > 9999) {
    throw new Refused(400, `The ${name} is not a date.`);
  }
  return date.toISOString().slice(0, 19).replace('T', ' ');
}

function readName(value) {
  const name = String(value ?? '').trim();
  if (!name) throw new Refused(400, 'Give the unit a name.');
  if (name.length > MAX_NAME) throw new Refused(400, `A unit's name can have at most ${MAX_NAME} characters.`);
  return name;
}

function readIds(value) {
  const ids = Array.isArray(value) ? value.map(readId) : [];
  if (!ids.length || ids.some((id) => !id) || new Set(ids).size !== ids.length) throw new Refused(400, 'The new order is not complete.');
  return ids;
}

/** Runs work(conn, courseId, req) in a transaction, one change per class at a time. */
function route(name, work) {
  return async (req, res) => {
    const conn = await db.getConnection();
    try {
      await conn.beginTransaction();
      const courseId = readId(req.params.courseId);
      const [[course]] = await conn.query('SELECT id FROM courses WHERE id = ? FOR UPDATE', [courseId]);
      if (!course) throw new Refused(404, 'Class not found');
      const result = await work(conn, courseId, req);
      await conn.commit();
      const { told = [], ...body } = result || {};
      for (const { id, patch } of told) global.emitInstanceState?.(id, patch);
      res.json({ ok: true, ...body });
    } catch (err) {
      await conn.rollback().catch(() => {});
      if (err instanceof Refused) return res.status(err.status).json({ error: err.message });
      console.error(`❌ ${name}:`, err);
      return res.status(500).json({ error: 'The change could not be saved.' });
    } finally {
      conn.release();
    }
    return undefined;
  };
}

async function courseActivity(conn, courseId, rawActivityId) {
  const [[activity]] = await conn.query(
    `SELECT a.* FROM courses c JOIN pogil_activities a ON a.class_id = c.class_id WHERE c.id = ? AND a.id = ?`,
    [courseId, readId(rawActivityId) || 0]
  );
  if (!activity) throw new Refused(404, 'This activity is not in this class.');
  return activity;
}

async function courseUnit(conn, courseId, unitId) {
  const [[unit]] = await conn.query('SELECT id, name FROM course_units WHERE id = ? AND course_id = ?', [readId(unitId) || 0, courseId]);
  if (!unit) throw new Refused(404, 'This unit no longer exists.');
  return unit;
}

const listUnits = async (conn, courseId) =>
  (await conn.query('SELECT id, name FROM course_units WHERE course_id = ? ORDER BY position, id', [courseId]))[0];

// GET /api/courses/:courseId/activities/:activityId/settings
async function getItem(req, res) {
  try {
    const { id } = await courseActivity(db, readId(req.params.courseId), req.params.activityId);
    res.json(await classItem(db, readId(req.params.courseId), id));
  } catch (err) {
    if (err instanceof Refused) return res.status(err.status).json({ error: err.message });
    console.error('❌ getItem:', err);
    return res.status(500).json({ error: 'The settings could not be loaded.' });
  }
  return undefined;
}

// PUT /api/courses/:courseId/activities/:activityId/settings
// Any of { unit_id, hidden, opens_at, due_at, minutes }; dates are ISO, null clears.
const updateItem = route('updateItem', async (conn, courseId, req) => {
  const activity = await courseActivity(conn, courseId, req.params.activityId);
  const body = req.body || {};
  const isType = async (type) => (await inferTypesForList(activity)).activityType === type;
  const change = {};

  if ('hidden' in body) change.hidden = !!body.hidden;
  if ('opens_at' in body) change.opens_at = readDate(body.opens_at, 'opening date');
  if ('due_at' in body) {
    change.due_at = readDate(body.due_at, 'due date');
    if (change.due_at && !(await isType('assignment'))) throw new Refused(400, 'Only assignments have a due date.');
  }
  if ('minutes' in body) {
    change.minutes = body.minutes === null || body.minutes === '' ? null : Number(body.minutes);
    if (change.minutes !== null) {
      if (!(await isType('test'))) throw new Refused(400, 'Only tests have a time limit.');
      if (!Number.isInteger(change.minutes) || change.minutes < 1 || change.minutes > MAX_MINUTES) {
        throw new Refused(400, 'The time limit must be a whole number of minutes.');
      }
    }
  }
  if ('unit_id' in body) {
    change.unit_id = body.unit_id === null ? null : (await courseUnit(conn, courseId, body.unit_id)).id;
    change.position = null; // after the ones that were put in order
  }
  if (!Object.keys(change).length) throw new Refused(400, 'Nothing to change.');

  const { item, told } = await changeItem(conn, courseId, activity.id, change);
  if (item.opens_at && item.due_at && item.due_at <= item.opens_at) {
    throw new Refused(400, 'The due date must be after the opening date.');
  }
  return { item: await classItem(conn, courseId, activity.id), told };
});

// PUT /api/courses/:courseId/activities/:activityId/hidden  { hidden }
const setHidden = route('setHidden', async (conn, courseId, req) => {
  const activity = await courseActivity(conn, courseId, req.params.activityId);
  const { item } = await changeItem(conn, courseId, activity.id, { hidden: !!req.body?.hidden });
  return { hidden: item.hidden };
});

// PUT /api/courses/:courseId/item-order  { unit_id, activity_ids }: a unit's activities, in order
const orderItems = route('orderItems', async (conn, courseId, req) => {
  const ids = readIds(req.body?.activity_ids);
  const unitId = req.body?.unit_id == null ? null : (await courseUnit(conn, courseId, req.body.unit_id)).id;
  const [known] = await conn.query(
    'SELECT a.id FROM courses c JOIN pogil_activities a ON a.class_id = c.class_id WHERE c.id = ? AND a.id IN (?)',
    [courseId, ids]
  );
  if (known.length !== ids.length) throw new Refused(404, 'This activity is not in this class.');
  for (const [position, id] of ids.entries()) await storeItem(conn, courseId, id, { unit_id: unitId, position });
});

// POST /api/courses/:courseId/units  { name }
const addUnit = route('addUnit', async (conn, courseId, req) => {
  const name = readName(req.body?.name);
  const [[{ next }]] = await conn.query('SELECT COALESCE(MAX(position), -1) + 1 AS next FROM course_units WHERE course_id = ?', [courseId]);
  const [{ insertId }] = await conn.query('INSERT INTO course_units (course_id, name, position) VALUES (?, ?, ?)', [courseId, name, next]);
  return { unit: { id: insertId, name } };
});

// PUT /api/courses/:courseId/units/:unitId  { name }
const renameUnit = route('renameUnit', async (conn, courseId, req) => {
  const unit = await courseUnit(conn, courseId, req.params.unitId);
  await conn.query('UPDATE course_units SET name = ? WHERE id = ?', [readName(req.body?.name), unit.id]);
});

// PUT /api/courses/:courseId/units  { unit_ids }: all units, in order
const orderUnits = route('orderUnits', async (conn, courseId, req) => {
  const ids = readIds(req.body?.unit_ids);
  const known = (await listUnits(conn, courseId)).map((u) => u.id);
  if (known.length !== ids.length || !known.every((id) => ids.includes(id))) throw new Refused(409, 'The units have changed meanwhile. Try again.');
  for (const [position, id] of ids.entries()) await conn.query('UPDATE course_units SET position = ? WHERE id = ?', [position, id]);
});

// DELETE /api/courses/:courseId/units/:unitId: its activities stay, without a unit
const deleteUnit = route('deleteUnit', async (conn, courseId, req) => {
  const unit = await courseUnit(conn, courseId, req.params.unitId);
  await conn.query('UPDATE course_items SET unit_id = NULL, position = NULL WHERE unit_id = ?', [unit.id]);
  await conn.query('DELETE FROM course_units WHERE id = ?', [unit.id]);
});

module.exports = {
  classItems, classItem, storeItem, listUnits,
  notOpenYet, closedReason, runClosedReason,
  getItem, updateItem, setHidden, orderItems, addUnit, renameUnit, orderUnits, deleteUnit,
};
