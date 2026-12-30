const express = require('express');
const router = express.Router();
const db = require('../db');
const { canUseResearch, accessibleCourseIds, filterAccessibleCourses } = require('./access');
const {
  computeForCourses, exportDataset, reconstructRun, courseLabel,
  activitySummary, savedActivityAiSummary, generateActivityAiSummary,
} = require('./service');
const { requestJsonGrade } = require('../ai/grading');
const { DATASETS } = require('./exports');
const { ensureEndedAtSchema } = require('../utils/instanceEnded');
const { liveForActivity } = require('./live');
const { listStudents, saveChoices, classesToReview } = require('./participants');
const { ObservationError, createObservation, deleteObservation } = require('./observations');

const MAX_COURSES = 200;

function requireResearchUser(req, res) {
  if (!canUseResearch(req.user)) {
    res.status(403).json({ error: 'Instructor, creator, or root access required' });
    return false;
  }
  return true;
}

// Courses the signed-in user may analyze.
router.get('/courses', async (req, res) => {
  if (!requireResearchUser(req, res)) return;
  try {
    const ids = await accessibleCourseIds(db, req.user);
    if (!ids.length) return res.json({ courses: [] });
    const [rows] = await db.query(
      `SELECT c.id, c.name, c.code, c.section, c.semester, c.year,
              u.name AS instructorName, pc.name AS className
         FROM courses c
         LEFT JOIN users u ON u.id = c.instructor_id
         LEFT JOIN pogil_classes pc ON pc.id = c.class_id
        WHERE c.id IN (?)
        ORDER BY c.year DESC, FIELD(c.semester, 'fall', 'summer', 'spring'), c.name, c.section`,
      [ids]
    );
    res.json({ courses: rows.map((c) => ({ ...c, label: courseLabel(c) })) });
  } catch (err) {
    console.error('❌ research courses:', err);
    res.status(500).json({ error: 'Failed to load courses' });
  }
});

// The class ids of a request that this person may research, or null after replying.
async function requestedCourses(req, res, ids = req.body?.courseIds) {
  if (!requireResearchUser(req, res)) return null;
  const requested = (Array.isArray(ids) ? ids : [])
    .map(Number)
    .filter((n) => Number.isInteger(n) && n > 0);
  if (!requested.length) {
    res.status(400).json({ error: 'Select at least one course' });
    return null;
  }
  if (requested.length > MAX_COURSES) {
    res.status(400).json({ error: `Select at most ${MAX_COURSES} courses` });
    return null;
  }
  const courseIds = await filterAccessibleCourses(db, req.user, requested);
  if (!courseIds.length) {
    res.status(403).json({ error: 'No access to the selected courses' });
    return null;
  }
  return courseIds;
}

// 409 with the classes whose students must be decided about first (./participants.js).
function replyReviewNeeded(res, err) {
  if (err?.code !== 'review_students') return false;
  res.status(err.status).json({ error: err.message, code: err.code, courseIds: err.courseIds });
  return true;
}

async function sendStudents(req, res, courseIds) {
  const [classes, waiting] = [
    await listStudents(db, courseIds, await accessibleCourseIds(db, req.user)),
    await classesToReview(db, courseIds),
  ];
  res.json({ classes: classes.map((c) => ({ ...c, needsReview: waiting.includes(c.courseId) })) });
}

// Who is part of the research on these classes. Body: { courseIds }.
router.post('/students', async (req, res) => {
  try {
    const courseIds = await requestedCourses(req, res);
    if (courseIds) await sendStudents(req, res, courseIds);
  } catch (err) {
    console.error('❌ research students:', err);
    res.status(500).json({ error: 'Failed to load the students' });
  }
});

// Body: { classes: [{ courseId, include: [ids], leaveOut: [ids], putBack: [ids] }] }.
router.put('/students', async (req, res) => {
  try {
    const classes = (Array.isArray(req.body?.classes) ? req.body.classes : []).filter((c) => c && typeof c === 'object');
    const courseIds = await requestedCourses(req, res, classes.map((c) => c.courseId));
    if (!courseIds) return;
    for (const courseId of courseIds) {
      await saveChoices(db, req, { ...classes.find((c) => Number(c.courseId) === courseId), courseId });
    }
    await sendStudents(req, res, courseIds);
  } catch (err) {
    console.error('❌ research students:', err);
    res.status(500).json({ error: 'Failed to save the students' });
  }
});

// Aggregate metrics for selected courses. Body: { courseIds, from, to,
// groupSize, questionType, idleMinutes }.
router.post('/metrics', async (req, res) => {
  try {
    const courseIds = await requestedCourses(req, res);
    if (!courseIds) return;
    await ensureEndedAtSchema();
    res.json(await computeForCourses(db, courseIds, req.body));
  } catch (err) {
    if (replyReviewNeeded(res, err)) return;
    console.error('❌ research metrics:', err);
    res.status(500).json({ error: 'Failed to compute research metrics' });
  }
});

// Row-level research dataset (CSV) for the same selection as /metrics.
// Students, groups, and instructors appear only as pseudonymous IDs.
router.post('/exports/:dataset', async (req, res) => {
  if (!requireResearchUser(req, res)) return;
  const dataset = String(req.params.dataset || '');
  if (!DATASETS.includes(dataset)) return res.status(404).json({ error: 'Unknown dataset' });
  if (String(process.env.RESEARCH_ID_SECRET || '').length < 16) {
    return res.status(503).json({ error: 'Research exports are not set up: RESEARCH_ID_SECRET (16+ characters) must be set in server/.env.' });
  }

  try {
    const courseIds = await requestedCourses(req, res);
    if (!courseIds) return;
    await ensureEndedAtSchema();
    const { rows, body, format } = await exportDataset(db, courseIds, dataset, req.body);
    res.set('Content-Type', format === 'jsonl' ? 'application/x-ndjson; charset=utf-8' : 'text/csv; charset=utf-8');
    res.set('X-Row-Count', String(rows));
    res.send(body);
  } catch (err) {
    if (replyReviewNeeded(res, err)) return;
    console.error('❌ research export:', err);
    res.status(500).json({ error: 'Failed to build the export' });
  }
});

// How one run was reconstructed (for checking rules against real class use).
router.get('/runs/:instanceId', async (req, res) => {
  if (!requireResearchUser(req, res)) return;
  const instanceId = Number(req.params.instanceId);
  if (!Number.isInteger(instanceId) || instanceId <= 0) return res.status(400).json({ error: 'Invalid run id' });
  try {
    const [[inst]] = await db.query('SELECT course_id AS courseId FROM activity_instances WHERE id = ?', [instanceId]);
    if (!inst) return res.status(404).json({ error: 'Run not found' });
    const allowed = await filterAccessibleCourses(db, req.user, [inst.courseId]);
    if (!allowed.length) return res.status(403).json({ error: 'No access to this course' });
    await ensureEndedAtSchema();
    res.json(await reconstructRun(db, inst.courseId, instanceId, req.query));
  } catch (err) {
    if (replyReviewNeeded(res, err)) return;
    console.error('❌ research run:', err);
    res.status(500).json({ error: 'Failed to reconstruct run' });
  }
});

// Live activity timelines for one activity's groups (View Groups, Observation view).
router.get('/live/:courseId/:activityId', async (req, res) => {
  if (!requireResearchUser(req, res)) return;
  const courseId = Number(req.params.courseId);
  const activityId = Number(req.params.activityId);
  if (!(courseId > 0) || !(activityId > 0)) return res.status(400).json({ error: 'Invalid course or activity' });
  try {
    const allowed = await filterAccessibleCourses(db, req.user, [courseId]);
    if (!allowed.length) return res.status(403).json({ error: 'No access to this course' });
    res.json(await liveForActivity(db, courseId, activityId));
  } catch (err) {
    console.error('❌ research live:', err);
    res.status(500).json({ error: 'Failed to load live activity' });
  }
});

// Instructor observation tags (View Groups, Observation view).
router.post('/observations', async (req, res) => {
  if (!requireResearchUser(req, res)) return;
  try {
    res.status(201).json(await createObservation(db, req.user, {
      instanceId: req.body?.instanceId,
      label: String(req.body?.label || ''),
    }));
  } catch (err) {
    if (err instanceof ObservationError) return res.status(err.status).json({ error: err.message });
    console.error('❌ research observation:', err);
    res.status(500).json({ error: 'Failed to save observation' });
  }
});

router.delete('/observations/:id', async (req, res) => {
  if (!requireResearchUser(req, res)) return;
  try {
    await deleteObservation(db, req.user, req.params.id);
    res.status(204).end();
  } catch (err) {
    if (err instanceof ObservationError) return res.status(err.status).json({ error: err.message });
    console.error('❌ research observation undo:', err);
    res.status(500).json({ error: 'Failed to undo observation' });
  }
});

// Instructor summary of one activity's groups in a course (View Groups).
// GET: statistics plus the last saved AI summary. POST .../ai: generate and save a new AI summary.
async function summaryScope(req, res) {
  if (!requireResearchUser(req, res)) return null;
  const courseId = Number(req.params.courseId);
  const activityId = Number(req.params.activityId);
  if (!(courseId > 0) || !(activityId > 0)) {
    res.status(400).json({ error: 'Invalid course or activity' });
    return null;
  }
  const allowed = await filterAccessibleCourses(db, req.user, [courseId]);
  if (!allowed.length) {
    res.status(403).json({ error: 'No access to this course' });
    return null;
  }
  await ensureEndedAtSchema();
  return { courseId, activityId };
}

router.get('/summary/:courseId/:activityId', async (req, res) => {
  try {
    const scope = await summaryScope(req, res);
    if (!scope) return;
    const { _runs, _sourceText, ...summary } = await activitySummary(db, scope.courseId, scope.activityId);
    const ai = await savedActivityAiSummary(db, scope.courseId, scope.activityId);
    res.json({ ...summary, ai });
  } catch (err) {
    console.error('❌ research summary:', err);
    res.status(500).json({ error: 'Failed to build the activity summary' });
  }
});

router.post('/summary/:courseId/:activityId/ai', async (req, res) => {
  try {
    const scope = await summaryScope(req, res);
    if (!scope) return;
    res.json(await generateActivityAiSummary(db, req, scope.courseId, scope.activityId, requestJsonGrade));
  } catch (err) {
    if (err?.status) return res.status(err.status).json({ error: err.message });
    if (err?.code === 'AI_TOKEN_LIMIT') return res.status(503).json({ error: err.message });
    console.error('❌ research AI summary:', err);
    res.status(500).json({ error: 'Failed to generate the AI summary' });
  }
});

module.exports = router;
