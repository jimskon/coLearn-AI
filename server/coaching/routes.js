'use strict';

// Coaching of group activities. Tests, assignments and practice are graded
// elsewhere (ai/grading.js).

const express = require('express');
const requireAuth = require('../middleware/requireAuth');
const { requireRunMember, requireStaff } = require('../middleware/access');
const { rejectIfEnded } = require('../utils/instanceEnded');
const { recordActivity } = require('../research/activityRecorder');
const service = require('./service');

const router = express.Router();
router.use(requireAuth);

const MAX_QUESTIONS = 30;
const str = (value, max = 20000) => (value == null ? '' : String(value).slice(0, max));

function readPlan(plan = {}) {
  return {
    sectionKey: plan.sectionKey ? str(plan.sectionKey, 64) : null,
    sectionMinutes: Number(plan.sectionMinutes) || null,
    groupsInSection: Number(plan.groupsInSection) || 1,
    indexInSection: Number(plan.indexInSection) || 0,
  };
}

function readGroupNum(req, res) {
  const groupNum = Number(req.body?.groupNum);
  if (Number.isInteger(groupNum) && groupNum > 0 && groupNum < 10000) return groupNum;
  res.status(400).json({ error: 'Missing or invalid groupNum' });
  return null;
}

/** The submission in a request body, or null after sending 400. */
function readSubmission(req, res) {
  const groupNum = readGroupNum(req, res);
  if (!groupNum) return null;
  const list = Array.isArray(req.body.questions) ? req.body.questions : [];
  const questions = list.slice(0, MAX_QUESTIONS).map((q) => ({
    qid: str(q?.qid, 40),
    kind: q?.kind === 'code' ? 'code' : 'text',
    questionText: str(q?.questionText),
    answer: str(q?.answer),
    output: str(q?.output, 8000),
    codeContext: str(q?.codeContext),
    codeChanged: q?.codeChanged === true,
    sample: str(q?.sample, 8000),
    guidance: str(q?.guidance, 8000),
    responseMode: str(q?.responseMode, 40),
    aiMode: str(q?.aiMode, 200),
    files: Array.isArray(q?.files) ? q.files : [],
  }));
  if (!questions.length || questions.some((q) => !q.qid) || new Set(questions.map((q) => q.qid)).size !== questions.length) {
    res.status(400).json({ error: 'Missing or invalid questions' });
    return null;
  }
  return {
    req,
    groupNum,
    questions,
    trigger: ['continue', 'time'].includes(req.body.trigger) ? req.body.trigger : 'check',
    plan: readPlan(req.body.plan),
    material: str(req.body.material),
    context: { activity: str(req.body.context?.activity, 4000), level: str(req.body.context?.level, 400) },
    activityGuidance: str(req.body.activityGuidance, 8000),
    activityAiMode: str(req.body.activityAiMode, 200),
    language: str(req.body.language, 60),
    userId: Number(req.user.id),
  };
}

const handle = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (err) {
    console.error('[coaching]', err);
    if (!res.headersSent) {
      const missing = err?.code === 'ER_NO_SUCH_TABLE';
      res.status(missing ? 503 : 500).json({
        error: missing ? 'The database has not been updated for this version (migration 029).' : 'Coaching failed',
      });
    }
  }
};

// Staff only: an author trying out a question. Nothing is stored.
router.post('/preview', requireStaff, handle(async (req, res) => {
  const input = readSubmission(req, res);
  if (!input) return;
  res.json(await service.preview({ ...input, instanceId: null, previous: req.body.previous }));
}));

router.get('/:instanceId', requireRunMember, handle(async (req, res) => {
  res.json({ groups: await service.listStates(Number(req.params.instanceId)) });
}));

// Sent every few seconds by the students' pages; keeps the clock.
router.post('/:instanceId/tick', requireRunMember, handle(async (req, res) => {
  const groupNum = readGroupNum(req, res);
  if (!groupNum) return;
  const instanceId = Number(req.params.instanceId);
  if (await rejectIfEnded(instanceId, res)) return;
  const state = await service.tick(instanceId, { groupNum, plan: readPlan(req.body.plan), active: req.body.active === true });
  if (!state) { res.status(404).json({ error: 'Activity not found' }); return; }
  res.json({ state });
}));

router.post('/:instanceId/check', requireRunMember, handle(async (req, res) => {
  const input = readSubmission(req, res);
  if (!input) return;
  const instanceId = Number(req.params.instanceId);
  if (await rejectIfEnded(instanceId, res)) return;
  // Research timeline: this time is spent waiting for the system.
  recordActivity(instanceId, input.userId, 'ai_waits');
  const result = await service.check({ ...input, instanceId });
  recordActivity(instanceId, input.userId, 'ai_waits');
  if (!result) { res.status(404).json({ error: 'Activity not found' }); return; }
  res.json(result);
}));

module.exports = router;
