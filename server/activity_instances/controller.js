// server/activity_instances/controller.js
const db = require('../db');
const { google } = require('googleapis');
const { authorize } = require('../utils/googleAuth');
const { inferActivityTypeFromActivity, inferActivityTypeFromLines, inferAuthoredModeFromLines } = require('../utils/activityType');
const { loadActivitySourceLines } = require('../utils/activityContent');
const { RUN_SOURCE, RUN_SOURCE_FROM, loadRunSource, openRunSource } = require('../activities/versions');
const { gradeTestQuestion } = require('../ai/controller');
const { practiceMultipleChoiceHint } = require('../ai/grading');
const { deleteAbandonedInstances } = require('../utils/emptyInstances');
const { parseScoreSpec } = require('./scoreSpec');
const { randomUUID } = require('crypto');
const { isFileResponseKey } = require('../utils/questionId');
const { parseTestQuestionsFromLines, redactMultipleChoiceAnswers } = require('./testQuestions');
const { countGroups, outlineActivity } = require('../../shared/questionEngine.cjs');
const { filterAccessibleCourses } = require('../research/access');
const { ensureEndedAtSchema, instanceEndedAt, rejectIfEnded } = require('../utils/instanceEnded');
const { TURN_REASONS, recordTurnChange, recordInstructorForceAdvance, recordPauseChange, recordPresenceChange } = require('../utils/turnEvents');
const { recordActivity } = require('../research/activityRecorder');
const { JSDOM } = require('jsdom');
const { recordAuditEvent } = require('../utils/auditLogger');
const { clearCoaching } = require('../coaching/service');
const { classItem, closedReason, runClosedReason, storeItem } = require('../courses/schedule');
const { isStaff } = require('../middleware/access');
const { ensureTestFocusSchema } = require('../utils/testFocusSchema');
const { ensureAssignmentDueSchema } = require('../utils/assignmentDueSchema');
const { ensureRandomizeOrderSchema } = require('../utils/randomizeOrderSchema');

function generateAccessCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 6; i++) {
    code += chars[Math.floor(Math.random() * chars.length)];
  }
  return code;
}

function escapeRegExp(str = '') {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeSectionTimerPayload(raw = {}) {
  const key = String(raw.sectionTimerKey || '').trim();
  const minutes = Number(raw.sectionTimerDurationMinutes);

  if (!key || !Number.isFinite(minutes) || minutes <= 0) {
    return {
      key: null,
      durationMinutes: null,
    };
  }

  return {
    key,
    durationMinutes: Math.round(minutes),
  };
}

// The mysql driver may hand back a Date or a string depending on config; the
// client's parseUtcDbDatetime understands the "YYYY-MM-DD HH:MM:SS" UTC form,
// so normalise to that before sending timer anchors over the wire.
function normalizeDbDatetime(value) {
  if (!value) return null;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime())
      ? null
      : value.toISOString().slice(0, 19).replace('T', ' ');
  }
  return String(value);
}

function toDbNowString(date = new Date()) {
  return date.toISOString().slice(0, 19).replace('T', ' ');
}

function normalizeActiveRotationMode(raw) {
  return String(raw || '').trim().toLowerCase() === 'group' ? 'group' : 'submit';
}

function normalizeScoreBands(scores = {}) {
  return {
    code: scores.code || null,
    output: scores.output || null,
    response: scores.response || null,
  };
}

const PRESENCE_WINDOW_SEC = 120;
// After a "leaving" signal (tab closed, page reloaded), a student counts as
// absent this many seconds later unless their page checks in again. A reload
// checks in at once, so reloading does not cost the student their turn.
const LEAVE_GRACE_SEC = 15;
// A heartbeat after a longer silence than this (heartbeats come every 20 s;
// a leave beacon backdates the last one by PRESENCE_WINDOW_SEC - LEAVE_GRACE_SEC)
// is logged as the member arriving, for research timing.
const RETURN_GAP_SEC = 90;

async function tableHasColumn(conn, tableName, columnName) {
  const [rows] = await conn.query(
    `SELECT 1 FROM information_schema.columns
      WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?
      LIMIT 1`,
    [tableName, columnName],
  );
  return rows.length > 0;
}

async function deleteInstanceRowsIfPresent(conn, tableName, columnName, instanceId) {
  if (!(await tableHasColumn(conn, tableName, columnName))) return;
  await conn.query(`DELETE FROM ${tableName} WHERE ${columnName} = ?`, [instanceId]);
}

// Groups as the run page counts them (the question engine), at least 1. Not a
// raw line count: a "\questiongroup" swallowed by an unclosed brace, or sitting
// inside a code block, is no group on the page.
function countQuestionGroups(lines = []) {
  return countGroups(Array.isArray(lines) ? lines : []);
}

function appendReferenceAnswer(feedback, label, answer) {
  const reference = String(answer || '').trim();
  if (!reference) return String(feedback || '').trim();

  const prefix = String(label || 'Reference answer').trim();
  const addition = `${prefix}: ${reference}`;
  const existing = String(feedback || '').trim();
  if (!existing) return addition;
  if (existing.includes(addition)) return existing;
  return `${existing}\n\n${addition}`;
}

function getTestReferenceAnswer(sourceQuestion = {}, maxResponsePoints = 0) {
  const multipleChoice = sourceQuestion?.multipleChoice;
  if (multipleChoice?.selectionMode !== 'multiple') {
    if (multipleChoice?.hasChoiceScores) {
      const fullCreditChoices = (multipleChoice.choices || [])
        .filter((choice) => Number(choice?.points) === Number(maxResponsePoints))
        .map((choice) => String(choice.value || '').trim())
        .filter(Boolean);
      if (fullCreditChoices.length) {
        return { label: 'Full-credit answer', answer: fullCreditChoices.join(' or ') };
      }
    }

    const correctAnswer = String(multipleChoice?.correctAnswer || '').trim();
    if (correctAnswer) return { label: 'Correct answer', answer: correctAnswer };
  }

  const sample = String(sourceQuestion?.sampleResponses?.[0] || '').trim();
  return sample ? { label: 'Reference answer', answer: sample } : null;
}

async function syncTotalGroupsFromSource(conn, instanceId, activitySource, fallbackTotalGroups) {
  const storedTotalGroups = Number(fallbackTotalGroups) || 0;

  try {
    const lines = await loadActivitySourceLines(activitySource || {});

    // countQuestionGroups() reports 1 when it finds no \questiongroup lines at
    // all. That is a guess, not a measurement, and it is indistinguishable from
    // a real single-group activity -- so guard on the raw count instead.
    //
    // Finding zero groups does not mean the activity has one group; it means we
    // failed to read the source. loadActivitySourceLines returns [] when the
    // instance has no sheet_url, and a Google Doc that 403s or redirects comes
    // back as an error page with no \questiongroup lines rather than throwing.
    // Writing total_groups = 1 on the strength of that silently freezes every
    // student past group 1: submit-group rescans only i = 1..total_groups, so
    // the group they just completed is never counted, completed_groups never
    // increases, and the client sees no advance. Both Submit and Continue then
    // appear to do nothing and the student stays on the same question.
    //
    // Keep whatever we already knew instead of overwriting it with a guess.
    const rawGroupCount = outlineActivity(Array.isArray(lines) ? lines : []).groups.length;

    if (rawGroupCount === 0) {
      console.warn('⚠️ Refusing to rewrite total_groups: no \\questiongroup lines found in activity source.', {
        instanceId,
        storedTotalGroups,
        lineCount: Array.isArray(lines) ? lines.length : 0,
      });
      return storedTotalGroups > 0 ? storedTotalGroups : 1;
    }

    const canonicalTotalGroups = countQuestionGroups(lines);

    if (instanceId && canonicalTotalGroups !== storedTotalGroups) {
      await conn.query(
        `UPDATE activity_instances
         SET total_groups = ?
         WHERE id = ?`,
        [canonicalTotalGroups, instanceId]
      );
    }

    return canonicalTotalGroups;
  } catch (err) {
    console.warn('⚠️ Unable to refresh total_groups from activity source; using stored DB value instead.', {
      instanceId,
      message: err?.message || String(err),
    });
    return storedTotalGroups;
  }
}

async function resolveTestOwnerStudentId(conn, instanceId, fallbackUserId = null) {
  const [[inst]] = await conn.query(
    `SELECT submitted_by_user_id
       FROM activity_instances
      WHERE id = ?`,
    [instanceId]
  );

  if (!inst) {
    return { studentId: null, source: null, reason: 'instance_not_found' };
  }

  if (inst.submitted_by_user_id) {
    return {
      studentId: Number(inst.submitted_by_user_id),
      source: 'submitted_by_user_id',
      reason: null,
    };
  }

  const [members] = await conn.query(
    `SELECT DISTINCT student_id
       FROM group_members
      WHERE activity_instance_id = ?
      ORDER BY id ASC`,
    [instanceId]
  );

  if (members.length === 1 && members[0].student_id) {
    return {
      studentId: Number(members[0].student_id),
      source: 'single_group_member',
      reason: null,
    };
  }

  const [answerers] = await conn.query(
    `SELECT answered_by_user_id AS student_id, COUNT(*) AS response_count
       FROM responses
      WHERE activity_instance_id = ?
        AND answered_by_user_id IS NOT NULL
      GROUP BY answered_by_user_id
      ORDER BY response_count DESC, answered_by_user_id ASC`,
    [instanceId]
  );

  if (answerers.length === 1 && answerers[0].student_id) {
    return {
      studentId: Number(answerers[0].student_id),
      source: 'single_response_owner',
      reason: null,
    };
  }

  if (!members.length && !answerers.length && fallbackUserId) {
    return {
      studentId: Number(fallbackUserId),
      source: 'fallback_user',
      reason: null,
    };
  }

  return {
    studentId: null,
    source: null,
    reason: members.length > 1 || answerers.length > 1 ? 'ambiguous' : 'missing',
  };
}

async function appendResponse(conn, instanceId, submitId, qid, value, {
  type = 'text',
  answeredBy,
  allowEmpty = false,
} = {}) {
  const v = value == null ? '' : String(value);
  if (!allowEmpty && !v.trim()) return;

  await conn.query(
    `INSERT INTO responses
       (activity_instance_id, question_id, submit_id, response_type, response, answered_by_user_id)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [instanceId, qid, submitId, type, v, answeredBy]
  );
}

// Saves "file:<name>" entries only when they differ from the last saved
// version, so the history shows real edits rather than one copy per submit.
async function appendChangedFiles(conn, instanceId, submitId, answers, answeredBy) {
  const entries = Object.entries(answers || {}).filter(([key]) => isFileResponseKey(key));
  if (!entries.length) return;

  const [rows] = await conn.query(
    `SELECT r.question_id, r.response
       FROM responses r
       JOIN (
         SELECT question_id, MAX(id) AS max_id
           FROM responses
          WHERE activity_instance_id = ? AND question_id IN (?)
          GROUP BY question_id
       ) latest ON r.id = latest.max_id`,
    [instanceId, entries.map(([key]) => key)]
  );
  const latest = new Map(rows.map((row) => [row.question_id, String(row.response ?? '')]));

  for (const [key, value] of entries) {
    const text = String(value ?? '');
    if (latest.has(key) ? latest.get(key) === text : !text) continue;
    await appendResponse(conn, instanceId, submitId, key, text, {
      type: 'code',
      answeredBy,
      allowEmpty: true,
    });
  }
}

// Code files (\file blocks) go to the grader with code questions; text and
// data files do not.
const GRADING_FILE_EXT = /\.(py|c|cc|cpp|cxx|h|hh|hpp|hxx)$/i;

// Starter contents of each \file block in the activity source, by filename.
function parseStarterFiles(lines = []) {
  const files = new Map();
  let current = null;
  for (const raw of lines) {
    const line = String(raw ?? '');
    if (current) {
      if (line.trim() === '\\endfile') {
        if (!files.has(current.name)) files.set(current.name, current.body.join('\n'));
        current = null;
      } else {
        current.body.push(line);
      }
      continue;
    }
    const m = line.trim().match(/^\\file\{([^}]*)\}$/);
    if (m) current = { name: m[1].split(',')[0].trim(), body: [] };
  }
  return files;
}

// The program's code files as the grader should see them: the student's saved
// copy when there is one, otherwise the provided starter.
function buildGradingFiles(starterFiles, answers) {
  const names = new Set(starterFiles.keys());
  for (const key of Object.keys(answers || {})) {
    if (isFileResponseKey(key)) names.add(key.slice('file:'.length));
  }
  const files = [];
  for (const name of names) {
    if (!GRADING_FILE_EXT.test(name)) continue;
    const starter = starterFiles.get(name);
    const saved = answers?.[`file:${name}`];
    const content = saved != null ? String(saved) : String(starter ?? '');
    const edited = saved != null && String(saved).trimEnd() !== String(starter ?? '').trimEnd();
    files.push({ name, content, edited });
  }
  return files;
}

function getHistoryBaseQid(qidRaw) {
  const qid = String(qidRaw || '').trim();
  if (!qid) return null;

  if (/^attempt:\d+$/i.test(qid)) return null;
  if (/^\d+state$/i.test(qid)) return null;
  if (/^R(?:cnt|max|hash):\d+$/i.test(qid)) return null;
  if (/^test(?:Total|Max|Summary)Score$/i.test(qid)) return null;

  const suffixPatterns = [
    /^(?<base>\d+[A-Za-z]+)AI\d+$/i,
    /^(?<base>\d+[A-Za-z]+)F\d+$/i,
    /^(?<base>\d+[A-Za-z]+)FA\d+$/i,
    /^(?<base>\d+[A-Za-z]+)FM$/i,
    /^(?<base>\d+[A-Za-z]+)AF$/i,
    /^(?<base>\d+[A-Za-z]+)S$/i,
    /^(?<base>\d+[A-Za-z]+)CodeFeedback$/i,
    /^(?<base>\d+[A-Za-z]+)RunFeedback$/i,
    /^(?<base>\d+[A-Za-z]+)ResponseFeedback$/i,
    /^(?<base>\d+[A-Za-z]+)CodeScore$/i,
    /^(?<base>\d+[A-Za-z]+)RunScore$/i,
    /^(?<base>\d+[A-Za-z]+)ResponseScore$/i,
    /^(?<base>\d+[A-Za-z]+)CodeAccepted$/i,
    /^(?<base>\d+[A-Za-z]+)CodeCanContinue$/i,
    /^(?<base>\d+[A-Za-z]+)CodeRetryCount$/i,
    /^(?<base>\d+[A-Za-z]+)CodeRetriesRequired$/i,
    /^(?<base>\d+[A-Za-z]+)CodeSubmissionString$/i,
    /^(?<base>\d+[A-Za-z]+)(?:Output|output\d*|code\d+|table\d+cell\d+_\d+)$/i,
  ];

  for (const pattern of suffixPatterns) {
    const match = qid.match(pattern);
    if (match?.groups?.base) return match.groups.base;
  }

  if (/^\d+[A-Za-z]+$/i.test(qid)) return qid;

  return null;
}

function isAcceptedQuestionState(latestByQid, baseQid) {
  const fm = String(latestByQid.get(`${baseQid}FM`) ?? '').trim().toLowerCase();
  if (fm === 'accepted') return true;

  const codeAccepted = String(latestByQid.get(`${baseQid}CodeAccepted`) ?? '').trim().toLowerCase();
  if (codeAccepted === 'true') return true;

  return false;
}

function isFinalAiFeedbackEntry(qidRaw, baseQid) {
  const qid = String(qidRaw || '').trim();
  if (!qid || !baseQid) return false;

  return new RegExp(
    `^${baseQid}(?:F\\d+|FA\\d+|FM|AF|S|CodeFeedback|RunFeedback|ResponseFeedback)$`,
    'i'
  ).test(qid);
}

// ========== DOC PARSING ==========
function parseGoogleDocHTML(html) {
  const dom = new JSDOM(html);
  const body = dom.window.document.body;
  const blocks = [];

  let currentEnv = null, envBuffer = [], currentQuestion = null;

  const formatText = (text) =>
    text.replace(/\\textit\{([^}]+)\}/g, '<em>$1</em>')
      .replace(/\\textbf\{([^}]+)\}/g, '<strong>$1</strong>');

  const finalizeEnvironment = () => {
    if (currentEnv) {
      blocks.push({ type: currentEnv, content: envBuffer.map(formatText) });
      currentEnv = null;
      envBuffer = [];
    }
  };

  const finalizeQuestion = () => {
    if (currentQuestion) {
      blocks.push({ type: 'question', ...currentQuestion });
      currentQuestion = null;
    }
  };

  for (const el of body.children) {
    const text = el.textContent.trim();
    if (!text) continue;

    const envMatch = text.match(/^\\begin\{(content|process|knowledge)\}$/);
    if (envMatch) { finalizeEnvironment(); currentEnv = envMatch[1]; continue; }
    if (currentEnv && text === `\\end{${currentEnv}}`) { finalizeEnvironment(); continue; }

    if (currentEnv) {
      envBuffer.push(text.startsWith('\\item') ? `<li>${formatText(text.replace(/^\\item\s*/, ''))}</li>` : text);
      continue;
    }

    if (/^\\(title|name|section)\{/.test(text)) {
      const type = text.match(/^\\(\w+)\{/)[1];
      const value = text.match(/\\\w+\{(.+?)\}/)?.[1];
      blocks.push({ type: 'header', field: type, content: value });
      continue;
    }

    if (text.startsWith('\\questiongroup')) {
      blocks.push({ type: 'questiongroup', title: text.match(/\\questiongroup\{(.+?)\}/)?.[1] });
      continue;
    }

    if (text.startsWith('\\question')) {
      finalizeQuestion();
      currentQuestion = { id: '', text: text.replace('\\question', '').trim(), samples: [], feedback: [], followups: [], responseLines: 1 };
      continue;
    }

    if (text.startsWith('\\textresponse')) {
      const match = text.match(/\\textresponse\{(\d+)\}/);
      if (match) currentQuestion.responseLines = parseInt(match[1]);
      continue;
    }

    if (text === '\\endquestiongroup') { finalizeQuestion(); continue; }

    if (currentQuestion) {
      currentQuestion.text += ' ' + formatText(text);
      continue;
    }

    blocks.push({ type: 'info', content: formatText(text) });
  }

  finalizeQuestion();
  finalizeEnvironment();
  return blocks;
}


// ======== Helpers for timed tests ========

function computeTestWindow(instance) {
  const { test_start_at, test_duration_minutes, test_reopen_until } = instance || {};
  if (!test_start_at || !test_duration_minutes) return null;

  const now = new Date();
  const start = new Date(test_start_at);
  const baseEnd = new Date(start.getTime() + test_duration_minutes * 60000);

  let end = baseEnd;
  if (test_reopen_until) {
    const reopenUntil = new Date(test_reopen_until);
    if (reopenUntil > end) end = reopenUntil;
  }

  return { now, start, end };
}


/**
 * Sends 403 and returns true when a student hands in work before the start, or
 * without having entered the test's access code.
 * Handing in finishes a run, and a finished run's questions can be read.
 * (An activity hidden meanwhile still takes the work of those who are in it.)
 */
async function rejectBeforeStart(req, res, instanceId) {
  if (isStaff(req.user)) return false;
  const closed = await runClosedReason(db, instanceId, { questions: true });
  if (!closed?.opens_at && !closed?.code_required) return false;
  res.status(403).json(closed);
  return true;
}


// ========== ROUTE CONTROLLERS ==========

// Clear all responses for an instance and reset submission/reopen info
async function clearResponsesForInstance(req, res) {
  const instanceId = Number(req.params.instanceId);
  if (!instanceId) return res.status(400).json({ error: 'Bad instance id' });

  try {
    await ensureTestFocusSchema();
    await ensureAssignmentDueSchema();
    const [del] = await db.query(
      `DELETE FROM responses WHERE activity_instance_id = ?`,
      [instanceId]
    );
    await clearCoaching(db, [instanceId]);

    // Reset submission + reopen state so instructor can restart
    await db.query(
	      `UPDATE activity_instances
	   SET submitted_at      = NULL,
	       activity_version_id = NULL,
	       graded_at         = NULL,
	       review_complete   = 0,
	       reviewed_at       = NULL,
	       points_earned     = NULL,
	       points_possible   = NULL,
	       progress_status   = 'in_progress',
	       section_timer_key = NULL,
	       section_timer_duration_minutes = NULL,
	       section_timer_started_at = NULL,
	       section_timer_paused = 0,
	       section_timer_paused_at = NULL,
	       test_reopen_until = NULL,
	       test_code_entered_at = NULL,
	       test_focus_loss_count = 0,
	       completed_groups  = 0
	   WHERE id = ?`,
      [instanceId]
    );
    global.emitInstanceState?.(instanceId, {
      submitted_at: null,
      graded_at: null,
      review_complete: 0,
      reviewed_at: null,
	      points_earned: null,
	      points_possible: null,
	      progress_status: 'in_progress',
	      section_timer_key: null,
	      section_timer_duration_minutes: null,
	      section_timer_started_at: null,
	      section_timer_paused: 0,
	      section_timer_paused_at: null,
	      test_reopen_until: null,
	      code_entered: false,
      completed_groups: 0, // only if you also want to reset it; if not, omit
    });


    res.json({ ok: true, cleared: del.affectedRows || 0 });
  } catch (e) {
    console.error('clearResponsesForInstance error:', e);
    res.status(500).json({ error: 'Failed to clear responses' });
  }
}

// Practice tests: "Clear and retry". Wipes the student's answers, grades and
// drafts for this instance and reopens it, so the whole practice test can be
// taken again. Only for activities authored as \mode{practice}; students may
// reset only an instance they belong to.
async function resetPracticeAttempt(req, res) {
  const instanceId = Number(req.params.instanceId);
  if (!instanceId) return res.status(400).json({ error: 'Bad instance id' });
  const userId = Number(req.user?.id);
  const role = String(req.user?.role || '');
  if (!userId) return res.status(401).json({ error: 'Not signed in' });

  const conn = await db.getConnection();
  try {
    await ensureAssignmentDueSchema();
    const [[inst]] = await conn.query(
      `SELECT ai.course_id AS courseId, ${RUN_SOURCE} FROM ${RUN_SOURCE_FROM} WHERE ai.id = ?`,
      [instanceId]
    );
    if (!inst) return res.status(404).json({ error: 'Activity instance not found' });

    const sourceLines = await loadActivitySourceLines(inst);
    if (inferAuthoredModeFromLines(sourceLines) !== 'practice') {
      return res.status(400).json({ error: 'Only practice tests can be cleared and retried.' });
    }

    if (role === 'student') {
      const [[member]] = await conn.query(
        `SELECT 1 AS ok FROM group_members WHERE activity_instance_id = ? AND student_id = ? LIMIT 1`,
        [instanceId, userId]
      );
      if (!member) return res.status(403).json({ error: 'This is not your practice test.' });
    } else {
      const allowed = await filterAccessibleCourses(db, req.user, [inst.courseId]);
      if (!allowed.length) return res.status(403).json({ error: 'No access to this course' });
    }

    await conn.beginTransaction();
    const [del] = await conn.query(
      `DELETE FROM responses WHERE activity_instance_id = ?`,
      [instanceId]
    );
    await conn.query(
      `DELETE FROM response_drafts WHERE activity_instance_id = ?`,
      [instanceId]
    );
    await conn.query(
      `UPDATE activity_instances
          SET submitted_at    = NULL,
              activity_version_id = NULL,
              submitted_late  = 0,
              graded_at       = NULL,
              review_complete = 0,
              reviewed_at     = NULL,
              points_earned   = NULL,
              points_possible = NULL,
              progress_status = 'in_progress',
              completed_groups = 0
        WHERE id = ?`,
      [instanceId]
    );
    await conn.commit();

    global.emitInstanceState?.(instanceId, {
      submitted_at: null,
      submitted_late: 0,
      graded_at: null,
      review_complete: 0,
      reviewed_at: null,
      points_earned: null,
      points_possible: null,
      progress_status: 'in_progress',
      completed_groups: 0,
    });
    await recordAuditEvent('practice_reset', {
      req,
      activityInstanceId: instanceId,
      details: { clearedResponses: del.affectedRows || 0 },
    });

    return res.json({ ok: true, cleared: del.affectedRows || 0 });
  } catch (e) {
    try { await conn.rollback(); } catch (_) { /* not in a transaction */ }
    console.error('resetPracticeAttempt error:', e);
    return res.status(500).json({ error: 'Failed to clear the practice test' });
  } finally {
    conn.release();
  }
}

// Record a student leaving the visible test page. The first loss is a warning;
// the second instructs the browser to submit. The server owns the count so a
// refresh cannot reset the rule.
async function recordTestFocusLoss(req, res) {
  const instanceId = Number(req.params.instanceId);
  const userId = Number(req.user?.id);

  if (!instanceId) {
    return res.status(400).json({ error: 'A test instance is required.' });
  }
  if (!userId) {
    return res.status(401).json({ error: 'Authentication is required.' });
  }
  if (req.user.role !== 'student') {
    return res.status(403).json({ error: 'Only students can record test focus events.' });
  }

  try {
    await ensureTestFocusSchema();
    const conn = await db.getConnection();
    let focusLossCount;
    let context;
    try {
      await conn.beginTransaction();
      const [[instance]] = await conn.query(
        `SELECT ai.id, ai.activity_id, ai.course_id, ai.submitted_at,
                ai.test_focus_enforcement, a.is_test
           FROM activity_instances ai
           JOIN pogil_activities a ON a.id = ai.activity_id
           JOIN group_members gm ON gm.activity_instance_id = ai.id
          WHERE ai.id = ? AND gm.student_id = ?
          FOR UPDATE`,
        [instanceId, userId],
      );

      if (!instance) {
        await conn.rollback();
        return res.status(404).json({ error: 'Test attempt not found for this student.' });
      }
      // Accept if the instance has focus enforcement enabled OR the activity DB flag is set.
      // Activities that declare \mode{test} in content may have is_test=0 in the DB.
      const isTestInstance =
        Number(instance.is_test) === 1 || Number(instance.test_focus_enforcement) === 1;
      if (!isTestInstance) {
        await conn.rollback();
        return res.status(400).json({ error: 'Focus events apply only to tests.' });
      }
      if (Number(instance.test_focus_enforcement) !== 1) {
        await conn.rollback();
        return res.json({ ok: true, action: 'ignore', focusLossCount: 0 });
      }
      if (instance.submitted_at) {
        await conn.rollback();
        return res.status(409).json({ error: 'This test has already been submitted.' });
      }

      await conn.query(
        `UPDATE activity_instances
            SET test_focus_loss_count = test_focus_loss_count + 1
          WHERE id = ?`,
        [instanceId],
      );
      const [[updated]] = await conn.query(
        'SELECT test_focus_loss_count FROM activity_instances WHERE id = ?',
        [instanceId],
      );
      focusLossCount = Number(updated?.test_focus_loss_count || 0);
      context = instance;
      await conn.commit();
    } catch (err) {
      try { await conn.rollback(); } catch { /* no-op */ }
      throw err;
    } finally {
      conn.release();
    }

    void recordAuditEvent('test_focus_lost', {
      req,
      userId,
      courseId: context.course_id,
      activityId: context.activity_id,
      activityInstanceId: instanceId,
      details: {
        focus_loss_count: focusLossCount,
        action: focusLossCount >= 2 ? 'submit' : 'warn',
      },
    });

    return res.json({
      ok: true,
      focusLossCount,
      action: focusLossCount >= 2 ? 'submit' : 'warn',
    });
  } catch (err) {
    console.error('recordTestFocusLoss failed:', err);
    return res.status(500).json({ error: 'Could not record the test focus event.' });
  }
}

// Permanently remove one activity instance and all of its dependent work.
// This intentionally supports deleting submitted attempts so an instructor can
// correct a roster/setup mistake without manually clearing several tables first.
async function deleteActivityInstance(req, res) {
  const instanceId = Number(req.params.instanceId);
  if (!instanceId) return res.status(400).json({ error: 'Bad instance id' });

  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const [[instance]] = await conn.query(
      'SELECT id, activity_id, course_id FROM activity_instances WHERE id = ? FOR UPDATE',
      [instanceId],
    );
    if (!instance) {
      await conn.rollback();
      return res.status(404).json({ error: 'Activity instance not found' });
    }

    const responseIds = (await conn.query(
      'SELECT id FROM responses WHERE activity_instance_id = ?',
      [instanceId],
    ))[0].map((row) => Number(row.id)).filter(Number.isFinite);

    // Some installations have additional audit/feedback tables while others do
    // not. Delete from every known dependent table when present.
    for (const [tableName, columnName] of [
      ['activity_heartbeats', 'activity_instance_id'],
      ['audit_log', 'activity_instance_id'],
      ['event_log', 'activity_instance_id'],
      ['response_drafts', 'activity_instance_id'],
      ['followups', 'activity_instance_id'],
      ['feedback', 'activity_instance_id'],
    ]) {
      await deleteInstanceRowsIfPresent(conn, tableName, columnName, instanceId);
    }

    if (responseIds.length) {
      for (const [tableName, columnName] of [
        ['followups', 'response_id'],
        ['feedback', 'response_id'],
      ]) {
        if (await tableHasColumn(conn, tableName, columnName)) {
          await conn.query(`DELETE FROM ${tableName} WHERE ${columnName} IN (?)`, [responseIds]);
        }
      }
    }

    await conn.query('DELETE FROM responses WHERE activity_instance_id = ?', [instanceId]);
    await conn.query('DELETE FROM group_members WHERE activity_instance_id = ?', [instanceId]);
    await conn.query('DELETE FROM activity_instances WHERE id = ?', [instanceId]);
    await conn.commit();

    global.emitInstanceState?.(instanceId, { deleted: true });
    return res.json({ ok: true, deletedInstanceId: instanceId });
  } catch (err) {
    try { await conn.rollback(); } catch { /* no-op */ }
    console.error('deleteActivityInstance failed:', err);
    const detail = err?.code
      ? `${err.code}: ${err.message}`
      : (err?.message || 'Unknown database error');
    return res.status(500).json({ error: `Could not delete activity instance (${detail})` });
  } finally {
    conn.release();
  }
}


async function getParsedActivityDoc(req, res) {
  const { instanceId } = req.params;
  try {
    const closed = !isStaff(req.user) && await runClosedReason(db, instanceId, { questions: true });
    if (closed) return res.status(403).json(closed);
    // A student opening the run settles which version the group works on.
    const load = req.user?.role === 'student' ? openRunSource : loadRunSource;
    const source = await load(db, instanceId);
    if (!source) {
      return res.status(404).json({ error: 'Activity source not found' });
    }

    let { lines } = source;
    const elevatedRole = ['creator', 'instructor', 'root'].includes(
      String(req.user?.role || '').toLowerCase()
    );
    if (Number(source.run.is_test) === 1 && !elevatedRole) {
      lines = redactMultipleChoiceAnswers(lines);
    }

    res.json({ lines });
  } catch (err) {
    console.error("❌ Error parsing activity doc:", err);
    res.status(500).json({ error: 'Failed to load document' });
  }
}


async function createActivityInstance(req, res) {
  const { activityId, courseId } = req.body;
  try {
    const [result] = await db.query(
      `INSERT INTO activity_instances (activity_id, course_id, active_rotation_mode) VALUES (?, ?, 'submit')`,
      [activityId, courseId]
    );
    void recordAuditEvent('activity_instance_created', {
      req,
      activityId: Number(activityId),
      courseId: Number(courseId),
      activityInstanceId: Number(result.insertId),
      details: { kind: 'manual_create', active_rotation_mode: 'submit' },
    });
    res.status(201).json({ instanceId: result.insertId });
  } catch (err) {
    console.error("❌ Failed to create activity instance:", err);
    res.status(500).json({ error: 'Internal server error' });
  }
}

async function ensureDemoInstance(req, res) {
  const activityId = Number(req.params.activityId);
  const courseId = Number(req.params.courseId);
  const userId = Number(req.user?.id);
  const userRole = String(req.user?.role || '');

  if (!activityId || !courseId || !userId) {
    return res.status(400).json({ error: 'Missing activity, course, or user.' });
  }

  const conn = await db.getConnection();
  const lockName = `ensureDemoInstance:${courseId}:${activityId}:${userId}`;

  try {
    const [[lockRow]] = await conn.query(`SELECT GET_LOCK(?, 5) AS got`, [lockName]);
    if (!lockRow?.got) {
      return res.status(409).json({ error: 'Someone else is opening this demo right now.' });
    }

    const [[activityRow]] = await conn.query(
      `SELECT id, is_test, sheet_url, source_type, content_text
         FROM pogil_activities
        WHERE id = ?`,
      [activityId]
    );

    if (!activityRow) {
      return res.status(404).json({ error: 'Activity not found.' });
    }

    const activityType = await inferActivityTypeFromActivity(activityRow);
    if (activityType !== 'demo') {
      return res.status(400).json({ error: 'This activity is not a demo.' });
    }

    if (userRole === 'student') {
      const [[enrollment]] = await conn.query(
        `SELECT 1
           FROM course_enrollments
          WHERE course_id = ? AND student_id = ?
          LIMIT 1`,
        [courseId, userId]
      );
      if (!enrollment) {
        return res.status(403).json({ error: 'Student is not enrolled in this course.' });
      }
      const closed = closedReason(await classItem(conn, courseId, activityId));
      if (closed) return res.status(403).json(closed);
    }

    const [[existing]] = await conn.query(
      `SELECT ai.id AS instance_id
         FROM activity_instances ai
         JOIN group_members gm ON gm.activity_instance_id = ai.id
        WHERE ai.course_id = ?
          AND ai.activity_id = ?
          AND gm.student_id = ?
        ORDER BY ai.id ASC
        LIMIT 1`,
      [courseId, activityId, userId]
    );

    if (existing?.instance_id) {
      return res.json({ instanceId: Number(existing.instance_id), created: false });
    }

    const [[nextRow]] = await conn.query(
      `SELECT COALESCE(MAX(group_number), 0) + 1 AS next_group_number
         FROM activity_instances
        WHERE course_id = ? AND activity_id = ?`,
      [courseId, activityId]
    );

    const [instanceResult] = await conn.query(
      `INSERT INTO activity_instances
         (course_id, activity_id, status, group_number, total_groups, completed_groups, progress_status, active_student_id, active_rotation_mode)
       VALUES (?, ?, 'in_progress', ?, 0, 0, 'not_started', ?, 'submit')`,
      [courseId, activityId, Number(nextRow?.next_group_number) || 1, userId]
    );

    await conn.query(
      `INSERT INTO group_members (activity_instance_id, student_id, role, connected)
       VALUES (?, ?, NULL, 0)`,
      [instanceResult.insertId, userId]
    );

    return res.status(201).json({ instanceId: Number(instanceResult.insertId), created: true });
  } catch (err) {
    console.error('❌ ensureDemoInstance:', err);
    return res.status(500).json({ error: 'Failed to open demo.' });
  } finally {
    try {
      await conn.query(`SELECT RELEASE_LOCK(?)`, [lockName]);
    } catch (_) {
      // ignore release errors
    }
    conn.release();
  }
}

async function ensureActivitySandboxInstance(req, res) {
  const activityId = Number(req.params.activityId);
  const requestedCourseId = Number(req.body?.courseId || req.query?.courseId || 0);
  const userId = Number(req.user?.id);
  const userRole = String(req.user?.role || '');

  if (!activityId) {
    return res.status(400).json({ error: 'Missing activity.' });
  }

  if (!userId) {
    return res.status(401).json({ error: 'Login required.' });
  }

  if (!['instructor', 'creator', 'root'].includes(userRole)) {
    return res.status(403).json({ error: 'Sandbox preview is available to instructors and creators.' });
  }

  const conn = await db.getConnection();
  const lockName = `ensureActivitySandboxInstance:${activityId}:${userId}`;

  try {
    const [[lockRow]] = await conn.query(`SELECT GET_LOCK(?, 5) AS got`, [lockName]);
    if (!lockRow?.got) {
      return res.status(409).json({ error: 'Sandbox is being opened. Try again.' });
    }

    const [[activityRow]] = await conn.query(
      `SELECT id, class_id
         FROM pogil_activities
        WHERE id = ?`,
      [activityId]
    );

    if (!activityRow) {
      return res.status(404).json({ error: 'Activity not found.' });
    }

    const courseParams = requestedCourseId
      ? [activityRow.class_id, requestedCourseId]
      : [activityRow.class_id, userId];
    const courseSql = requestedCourseId
      ? `SELECT id
           FROM courses
          WHERE class_id = ? AND id = ?
          LIMIT 1`
      : `SELECT id
           FROM courses
          WHERE class_id = ?
          ORDER BY CASE WHEN instructor_id = ? THEN 0 ELSE 1 END, id ASC
          LIMIT 1`;

    const [[courseRow]] = await conn.query(courseSql, courseParams);
    if (!courseRow?.id) {
      return res.status(409).json({
        error: 'This activity needs at least one course before sandbox mode can open.',
      });
    }

    const courseId = Number(courseRow.id);

    const [[existing]] = await conn.query(
      `SELECT ai.id AS instance_id
         FROM activity_instances ai
         JOIN group_members gm ON gm.activity_instance_id = ai.id
        WHERE ai.course_id = ?
          AND ai.activity_id = ?
          AND ai.group_number = 0
          AND gm.student_id = ?
        ORDER BY ai.id DESC
        LIMIT 1`,
      [courseId, activityId, userId]
    );

    if (existing?.instance_id) {
      return res.json({
        instanceId: Number(existing.instance_id),
        courseId,
        created: false,
      });
    }

    const [instanceResult] = await conn.query(
      `INSERT INTO activity_instances
         (course_id, activity_id, status, group_number, total_groups, completed_groups,
          progress_status, active_student_id, active_rotation_mode)
       VALUES (?, ?, 'in_progress', 0, 0, 0, 'not_started', ?, 'submit')`,
      [courseId, activityId, userId]
    );

    await conn.query(
      `INSERT INTO group_members (activity_instance_id, student_id, role, connected)
       VALUES (?, ?, NULL, 0)`,
      [instanceResult.insertId, userId]
    );

    void recordAuditEvent('activity_instance_created', {
      req,
      userId,
      role: userRole,
      activityId,
      courseId,
      activityInstanceId: Number(instanceResult.insertId),
      details: { kind: 'sandbox_instance', created: true },
    });

    return res.status(201).json({
      instanceId: Number(instanceResult.insertId),
      courseId,
      created: true,
    });
  } catch (err) {
    console.error('❌ ensureActivitySandboxInstance:', err);
    return res.status(500).json({ error: 'Failed to open sandbox.' });
  } finally {
    try {
      await conn.query(`SELECT RELEASE_LOCK(?)`, [lockName]);
    } catch (_) {
      // ignore release errors
    }
    conn.release();
  }
}

async function getActivityInstanceById(req, res) {
  const { id } = req.params;

  try {
    await ensureTestFocusSchema();
    await ensureAssignmentDueSchema();
    await ensureRandomizeOrderSchema();
    await ensureEndedAtSchema();
      const [[instance]] = await db.query(
      `SELECT
         ai.id,
         ai.activity_id,
         ai.course_id,
         ai.submitted_by_user_id,
         ai.group_number,
         ai.status,
         ai.total_groups,
         ai.completed_groups,
         ai.progress_status,
         ai.section_timer_key,
         ai.section_timer_duration_minutes,
         ai.section_timer_started_at,
         ai.section_timer_paused,
         ai.section_timer_paused_at,
         ai.test_start_at,
         ai.test_duration_minutes,
         ai.test_reopen_until,
         ai.test_focus_enforcement,
         ai.submitted_at,
         ai.assignment_due_at,
         ai.submitted_late,
         ai.graded_at,
         ai.review_complete,
         ai.reviewed_at,
         ai.points_earned,
         ai.points_possible,
         ai.hidden,
         ai.randomize_order,
         ai.test_access_code,
         ai.test_code_entered_at,
         ai.ended_at,
         a.title       AS title,
         a.name        AS activity_name,
         a.sheet_url
       FROM activity_instances ai
       JOIN pogil_activities a ON ai.activity_id = a.id
       WHERE ai.id = ?`,
      [id]
    );

    if (!instance) {
      return res.status(404).json({ error: 'Instance not found' });
    }

    const student = !isStaff(req.user);
    const closed = student && await runClosedReason(db, id);
    if (closed) return res.status(403).json(closed);

    // The linked Google Doc holds the questions and the answer key.
    if (student) delete instance.sheet_url;

    // Strip the raw code from student responses; expose only a boolean.
    // Professors (instructor/admin) see the actual code so they can display it.
    if (req.user?.role === 'student' && instance.test_access_code) {
      instance.has_access_code = true;
      delete instance.test_access_code;
    } else if (instance.test_access_code) {
      instance.has_access_code = true;
    } else {
      instance.has_access_code = false;
    }
    instance.code_entered = !!instance.test_code_entered_at;
    delete instance.test_code_entered_at;

    const [[activitySource]] = await db.query(
      `SELECT ${RUN_SOURCE} FROM ${RUN_SOURCE_FROM} WHERE ai.id = ?`,
      [id]
    );

    if (activitySource) {
      const canonicalTotalGroups = await syncTotalGroupsFromSource(
        db,
        id,
        activitySource,
        instance.total_groups
      );
      if (canonicalTotalGroups > 0) {
        instance.total_groups = canonicalTotalGroups;
      }
    }

    // The page counts down by this clock, not by the student's. Read last, so
    // that it is right when the answer arrives.
    instance.server_now = Date.now();
    res.json(instance);
  } catch (err) {
    console.error('❌ Failed to fetch activity instance:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
}


async function getEnrolledStudents(req, res) {
  const { id } = req.params;
  try {
    const [[instance]] = await db.query(`SELECT course_id FROM activity_instances WHERE id = ?`, [id]);
    if (!instance) return res.status(404).json({ error: 'Instance not found' });

    const [students] = await db.query(
      `SELECT u.id, u.name, u.email FROM course_enrollments ce JOIN users u ON ce.student_id = u.id
       WHERE ce.course_id = ? AND u.role = 'student'`,
      [instance.course_id]
    );
    res.json({ students });
  } catch (err) {
    console.error("❌ getEnrolledStudents:", err);
    res.status(500).json({ error: 'Failed to fetch students' });
  }
}

async function recordHeartbeat(req, res) {
  const { instanceId } = req.params;
  const { userId } = req.body;
  const timerInfo = normalizeSectionTimerPayload(req.body || {});

  if (!userId) return res.status(400).json({ error: 'Missing userId' });

  try {
    const [[userRow]] = await db.query(`SELECT role FROM users WHERE id = ?`, [userId]);
    if (!userRow) {
      return res.json({ success: true, becameActive: false });
    }

    const [[inst]] = await db.query(
      `SELECT active_student_id,
              progress_status,
              section_timer_key,
              section_timer_duration_minutes,
              section_timer_started_at,
              section_timer_paused,
              section_timer_paused_at
       FROM activity_instances
       WHERE id = ?`,
      [instanceId]
    );
    if (!inst) return res.status(404).json({ error: 'Instance not found' });

    let timerPatch = null;
    const currentKey = String(inst.section_timer_key || '').trim() || null;
    const currentDuration = Number(inst.section_timer_duration_minutes) || null;
    const currentStartedAt = inst.section_timer_started_at || null;
    const currentPaused = Number(inst.section_timer_paused) === 1;

    // The timer is DB-backed instance state: store only the section key,
    // duration, and the shared UTC start anchor. Clients derive display text.
    if (timerInfo.key) {
      const timerChanged =
        currentKey !== timerInfo.key ||
        currentDuration !== timerInfo.durationMinutes;

      if (!currentPaused && (timerChanged || !currentStartedAt)) {
        await db.query(
          `UPDATE activity_instances
           SET section_timer_key = ?,
               section_timer_duration_minutes = ?,
               section_timer_started_at = UTC_TIMESTAMP()
           WHERE id = ?`,
          [timerInfo.key, timerInfo.durationMinutes, instanceId]
        );

        timerPatch = {
          section_timer_key: timerInfo.key,
          section_timer_duration_minutes: timerInfo.durationMinutes,
          section_timer_started_at: toDbNowString(),
        };
      }
    } else if (currentKey || currentDuration || currentStartedAt) {
      await db.query(
        `UPDATE activity_instances
         SET section_timer_key = NULL,
             section_timer_duration_minutes = NULL,
             section_timer_started_at = NULL
         WHERE id = ?`,
        [instanceId]
      );

      timerPatch = {
        section_timer_key: null,
        section_timer_duration_minutes: null,
        section_timer_started_at: null,
      };
    }

    // The authoritative timer state as it stands after this heartbeat.
    //
    // timerPatch is only populated when the timer CHANGED, and it is announced
    // once over the socket. A client whose socket was not in the room at that
    // instant -- still connecting, reconnected after a drop, resumed from sleep
    // -- would otherwise never learn the timer exists, because every later
    // heartbeat is a no-op that emits nothing. Returning the full state on
    // every heartbeat turns it into a reconciliation loop, so a client that
    // missed the broadcast self-heals on its next beat instead of needing a
    // page reload.
    const sectionTimer = timerPatch
      ? {
        section_timer_key: timerPatch.section_timer_key,
        section_timer_duration_minutes: timerPatch.section_timer_duration_minutes,
        section_timer_started_at: timerPatch.section_timer_started_at,
        section_timer_paused: currentPaused ? 1 : 0,
        section_timer_paused_at: normalizeDbDatetime(inst.section_timer_paused_at),
      }
      : {
        section_timer_key: currentKey,
        section_timer_duration_minutes: currentDuration,
        section_timer_started_at: normalizeDbDatetime(currentStartedAt),
        section_timer_paused: currentPaused ? 1 : 0,
        section_timer_paused_at: normalizeDbDatetime(inst.section_timer_paused_at),
      };

    if (userRow.role !== 'student') {
      if (timerPatch) {
        global.emitInstanceState?.(Number(instanceId), timerPatch);
      }
      return res.json({ success: true, becameActive: false, sectionTimer, ...(timerPatch || {}) });
    }

    const [[isMember]] = await db.query(
      `SELECT student_id, last_heartbeat AS lastHeartbeat,
              (last_heartbeat IS NOT NULL AND last_heartbeat >= DATE_SUB(NOW(), INTERVAL ? SECOND)) AS recent
       FROM group_members
       WHERE activity_instance_id = ? AND student_id = ?`,
      [RETURN_GAP_SEC, instanceId, userId]
    );
    if (!isMember) {
      if (timerPatch) {
        global.emitInstanceState?.(Number(instanceId), timerPatch);
      }
      return res.json({ success: true, becameActive: false, sectionTimer, ...(timerPatch || {}) });
    }

    await db.query(
      `UPDATE group_members
       SET last_heartbeat = NOW(), connected = TRUE
       WHERE activity_instance_id = ? AND student_id = ?`,
      [instanceId, userId]
    );
    if (!Number(isMember.recent)) {
      recordPresenceChange(req, instanceId, 'joined', {
        lastSeenAt: isMember.lastHeartbeat ? new Date(isMember.lastHeartbeat).toISOString() : null,
      });
    }

    let activePresent = false;
    if (inst.active_student_id) {
      const [[row]] = await db.query(
        `SELECT (last_heartbeat IS NOT NULL AND last_heartbeat >= DATE_SUB(NOW(), INTERVAL ? SECOND)) AS present
         FROM group_members
         WHERE activity_instance_id = ? AND student_id = ?`,
        [PRESENCE_WINDOW_SEC, instanceId, inst.active_student_id]
      );
      activePresent = !!row?.present;
    }

    // An ended run (Ended - incomplete) is treated like a completed one: nobody
    // holds or can claim the turn.
    const isCompleted = String(inst.progress_status || '').toLowerCase() === 'completed'
      || !!(await instanceEndedAt(instanceId));

    if (isCompleted) {
      if (inst.active_student_id != null) {
        await db.query(
          `UPDATE activity_instances SET active_student_id = NULL WHERE id = ?`,
          [instanceId]
        );
        recordTurnChange(req, instanceId, inst.active_student_id, null, TURN_REASONS.CLEARED_ON_COMPLETION);
      }
      const completedPatch = { ...(timerPatch || {}), activeStudentId: null };
      global.emitInstanceState?.(Number(instanceId), completedPatch);
      return res.json({
        success: true,
        sectionTimer,
        becameActive: false,
        activeStudentId: null,
        ...(timerPatch || {}),
      });
    }

    if (!inst.active_student_id || !activePresent) {
      const [[presentCaller]] = await db.query(
        `SELECT student_id FROM group_members
         WHERE activity_instance_id = ?
           AND student_id = ?
           AND last_heartbeat >= DATE_SUB(NOW(), INTERVAL ? SECOND)
         LIMIT 1`,
        [instanceId, userId, PRESENCE_WINDOW_SEC]
      );

      let newActiveId = presentCaller?.student_id;
      if (!newActiveId) {
        const [[anyPresent]] = await db.query(
          `SELECT student_id FROM group_members
           WHERE activity_instance_id = ?
             AND last_heartbeat >= DATE_SUB(NOW(), INTERVAL ? SECOND)
           ORDER BY last_heartbeat DESC
           LIMIT 1`,
          [instanceId, PRESENCE_WINDOW_SEC]
        );
        newActiveId = anyPresent?.student_id || null;
      }

      if (newActiveId) {
        await db.query(
          `UPDATE activity_instances SET active_student_id = ? WHERE id = ?`,
          [newActiveId, instanceId]
        );
        recordTurnChange(
          req,
          instanceId,
          inst.active_student_id,
          newActiveId,
          inst.active_student_id ? TURN_REASONS.ABSENT_REASSIGNED : TURN_REASONS.CLAIMED
        );
        global.emitInstanceState?.(Number(instanceId), {
          ...(timerPatch || {}),
          activeStudentId: newActiveId,
        });
        return res.json({
          success: true,
          sectionTimer,
          becameActive: true,
          activeStudentId: newActiveId,
          ...(timerPatch || {}),
        });
      }
    }

    if (timerPatch) {
      global.emitInstanceState?.(Number(instanceId), timerPatch);
    }

    return res.json({
      success: true,
      sectionTimer,
      becameActive: false,
      activeStudentId: inst.active_student_id,
      ...(timerPatch || {}),
    });
  } catch (err) {
    console.error("❌ recordHeartbeat error:", err);
    return res.status(500).json({ error: 'Failed to record heartbeat' });
  }
}


// Activity the server cannot see directly: code runs (C++ goes straight to the
// runner, Python runs in the browser) and Local Sandbox work. Content-free;
// uses the session user only.
const CLIENT_ACTIVITY_KINDS = { run: 'runs', sandbox: 'sandbox' };
async function recordClientActivity(req, res) {
  const kind = CLIENT_ACTIVITY_KINDS[String(req.body?.kind || '')];
  if (kind) recordActivity(Number(req.params.instanceId), req.user?.id, kind);
  return res.status(204).end();
}

// The student's page is going away (tab closed, navigation, reload). Mark them
// as absent LEAVE_GRACE_SEC from now unless they check in again. Sent with
// navigator.sendBeacon, so it uses the session user, never a body value.
async function recordLeave(req, res) {
  const instanceId = Number(req.params.instanceId);
  const userId = Number(req.user?.id);
  if (!instanceId || !userId) return res.status(204).end();
  try {
    const [result] = await db.query(
      `UPDATE group_members
          SET last_heartbeat = LEAST(
                COALESCE(last_heartbeat, NOW()),
                DATE_SUB(NOW(), INTERVAL ? SECOND)
              )
        WHERE activity_instance_id = ? AND student_id = ?`,
      [PRESENCE_WINDOW_SEC - LEAVE_GRACE_SEC, instanceId, userId]
    );
    if (result?.affectedRows) recordPresenceChange(req, instanceId, 'left');
  } catch (err) {
    console.error('❌ recordLeave:', err);
  }
  return res.status(204).end();
}

// In getActiveStudent function in controller.js

async function getActiveStudent(req, res) {
  const { instanceId } = req.params;

  try {
    const [[instance]] = await db.query(
      `SELECT active_student_id, progress_status FROM activity_instances WHERE id = ?`,
      [instanceId]
    );

    if (!instance) {
      return res.status(404).json({ error: 'Activity instance not found' });
    }

    const isCompleted = String(instance.progress_status || '').toLowerCase() === 'completed'
      || !!(await instanceEndedAt(instanceId));
    if (isCompleted && instance.active_student_id != null) {
      await db.query(
        `UPDATE activity_instances SET active_student_id = NULL WHERE id = ?`,
        [instanceId]
      );
      recordTurnChange(req, instanceId, instance.active_student_id, null, TURN_REASONS.CLEARED_ON_COMPLETION);
    }

    if (isCompleted) {
      return res.json({ activeStudentId: null });
    }

    const [members] = await db.query(
      `SELECT student_id,
              last_heartbeat,
              CASE
                WHEN last_heartbeat IS NOT NULL
                 AND last_heartbeat >= DATE_SUB(NOW(), INTERVAL ? SECOND)
                THEN 1 ELSE 0
              END AS present
         FROM group_members
        WHERE activity_instance_id = ?
        ORDER BY last_heartbeat DESC, id ASC`,
      [PRESENCE_WINDOW_SEC, instanceId]
    );

    const currentActiveId = instance.active_student_id == null ? null : Number(instance.active_student_id);
    const currentActivePresent = members.some(
      (member) => Number(member.student_id) === currentActiveId && Number(member.present) === 1
    );

    let activeStudentId = currentActivePresent ? currentActiveId : null;

    if (!activeStudentId) {
      activeStudentId = members.find((member) => Number(member.present) === 1)?.student_id ?? null;
      if (activeStudentId !== currentActiveId) {
        await db.query(
          `UPDATE activity_instances SET active_student_id = ? WHERE id = ?`,
          [activeStudentId, instanceId]
        );
        recordTurnChange(
          req,
          instanceId,
          currentActiveId,
          activeStudentId,
          currentActiveId ? TURN_REASONS.ABSENT_REASSIGNED : TURN_REASONS.CLAIMED
        );
      }
    }

    return res.json({ activeStudentId });
  } catch (err) {
    console.error("❌ getActiveStudent error:", err);
    res.status(500).json({ error: 'Failed to fetch active student' });
  }
}


async function rotateActiveStudent(req, res) {
  const { instanceId } = req.params;
  const { currentStudentId } = req.body;
  if (await rejectIfEnded(instanceId, res)) return;

  const [members] = await db.query(
    `SELECT student_id,
            CASE
              WHEN last_heartbeat IS NOT NULL
               AND last_heartbeat >= DATE_SUB(NOW(), INTERVAL ? SECOND)
              THEN 1 ELSE 0
            END AS present
       FROM group_members
      WHERE activity_instance_id = ?
      ORDER BY last_heartbeat DESC, id ASC`,
    [PRESENCE_WINDOW_SEC, instanceId]
  );

  if (!currentStudentId) return res.status(400).json({ error: 'Missing currentStudentId' });

  try {
    const recentMembers = members.filter((member) => Number(member.present) === 1);
    if (!recentMembers.length) return res.status(404).json({ error: 'No active group members' });

    const others = recentMembers.filter((m) => Number(m.student_id) !== Number(currentStudentId));
    if (!others.length) {
      // Nobody else is here: rotating would hand the turn to an absent student.
      return res.status(409).json({
        error: 'Only one student is present, so the turn was not rotated.',
        activeStudentId: Number(currentStudentId),
      });
    }
    const next = others[Math.floor(Math.random() * others.length)];

    await db.query(`UPDATE activity_instances SET active_student_id = ? WHERE id = ?`, [next.student_id, instanceId]);
    recordTurnChange(req, instanceId, currentStudentId, next.student_id, TURN_REASONS.INSTRUCTOR_ROTATE);
    global.emitInstanceState?.(Number(instanceId), { activeStudentId: next.student_id });
    res.json({ activeStudentId: next.student_id });
  } catch (err) {
    console.error("❌ rotateActiveStudent:", err);
    res.status(500).json({ error: 'Failed to rotate' });
  }
}


// Body:
// Non-test: { activityId, courseId, groups: [ { members: [ { student_id, role } ] } ] }
// Test:     { activityId, courseId, selectedStudentIds: [id...], testStartAt, testDurationMinutes, lockedBeforeStart, lockedAfterEnd, focusEnforcement }
async function setupMultipleGroupInstances(req, res) {
  const {
    activityId,
    courseId,
    groups,
    selectedStudentIds,
    testStartAt,
    testDurationMinutes,
    lockedBeforeStart,
    lockedAfterEnd,
    focusEnforcement,
    assignmentDueAt,
    randomizeOrder,
    requireAccessCode,
  } = req.body;

  if (!activityId || !courseId) {
    return res.status(400).json({ error: 'activityId and courseId are required.' });
  }

  await ensureTestFocusSchema();
  await ensureAssignmentDueSchema();
  await ensureRandomizeOrderSchema();
  const lockName = `setupGroups:${courseId}:${activityId}`;
  const conn = await db.getConnection();
  const setupTurns = []; // [instanceId, studentId] turn assignments, logged after commit

  try {
    // ✅ serialize setup for this course+activity
    const [[lockRow]] = await conn.query(`SELECT GET_LOCK(?, 10) AS got`, [lockName]);
    if (!lockRow?.got) {
      return res.status(409).json({ error: 'Someone else is setting up groups right now.' });
    }

    await conn.beginTransaction();

    // Look up DB truth
    const [[activityRow]] = await conn.query(
      `SELECT is_test, sheet_url, source_type, content_text FROM pogil_activities WHERE id = ?`,
      [activityId]
    );

    // Decide test vs non-test
    const activityType = await inferActivityTypeFromActivity(activityRow || {});
    const dbIsTest = activityType === 'test';
    const isAssignment = activityType === 'assignment';
    const hasTiming = !!testStartAt && Number(testDurationMinutes) > 0;
    const isTest = dbIsTest || hasTiming;

    // A sandbox or abandoned preview may leave an unconfigured placeholder
    // row behind. It is not a student test attempt and must not block setup.
    const existingAttemptCondition = isTest
      ? 'AND test_start_at IS NOT NULL AND test_duration_minutes > 0'
      : '';
    // Excluding sandboxes explicitly as well as by group_number. A sandbox from
    // an older build still holds a real number, and one sitting on number 1
    // makes this refuse to create groups at all -- "Groups already exist for
    // this activity" for an activity with no groups.
    const [[existingAttempt]] = await conn.query(
      `SELECT id
         FROM activity_instances
        WHERE course_id = ? AND activity_id = ? AND group_number = 1
          AND COALESCE(active_rotation_mode, '') <> 'sandbox'
          ${existingAttemptCondition}
        LIMIT 1`,
      [courseId, activityId],
    );

    if (existingAttempt) {
      await conn.rollback();
      return res.status(409).json({ error: 'Groups already exist for this activity.' });
    }

    // For NON-tests, we require groups[]
    if (!isTest) {
      if (!Array.isArray(groups) || groups.length === 0) {
        await conn.rollback();
        return res.status(400).json({ error: 'groups are required for non-test activities' });
      }
    } else {
      // For TESTS, we require selectedStudentIds[]
      if (!Array.isArray(selectedStudentIds) || selectedStudentIds.length === 0) {
        await conn.rollback();
        return res.status(400).json({ error: 'selectedStudentIds are required for tests' });
      }
      if (!testStartAt || !(Number(testDurationMinutes) > 0)) {
        await conn.rollback();
        return res.status(400).json({ error: 'testStartAt and positive testDurationMinutes are required for tests' });
      }
    }

    // Normalize incoming testStartAt (ISO) -> MySQL DATETIME string
    let testStartForDb = null;
    let effectiveDuration = 0;

    if (isTest && testStartAt && Number(testDurationMinutes) > 0) {
      const d = new Date(testStartAt);
      if (!Number.isNaN(d.getTime())) {
        testStartForDb = d.toISOString().slice(0, 19).replace('T', ' ');
        effectiveDuration = Number(testDurationMinutes);
      }
    }

    // Not mentioned: due when the class's settings say.
    let assignmentDueForDb = isAssignment && assignmentDueAt === undefined
      ? (await classItem(conn, courseId, activityId)).due_at
      : null;
    if (isAssignment && assignmentDueAt) {
      const due = new Date(assignmentDueAt);
      if (Number.isNaN(due.getTime())) {
        await conn.rollback();
        return res.status(400).json({ error: 'Invalid assignmentDueAt' });
      }
      assignmentDueForDb = due.toISOString().slice(0, 19).replace('T', ' ');
    }

    // ✅ Compute total_groups from doc (used by BOTH tests and non-tests)
    let computedTotalGroups = 1;
    try {
      const lines = await loadActivitySourceLines(activityRow || {});
      computedTotalGroups = countQuestionGroups(lines);
    } catch (e) {
      console.warn('⚠️ setupMultipleGroupInstances: failed to compute total_groups; defaulting to 1', e);
      computedTotalGroups = 1;
    }

    // Clear the previous run's leftovers before numbering this one.
    //
    // Groups are numbered 1..N from scratch on every setup, so a class set up
    // once for 24 test-takers and again as 6 groups of 5 keeps 18 rows nobody
    // will ever open. They have no members, so they render on the roster as
    // groups whose students are unknown -- the empty cards an instructor then
    // has to delete by hand, one button at a time.
    //
    // The delete that used to live here removed every instance for the course
    // and activity, student work included, which is why it was commented out
    // rather than fixed. This one removes only instances that satisfy the
    // shared abandoned test -- no members, no responses, no drafts, never
    // submitted, never graded, no progress -- so it cannot reach anything a
    // student touched. The predicate is re-checked inside the DELETE, so a
    // group joined mid-setup survives.
    const prunedAbandoned = await deleteAbandonedInstances(conn, { courseId, activityId });
    if (prunedAbandoned) {
      console.log('[SETUP] pruned abandoned instances', { courseId, activityId, prunedAbandoned });
    }

    // Generate one code for all instances in this test run, if requested.
    const accessCode = isTest && requireAccessCode ? generateAccessCode() : null;

    async function insertInstance({ group_number }) {
      const [instanceResult] = await conn.query(
        `INSERT INTO activity_instances
           (course_id, activity_id, status, group_number, total_groups, completed_groups, progress_status,
            test_start_at, test_duration_minutes, locked_before_start, locked_after_end, assignment_due_at,
            test_focus_enforcement, active_rotation_mode, randomize_order, test_access_code)
         VALUES (?, ?, 'in_progress', ?, ?, 0, 'not_started', ?, ?, ?, ?, ?, ?, 'submit', ?, ?)`,
        [
          courseId,
          activityId,
          group_number,
          computedTotalGroups,
          isTest ? testStartForDb : null,
          isTest ? effectiveDuration : 0,
          isTest ? (lockedBeforeStart ? 1 : 0) : 0,
          isTest ? (lockedAfterEnd ? 1 : 0) : 0,
          isAssignment ? assignmentDueForDb : null,
          isTest && focusEnforcement ? 1 : 0,
          randomizeOrder ? 1 : 0,
          accessCode,
        ]
      );
      return instanceResult.insertId;
    }

    // ===== CREATE INSTANCES =====
    if (isTest) {
      for (let i = 0; i < selectedStudentIds.length; i++) {
        const student_id = Number(selectedStudentIds[i]);
        if (!student_id) continue;

        const instanceId = await insertInstance({ group_number: i + 1 });

        await conn.query(
          `INSERT INTO group_members (activity_instance_id, student_id, role)
           VALUES (?, ?, NULL)`,
          [instanceId, student_id]
        );

        await conn.query(
          `UPDATE activity_instances SET active_student_id = ? WHERE id = ?`,
          [student_id, instanceId]
        );
        setupTurns.push([instanceId, student_id]);
      }
    } else {
      for (let i = 0; i < groups.length; i++) {
        const group = groups[i];
        const group_number = i + 1;

        const instanceId = await insertInstance({ group_number });

        if (Array.isArray(group.members)) {
          for (const member of group.members) {
            if (!member.student_id) continue;

            const cleanRole =
              member.role && ['facilitator', 'analyst', 'qc', 'spokesperson'].includes(member.role)
                ? member.role
                : null;

            await conn.query(
              `INSERT INTO group_members (activity_instance_id, student_id, role)
               VALUES (?, ?, ?)`,
              [instanceId, member.student_id, cleanRole]
            );
          }
        }
      }
    }

    if (isTest) await storeItem(conn, courseId, activityId, { opens_at: testStartForDb, minutes: effectiveDuration });
    else if (isAssignment) await storeItem(conn, courseId, activityId, { due_at: assignmentDueForDb });

    await conn.commit();
    for (const [instanceId, studentId] of setupTurns) {
      recordTurnChange(req, instanceId, null, studentId, TURN_REASONS.GROUP_SETUP);
    }
    void recordAuditEvent('groups_formed', {
      req,
      courseId: Number(courseId),
      activityId: Number(activityId),
      details: {
        is_test: isTest,
        assignment_due_at: isAssignment ? assignmentDueForDb : null,
        test_focus_enforcement: isTest && !!focusEnforcement,
        total_groups: computedTotalGroups,
        instance_count: isTest ? selectedStudentIds.length : groups.length,
      },
    });
    return res.json({
      success: true,
      isTest,
      total_groups: computedTotalGroups,
      instance_count: isTest ? selectedStudentIds.length : groups.length,
      accessCode: accessCode || null,
    });
  } catch (err) {
    try { await conn.rollback(); } catch { }
    console.error('❌ Error setting up groups/tests:', err);

    return res.status(500).json({
      error: 'Failed to setup instances',
      details: err?.sqlMessage || err?.message || String(err),
      code: err?.code,
    });
  } finally {
    // ✅ always release lock + connection
    try { await conn.query(`SELECT RELEASE_LOCK(?)`, [lockName]); } catch { }
    conn.release();
  }
}



async function submitGroupResponses(req, res) {
  const instanceId = Number(req.params.instanceId);
  const studentId = Number(req.body?.studentId);
  const groupNum = Number(req.body?.groupNum);
  // An explicit zero is valid: it records AI feedback without making the
  // group wait for a retry. Only use one when the client omitted the setting.
  const requestedRetries = Number(req.body?.retriesRequired);
  const retriesRequired = Number.isFinite(requestedRetries)
    ? Math.max(0, requestedRetries)
    : 1;
  const forceOverride = !!req.body?.forceOverride;
  if (await rejectIfEnded(instanceId, res)) return;
  if (await rejectBeforeStart(req, res, instanceId)) return;

  const attempt = req.body?.attempt || {};
  const submissionString = String(attempt?.submissionString || '');
  const blocked = !!attempt?.blocked;
  const canAdvance = !!attempt?.canAdvance;
  const unanswered = Array.isArray(attempt?.unanswered) ? attempt.unanswered : [];
  const answers =
    attempt?.answers && typeof attempt.answers === 'object'
      ? attempt.answers
      : {};

  let emitPatch = null;
  const submitId = randomUUID();

  if (!instanceId || !studentId || !answers || typeof answers !== 'object') {
    return res.status(400).json({ error: 'Missing instanceId, studentId, or answers' });
  }
  if (!Number.isFinite(groupNum) || groupNum <= 0) {
    return res.status(400).json({ error: 'Missing/invalid groupNum' });
  }

  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();

    const normalizeStatus = (raw) => {
      const s = String(raw ?? '').trim().toLowerCase();
      if (s === 'complete' || s === 'completed') return 'complete';
      if (s === 'inprogress' || s === 'in_progress') return 'inprogress';
      return s || 'inprogress';
    };

    const [latestRows] = await conn.query(
      `SELECT r.question_id, r.response
       FROM responses r
       JOIN (
         SELECT question_id, MAX(id) AS max_id
         FROM responses
         WHERE activity_instance_id = ?
         GROUP BY question_id
       ) latest
         ON r.question_id = latest.question_id AND r.id = latest.max_id
       WHERE r.activity_instance_id = ?`,
      [instanceId, instanceId]
    );
    const latestByQid = new Map(
      latestRows.map((row) => [String(row.question_id || '').trim(), String(row.response ?? '')])
    );

    const groupIsComplete = normalizeStatus(latestByQid.get(`${groupNum}state`)) === 'complete';

    const submittedStatusEntries = Object.entries(answers).filter(([qidRaw]) => {
      const qid = String(qidRaw || '').trim();
      // Status rows are question-level completion markers such as 2aS or 12bS.
      // Do not require the numeric prefix to match the current group number here:
      // older/imported activities and visual-editor rewrites can legitimately
      // submit question ids whose prefix reflects the parsed question group, while
      // groupNum is the current navigation position. Requiring both to match made
      // accepted AI feedback save correctly but still leave the group blocked.
      return /^\d+[A-Za-z][A-Za-z0-9_]*S$/.test(qid);
    });

    const payloadEntries = [];
    const groupEntriesByBase = new Map();
    const passthroughEntries = [];

    for (const [qidRaw, valueRaw] of Object.entries(answers)) {
      const qid = String(qidRaw || '').trim();
      if (!qid) continue;

      // Group state is derived on the server from submitted question status rows.
      // Do not persist a client-computed `${groupNum}state` row.
      if (/^[0-9]+state$/i.test(qid)) continue;

      if (/^attempt:\d+$/i.test(qid)) {
        passthroughEntries.push([qid, valueRaw]);
        continue;
      }

      // Shared files are saved below, only when changed.
      if (isFileResponseKey(qid)) continue;

      const baseQid = getHistoryBaseQid(qid);
      if (!baseQid) {
        passthroughEntries.push([qid, valueRaw]);
        continue;
      }

      if (!groupEntriesByBase.has(baseQid)) {
        groupEntriesByBase.set(baseQid, { entries: [] });
      }

      groupEntriesByBase.get(baseQid).entries.push([qid, valueRaw]);
    }

    for (const [baseQid, group] of groupEntriesByBase.entries()) {
      const finalFeedbackEntries = group.entries.filter(([qid]) =>
        isFinalAiFeedbackEntry(qid, baseQid)
      );

      // An accepted answer can still be improved until the group has gone on.
      if (groupIsComplete && isAcceptedQuestionState(latestByQid, baseQid)) {
        payloadEntries.push(...finalFeedbackEntries);
        continue;
      }

      // A question has changed if ANY of its data entries differs from the
      // latest saved row -- the written answer, a code cell, output or a
      // table cell. Comparing only the written answer dropped code edits on
      // questions with both text and code, and drafts are cleared below, so
      // the edit was lost for everyone but the student's open browser.
      const anyDataChanged = group.entries
        .filter(([qid]) => !isFinalAiFeedbackEntry(qid, baseQid))
        .some(([qid, val]) => String(latestByQid.get(qid) ?? '') !== String(val ?? ''));

      if (!anyDataChanged) {
        payloadEntries.push(...finalFeedbackEntries);
        continue;
      }

      payloadEntries.push(...group.entries);
    }

    // ---- 1) insert only the questions that actually changed ----
    for (const [qidRaw, valueRaw] of payloadEntries) {
      const qid = String(qidRaw || '').trim();
      if (!qid) continue;

      const value = valueRaw == null ? '' : String(valueRaw);

      await appendResponse(conn, instanceId, submitId, qid, value, {
        type: 'text',
        answeredBy: studentId,
        allowEmpty: true,
      });
    }

    for (const [qidRaw, valueRaw] of passthroughEntries) {
      const qid = String(qidRaw || '').trim();
      if (!qid) continue;
      // Group-level code boxes ("1code1") are sent on every submit; record
      // them only when they changed so history shows real edits.
      if (/^\d+code\d+$/.test(qid) && latestByQid.get(qid) === String(valueRaw ?? '')) continue;

      await appendResponse(conn, instanceId, submitId, qid, valueRaw, {
        type: 'text',
        answeredBy: studentId,
        allowEmpty: true,
      });
    }

    await appendChangedFiles(conn, instanceId, submitId, answers, studentId);

    // ---- 1a) append one marker row for this attempt click ----
    await appendResponse(
      conn,
      instanceId,
      submitId,
      `attempt:${groupNum}`,
      JSON.stringify({
        kind: 'group_attempt',
        groupNum,
        blocked,
        canAdvance,
        forceOverride,
        retriesRequired,
        unanswered,
        submissionString,
      }),
      {
        type: 'text',
        answeredBy: studentId,
        allowEmpty: true,
      }
    );

    // forceOverride comes only from the explicit Continue button. The client
    // exposes that button once the configured retry allowance is exhausted;
    // therefore \retries{0} permits it on the first rejected submission.
    const shouldAdvance =
      !!forceOverride ||
      (
        submittedStatusEntries.length > 0 &&
        submittedStatusEntries.every(([, response]) => normalizeStatus(response) === 'complete')
      );

    // ---- 1b) always write the current group state for this attempt ----
    await appendResponse(
      conn,
      instanceId,
      submitId,
      `${groupNum}state`,
      shouldAdvance ? 'complete' : 'inprogress',
      {
        type: 'text',
        answeredBy: studentId,
        allowEmpty: true,
      }
    );

    // ---- 4) Recompute cached progress from DB state ----
    const [[meta]] = await conn.query(
      `SELECT ai.total_groups, ai.completed_groups, ai.active_rotation_mode,
              ${RUN_SOURCE}
       FROM ${RUN_SOURCE_FROM}
       WHERE ai.id = ?`,
      [instanceId]
    );
    const totalGroups = meta
      ? await syncTotalGroupsFromSource(conn, instanceId, meta, meta.total_groups)
      : 0;
    const activeRotationMode = normalizeActiveRotationMode(meta?.active_rotation_mode);

    const storedCompletedGroups = Math.max(0, Number(meta?.completed_groups ?? 0) || 0);
    let completedGroupsFromStates = 0;
    if (totalGroups > 0) {
      const [stateRows] = await conn.query(
        `SELECT r.question_id, r.response
   FROM responses r
   JOIN (
     SELECT question_id, MAX(id) AS max_id
     FROM responses
     WHERE activity_instance_id = ?
       AND question_id REGEXP '^[0-9]+state$'
     GROUP BY question_id
   ) latest
     ON r.question_id = latest.question_id AND r.id = latest.max_id
   WHERE r.activity_instance_id = ?`,
        [instanceId, instanceId]
      );

      const stateMap = new Map(
        stateRows.map(r => [String(r.question_id), String(r.response || '').toLowerCase()])
      );

      for (let i = 1; i <= totalGroups; i++) {
        if (stateMap.get(`${i}state`) === 'complete') completedGroupsFromStates++;
        else break; // sequential contract
      }
    }

    // activity_instances.completed_groups is the navigation source of truth.
    // The response-history state rows are useful for reconstructing progress,
    // but older live instances may be missing earlier Nstate rows. If this
    // submit was accepted, advance the DB source of truth at least through the
    // submitted group instead of letting an incomplete historical state chain
    // keep the group stuck forever.
    const acceptedCompletedGroups = shouldAdvance ? groupNum : 0;
    const completedGroups = Math.min(
      totalGroups > 0 ? totalGroups : Number.MAX_SAFE_INTEGER,
      Math.max(storedCompletedGroups, completedGroupsFromStates, acceptedCompletedGroups)
    );

    const progressStatus =
      totalGroups > 0 && completedGroups >= totalGroups ? 'completed' : 'in_progress';

    if (progressStatus === 'completed') {
      await conn.query(
        `UPDATE activity_instances
         SET completed_groups = ?, progress_status = ?, active_student_id = NULL
         WHERE id = ?`,
        [completedGroups, progressStatus, instanceId]
      );
    } else {
      await conn.query(
        `UPDATE activity_instances
         SET completed_groups = ?, progress_status = ?
         WHERE id = ?`,
        [completedGroups, progressStatus, instanceId]
      );
    }

    emitPatch = {
      completed_groups: completedGroups,
      progress_status: progressStatus,
      ...(progressStatus === 'completed' ? { activeStudentId: null } : {}),
    };
    // Turn changes are logged after commit so a rolled-back submit leaves no event.
    let turnChange = progressStatus === 'completed'
      ? [studentId, null, TURN_REASONS.CLEARED_ON_COMPLETION]
      : null;


    const shouldRotateActive =
      progressStatus !== 'completed' &&
      (
        activeRotationMode === 'submit' ||
        (activeRotationMode === 'group' && shouldAdvance)
      );

    // ---- 5) Rotate active student among connected members ----
    const [connected] = await conn.query(
      `SELECT student_id
       FROM group_members
       WHERE activity_instance_id = ? AND connected = TRUE`,
      [instanceId]
    );

    if (shouldRotateActive && connected.length > 0) {
      const eligible = connected.filter(m => Number(m.student_id) !== studentId);
      const pickFrom = eligible.length ? eligible : connected;
      const next = pickFrom[Math.floor(Math.random() * pickFrom.length)].student_id;

      await conn.query(
        `UPDATE activity_instances SET active_student_id = ? WHERE id = ?`,
        [next, instanceId]
      );
      turnChange = [studentId, next, TURN_REASONS.ROTATION_AFTER_SUBMIT];

      emitPatch = { ...(emitPatch || {}), activeStudentId: next };
    }

    await conn.commit();
    if (turnChange) recordTurnChange(req, instanceId, ...turnChange);
    recordActivity(instanceId, studentId, 'submits');

    // 🔥 NEW: clear drafts after successful submit
    await db.query(
      `DELETE FROM response_drafts
   WHERE activity_instance_id = ?`,
      [instanceId]
    );

    if (emitPatch) global.emitInstanceState?.(instanceId, emitPatch);

    void recordAuditEvent('group_submitted', {
      req,
      userId: studentId,
      activityInstanceId: instanceId,
      details: {
        group_num: groupNum,
        should_advance: shouldAdvance,
        retries_required: retriesRequired,
        blocked,
        can_advance: canAdvance,
      },
    });

    return res.json({
      success: true,
      completed_groups: completedGroups,
      progress_status: progressStatus,
      ...(emitPatch && Object.prototype.hasOwnProperty.call(emitPatch, 'activeStudentId')
        ? { activeStudentId: emitPatch.activeStudentId }
        : {}),

    });
  } catch (err) {
    await conn.rollback();
    console.error('❌ submitGroupResponses:', err);
    return res.status(500).json({ error: 'Failed to save responses' });
  } finally {
    conn.release();
  }
}




async function getInstanceGroups(req, res) {
  const { instanceId } = req.params;
  try {
    const [rows] = await db.query(
      `SELECT gm.student_id, gm.role, u.name AS student_name, u.email AS student_email
       FROM group_members gm
       JOIN users u ON gm.student_id = u.id
       WHERE gm.activity_instance_id = ?
       ORDER BY gm.role`,
      [instanceId]
    );

    const roleLabels = { qc: 'Quality Control' };

    res.json({
      groups: [{
        group_id: instanceId,
        group_number: 1,
        members: rows.map(r => ({
          student_id: r.student_id,
          name: r.student_name,
          email: r.student_email,
          role: roleLabels[r.role] || r.role
        }))
      }]
    });
  } catch (err) {
    console.error("❌ getInstanceGroups:", err);
    res.status(500).json({ error: 'Failed to fetch group' });
  }
}

async function getInstancesForActivityInCourse(req, res) {
  const { courseId, activityId } = req.params;
  try {
    await ensureTestFocusSchema();
    await ensureAssignmentDueSchema();
    await ensureEndedAtSchema();
      const [[course]] = await db.query(`SELECT name FROM courses WHERE id = ?`, [courseId]);
    const [[activity]] = await db.query(
      `SELECT title, is_test, sheet_url, source_type, content_text
         FROM pogil_activities WHERE id = ?`,
      [activityId],
    );

    const courseName = course?.name || 'Unknown Course';
    const activityTitle = activity?.title || '';

    // A test roster must not list instances that were never scheduled.
    //
    // setupMultipleGroupInstances already treats an unscheduled row as an
    // abandoned sandbox/preview placeholder rather than a student attempt --
    // that is exactly why it refuses to let one block setup. The roster has to
    // agree, otherwise the placeholder is listed beside the real group. It has
    // no group_members, so it renders as a group whose student is unknown.
    //
    // Uses the same derivation as setup (inferActivityTypeFromActivity over the
    // same columns, which this query already selected but never consulted), so
    // the two cannot disagree about what counts as a test.
    const rosterActivityType = await inferActivityTypeFromActivity(activity || {});
    const unscheduledPlaceholderFilter =
      rosterActivityType === 'test'
        ? 'AND test_start_at IS NOT NULL AND test_duration_minutes > 0'
        : '';

    // A Test Run opens a private sandbox instance for its author and takes the
    // next free group number to do it. That is not a group, and listing it
    // beside the real ones is how an author's own preview ends up looking like
    // a student's abandoned attempt.
    const sandboxFilter = "AND COALESCE(active_rotation_mode, '') <> 'sandbox'";

    const [instances] = await db.query(
	      `SELECT id AS instance_id,
	              group_number,
                active_rotation_mode,
	              active_student_id,
	              total_groups,
	              completed_groups,
	              progress_status,
	              section_timer_key,
	              section_timer_duration_minutes,
	              section_timer_started_at,
                section_timer_paused,
                section_timer_paused_at,
	              test_start_at,
              test_duration_minutes,
              test_reopen_until,
              test_focus_enforcement,
              submitted_at,
              assignment_due_at,
              submitted_late,
              graded_at,
              review_complete,
              reviewed_at,
              points_earned,
              points_possible,
              test_access_code,
              ended_at
       FROM activity_instances
       WHERE course_id = ? AND activity_id = ?
         AND COALESCE(group_number, 1) <> 0
         ${sandboxFilter}
         ${unscheduledPlaceholderFilter}
       ORDER BY group_number`,
      [courseId, activityId]
    );


    // Batch-fetch which instances have *any* saved work (drafts OR submitted
    // responses). Used to distinguish "not started" from "in progress" for
    // assignment instances whose progress_status is never updated by the
    // group-navigation flow.
    const instanceIds = instances.map((i) => i.instance_id);
    const hasResponsesSet = new Set();
    if (instanceIds.length > 0) {
      const [draftHits] = await db.query(
        `SELECT DISTINCT activity_instance_id
         FROM response_drafts
         WHERE activity_instance_id IN (?)`,
        [instanceIds]
      );
      const [respHits] = await db.query(
        `SELECT DISTINCT activity_instance_id
         FROM responses
         WHERE activity_instance_id IN (?)`,
        [instanceIds]
      );
      draftHits.forEach((r) => hasResponsesSet.add(Number(r.activity_instance_id)));
      respHits.forEach((r) => hasResponsesSet.add(Number(r.activity_instance_id)));
    }

    const groups = [];
    for (const inst of instances) {
      const [members] = await db.query(
        `SELECT gm.student_id,
                gm.role,
                u.name AS student_name,
                u.email AS student_email,
                gm.connected,
                CASE
                  WHEN gm.last_heartbeat IS NOT NULL
                   AND gm.last_heartbeat >= DATE_SUB(NOW(), INTERVAL ? SECOND)
                  THEN 1 ELSE 0
                END AS present
         FROM group_members gm
         JOIN users u ON gm.student_id = u.id
         WHERE gm.activity_instance_id = ?
         ORDER BY gm.role`,
        [PRESENCE_WINDOW_SEC, inst.instance_id]
      );
      const memberIds = new Set(members.map((m) => Number(m.student_id)));
      let activeId = inst.active_student_id == null ? null : Number(inst.active_student_id);
      const recentMembers = members.filter((member) => Number(member.present) === 1);

      // An ended run (Ended - incomplete) never gets a new active student.
      if (
        !inst.ended_at &&
        (!activeId ||
        !memberIds.has(activeId) ||
        !recentMembers.some((member) => Number(member.student_id) === activeId))
      ) {
        const fallback = recentMembers[0]?.student_id ?? null;

        if (fallback !== activeId) {
          await db.query(
            `UPDATE activity_instances SET active_student_id = ? WHERE id = ?`,
            [fallback, inst.instance_id]
          );
          recordTurnChange(
            req,
            inst.instance_id,
            activeId,
            fallback,
            activeId ? TURN_REASONS.ABSENT_REASSIGNED : TURN_REASONS.CLAIMED
          );
          activeId = fallback;
          global.emitInstanceState?.(inst.instance_id, { activeStudentId: activeId });

        }
      }

      const [submitCounts] = await db.query(
        `SELECT CAST(SUBSTRING_INDEX(question_id, ':', -1) AS UNSIGNED) AS question_group,
                COUNT(*) AS submit_count
         FROM responses
         WHERE activity_instance_id = ?
           AND question_id LIKE 'attempt:%'
         GROUP BY CAST(SUBSTRING_INDEX(question_id, ':', -1) AS UNSIGNED)
         ORDER BY question_group`,
        [inst.instance_id]
      );

      const groupSubmitCounts = {};
      submitCounts.forEach((row) => {
        if (!Number.isFinite(Number(row.question_group))) return;
        groupSubmitCounts[String(Number(row.question_group))] = Number(row.submit_count) || 0;
      });

      const roleLabels = { qc: 'Quality Control' };
      groups.push({
        instance_id: inst.instance_id,
        group_number: inst.group_number,
        active_rotation_mode: normalizeActiveRotationMode(inst.active_rotation_mode),
        active_student_id: activeId,

        // ✅ THE DB TRUTH FIELDS YOUR UI WANTS
	        total_groups: inst.total_groups,
	        completed_groups: inst.completed_groups,
	        progress_status: inst.progress_status,
	        ended_at: inst.ended_at,
	        section_timer_key: inst.section_timer_key,
	        section_timer_duration_minutes: inst.section_timer_duration_minutes,
	        section_timer_started_at: inst.section_timer_started_at,
          section_timer_paused: Number(inst.section_timer_paused) === 1,
          section_timer_paused_at: inst.section_timer_paused_at,

        // Optional convenience label for UI (derived *from* DB truth)
        // progress: progress,  // you can keep or delete this

        test_start_at: inst.test_start_at,
        test_duration_minutes: inst.test_duration_minutes,
        test_reopen_until: inst.test_reopen_until,
        test_focus_enforcement: Number(inst.test_focus_enforcement) === 1,
        submitted_at: inst.submitted_at,
        assignment_due_at: inst.assignment_due_at,
        submitted_late: Number(inst.submitted_late) === 1,
        graded_at: inst.graded_at,
        review_complete: inst.review_complete,
        reviewed_at: inst.reviewed_at,
        points_earned: inst.points_earned,
        points_possible: inst.points_possible,
        test_access_code: inst.test_access_code || null,
        has_responses: hasResponsesSet.has(Number(inst.instance_id)),
        group_submit_counts: groupSubmitCounts,
        members: members.map(m => ({
          student_id: m.student_id,
          name: m.student_name,
          email: m.student_email,
          role: roleLabels[m.role] || m.role,
          connected: Number(m.present) === 1
        }))
      });
    }

    res.json({ courseName, activityTitle, activityType: rosterActivityType, groups });
  } catch (err) {
    console.error("❌ getInstancesForActivityInCourse:", err);
    res.status(500).json({ error: 'Failed to fetch instances' });
  }
}

async function clearDemoActivityRoster(req, res) {
  const { courseId, activityId } = req.params;

  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();

    const [[courseRow]] = await conn.query(
      `SELECT COALESCE(pc.demo_mode, 0) AS demo_mode
         FROM courses c
         LEFT JOIN pogil_classes pc ON pc.id = c.class_id
        WHERE c.id = ?
        LIMIT 1`,
      [courseId]
    );

    if (!courseRow || Number(courseRow.demo_mode) !== 1) {
      await conn.rollback();
      return res.status(400).json({ error: 'This reset is only available for demo classes' });
    }

    const [instances] = await conn.query(
      `SELECT id
         FROM activity_instances
        WHERE course_id = ? AND activity_id = ?`,
      [courseId, activityId]
    );

    const instanceIds = instances.map((row) => Number(row.id)).filter(Number.isFinite);
    if (!instanceIds.length) {
      await conn.rollback();
      return res.json({ ok: true, clearedInstances: 0, clearedMembers: 0, clearedResponses: 0, clearedDrafts: 0 });
    }

    const [draftsDel] = await conn.query(
      `DELETE FROM response_drafts WHERE activity_instance_id IN (?)`,
      [instanceIds]
    );
    const [responsesDel] = await conn.query(
      `DELETE FROM responses WHERE activity_instance_id IN (?)`,
      [instanceIds]
    );
    const [membersDel] = await conn.query(
      `DELETE FROM group_members WHERE activity_instance_id IN (?)`,
      [instanceIds]
    );
    const [instancesDel] = await conn.query(
      `DELETE FROM activity_instances WHERE id IN (?)`,
      [instanceIds]
    );

    await conn.commit();

    return res.json({
      ok: true,
      clearedInstances: instancesDel.affectedRows || 0,
      clearedMembers: membersDel.affectedRows || 0,
      clearedResponses: responsesDel.affectedRows || 0,
      clearedDrafts: draftsDel.affectedRows || 0,
    });
  } catch (err) {
    try { await conn.rollback(); } catch {}
    console.error('❌ clearDemoActivityRoster:', err);
    return res.status(500).json({ error: 'Failed to clear demo activity roster' });
  } finally {
    conn.release();
  }
}

async function setTimerPauseForActivity(req, res) {
  const { courseId, activityId } = req.params;
  const paused = !!req.body?.paused;

  try {
    const [instances] = await db.query(
      `SELECT id, section_timer_paused AS wasPaused
       FROM activity_instances
       WHERE course_id = ? AND activity_id = ?`,
      [courseId, activityId]
    );

    if (!instances.length) {
      return res.json({ ok: true, paused, updated: 0 });
    }
    // Runs whose pause state actually changes, logged after the update.
    const changed = instances.filter((i) => (Number(i.wasPaused) === 1) !== paused).map((i) => i.id);

    if (paused) {
      await db.query(
        `UPDATE activity_instances
         SET section_timer_paused = 1,
             section_timer_paused_at = COALESCE(section_timer_paused_at, UTC_TIMESTAMP())
         WHERE course_id = ? AND activity_id = ?`,
        [courseId, activityId]
      );
    } else {
      await db.query(
        `UPDATE activity_instances
         SET section_timer_started_at = CASE
               WHEN section_timer_paused = 1
                AND section_timer_paused_at IS NOT NULL
                AND section_timer_started_at IS NOT NULL
               THEN DATE_ADD(
                 section_timer_started_at,
                 INTERVAL TIMESTAMPDIFF(SECOND, section_timer_paused_at, UTC_TIMESTAMP()) SECOND
               )
               ELSE section_timer_started_at
             END,
             section_timer_paused = 0,
             section_timer_paused_at = NULL
         WHERE course_id = ? AND activity_id = ?`,
        [courseId, activityId]
      );
    }

    for (const id of changed) recordPauseChange(req, id, paused);

    const [updatedRows] = await db.query(
      `SELECT id,
              section_timer_started_at,
              section_timer_paused,
              section_timer_paused_at
       FROM activity_instances
       WHERE course_id = ? AND activity_id = ?`,
      [courseId, activityId]
    );

    updatedRows.forEach((inst) => {
      global.emitInstanceState?.(Number(inst.id), {
        section_timer_started_at: inst.section_timer_started_at,
        section_timer_paused: Number(inst.section_timer_paused) === 1 ? 1 : 0,
        section_timer_paused_at: inst.section_timer_paused_at,
      });
    });

    res.json({ ok: true, paused, updated: instances.length });
  } catch (err) {
    console.error('❌ setTimerPauseForActivity:', err);
    res.status(500).json({ error: 'Failed to update timer pause state' });
  }
}

async function setActiveRotationModeForActivity(req, res) {
  const { courseId, activityId } = req.params;
  const mode = normalizeActiveRotationMode(req.body?.mode);

  try {
    const [result] = await db.query(
      `UPDATE activity_instances
       SET active_rotation_mode = ?
       WHERE course_id = ? AND activity_id = ?
         AND COALESCE(active_rotation_mode, '') <> 'sandbox'`,
      [mode, courseId, activityId]
    );

    res.json({ ok: true, mode, updated: result.affectedRows || 0 });
  } catch (err) {
    console.error('❌ setActiveRotationModeForActivity:', err);
    res.status(500).json({ error: 'Failed to update active rotation mode' });
  }
}

// NEW route: GET /api/responses/:instanceId
async function getInstanceResponses(req, res) {
  const { instanceId } = req.params;

  try {
    const [submittedRows] = await db.query(
      `SELECT r.question_id, r.response, r.response_type
       FROM responses r
       JOIN (
         SELECT question_id, MAX(id) AS max_id
         FROM responses
         WHERE activity_instance_id = ?
         GROUP BY question_id
       ) latest
         ON r.question_id = latest.question_id AND r.id = latest.max_id
       WHERE r.activity_instance_id = ?`,
      [instanceId, instanceId]
    );

    const [draftRows] = await db.query(
      `SELECT question_id, response, response_type
       FROM response_drafts
       WHERE activity_instance_id = ?`,
      [instanceId]
    );

    const responses = {};

    for (const row of submittedRows) {
      responses[row.question_id] = {
        response: row.response,
        type: row.response_type
      };
    }

    for (const row of draftRows) {
      responses[row.question_id] = {
        response: row.response,
        type: row.response_type
      };
    }

    res.json(responses);
  } catch (err) {
    console.error("❌ getInstanceResponses error:", err);
    res.status(500).json({ error: 'Failed to fetch responses' });
  }
}

async function refreshTotalGroups(req, res) {
  const { instanceId } = req.params;

  try {
    // 1) Look up the activity source for this instance
    const [[row]] = await db.query(
      `SELECT ai.activity_id, ${RUN_SOURCE} FROM ${RUN_SOURCE_FROM} WHERE ai.id = ?`,
      [instanceId]
    );

    if (!row) {
      return res.status(404).json({ error: 'Activity instance not found' });
    }

    const lines = await loadActivitySourceLines(row);

    const groupCount = countQuestionGroups(lines);

    const activityType = inferActivityTypeFromLines(lines, {
      fallbackIsTest: Number(row.is_test) === 1,
    });
    const isTest = activityType === 'test';

    await db.query(
      `UPDATE activity_instances
       SET total_groups = ?
       WHERE id = ?`,
      [groupCount, instanceId]
    );

    // Keep the legacy flag aligned with the current document type.
    await db.query(
      `UPDATE pogil_activities
       SET is_test = ?
       WHERE id = ?`,
      [isTest ? 1 : 0, row.activity_id]
    );

    return res.json({ success: true, groupCount, isTest, activityType });
  } catch (err) {
    console.error('❌ refreshTotalGroups:', err);
    return res.status(500).json({ error: 'Failed to refresh total_groups' });
  }
}

// POST /api/activity-instances/:instanceId/test-settings
// Body: { testStartAt, testDurationMinutes }
async function updateTestSettings(req, res) {
  const { instanceId } = req.params;
  const { testStartAt, testDurationMinutes } = req.body || {};

  if (!instanceId) return res.status(400).json({ error: 'Missing instanceId' });

  const minutes = Number(testDurationMinutes);
  if (!testStartAt || !Number.isFinite(minutes) || minutes <= 0) {
    return res.status(400).json({ error: 'testStartAt and positive testDurationMinutes required' });
  }

  const d = new Date(testStartAt);
  if (Number.isNaN(d.getTime())) {
    return res.status(400).json({ error: 'Invalid testStartAt' });
  }

  // Store as UTC datetime string for MySQL
  const startForDb = d.toISOString().slice(0, 19).replace('T', ' ');

  try {
    // Optional: wipe reopen window when you change the base window
    await db.query(
      `UPDATE activity_instances
       SET test_start_at = ?,
           test_duration_minutes = ?,
           test_reopen_until = NULL
       WHERE id = ?`,
      [startForDb, minutes, instanceId]
    );
    // A page waiting for the start counts down to the new one.
    global.emitInstanceState?.(Number(instanceId), {
      test_start_at: startForDb, test_duration_minutes: minutes, test_reopen_until: null,
    });

    return res.json({ ok: true });
  } catch (err) {
    console.error('❌ updateTestSettings error:', err);
    return res.status(500).json({ error: 'Failed to update test settings' });
  }
}

// NEW: Reopen a timed test for an instance
async function reopenInstance(req, res) {
  const { instanceId } = req.params;
  // Accept either minutes (relative) or reopenUntil (absolute ISO datetime)
  const { minutes, reopenUntil: reopenUntilIso } = req.body || {};

  if (!instanceId) {
    return res.status(400).json({ error: 'Missing instanceId' });
  }

  try {
    const [[instance]] = await db.query(
      `SELECT test_start_at, test_duration_minutes, test_reopen_until, submitted_at,
              graded_at, points_earned, points_possible
       FROM activity_instances
       WHERE id = ?`,
      [instanceId]
    );

    if (!instance) {
      return res.status(404).json({ error: 'Instance not found' });
    }

    if (!instance.test_start_at || !instance.test_duration_minutes) {
      return res.status(400).json({ error: 'Not a timed test instance' });
    }

    // Determine the new reopen-until value
    let reopenUntil;
    if (reopenUntilIso) {
      reopenUntil = new Date(reopenUntilIso);
      if (isNaN(reopenUntil.getTime())) {
        return res.status(400).json({ error: 'Invalid reopenUntil datetime' });
      }
    } else {
      const extendMinutes =
        minutes && minutes > 0 ? minutes : instance.test_duration_minutes;
      reopenUntil = new Date(Date.now() + extendMinutes * 60000);
    }

    const reopenUntilDb = reopenUntil.toISOString().slice(0, 19).replace('T', ' ');

    // If submitted: clear submission + grading so student can resubmit.
    // Answers in `responses` table are intentionally kept.
    const wasSubmitted = !!instance.submitted_at;
    if (wasSubmitted) {
      await db.query(
        `UPDATE activity_instances
         SET test_reopen_until = ?,
             test_code_entered_at = NULL,
             submitted_at      = NULL,
             graded_at         = NULL,
             points_earned     = NULL,
             points_possible   = NULL
         WHERE id = ?`,
        [reopenUntilDb, instanceId]
      );
      global.emitInstanceState?.(instanceId, {
        test_reopen_until: reopenUntilDb,
        code_entered: false,
        submitted_at: null,
        graded_at: null,
        points_earned: null,
        points_possible: null,
      });
    } else {
      await db.query(
        `UPDATE activity_instances
         SET test_reopen_until = ?
         WHERE id = ?`,
        [reopenUntilDb, instanceId]
      );
      global.emitInstanceState?.(instanceId, { test_reopen_until: reopenUntilDb });
    }

    return res.json({ ok: true, test_reopen_until: reopenUntil, wasSubmitted });
  } catch (err) {
    console.error('❌ reopenInstance error:', err);
    return res.status(500).json({ error: 'Failed to reopen test.' });
  }
}

// Update assignment due date for one instance; optionally reopen a submitted assignment.
async function updateAssignmentDueAt(req, res) {
  const { instanceId } = req.params;
  const { assignmentDueAt, reopen } = req.body || {};

  if (!instanceId) return res.status(400).json({ error: 'Missing instanceId' });
  if (!assignmentDueAt) return res.status(400).json({ error: 'Missing assignmentDueAt' });

  const due = new Date(assignmentDueAt);
  if (isNaN(due.getTime())) return res.status(400).json({ error: 'Invalid assignmentDueAt' });

  try {
    await ensureAssignmentDueSchema();
    const dueDb = due.toISOString().slice(0, 19).replace('T', ' ');

    if (reopen) {
      await db.query(
        `UPDATE activity_instances
         SET assignment_due_at = ?,
             submitted_at      = NULL,
             graded_at         = NULL,
             points_earned     = NULL,
             points_possible   = NULL
         WHERE id = ?`,
        [dueDb, instanceId]
      );
      global.emitInstanceState?.(instanceId, {
        assignment_due_at: dueDb,
        submitted_at: null,
        graded_at: null,
        points_earned: null,
        points_possible: null,
      });
    } else {
      await db.query(
        `UPDATE activity_instances SET assignment_due_at = ? WHERE id = ?`,
        [dueDb, instanceId]
      );
      global.emitInstanceState?.(instanceId, { assignment_due_at: dueDb });
    }

    return res.json({ ok: true, assignment_due_at: dueDb });
  } catch (err) {
    console.error('❌ updateAssignmentDueAt error:', err);
    return res.status(500).json({ error: 'Failed to update due date.' });
  }
}

// Helper: flatten Google doc into trimmed lines (same as you already do)
async function loadTestQuestionsForInstance(instanceId) {
  const [[row]] = await db.query(
    `SELECT ai.activity_id, ${RUN_SOURCE} FROM ${RUN_SOURCE_FROM} WHERE ai.id = ?`,
    [instanceId]
  );

  if (!row) throw new Error(`Activity instance ${instanceId} not found`);
  const lines = await loadActivitySourceLines(row);

  const questions = [];
  let current = null;

  for (const raw of lines) {
    const line = raw.trim();
    let qIndex = 0;
    // New question
    // New question: \question{...} or \question[name]{...}
    if (/^\\question(?:\[[^\]\n{}]*\])?\{/.test(line)) {
      if (current) questions.push(current);

      const m = line.match(/^\\question(?:\[[^\]\n{}]*\])?\{([\s\S]*?)\}\s*$/);
      const qText = m ? m[1].trim() : ''; // if multi-paragraph, you'll append later
      current = { id: null, text: qText, scores: {} };
      continue;
    }

    // Skip question groups entirely
    if (/^\\questiongroup\{/.test(line)) {
      continue;
    }


    // Score tag
    if (line.startsWith('\\score') && current) {
      const m = line.match(/^\\score\{([^}]*)\}/);
      console.log('SCORE LINE for Q', qIndex, 'RAW=', line, 'PARSED=', m?.[1]);

      if (m) {
        current.scores = parseScoreSpec(m[1]);
      }
      continue;
    }

    // Accumulate extra lines into question text (optional)
    if (current) {
      // Stop at end markers if you want; but keeping it simple:
      if (!line.startsWith('\\end')) {
        current.text = current.text ? (current.text + ' ' + line) : line;
      }
      continue;
    }
  }

  if (current) questions.push(current);
  return questions;
}

async function getBaseQidsFirstSeen(conn, instanceId) {
  const [all] = await conn.query(
    `SELECT id, question_id
     FROM responses
     WHERE activity_instance_id = ?
     ORDER BY id ASC`,
    [instanceId]
  );

  const isBaseCandidate = (qidRaw) => {
    const qid = String(qidRaw || '').trim();
    if (!qid) return false;

    // global keys
    if (qid === 'testTotalScore' || qid === 'testMaxScore' || qid === 'testSummary') return false;

    // artifacts written by submit/regrade
    if (/CodeScore$/i.test(qid)) return false;
    if (/RunScore$/i.test(qid)) return false;
    if (/ResponseScore$/i.test(qid)) return false;
    if (/CodeFeedback$/i.test(qid)) return false;
    if (/RunFeedback$/i.test(qid)) return false;
    if (/ResponseFeedback$/i.test(qid)) return false;
    if (/Output$/i.test(qid)) return false;

    // code cell answers: 1code1, 2acode2, etc.
    if (/code\d+$/i.test(qid)) return false;

    // per-question / per-group state markers (your collaborative flow)
    if (/^\d+state$/i.test(qid)) return false;
    if (/^[0-9]+[a-zA-Z]S$/i.test(qid)) return false;

    return true;
  };

  const firstSeen = new Map();
  for (const r of all) {
    const qid = String(r.question_id || '').trim();
    if (!isBaseCandidate(qid)) continue;
    if (!firstSeen.has(qid)) firstSeen.set(qid, r.id);
  }

  return [...firstSeen.entries()]
    .sort((a, b) => a[1] - b[1])
    .map(([qid]) => qid);
}



// Practice checks for one question: how many there have been, their feedback,
// and the answer snapshot + result of the latest one (to skip re-grading an
// unchanged answer).
const PRACTICE_RESULT_SUFFIXES = ['CodeScore', 'CodeFeedback', 'RunScore', 'RunFeedback', 'ResponseScore', 'ResponseFeedback'];

async function loadPracticeHistory(conn, instanceId, baseId, isAnswerKey) {
  const [scoreRows] = await conn.query(
    `SELECT question_id, response, submit_id
       FROM responses
      WHERE activity_instance_id = ? AND question_id IN (?)
      ORDER BY id`,
    [instanceId, PRACTICE_RESULT_SUFFIXES.map((suffix) => `${baseId}${suffix}`)]
  );
  if (!scoreRows.length) return { attemptNumber: 1, priorFeedback: [], last: null };

  const submitIds = [...new Set(scoreRows.map((row) => row.submit_id))];
  const lastSubmitId = submitIds[submitIds.length - 1];
  const priorFeedback = scoreRows
    .filter((row) => /Feedback$/.test(row.question_id) && String(row.response || '').trim())
    .map((row) => row.response);

  const result = {};
  for (const row of scoreRows) {
    if (row.submit_id === lastSubmitId) result[row.question_id.slice(baseId.length)] = row.response;
  }

  const [answerRows] = await conn.query(
    `SELECT question_id, response FROM responses
      WHERE activity_instance_id = ? AND submit_id = ?`,
    [instanceId, lastSubmitId]
  );
  const snapshot = {};
  for (const row of answerRows) {
    if (isAnswerKey(row.question_id) && String(row.response || '').trim()) {
      snapshot[row.question_id] = String(row.response);
    }
  }

  return { attemptNumber: submitIds.length + 1, priorFeedback, last: { result, snapshot } };
}

function sameAnswerSnapshot(a, b) {
  const aKeys = Object.keys(a);
  return aKeys.length === Object.keys(b).length && aKeys.every((key) => a[key] === b[key]);
}

async function submitTest(req, res) {
  const { instanceId } = req.params;
  const { studentId, answers, questions = [], regrade = false, practice = false, qid: checkQid = null } = req.body || {};
  const isRegrade = regrade === true;
  const submitId = randomUUID();

  if (!instanceId || !answers || (!studentId && !isRegrade)) {
    return res.status(400).json({ error: 'Missing instanceId, studentId, or answers' });
  }

  console.log('[SUBMIT_TEST] ENTER', {
    instanceId,
    isRegrade,
    studentId,
    qCount: Array.isArray(questions) ? questions.length : 0,
    aCount: answers ? Object.keys(answers).length : 0,
    t: new Date().toISOString(),
  });

  // ✅ Regrade: instructor/root/creator only
  if (isRegrade) {
    const role = req.user?.role;
    const ok = role === 'instructor' || role === 'root' || role === 'creator';
    if (!ok) return res.status(403).json({ error: 'Forbidden (regrade requires instructor)' });
  }
  if (await rejectBeforeStart(req, res, instanceId)) return;

  const lockName = `submitTest:${instanceId}`;
  await ensureAssignmentDueSchema();
  const conn = await db.getConnection();

  try {
    // ✅ Serialize grading for this instanceId
    const [[lockRow]] = await conn.query(`SELECT GET_LOCK(?, 5) AS got`, [lockName]);
    if (!lockRow?.got) {
      return res.status(409).json({
        error: 'This test is currently being submitted/graded by someone else. Try again in a moment.',
      });
    }

    await conn.beginTransaction();

    let resolvedStudentId = Number(studentId) || null;
    let ownerSource = resolvedStudentId ? 'request' : null;

    if (!resolvedStudentId) {
      const resolved = await resolveTestOwnerStudentId(conn, instanceId, req.user?.id || null);
      resolvedStudentId = resolved.studentId;
      ownerSource = resolved.source;

      if (!resolvedStudentId) {
        await conn.rollback();
        return res.status(400).json({
          error:
            resolved.reason === 'ambiguous'
              ? 'Cannot determine which student owns this test attempt.'
              : 'Cannot determine which student owns this test attempt.',
        });
      }
    }

    const [[sourceRow]] = await conn.query(
      `SELECT ${RUN_SOURCE} FROM ${RUN_SOURCE_FROM} WHERE ai.id = ?`,
      [instanceId]
    );
    const sourceLines = sourceRow ? await loadActivitySourceLines(sourceRow) : [];
    const parsedQuestions = parseTestQuestionsFromLines(sourceLines);
    const parsedByName = new Map(parsedQuestions.map((pq) => [pq.name, pq]));
    const gradingFiles = buildGradingFiles(parseStarterFiles(sourceLines), answers);

    // Practice checks grade without submitting. Only honored for activities
    // authored as \mode{practice}, so a test cannot be checked early.
    const isPractice = practice === true && !isRegrade;
    if (isPractice && inferAuthoredModeFromLines(sourceLines) !== 'practice') {
      await conn.rollback();
      return res.status(400).json({ error: 'This activity is not in practice mode.' });
    }

    let totalEarnedPoints = 0;
    let totalMaxPoints = 0;
    const questionResults = [];

    // -------- grade each question --------
    for (const [index, q] of questions.entries()) {
      // Your client sends {qid, questionText, ...}
      const baseId = q.qid || q.id;
      if (!baseId) {
        console.error('❌ submitTest: question missing qid/id:', q);
        continue;
      }

      if (isPractice && checkQid && baseId !== checkQid) continue;

      const text = q.questionText || q.text || '';
      const scores = normalizeScoreBands(q.scores || {});
      // Match the source question by name. Matching by position went wrong
      // when a question sat outside a group: the page leaves it out of the list
      // it sends, so every later answer key was read from the wrong question.
      const sourceQuestion = parsedByName.get(baseId) || parsedQuestions[index] || {};
      const multipleChoice = sourceQuestion.multipleChoice || null;
      const isMultipleChoice = Array.isArray(multipleChoice?.choices) && multipleChoice.choices.length >= 2;
      const isMultipleSelect = multipleChoice?.selectionMode === 'multiple';

      const bucketPoints = (bucket) => {
        if (!bucket) return 0;
        if (typeof bucket === 'number') return bucket;
        if (typeof bucket === 'object' && typeof bucket.points === 'number') return bucket.points;
        return 0;
      };

      const maxCodePts = bucketPoints(scores.code);
      const maxRunPts = bucketPoints(scores.output);
      const maxRespPts = bucketPoints(scores.response);

      // Snapshot artifacts from `answers`
      const written = String(answers[baseId] || '').trim();

      // --- code cells ---
      const codeCells = [];
      // old style: 2acode1
      const rxOld = new RegExp(`^${escapeRegExp(baseId)}code(\\d+)$`, 'i');
      // new style: 2a-code-1 (if you ever use it)
      const rxNew = new RegExp(`^${escapeRegExp(baseId)}-code-(\\d+)$`, 'i');

      for (const [key, value] of Object.entries(answers)) {
        if (!value || !String(value).trim()) continue;
        let m = String(key).match(rxOld);
        if (!m) m = String(key).match(rxNew);
        if (!m) continue;

        const n = m[1];
        codeCells.push({
          qid: key,                 // store exact response key
          code: String(value),
          lang: 'cpp',              // you’re currently forcing cpp; fine for now
          label: `code ${n}`,
        });
      }

      // --- output snapshot ---
      let outputText = '';
      const outputPrefix = (baseId + 'output').toLowerCase();
      for (const [key, value] of Object.entries(answers)) {
        const lowerKey = String(key).toLowerCase();
        if (lowerKey === outputPrefix || lowerKey.startsWith(outputPrefix)) {
          outputText = String(value || '').trim();
          break;
        }
      }

      const tableRx = new RegExp(`^${escapeRegExp(baseId)}table\\d+cell\\d+_\\d+$`);

      let practiceContext = null;
      if (isPractice) {
        const outputKey = `${baseId}Output`;
        const isAnswerKey = (key) =>
          key === baseId || key === outputKey || rxOld.test(key) || rxNew.test(key) || tableRx.test(key);
        const history = await loadPracticeHistory(conn, instanceId, baseId, isAnswerKey);

        const snapshot = {};
        if (written) snapshot[baseId] = written;
        for (const cell of codeCells) snapshot[cell.qid] = cell.code;
        if (outputText) snapshot[outputKey] = outputText;
        for (const [key, value] of Object.entries(answers)) {
          if (tableRx.test(String(key)) && String(value).trim()) snapshot[key] = String(value);
        }

        // Unchanged since the last check: return that result, no AI call.
        // A blank zero or a failed grade ("⚠ AI grading ...") is not reused.
        const r = history.last?.result || {};
        const feedbacks = ['CodeFeedback', 'RunFeedback', 'ResponseFeedback'].map((k) => String(r[k] || '').trim());
        const lastFailed = feedbacks.some((f) => f.startsWith('⚠ AI grading'));
        const lastWasGraded = !lastFailed && (
          feedbacks.some(Boolean) ||
          (Number(r.CodeScore) || 0) + (Number(r.RunScore) || 0) + (Number(r.ResponseScore) || 0) >=
            maxCodePts + maxRunPts + maxRespPts);
        // Edited code files are not part of the snapshot, so a check after
        // changing only a file must not reuse the old result.
        const filesInPlay = maxCodePts + maxRunPts > 0 && gradingFiles.some((f) => f.edited);
        if (history.last && lastWasGraded && !filesInPlay && sameAnswerSnapshot(snapshot, history.last.snapshot)) {
          const cached = {
            qid: baseId,
            maxCodePts,
            maxRunPts,
            maxRespPts,
            codeScore: Number(r.CodeScore) || 0,
            runScore: Number(r.RunScore) || 0,
            responseScore: Number(r.ResponseScore) || 0,
            codeFeedback: r.CodeFeedback || '',
            runFeedback: r.RunFeedback || '',
            responseFeedback: r.ResponseFeedback || '',
            unchanged: true,
          };
          totalEarnedPoints += cached.codeScore + cached.runScore + cached.responseScore;
          totalMaxPoints += maxCodePts + maxRunPts + maxRespPts;
          questionResults.push(cached);
          continue;
        }

        practiceContext = {
          attemptNumber: history.attemptNumber,
          priorFeedback: history.priorFeedback,
          feedbackPrompt: sourceQuestion.feedbackPrompt || '',
        };
      }

      // Persist raw artifacts
      await appendResponse(conn, instanceId, submitId, baseId, written, {
        type: 'text',
        answeredBy: studentId
      });

      for (const cell of codeCells) {
        await appendResponse(conn, instanceId, submitId, cell.qid, cell.code, {
          type: 'code',
          answeredBy: studentId
        });
      }

      if (outputText) {
        await appendResponse(conn, instanceId, submitId, `${baseId}Output`, outputText, {
          type: 'run_output',
          answeredBy: studentId
        });
      }

      // Persist individual table cell values so they survive the draft-clear on submit
      const allAnsKeys = Object.keys(answers);
      const tableAnsKeys = allAnsKeys.filter(k => tableRx.test(String(k)));
      console.log('[TABLE_DEBUG] qid=%s allKeys=%j tableMatches=%j', baseId, allAnsKeys, tableAnsKeys);
      for (const [key, value] of Object.entries(answers)) {
        if (tableRx.test(String(key)) && String(value).trim()) {
          console.log('[TABLE_DEBUG] saving cell key=%s val=%j', key, String(value));
          await appendResponse(conn, instanceId, submitId, key, String(value), {
            type: 'text',
            answeredBy: resolvedStudentId,
          });
        }
      }

      console.log('[SUBMIT_TEST] artifacts', {
        baseId,
        writtenPresent: !!written,
        codeCellsCount: codeCells.length,
        hasOutput: !!outputText,
        maxCodePts,
        maxRunPts,
        maxRespPts,
      });

      const selectedChoice = String(answers[baseId] || '').trim();

      let codeScore = 0;
      let codeFeedback = '';
      let runScore = 0;
      let runFeedback = '';
      let responseScore = 0;
      let responseFeedback = '';
      let aiTokens = ''; // "used/limit" when the AI grader ran

      const shouldUseAiGrader =
        maxCodePts > 0 ||
        maxRunPts > 0 ||
        (!isMultipleChoice && maxRespPts > 0);

      if (shouldUseAiGrader) {
        const gradingScores = isMultipleChoice
          ? {
              ...scores,
              response: {
                ...(scores.response || {}),
                points: 0,
              },
            }
          : scores;

        const graded = await gradeTestQuestion({
          questionText: text,
          scores: gradingScores,
          // The client sends the table and the written answer together when a
          // question asks for both; `written` alone is just the text box.
          responseText: String(q.responseText || '').trim() || written,
          codeCells,
          outputText,
          rubric: gradingScores,
          practice: practiceContext,
          supportingFiles: maxCodePts + maxRunPts > 0 ? gradingFiles : [],
          instanceId: Number(instanceId),
        });

        codeScore = graded.codeScore || 0;
        codeFeedback = graded.codeFeedback || '';
        runScore = graded.runScore || 0;
        runFeedback = graded.runFeedback || '';
        responseScore = graded.responseScore || 0;
        responseFeedback = graded.responseFeedback || '';
        aiTokens = graded.aiTokens ? `${graded.aiTokens.used}/${graded.aiTokens.limit}` : '';
      }

      if (isMultipleChoice && !isMultipleSelect) {
        if (maxRespPts > 0) {
          if (multipleChoice?.hasChoiceScores) {
            const selected = multipleChoice.choices.find((choice) => choice.value === selectedChoice);
            responseScore = Number(selected?.points || 0);
            responseFeedback = !selected
              ? 'No answer was selected.'
              : isPractice
                ? (responseScore >= maxRespPts ? '' : 'Not quite — look at the choices again and try once more.')
                : `Selected answer earned ${responseScore}/${maxRespPts} points.`;
          } else {
            const correctAnswer = String(multipleChoice?.correctAnswer || '').trim();
            if (!correctAnswer) {
              responseScore = 0;
              responseFeedback = 'This multiple-choice question is missing a correct answer, so it cannot be graded as a test item.';
            } else {
              const isCorrect = selectedChoice === correctAnswer;
              responseScore = isCorrect ? maxRespPts : 0;
              responseFeedback = isCorrect
                ? ''
                : isPractice
                  ? 'Not quite — look at the choices again and try once more.'
                  : 'Selected answer does not match the correct choice.';
            }
          }
        } else {
          responseScore = 0;
          responseFeedback = '';
        }

        // Practice: the score above is exact; a wrong pick gets an AI-written
        // directed question instead of just "not quite" (fixed text if it fails).
        if (isPractice && selectedChoice && maxRespPts > 0 && responseScore < maxRespPts) {
          const fullCredit = multipleChoice?.hasChoiceScores
            ? (multipleChoice.choices || [])
                .filter((choice) => Number(choice?.points) === Number(maxRespPts))
                .map((choice) => choice.value)
                .join(' or ')
            : String(multipleChoice?.correctAnswer || '').trim();
          const hint = await practiceMultipleChoiceHint({
            questionText: text,
            choices: (multipleChoice.choices || []).map((choice) => choice.value),
            selected: selectedChoice,
            correctAnswer: fullCredit,
            practice: practiceContext,
            instanceId: Number(instanceId),
          });
          if (hint) responseFeedback = hint;
        }
      }

      const earned =
        (codeScore || 0) + (runScore || 0) + (responseScore || 0);
      const maxPts = maxCodePts + maxRunPts + maxRespPts;

      // After a test is submitted, incorrect or partially-correct work should
      // teach from the result. Use the activity's own answer key or sample;
      // do not ask the grader to invent a "correct" solution.
      // Practice never reveals the answer; it scaffolds instead.
      if (!isPractice && maxPts > 0 && earned < maxPts) {
        const reference = getTestReferenceAnswer(sourceQuestion, maxRespPts);
        if (reference) {
          if (maxRespPts > 0) {
            responseFeedback = appendReferenceAnswer(
              responseFeedback,
              reference.label,
              reference.answer,
            );
          } else if (maxCodePts > 0) {
            codeFeedback = appendReferenceAnswer(
              codeFeedback,
              reference.label,
              reference.answer,
            );
          } else if (maxRunPts > 0) {
            runFeedback = appendReferenceAnswer(
              runFeedback,
              reference.label,
              reference.answer,
            );
          }
        }
      }

      totalEarnedPoints += earned;
      totalMaxPoints += maxPts;

      questionResults.push({
        qid: baseId,
        maxCodePts,
        maxRunPts,
        maxRespPts,
        codeScore: codeScore || 0,
        runScore: runScore || 0,
        responseScore: responseScore || 0,
        codeFeedback: codeFeedback || '',
        runFeedback: runFeedback || '',
        responseFeedback: responseFeedback || '',
      });

      // Store per-band grading outputs (all as text)
      await appendResponse(conn, instanceId, submitId, `${baseId}CodeScore`, codeScore, {
        type: 'text',
        answeredBy: resolvedStudentId,
        allowEmpty: true,
      });
      await appendResponse(conn, instanceId, submitId, `${baseId}CodeFeedback`, codeFeedback, {
        type: 'text',
        answeredBy: resolvedStudentId,
        allowEmpty: true,
      });

      await appendResponse(conn, instanceId, submitId, `${baseId}RunScore`, runScore, {
        type: 'text',
        answeredBy: resolvedStudentId,
        allowEmpty: true,
      });

      await appendResponse(conn, instanceId, submitId, `${baseId}RunFeedback`, runFeedback, {
        type: 'text',
        answeredBy: resolvedStudentId,
        allowEmpty: true,
      });

      await appendResponse(conn, instanceId, submitId, `${baseId}ResponseScore`, responseScore, {
        type: 'text',
        answeredBy: resolvedStudentId,
        allowEmpty: true,
      });

      await appendResponse(conn, instanceId, submitId, `${baseId}ResponseFeedback`, responseFeedback, {
        type: 'text',
        answeredBy: resolvedStudentId,
        allowEmpty: true,
      });

      // AI output tokens used / GRADING_TOKENS, shown to instructors.
      if (aiTokens) {
        await appendResponse(conn, instanceId, submitId, `${baseId}AiTokens`, aiTokens, {
          type: 'text',
          answeredBy: resolvedStudentId,
        });
      }

    }


    if (isPractice) {
      await appendChangedFiles(conn, instanceId, submitId, answers, resolvedStudentId);
      await conn.commit();
      return res.json({
        ok: true,
        practice: true,
        earned: totalEarnedPoints,
        max: totalMaxPoints,
        questions: questionResults,
      });
    }

    // -------- summary --------
    const lines = [];
    for (const qr of questionResults) {
      const {
        qid,
        maxCodePts = 0, maxRunPts = 0, maxRespPts = 0,
        codeScore = 0, runScore = 0, responseScore = 0,
        codeFeedback = '', runFeedback = '', responseFeedback = '',
      } = qr;

      const qMax = maxCodePts + maxRunPts + maxRespPts;
      const qScore = codeScore + runScore + responseScore;

      lines.push(`Question ${qid} – Total ${qScore}/${qMax}`);

      const bandParts = [];
      if (maxCodePts > 0) bandParts.push(`Code ${codeScore}/${maxCodePts}`);
      if (maxRunPts > 0) bandParts.push(`Run ${runScore}/${maxRunPts}`);
      if (maxRespPts > 0) bandParts.push(`Response ${responseScore}/${maxRespPts}`);
      if (bandParts.length) lines.push(`  ${bandParts.join(' · ')}`);

      if (maxCodePts > 0 && codeScore < maxCodePts && codeFeedback) {
        lines.push(`  Code feedback: ${codeFeedback}`);
      }
      if (maxRunPts > 0 && runScore < maxRunPts && runFeedback) {
        lines.push(`  Run feedback: ${runFeedback}`);
      }
      if (maxRespPts > 0 && responseScore < maxRespPts && responseFeedback) {
        lines.push(`  Response feedback: ${responseFeedback}`);
      }

      lines.push('');
    }

    lines.push(`Overall: ${totalEarnedPoints}/${totalMaxPoints}`);
    if (isRegrade) lines.push(`(Regraded at ${new Date().toISOString()})`);

    const summaryText = lines.join('\n');

    // Every edited file in a test is part of the submission.
    if (!isRegrade) {
      await appendChangedFiles(conn, instanceId, submitId, answers, resolvedStudentId);
    }

    // Test summary
    await appendResponse(conn, instanceId, submitId, 'testTotalScore', totalEarnedPoints, {
      type: 'text',
      answeredBy: resolvedStudentId,
      allowEmpty: true,
    });
    await appendResponse(conn, instanceId, submitId, 'testMaxScore', totalMaxPoints, {
      type: 'text',
      answeredBy: resolvedStudentId,
      allowEmpty: true,
    });
    await appendResponse(conn, instanceId, submitId, 'testSummary', summaryText, {
      type: 'text',
      answeredBy: resolvedStudentId,
      allowEmpty: true,
    });

    // ✅ Update activity_instances:
    // - On first submit: set submitted_at + submitted_by_user_id if missing
    // - On regrade: DO NOT touch submitted_at or submitted_by_user_id
    if (isRegrade) {
      await conn.query(
        `
        UPDATE activity_instances
        SET
          points_earned    = ?,
          points_possible  = ?,
          graded_at        = UTC_TIMESTAMP(),
          submitted_by_user_id = COALESCE(submitted_by_user_id, ?)
        WHERE id = ?
        `,
        [totalEarnedPoints, totalMaxPoints, resolvedStudentId, instanceId]
      );
    } else {
      await conn.query(
        `
        UPDATE activity_instances
        SET
          points_earned    = ?,
          points_possible  = ?,
          progress_status  = 'completed',
          submitted_at     = COALESCE(submitted_at, UTC_TIMESTAMP()),
          submitted_late   = CASE
                               WHEN assignment_due_at IS NOT NULL AND UTC_TIMESTAMP() > assignment_due_at THEN 1
                               ELSE 0
                             END,
          graded_at        = UTC_TIMESTAMP(),
          submitted_by_user_id = COALESCE(submitted_by_user_id, ?)
        WHERE id = ?
        `,
        [totalEarnedPoints, totalMaxPoints, resolvedStudentId, instanceId]
      );
    }

    global.emitInstanceState?.(Number(instanceId), {
      points_earned: totalEarnedPoints,
      points_possible: totalMaxPoints,
      progress_status: 'completed',
    });

    await conn.commit();

    // clear drafts after successful submit/regrade
    await db.query(
      `DELETE FROM response_drafts
   WHERE activity_instance_id = ?`,
      [instanceId]
    );

    global.emitInstanceState?.(Number(instanceId), {
      points_earned: totalEarnedPoints,
      points_possible: totalMaxPoints,
      progress_status: 'completed',
    });

    console.log('[SUBMIT_TEST] EXIT OK', {
      instanceId,
      isRegrade,
      studentId: resolvedStudentId,
      ownerSource,
      totalEarnedPoints,
      totalMaxPoints,
    });

    return res.json({
      ok: true,
      earned: totalEarnedPoints,
      max: totalMaxPoints,
      questions: questionResults,
      summary: summaryText,
      regrade: isRegrade,
    });
  } catch (err) {
    try { await conn.rollback(); } catch { }
    console.error('❌ submitTest failed:', err);
    return res.status(500).json({ error: 'submit-test failed' });
  } finally {
    try { await conn.query(`SELECT RELEASE_LOCK(?)`, [lockName]); } catch { }
    conn.release();
  }
}

async function recomputeTestTotals(req, res) {
  const { instanceId } = req.params;

  const role = req.user?.role;
  const ok = role === 'instructor' || role === 'root' || role === 'creator';
  if (!ok) return res.status(403).json({ error: 'Forbidden' });

  const conn = await db.getConnection();
  const submitId = randomUUID();
  const lockName = `recomputeTestTotals:${instanceId}`;


  try {
    const [[lockRow]] = await conn.query(`SELECT GET_LOCK(?, 5) AS got`, [lockName]);
    if (!lockRow?.got) {
      return res.status(409).json({
        error: 'This test is currently being recomputed by someone else. Try again in a moment.',
      });
    }
    await conn.beginTransaction();

    // 1) Pick an answer owner (must be non-null)
    const [[inst]] = await conn.query(
      `SELECT submitted_by_user_id, points_possible
       FROM activity_instances
       WHERE id = ?`,
      [instanceId]
    );

    if (!inst) {
      await conn.rollback();
      return res.status(404).json({ error: 'Instance not found' });
    }

    let answererId = inst.submitted_by_user_id;

    if (!answererId) {
      const [[m]] = await conn.query(
        `SELECT student_id
         FROM group_members
         WHERE activity_instance_id = ?
         ORDER BY id ASC
         LIMIT 1`,
        [instanceId]
      );
      answererId = m?.student_id || req.user?.id || null;
    }

    if (!answererId) {
      await conn.rollback();
      return res.status(400).json({ error: 'Cannot determine answered_by_user_id for totals' });
    }

    // 2) Load latest responses
    const [rows] = await conn.query(
      `SELECT r.question_id, r.response, r.response_type
   FROM responses r
   JOIN (
     SELECT question_id, MAX(id) AS max_id
     FROM responses
     WHERE activity_instance_id = ?
     GROUP BY question_id
   ) latest
     ON r.question_id = latest.question_id AND r.id = latest.max_id
   WHERE r.activity_instance_id = ?`,
      [instanceId, instanceId]
    );

    // Also load response_drafts — instructor score overrides land here via bulk-save.
    // Drafts take precedence over the responses table (same merge logic as getInstanceResponses).
    const [draftRows] = await conn.query(
      `SELECT question_id, response
       FROM response_drafts
       WHERE activity_instance_id = ?`,
      [instanceId]
    );

    const map = Object.create(null);
    for (const r of rows) map[r.question_id] = r.response;
    // Overlay drafts (instructor overrides win)
    for (const d of draftRows) {
      if (d.response !== null && d.response !== undefined) {
        map[d.question_id] = d.response;
      }
    }

    // 3) Sum scores
    const baseQids = new Set();
    for (const k of Object.keys(map)) {
      const m = String(k).match(/^(\d+[a-z]+)(CodeScore|RunScore|ResponseScore)$/);
      if (m) baseQids.add(m[1]);
    }

    let earned = 0;
    for (const qid of baseQids) {
      const c = Number(map[`${qid}CodeScore`] || 0) || 0;
      const r = Number(map[`${qid}RunScore`] || 0) || 0;
      const t = Number(map[`${qid}ResponseScore`] || 0) || 0;
      earned += (c + r + t);
    }

    const possible = Number(inst.points_possible || 0) || 0;

    // 4) Update cached totals on activity_instances
    await conn.query(
      `UPDATE activity_instances
       SET points_earned = ?,
           graded_at = UTC_TIMESTAMP()
       WHERE id = ?`,
      [earned, instanceId]
    );

    // 5) Mirror totals into responses table (optional, but you’re doing it)
    await appendResponse(conn, instanceId, submitId, 'testTotalScore', String(earned), {
      type: 'text',
      answeredBy: answererId,
      allowEmpty: true,
    });

    await appendResponse(conn, instanceId, submitId, 'testMaxScore', String(possible), {
      type: 'text',
      answeredBy: answererId,
      allowEmpty: true,
    });

    await conn.commit();
    global.emitInstanceState?.(Number(instanceId), {
      points_earned: earned,
      points_possible: possible,
      // don’t lie about graded_at: DB sets it; this is fine as “changed now”
    });


    return res.json({ ok: true, earned, possible });
  } catch (e) {
    try { await conn.rollback(); } catch { }
    console.error('recomputeTestTotals failed:', e);
    return res.status(500).json({ error: 'recompute failed' });
  } finally {
    try { await conn.query(`SELECT RELEASE_LOCK(?)`, [lockName]); } catch { }
    conn.release();
  }
}

// Reopen a run that was ended because everyone left (Ended - incomplete).
// The group can then claim the turn and continue where they stopped.
async function reopenEndedInstance(req, res) {
  const instanceId = Number(req.params.instanceId);
  const role = req.user?.role;
  if (role !== 'instructor' && role !== 'root' && role !== 'creator') {
    return res.status(403).json({ error: 'Forbidden' });
  }
  if (!instanceId) return res.status(400).json({ error: 'Missing instanceId' });
  // How long the group has to come back before auto-end may end it again.
  const minutes = Number(req.body?.minutes);
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 10080) {
    return res.status(400).json({ error: 'Enter a whole number of minutes from 1 to 10080 (7 days).' });
  }

  try {
    await ensureEndedAtSchema();
    const [[inst]] = await db.query(
      'SELECT course_id AS courseId, ended_at FROM activity_instances WHERE id = ?',
      [instanceId]
    );
    if (!inst) return res.status(404).json({ error: 'Activity instance not found' });
    const allowed = req.user.course_role || (await filterAccessibleCourses(db, req.user, [inst.courseId])).length;
    if (!allowed) return res.status(403).json({ error: 'No access to this course' });
    if (!inst.ended_at) return res.json({ ok: true, reopened: false });

    // Record the reopen before clearing ended_at: the auto-end timer reads
    // this event (and its minutes) to leave the run open for that long, so it
    // is not ended again in the moment between the two writes.
    await recordAuditEvent('activity_reopened', { req, activityInstanceId: instanceId, details: { minutes } });
    await db.query('UPDATE activity_instances SET ended_at = NULL WHERE id = ?', [instanceId]);
    global.emitInstanceState?.(instanceId, { ended_at: null });
    return res.json({ ok: true, reopened: true, minutes });
  } catch (err) {
    console.error('❌ reopenEndedInstance:', err);
    return res.status(500).json({ error: 'Failed to reopen the activity' });
  }
}

async function markTestReviewed(req, res) {
  const { instanceId } = req.params;
  const role = req.user?.role;
  if (role !== 'instructor' && role !== 'root' && role !== 'creator') {
    return res.status(403).json({ error: 'Forbidden' });
  }

  try {
    const [[instance]] = await db.query(
      `SELECT submitted_at FROM activity_instances WHERE id = ?`,
      [instanceId],
    );
    if (!instance) return res.status(404).json({ error: 'Activity instance not found' });
    if (!instance.submitted_at) return res.status(400).json({ error: 'A test must be submitted before it can be reviewed.' });

    await db.query(
      `UPDATE activity_instances
       SET review_complete = 1,
           reviewed_at = UTC_TIMESTAMP()
       WHERE id = ?`,
      [instanceId],
    );

    global.emitInstanceState?.(Number(instanceId), {
      review_complete: 1,
      reviewed_at: toDbNowString(),
    });
    return res.json({ ok: true, review_complete: 1 });
  } catch (err) {
    console.error('markTestReviewed failed:', err);
    return res.status(500).json({ error: 'Could not mark this test as reviewed.' });
  }
}

async function getInstanceResponseHistory(req, res) {
  const { instanceId } = req.params;

  try {
    const [rows] = await db.query(
      `SELECT
         r.id,
         r.submit_id,
         r.question_id,
         r.response_type,
         r.response,
         r.answered_by_user_id,
         r.submitted_at,
         r.updated_at
       FROM responses r
       WHERE r.activity_instance_id = ?
       ORDER BY r.id ASC`,
      [instanceId]
    );

    res.json({ rows });
  } catch (err) {
    console.error('❌ getInstanceResponseHistory error:', err);
    res.status(500).json({ error: 'Failed to fetch response history' });
  }
}

// Export it as part of the module
async function forceAdvanceQuestionGroup(req, res) {
  const instanceId = Number(req.params.instanceId);
  if (!instanceId) return res.status(400).json({ error: 'Missing instanceId' });
  if (await rejectIfEnded(instanceId, res)) return;

  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();

    const [[inst]] = await conn.query(
      `SELECT id, completed_groups, total_groups, progress_status, active_student_id,
              COALESCE(active_rotation_mode, '') AS active_rotation_mode
         FROM activity_instances WHERE id = ? FOR UPDATE`,
      [instanceId]
    );
    if (!inst) {
      await conn.rollback();
      return res.status(404).json({ error: 'Instance not found' });
    }
    if (inst.active_rotation_mode === 'sandbox') {
      await conn.rollback();
      return res.status(400).json({ error: 'Cannot force-advance a sandbox instance' });
    }

    const current = Math.max(0, Number(inst.completed_groups) || 0);
    const total   = Number(inst.total_groups) || 0;

    if (total > 0 && current >= total) {
      await conn.rollback();
      return res.status(409).json({ error: 'Group is already on the last question group' });
    }

    const next           = current + 1;
    const nowComplete    = total > 0 && next >= total;
    const progressStatus = nowComplete ? 'completed' : 'in_progress';

    if (nowComplete) {
      await conn.query(
        `UPDATE activity_instances
            SET completed_groups = ?, progress_status = ?, active_student_id = NULL
          WHERE id = ?`,
        [next, progressStatus, instanceId]
      );
    } else {
      await conn.query(
        `UPDATE activity_instances
            SET completed_groups = ?, progress_status = ?
          WHERE id = ?`,
        [next, progressStatus, instanceId]
      );
    }

    await conn.commit();

    // Research instrumentation: an instructor-caused transition, never a
    // student or AI outcome. Whether the group was blocked by the AI at this
    // moment is reconstructed from the response trace.
    recordInstructorForceAdvance(req, instanceId, {
      groupNum: next,
      totalGroups: total,
      completedActivity: nowComplete,
      activeStudentId: inst.active_student_id == null ? null : Number(inst.active_student_id),
    });
    if (nowComplete) {
      recordTurnChange(req, instanceId, inst.active_student_id, null, TURN_REASONS.CLEARED_ON_COMPLETION);
    }

    const patch = {
      completed_groups: next,
      progress_status:  progressStatus,
      ...(nowComplete ? { activeStudentId: null } : {}),
    };
    global.emitInstanceState?.(instanceId, patch);

    return res.json({ ok: true, completed_groups: next, progress_status: progressStatus });
  } catch (err) {
    try { await conn.rollback(); } catch { /* ignore */ }
    console.error('❌ forceAdvanceQuestionGroup:', err);
    return res.status(500).json({ error: 'Failed to advance question group', details: err?.message });
  } finally {
    conn.release();
  }
}


async function verifyAccessCode(req, res) {
  const { instanceId } = req.params;
  const { code } = req.body || {};
  if (!code || typeof code !== 'string') {
    return res.status(400).json({ error: 'code is required' });
  }
  try {
      const [[instance]] = await db.query(
      `SELECT test_access_code FROM activity_instances WHERE id = ?`,
      [instanceId]
    );
    if (!instance) return res.status(404).json({ error: 'Instance not found' });
    if (!instance.test_access_code) {
      // No code required for this instance — treat as verified.
      return res.json({ ok: true });
    }
    if (code.trim().toUpperCase() !== instance.test_access_code.toUpperCase()) {
      return res.status(403).json({ error: 'Incorrect access code.' });
    }
    // From now on the server gives this run's questions out (runClosedReason).
    if (!isStaff(req.user)) {
      await db.query(
        `UPDATE activity_instances SET test_code_entered_at = COALESCE(test_code_entered_at, UTC_TIMESTAMP()) WHERE id = ?`,
        [instanceId]
      );
    }
    return res.json({ ok: true });
  } catch (err) {
    console.error('verifyAccessCode error:', err);
    return res.status(500).json({ error: 'Server error' });
  }
}

module.exports = {
  recordClientActivity,
  recordLeave,
  reopenEndedInstance,
  clearResponsesForInstance,
  resetPracticeAttempt,
  recordTestFocusLoss,
  deleteActivityInstance,
  getParsedActivityDoc,
  createActivityInstance,
  ensureDemoInstance,
  ensureActivitySandboxInstance,
  getActivityInstanceById,
  verifyAccessCode,
  getEnrolledStudents,
  recordHeartbeat,
  getActiveStudent,
  rotateActiveStudent,
  forceAdvanceQuestionGroup,
  setupMultipleGroupInstances,
  submitGroupResponses,
  getInstanceGroups,
  getInstancesForActivityInCourse,
  clearDemoActivityRoster,
  setTimerPauseForActivity,
  setActiveRotationModeForActivity,
  getInstanceResponses,
  refreshTotalGroups,
  reopenInstance,
  updateAssignmentDueAt,
  submitTest,
  updateTestSettings,
  recomputeTestTotals,
  markTestReviewed,
  getInstanceResponseHistory,
  parseScoreSpec,
};
