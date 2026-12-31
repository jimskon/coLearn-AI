'use strict';

// Which AI model a course's activity uses for group feedback, and what the AI
// has used so far. For the people who run the course (Group Setup, View Groups).

const express = require('express');
const db = require('../db');
const requireAuth = require('../middleware/requireAuth');
const { requireCourseManager, requireCourseStaff, isDemoGuest, readId } = require('../middleware/access');
const { getAiModels } = require('../utils/runtimeFeatures');
const { recordAuditEvent } = require('../utils/auditLogger');
const { chosenModel, saveChosenModel, activityUsage, budgetStatus, describeModel } = require('../ai/usage');

const router = express.Router();
router.use(requireAuth);

async function describe(req, courseId, activityId) {
  const models = getAiModels();
  const demo = isDemoGuest(req.user);
  const [chosen, usage, budget] = await Promise.all([
    chosenModel(courseId, activityId),
    activityUsage(courseId, activityId),
    budgetStatus(),
  ]);
  return {
    model: describeModel(chosen || models.feedback),
    defaultModel: models.feedback,
    gradingModel: describeModel(models.grading),
    choices: models.choices.map(describeModel),
    canChange: !demo && req.user.course_role !== 'ta' && models.choices.length > 1,
    usage,
    // The whole server's use this month is not for visitors to a demo.
    month: demo ? null : {
      name: new Date().toLocaleString('en-US', { month: 'long', timeZone: 'UTC' }),
      ...budget,
    },
    fallbackModel: models.fallback ? describeModel(models.fallback) : null,
  };
}

router.get('/:courseId/:activityId', requireCourseStaff(), async (req, res) => {
  const courseId = readId(req.params.courseId);
  const activityId = readId(req.params.activityId);
  if (!courseId || !activityId) return res.status(400).json({ error: 'Invalid id.' });
  try {
    return res.json(await describe(req, courseId, activityId));
  } catch (err) {
    console.error('❌ AI model settings:', err);
    return res.status(500).json({ error: 'Could not load the AI settings.' });
  }
});

// Applies to every group from its next check.
router.put('/:courseId/:activityId', requireCourseManager(), async (req, res) => {
  const courseId = readId(req.params.courseId);
  const activityId = readId(req.params.activityId);
  if (!courseId || !activityId) return res.status(400).json({ error: 'Invalid id.' });
  if (isDemoGuest(req.user)) return res.status(403).json({ error: 'The AI model cannot be changed in a demo.' });

  const model = String(req.body?.model || '');
  const { choices, feedback } = getAiModels();
  if (!choices.includes(model)) return res.status(400).json({ error: 'That AI model is not offered on this server.' });

  try {
    const [[activity]] = await db.query('SELECT id FROM pogil_activities WHERE id = ?', [activityId]);
    const [[course]] = await db.query('SELECT id FROM courses WHERE id = ?', [courseId]);
    if (!activity || !course) return res.status(404).json({ error: 'Course or activity not found.' });

    const from = (await chosenModel(courseId, activityId)) || feedback;
    await saveChosenModel({ courseId, activityId, model, userId: req.user.id });
    if (from !== model) {
      await recordAuditEvent('ai_model_changed', { req, courseId, activityId, details: { from, to: model } });
    }
    return res.json(await describe(req, courseId, activityId));
  } catch (err) {
    console.error('❌ saving the AI model:', err);
    const missing = err?.code === 'ER_NO_SUCH_TABLE';
    return res.status(missing ? 503 : 500).json({
      error: missing
        ? 'Choosing a model is not set up on this server yet (database migration 028).'
        : 'Could not save the AI model.',
    });
  }
});

module.exports = router;
