'use strict';

// Loads the raw trace for a set of courses in a fixed number of batched
// queries (no per-instance queries), applies the research exclusions, and
// counts what was excluded. Reconstruction happens in ./reconstruct.js.

const { extractActivityResearchMeta } = require('../../shared/activityResearchMeta.cjs');
const { linesFromStoredText, loadActivitySourceLines } = require('../utils/activityContent');
const { inferAuthoredModeFromLines } = require('../utils/activityType');

// Response keys the analytics read. Everything else (drafts, AI chat turns,
// table cells, retry bookkeeping) is not loaded.
const RESEARCH_KEY_REGEXP =
  '^([0-9]+state|attempt:[0-9]+|[0-9]+[a-z]+(code[0-9]+|output|Output|FM|CodeAccepted|F1|CodeFeedback|S)?)$';

const AUDIT_TYPES = [
  'active_student_changed', 'instructor_force_advance', 'activity_paused', 'activity_resumed',
  'member_joined', 'member_left',
];

// Activity metadata is cached per source revision so repeated statistics
// requests don't refetch remote documents.
const metaCache = new Map();

// A survey asks for opinions and is usually answered alone, so its runs are not
// group work: \mode{survey}, or a group activity with nothing but survey
// questions. The live app has no survey mode and runs these as group activities.
function researchActivityType(lines, questions, { fallbackIsTest = false } = {}) {
  const type = inferAuthoredModeFromLines(lines, { fallbackIsTest });
  if (type !== 'group') return type;
  const list = [...questions.values()];
  const survey = lines.some((l) => /^\s*\\mode\{\s*survey\s*\}\s*$/i.test(String(l ?? ''))) ||
    (list.length > 0 && list.every((q) => q.isSurvey));
  return survey ? 'survey' : 'group';
}

async function loadMeta(activity) {
  // A saved version never changes; the activity itself is cached per revision.
  const key = activity.version_id
    ? `v${activity.version_id}:${activity.is_test ?? ''}`
    : `${activity.id}:${activity.source_revision ?? ''}:${activity.source_updated_at ?? ''}:${activity.is_test ?? ''}`;
  if (metaCache.has(key)) return metaCache.get(key);
  let lines = [];
  let available = true;
  try {
    lines = activity.content_text
      ? linesFromStoredText(activity.content_text)
      : await loadActivitySourceLines(activity);
  } catch {
    available = false;
  }
  const found = extractActivityResearchMeta(lines);
  const meta = {
    ...found,
    available: available && lines.length > 0,
    // Full markup, for exports that show students' answers in context.
    sourceText: lines.map((l) => String(l ?? '')).join('\n'),
    // Authored \mode{...}: group (the default), assignment, practice, demo,
    // or test; or survey. Unreadable markup falls back like the live app does.
    activityType: researchActivityType(lines, found.questions, { fallbackIsTest: Number(activity.is_test) === 1 }),
  };
  metaCache.set(key, meta);
  return meta;
}

/**
 * The version each run works on. None before migration 031: an upgrade
 * fingerprints past work with this code before it migrates the database.
 */
async function versionsOfRuns(db, instanceIds) {
  try {
    const [rows] = await db.query(
      'SELECT id, activity_version_id AS versionId FROM activity_instances WHERE id IN (?) AND activity_version_id IS NOT NULL',
      [instanceIds]
    );
    return new Map(rows.map((r) => [r.id, r.versionId]));
  } catch (err) {
    if (err?.code !== 'ER_BAD_FIELD_ERROR') throw err;
    return new Map();
  }
}

/** Saved versions (activities/versions.js) by id. */
async function loadVersions(db, ids) {
  const wanted = [...new Set(ids.filter(Boolean))];
  if (!wanted.length) return new Map();
  const [rows] = await db.query(
    'SELECT id, version_number AS number, content_text AS text FROM activity_versions WHERE id IN (?)',
    [wanted]
  );
  return new Map(rows.map((v) => [v.id, v]));
}

const atVersion = (activity, version) => ({
  ...activity, version_id: version.id, source_type: 'local', content_text: version.text,
});

const toMs = (value) => (value == null ? null : new Date(value).getTime());

/**
 * @param {object} db  mysql2 pool
 * @param {{courseIds:number[], from?:Date, to?:Date, activityId?:number, leaveOut?:Set<number>}} scope
 *   leaveOut: runs of students who are not part of the research (./participants.js)
 */
async function loadResearchTrace(db, { courseIds, from = null, to = null, activityId = null, leaveOut = null }) {
  const excluded = {
    tests: 0,
    sandboxRuns: 0,
    demoClasses: 0,
    noStudentMembers: 0,
    outsideDateRange: 0,
    duplicateRows: 0,
    ...(leaveOut ? { studentsLeftOut: 0 } : {}),
  };

  const [courses] = await db.query(
    `SELECT c.id, c.name, c.code, c.section, c.semester, c.year, c.class_id AS classId,
            COALESCE(pc.demo_mode, 0) AS demoMode
       FROM courses c
       LEFT JOIN pogil_classes pc ON pc.id = c.class_id
      WHERE c.id IN (?)`,
    [courseIds]
  );

  const [allInstances] = await db.query(
    `SELECT ai.id, ai.course_id AS courseId, ai.activity_id AS activityId,
            ai.group_number AS groupNumber, ai.start_time AS startTime,
            ai.sandbox_owner_id AS sandboxOwnerId, COALESCE(a.is_test, 0) AS isTest,
            ai.progress_status AS progressStatus, ai.ended_at AS endedAt
       FROM activity_instances ai
       JOIN pogil_activities a ON a.id = ai.activity_id
      WHERE ai.course_id IN (?)${activityId ? ' AND ai.activity_id = ?' : ''}`,
    activityId ? [courseIds, activityId] : [courseIds]
  );

  const demoCourse = new Set(courses.filter((c) => Number(c.demoMode) === 1).map((c) => c.id));
  let instances = allInstances.filter((i) => {
    if (Number(i.isTest) === 1) { excluded.tests += 1; return false; }
    if (i.sandboxOwnerId != null) { excluded.sandboxRuns += 1; return false; }
    if (demoCourse.has(i.courseId)) { excluded.demoClasses += 1; return false; }
    const start = toMs(i.startTime);
    if ((from && start < from.getTime()) || (to && start > to.getTime())) {
      excluded.outsideDateRange += 1;
      return false;
    }
    if (leaveOut?.has(i.id)) { excluded.studentsLeftOut += 1; return false; }
    return true;
  });

  const empty = {
    courses, instances: [], activities: new Map(), membersByInstance: new Map(),
    rowsByInstance: new Map(), eventsByInstance: new Map(), slicesByInstance: new Map(), users: new Map(), excluded,
  };
  if (!instances.length) return empty;

  let instanceIds = instances.map((i) => i.id);
  const [members] = await db.query(
    `SELECT gm.activity_instance_id AS instanceId, gm.student_id AS studentId, gm.role, u.role AS userRole
       FROM group_members gm
       JOIN users u ON u.id = gm.student_id
      WHERE gm.activity_instance_id IN (?)`,
    [instanceIds]
  );
  const membersByInstance = new Map();
  for (const m of members) {
    if (!membersByInstance.has(m.instanceId)) membersByInstance.set(m.instanceId, []);
    membersByInstance.get(m.instanceId).push({
      studentId: m.studentId,
      groupRole: m.role,
      isStudent: m.userRole === 'student',
    });
  }

  // Groups with no student-role members (instructor tests, demo accounts).
  instances = instances.filter((i) => {
    const ok = (membersByInstance.get(i.id) || []).some((m) => m.isStudent);
    if (!ok) excluded.noStudentMembers += 1;
    return ok;
  });
  if (!instances.length) return { ...empty, excluded };
  instanceIds = instances.map((i) => i.id);

  const [rows] = await db.query(
    `SELECT id, activity_instance_id AS instanceId, submit_id AS submitId, question_id AS questionId,
            response, answered_by_user_id AS userId, submitted_at AS submittedAt
       FROM responses
      WHERE activity_instance_id IN (?) AND BINARY question_id REGEXP ?`,
    [instanceIds, RESEARCH_KEY_REGEXP]
  );
  const rowsByInstance = new Map();
  const seen = new Set();
  for (const r of rows) {
    // A submit writes each key once; a repeat is a duplicated/replayed row.
    const dedupeKey = r.submitId ? `${r.instanceId}|${r.submitId}|${r.questionId}` : null;
    if (dedupeKey && seen.has(dedupeKey)) { excluded.duplicateRows += 1; continue; }
    if (dedupeKey) seen.add(dedupeKey);
    if (!rowsByInstance.has(r.instanceId)) rowsByInstance.set(r.instanceId, []);
    rowsByInstance.get(r.instanceId).push({
      id: r.id, submitId: r.submitId, questionId: r.questionId,
      response: r.response, userId: r.userId, at: toMs(r.submittedAt),
    });
  }

  const [events] = await db.query(
    `SELECT id, activity_instance_id AS instanceId, event_type AS type, user_id AS userId,
            role, details, created_at AS createdAt
       FROM audit_log
      WHERE activity_instance_id IN (?) AND event_type IN (?)`,
    [instanceIds, AUDIT_TYPES]
  );
  const eventsByInstance = new Map();
  for (const e of events) {
    let details = null;
    try { details = e.details ? JSON.parse(e.details) : null; } catch { details = null; }
    if (!eventsByInstance.has(e.instanceId)) eventsByInstance.set(e.instanceId, []);
    eventsByInstance.get(e.instanceId).push({
      id: e.id, type: e.type, userId: e.userId, role: e.role, at: toMs(e.createdAt), details,
    });
  }

  // 10-second activity slices (migration 025): when students were actually
  // working, between submits. Absent before migration 025 or deployment.
  const slicesByInstance = new Map();
  try {
    const [sliceRows] = await db.query(
      `SELECT DISTINCT activity_instance_id AS instanceId, slice_start AS sliceStart
         FROM group_activity_slices
        WHERE activity_instance_id IN (?)`,
      [instanceIds]
    );
    for (const s of sliceRows) {
      if (!slicesByInstance.has(s.instanceId)) slicesByInstance.set(s.instanceId, []);
      slicesByInstance.get(s.instanceId).push(toMs(s.sliceStart));
    }
  } catch (err) {
    if (err?.code !== 'ER_NO_SUCH_TABLE') throw err;
  }

  const activityIds = [...new Set(instances.map((i) => i.activityId))];
  const [activityRows] = await db.query(
    `SELECT id, name, title, sheet_url, source_type, content_text, source_revision, source_updated_at, is_test
       FROM pogil_activities WHERE id IN (?)`,
    [activityIds]
  );
  // Each run is read against the version its group worked on. An activity's
  // own entry describes the newest text any of these runs used.
  const versionIds = await versionsOfRuns(db, instanceIds);
  for (const i of instances) i.versionId = versionIds.get(i.id) ?? null;
  const versions = await loadVersions(db, [...versionIds.values()]);
  const activities = new Map();
  for (const a of activityRows) {
    const runs = instances.filter((i) => i.activityId === a.id);
    for (const run of runs) {
      const version = versions.get(run.versionId);
      run.versionNumber = version?.number ?? null;
      run.meta = await loadMeta(version ? atVersion(a, version) : a);
    }
    const newest = runs.reduce((x, y) => ((y.versionNumber ?? Infinity) > (x.versionNumber ?? Infinity) ? y : x));
    activities.set(a.id, { id: a.id, name: a.name, title: a.title, activityType: newest.meta.activityType, meta: newest.meta });
  }

  const userIds = new Set();
  for (const list of membersByInstance.values()) for (const m of list) userIds.add(m.studentId);
  const users = new Map();
  if (userIds.size) {
    const [userRows] = await db.query('SELECT id, role FROM users WHERE id IN (?)', [[...userIds]]);
    for (const u of userRows) users.set(u.id, { id: u.id, role: u.role });
  }

  return {
    courses,
    instances: instances.map((i) => ({ ...i, startAt: toMs(i.startTime), endedAt: toMs(i.endedAt) })),
    activities,
    membersByInstance,
    rowsByInstance,
    eventsByInstance,
    slicesByInstance,
    users,
    excluded,
  };
}

module.exports = { loadResearchTrace, loadMeta, researchActivityType, loadVersions, atVersion, RESEARCH_KEY_REGEXP };
