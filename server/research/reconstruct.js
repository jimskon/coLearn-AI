'use strict';

// Rebuilds what happened in one group's activity run from the raw trace.
// Pure functions: no database access, so every rule here is unit-tested.
// Definitions are documented in docs/research-statistics.md; keep them in sync.
//
// Trace conventions (see server/activity_instances/controller.js):
// - A group submit is the set of `responses` rows sharing a submit_id that
//   includes a "<groupNum>state" row ('complete' = the group advanced).
// - "attempt:<groupNum>" (JSON) records forceOverride (the Continue button) and
//   `unanswered` tags: "1a (AI)" / "1b (needs revision)" = sent back by the AI.
// - "<qid>FM" = AI decision on written answers ('accepted' | 'needsRevision');
//   "<qid>CodeAccepted" = 'true' | 'false' for code questions.
// - Answer rows ("<qid>", "<qid>code<n>") are appended only when changed.
// - audit_log 'active_student_changed' {from, to, reason} and
//   'instructor_force_advance' {groupNum} (recorded from Phase 2 onward).

const text = require('./text');
const { pauseIntervals, activeWithin, pausedWithin } = require('./pauses');
const { awayIntervals, mergeIntervals } = require('./presence');

const DEFAULT_OPTIONS = Object.freeze({
  // Gaps between activity points longer than this count only up to this much
  // toward time on task (default 10 minutes).
  idleThresholdMs: 10 * 60 * 1000,
  // An intervention "after inactivity" follows at least this long with no
  // submit or turn change (default 3 minutes).
  interventionInactivityMs: 3 * 60 * 1000,
  // An intervention "after repeated failed attempts" follows at least this
  // many consecutive sent-back submits for the current question group.
  interventionRejectionStreak: 2,
  // Instructor rotations closer together than this are one intervention
  // (an instructor clicking rotate repeatedly to reach a particular student).
  rotationBurstMs: 10 * 1000,
  // In-class window. Work after class (students reopening the run to review or
  // change answers) is not in-class work and is set aside. The class session
  // ends at the last activity before the first gap longer than sessionBreakMs,
  // and never later than maxSessionMs after the session starts.
  sessionBreakMs: 30 * 60 * 1000,
  maxSessionMs: 60 * 60 * 1000,
});

const STATE_KEY = /^(\d+)state$/;
const ATTEMPT_KEY = /^attempt:(\d+)$/;
const SENT_BACK_TAG = /^(\S+) \((?:AI|needs revision)\)$/;
const EVAL_ERROR_TAG = /^(\S+) \(evaluation error\)$/;

function parseJson(value) {
  try {
    return JSON.parse(String(value ?? ''));
  } catch {
    return null;
  }
}

function asText(value) {
  return value == null ? '' : String(value);
}

// Time on task between start and end. Excluded time (instructor pauses, and
// periods when no student was in the activity) is removed first; then each gap between consecutive
// activity points (and the ends) counts only up to the idle threshold.
function cappedSpan(startAt, endAt, points, idleThresholdMs, pauses = []) {
  if (startAt == null || endAt == null || endAt < startAt) return null;
  const inside = points.filter((t) => t > startAt && t < endAt).sort((a, b) => a - b);
  const marks = [startAt, ...inside, endAt];
  let total = 0;
  for (let i = 1; i < marks.length; i += 1) {
    const gap = marks[i] - marks[i - 1] - pausedWithin(pauses, marks[i - 1], marks[i], endAt);
    total += Math.min(gap, idleThresholdMs);
  }
  return total;
}

/** Group submits, in order. Rows that are not part of a group submit are ignored. */
function buildSubmits(rows) {
  const bySubmit = new Map();
  for (const row of rows) {
    const key = row.submitId || `row:${row.id}`;
    if (!bySubmit.has(key)) bySubmit.set(key, []);
    bySubmit.get(key).push(row);
  }

  const submits = [];
  for (const [submitId, group] of bySubmit) {
    const stateRow = group.find((r) => STATE_KEY.test(r.questionId));
    if (!stateRow) continue;
    const attemptRow = group.find((r) => ATTEMPT_KEY.test(r.questionId));
    const attempt = parseJson(attemptRow?.response) || {};
    const unanswered = Array.isArray(attempt.unanswered) ? attempt.unanswered.map(String) : [];

    const byKey = new Map();
    for (const r of group) if (!byKey.has(r.questionId)) byKey.set(r.questionId, r);

    submits.push({
      submitId,
      firstRowId: Math.min(...group.map((r) => r.id)),
      at: Math.min(...group.map((r) => r.at)),
      userId: stateRow.userId,
      groupNum: Number(STATE_KEY.exec(stateRow.questionId)[1]),
      advanced: String(stateRow.response || '').trim().toLowerCase() === 'complete',
      forceOverride: !!attempt.forceOverride,
      retriesRequired: Number.isFinite(Number(attempt.retriesRequired)) ? Number(attempt.retriesRequired) : null,
      sentBack: unanswered.map((u) => SENT_BACK_TAG.exec(u)?.[1]).filter(Boolean),
      evalErrors: unanswered.map((u) => EVAL_ERROR_TAG.exec(u)?.[1]).filter(Boolean),
      byKey,
    });
  }
  return submits.sort((a, b) => a.firstRowId - b.firstRowId);
}

function decisionFor(qid, submit) {
  if (submit.sentBack.includes(qid)) return 'rejected';
  const fm = asText(submit.byKey.get(`${qid}FM`)?.response).trim();
  if (fm === 'needsRevision') return 'rejected';
  if (fm === 'accepted') return 'accepted';
  const code = asText(submit.byKey.get(`${qid}CodeAccepted`)?.response).trim().toLowerCase();
  if (code === 'false') return 'rejected';
  if (code === 'true') return 'accepted';
  return null; // not evaluated in this submit
}

function answerSnapshot(qid, submit) {
  const codeKey = new RegExp(`^${qid}code(\\d+)$`);
  let answerText = null;
  const cells = [];
  let output = null;
  for (const [key, row] of submit.byKey) {
    if (key === qid) answerText = asText(row.response);
    else if (codeKey.test(key)) cells.push([Number(codeKey.exec(key)[1]), asText(row.response)]);
    else if (key === `${qid}output` || key === `${qid}Output`) output = asText(row.response);
  }
  if (answerText == null && !cells.length) return null;
  cells.sort((a, b) => a[0] - b[0]);
  return {
    text: answerText,
    code: cells.length ? cells.map(([, c]) => c).join('\n') : null,
    output,
  };
}

function compareVersions(before, after, hasCode) {
  const combined = (v) => [v.text, v.code].filter((x) => x != null).join('\n');
  const a = combined(before);
  const b = combined(after);
  const edit = text.editDistance(a, b);
  const norm = text.normalizedEditDistance(a, b);
  const lines = hasCode && (before.code != null || after.code != null)
    ? text.lineChanges(before.code ?? '', after.code ?? '')
    : text.lineChanges(a, b);
  return {
    charsBefore: text.charCount(a),
    charsAfter: text.charCount(b),
    charDelta: text.charCount(b) - text.charCount(a),
    wordsBefore: text.wordCount(a),
    wordsAfter: text.wordCount(b),
    editDistance: edit.distance,
    normalizedEditDistance: norm.value,
    editDistanceApproximate: edit.approximate,
    linesAdded: lines.linesAdded,
    linesRemoved: lines.linesRemoved,
    outputChanged:
      before.output != null && after.output != null ? before.output !== after.output : null,
  };
}

/**
 * @param {object} input
 * @param {{id:number, startAt:number|null}} input.instance
 * @param {Array<{studentId:number, isStudent:boolean}>} input.members
 * @param {Array<{id, submitId, questionId, response, userId, at}>} input.rows  (at = epoch ms)
 * @param {Array<{id, type, at, userId, details}>} input.events
 * @param {number[]} input.slices  start (epoch ms) of each 10-second slice with activity
 * @param {{questions: Map}} input.meta  from shared/activityResearchMeta.cjs
 */
// Turn changes that show a student acting or arriving. The others are logged
// when the system notices something (a stale heartbeat, a finished activity,
// groups being formed), possibly long after anyone was there, so they are not
// activity: counting them credited groups with time after they had left.
const ACTIVITY_TURN_REASONS = new Set(['claimed', 'solo_join', 'rotation_after_submit', 'instructor_rotate']);

// The in-class session of a run. Activity points from the session start are
// split wherever nothing happened for longer than sessionBreakMs; the class
// session is the first stretch that contains a group submit (an earlier
// stretch with no submit, such as a student opening the activity before class,
// is not the session). It ends at that stretch's last activity, or at the last
// activity within maxSessionMs of the start if the stretch runs longer.
// Everything after the end is after-class work.
function inClassWindow({ submits, turnEvents, forceAdvances, slices, endedAt }, opts) {
  const points = activityPointsOf(submits, slices, turnEvents, forceAdvances, endedAt);
  const firstSubmitAt = submits[0]?.at ?? null;
  const fullTurnData = turnEvents.length > 0 && (firstSubmitAt == null || turnEvents[0].at <= firstSubmitAt);
  const firstStart = fullTurnData ? turnEvents[0].at : (points[0] ?? null);
  if (firstStart == null) return { startAt: null, endAt: null, endReason: null, startMoved: false };

  const marks = [firstStart, ...points.filter((t) => t > firstStart)];
  const stretches = [[marks[0]]];
  for (let i = 1; i < marks.length; i += 1) {
    if (marks[i] - marks[i - 1] > opts.sessionBreakMs) stretches.push([marks[i]]);
    else stretches[stretches.length - 1].push(marks[i]);
  }
  let index = stretches.findIndex((st) => submits.some((s) => s.at >= st[0] && s.at <= st[st.length - 1]));
  if (index < 0) index = 0;
  const stretch = stretches[index];
  const startAt = index === 0 ? firstStart : stretch[0];
  const limitAt = startAt + opts.maxSessionMs;
  const lastAt = stretch[stretch.length - 1];
  if (lastAt > limitAt) {
    const within = stretch.filter((t) => t <= limitAt);
    return { startAt, endAt: within[within.length - 1] ?? startAt, endReason: 'max_session', startMoved: index > 0 };
  }
  return {
    startAt,
    endAt: lastAt,
    endReason: index < stretches.length - 1 ? 'break' : 'last_activity',
    startMoved: index > 0,
  };
}

function activityPointsOf(submits, slices, turnEvents, forceAdvances, endedAt) {
  return [
    ...submits.map((s) => s.at),
    // After a run is ended (Ended - incomplete), students may still open it and
    // try code in their Local Sandbox; that is not activity time.
    ...slices.filter((t) => endedAt == null || t <= endedAt),
    ...turnEvents.filter((e) => ACTIVITY_TURN_REASONS.has(e.details?.reason)).map((e) => e.at),
    ...forceAdvances.map((e) => e.at),
  ].sort((a, b) => a - b);
}

function reconstructInstance(input) {
  const opts = { ...DEFAULT_OPTIONS, ...(input.options || {}) };
  const { instance, rows = [], events = [], slices = [] } = input;
  const submits = buildSubmits([...rows].sort((a, b) => a.id - b.id));
  const sortedEvents = [...events].sort((a, b) => a.at - b.at || a.id - b.id);
  const window = inClassWindow({
    submits,
    turnEvents: sortedEvents.filter((e) => e.type === 'active_student_changed'),
    forceAdvances: sortedEvents.filter((e) => e.type === 'instructor_force_advance'),
    slices,
    endedAt: instance?.endedAt ?? null,
  }, opts);

  const endAt = window.endAt;
  const lateSubmits = endAt == null ? [] : submits.filter((s) => s.at > endAt);
  const lateIds = new Set(lateSubmits.map((s) => s.submitId));
  const inClass = (t) => endAt == null || t <= endAt;
  const rec = reconstructWithin({
    ...input,
    rows: rows.filter((r) => !lateIds.has(r.submitId || `row:${r.id}`) && inClass(r.at)),
    events: events.filter((e) => inClass(e.at)),
    slices: slices.filter(inClass),
  }, opts, window);
  rec.inClass = {
    startAt: window.startAt,
    endAt,
    // 'last_activity' (nothing later), 'break' (later work after a long gap),
    // or 'max_session' (activity went past the longest class session).
    endReason: window.endReason,
    startMoved: window.startMoved,
    afterClassSubmits: lateSubmits.length,
    afterClassActivity: endAt != null && (
      lateSubmits.length > 0 ||
      slices.some((t) => t > endAt && (instance?.endedAt == null || t <= instance.endedAt)) ||
      events.some((e) => e.at > endAt && (
        e.type === 'instructor_force_advance' ||
        (e.type === 'active_student_changed' && ACTIVITY_TURN_REASONS.has(e.details?.reason))
      ))
    ),
  };
  return rec;
}

// Reconstruction of the in-class part of a run (inputs already cut to the window).
function reconstructWithin({ instance, members = [], rows = [], events = [], slices = [], meta }, opts, window) {
  const sortedRows = [...rows].sort((a, b) => a.id - b.id);
  const submits = buildSubmits(sortedRows);
  const sortedEvents = [...events].sort((a, b) => a.at - b.at || a.id - b.id);
  const turnEvents = sortedEvents.filter((e) => e.type === 'active_student_changed');
  const pauses = pauseIntervals(sortedEvents);
  const forceAdvances = sortedEvents.filter((e) => e.type === 'instructor_force_advance');
  const studentIds = new Set(members.filter((m) => m.isStudent).map((m) => m.studentId));

  const endedAt = instance?.endedAt ?? null;
  const activityPoints = activityPointsOf(submits, slices, turnEvents, forceAdvances, endedAt);

  // Time no student was in the activity (from arrival/leave events), merged
  // with instructor pauses: neither is ever counted as time spent.
  const firstStudentActivityAt = Math.min(submits[0]?.at ?? Infinity, slices.length ? Math.min(...slices) : Infinity);
  const away = awayIntervals(sortedEvents, studentIds, Number.isFinite(firstStudentActivityAt) ? firstStudentActivityAt : null);
  const excluded = mergeIntervals([...pauses, ...away]);
  // The run's session starts when a student first takes the turn (opens the
  // activity), recorded only in runs with turn events; otherwise at its first
  // submit. activity_instances.start_time is not used: it is when the group was
  // created, which can be days before the class met.
  // Turn logging was deployed while runs were in progress. A run is fully
  // covered only if its first turn event comes no later than its first submit;
  // if submits precede it, logging started mid-run ('partial') and turn and
  // session-start measures for that run would be wrong.
  const firstSubmitAt = submits[0]?.at ?? null;
  const turnCoverage = !turnEvents.length
    ? 'none'
    : (firstSubmitAt == null || turnEvents[0].at <= firstSubmitAt ? 'full' : 'partial');
  const fullTurnData = turnCoverage === 'full';
  // Normally the first turn event (or first activity); later when the in-class
  // window skipped an earlier stretch with no submits (see inClassWindow).
  const sessionStartAt = window?.startAt ?? (fullTurnData ? turnEvents[0].at : (activityPoints[0] ?? null));
  const firstActivityAt = activityPoints[0] ?? null;
  const lastActivityAt = activityPoints[activityPoints.length - 1] ?? null;

  // When each question group became current, and how it was left.
  const groupNums = [...new Set([...meta.questions.values()].map((q) => q.groupNum))].sort((a, b) => a - b);
  const groupExit = new Map(); // groupNum -> { at, how: 'submit' | 'continue' | 'instructor' }
  for (const s of submits) {
    if (s.advanced && !groupExit.has(s.groupNum)) {
      groupExit.set(s.groupNum, { at: s.at, how: s.forceOverride ? 'continue' : 'submit' });
    }
  }
  for (const e of forceAdvances) {
    const g = Number(e.details?.groupNum);
    if (g && !groupExit.has(g)) groupExit.set(g, { at: e.at, how: 'instructor' });
  }
  // The first question group becomes current when the session starts, which
  // is known only from turn events; without them its entry time is unknown
  // (null), not the first submit, which would make its timing look like zero.
  const groupEntry = (g) => {
    if (g === groupNums[0] || g === 1) return fullTurnData ? sessionStartAt : null;
    return groupExit.get(g - 1)?.at ?? null;
  };

  // ---- Questions ----
  const questions = [];
  for (const q of meta.questions.values()) {
    const attempts = [];
    const versions = [];
    let accepted = null;

    for (const s of submits) {
      if (s.groupNum !== q.groupNum) continue;

      const snap = answerSnapshot(q.qid, s);
      if (snap) {
        const last = versions[versions.length - 1];
        // Carry forward parts not rewritten in this submit.
        const merged = last
          ? { text: snap.text ?? last.text, code: snap.code ?? last.code, output: snap.output ?? last.output }
          : snap;
        versions.push({ submitId: s.submitId, at: s.at, userId: s.userId, ...merged });
      }

      if (accepted) continue; // evaluations after acceptance are repeats
      const decision = decisionFor(q.qid, s);
      if (!decision) continue;
      const feedbackRow = s.byKey.get(`${q.qid}F1`) || s.byKey.get(`${q.qid}CodeFeedback`);
      const attempt = {
        number: attempts.length + 1,
        submitId: s.submitId,
        at: s.at,
        userId: s.userId,
        decision,
        feedback: asText(feedbackRow?.response).trim() || null,
      };
      attempts.push(attempt);
      if (decision === 'accepted') accepted = attempt;
    }

    const exit = groupExit.get(q.groupNum) || null;
    let outcome;
    if (q.isSurvey) outcome = 'survey';
    else if (accepted) outcome = 'ai_accepted';
    else if (exit?.how === 'continue') outcome = 'continued';
    else if (exit?.how === 'instructor') outcome = 'instructor_advanced';
    else if (exit) outcome = 'advanced_other';
    else if (attempts.length) outcome = 'unresolved';
    else outcome = 'not_attempted';

    const rejected = attempts.filter((a) => a.decision === 'rejected').length;
    const retriesRequired = submits.find((s) => s.groupNum === q.groupNum && s.retriesRequired != null)?.retriesRequired ?? null;

    const enteredAt = groupEntry(q.groupNum);
    const resolvedAt = accepted?.at ?? exit?.at ?? null;
    const revisions = [];
    for (let i = 1; i < versions.length; i += 1) {
      revisions.push({
        fromVersion: i,
        toVersion: i + 1,
        at: versions[i].at,
        ...compareVersions(versions[i - 1], versions[i], q.hasCode),
      });
    }

    questions.push({
      qid: q.qid,
      groupNum: q.groupNum,
      sectionIndex: q.sectionIndex,
      questionType: q.questionType || 'unknown',
      cognitiveTag: q.cognitiveTag || 'unknown',
      hasCode: !!q.hasCode,
      isSurvey: !!q.isSurvey,
      attempts,
      versions,
      revisions,
      outcome,
      firstDecision: attempts[0]?.decision ?? null,
      attemptsToAcceptance: accepted ? accepted.number : null,
      rejectedAttempts: rejected,
      // Group-level retry allowance used up for this question (see docs).
      maxRetriesReached: retriesRequired != null && rejected >= Math.max(1, retriesRequired),
      enteredAt,
      firstAttemptAt: attempts[0]?.at ?? null,
      resolvedAt,
      durationMs: cappedSpan(enteredAt, resolvedAt, activityPoints, opts.idleThresholdMs, excluded),
      firstResponseMs: cappedSpan(enteredAt, attempts[0]?.at ?? null, activityPoints, opts.idleThresholdMs, excluded),
      // Gaps between consecutive evaluated attempts, each capped at the idle threshold.
      attemptGaps: attempts.slice(1).map((a, i) => ({
        afterDecision: attempts[i].decision,
        ms: Math.min(activeWithin(excluded, attempts[i].at, a.at, a.at), opts.idleThresholdMs),
      })),
    });
  }

  // ---- Turns (forward-only: needs active_student_changed events) ----
  const turns = [];
  for (let i = 0; i < turnEvents.length; i += 1) {
    const e = turnEvents[i];
    const holder = e.details?.to ?? null;
    if (holder == null) continue;
    const next = turnEvents[i + 1] || null;
    const endAt = next?.at ?? null;
    // Timestamps are whole seconds, and a rotation_after_submit is logged in the
    // same second as the submit that caused it, so that submit belongs to the
    // turn it ends.
    const endsBySubmit = next?.details?.reason === 'rotation_after_submit';
    const own = submits.filter(
      (s) => s.userId === holder && s.at >= e.at &&
        (endAt == null || s.at < endAt || (endsBySubmit && s.at === endAt))
    );
    // A turn the instructor gave and took back within a rotation burst (clicking
    // rotate repeatedly) was never a real turn; metrics ignore it.
    const transient =
      e.details?.reason === 'instructor_rotate' &&
      next?.details?.reason === 'instructor_rotate' &&
      endAt - e.at < opts.rotationBurstMs;
    turns.push({
      studentId: holder,
      isStudent: studentIds.has(holder),
      startAt: e.at,
      endAt,
      startReason: e.details?.reason ?? null,
      endReason: next?.details?.reason ?? null,
      submits: own.length,
      firstSubmitAt: own[0]?.at ?? null,
      // Time from getting the turn to the first submit, excluding pauses and time away.
      latencyMs: own[0] ? activeWithin(excluded, e.at, own[0].at, own[0].at) : null,
      // A turn taken away (absence, instructor, or another member claiming it)
      // with no submit by its holder. Open and completed-activity turns are not skipped.
      skipped:
        own.length === 0 &&
        next != null &&
        ['absent_reassigned', 'all_absent', 'instructor_rotate', 'claimed'].includes(next.details?.reason),
      reassignedByInstructor: next?.details?.reason === 'instructor_rotate',
      transient,
    });
  }

  // ---- Instructor interventions ----
  const interventions = [];
  const lastPointBefore = (at) => {
    let last = null;
    for (const t of activityPoints) {
      if (t < at) last = t;
      else break;
    }
    return last;
  };
  const rejectionStreakBefore = (at, groupNum) => {
    let streak = 0;
    for (const s of submits.filter((x) => x.at <= at && (groupNum == null || x.groupNum === groupNum)).reverse()) {
      if (!s.advanced && s.sentBack.length) streak += 1;
      else break;
    }
    return streak;
  };
  const currentGroupAt = (at) => {
    let g = groupNums[0] ?? 1;
    for (const [num, exit] of [...groupExit.entries()].sort((a, b) => a[0] - b[0])) {
      if (exit.at <= at) g = num + 1;
    }
    return g;
  };
  const describe = (type, e, groupNum) => {
    const previous = lastPointBefore(e.at);
    return {
      type,
      at: e.at,
      instructorId: e.userId ?? null,
      groupNum,
      afterInactivity: previous == null || e.at - previous >= opts.interventionInactivityMs,
      afterRepeatedRejections: rejectionStreakBefore(e.at, groupNum) >= opts.interventionRejectionStreak,
    };
  };
  for (const e of forceAdvances) interventions.push(describe('force_advance', e, Number(e.details?.groupNum) || null));
  let lastRotationAt = null;
  for (const e of turnEvents) {
    if (e.details?.reason !== 'instructor_rotate') continue;
    const inBurst = lastRotationAt != null && e.at - lastRotationAt < opts.rotationBurstMs;
    lastRotationAt = e.at;
    if (inBurst) {
      const burst = [...interventions].reverse().find((i) => i.type === 'rotate_active');
      if (burst) burst.rotations += 1;
      continue;
    }
    interventions.push({ ...describe('rotate_active', e, currentGroupAt(e.at)), rotations: 1 });
  }
  interventions.sort((a, b) => a.at - b.at);

  // ---- Submit-based participation (all history) ----
  const submitsByStudent = new Map();
  for (const id of studentIds) submitsByStudent.set(id, 0);
  let longestStreak = 0;
  let streak = 0;
  let previousUser = null;
  for (const s of submits) {
    if (studentIds.has(s.userId)) submitsByStudent.set(s.userId, submitsByStudent.get(s.userId) + 1);
    streak = s.userId === previousUser ? streak + 1 : 1;
    previousUser = s.userId;
    longestStreak = Math.max(longestStreak, streak);
  }

  return {
    instanceId: instance?.id ?? null,
    submits: submits.map(({ byKey, ...rest }) => rest),
    questions,
    turns,
    turnCoverage, // 'none' | 'partial' | 'full'
    // Finished in class: the last question group was left (accepted, Continue,
    // or instructor advance) within the in-class window -- the same rule the
    // live activity uses for 'completed'. null when the activity's questions
    // could not be read.
    finishedInClass: groupNums.length ? groupExit.has(groupNums[groupNums.length - 1]) : null,
    pauses,
    away, // [] when the run has no arrival/leave data
    turnsRecorded: fullTurnData,
    interventions,
    participation: { submitsByStudent, longestSubmitStreak: longestStreak },
    timing: {
      startAt: sessionStartAt,
      startKnown: fullTurnData, // false: session start unknown (approximated by first activity)
      firstActivityAt,
      lastActivityAt,
      durationMs: cappedSpan(sessionStartAt, lastActivityAt, activityPoints, opts.idleThresholdMs, excluded),
      // Uncapped, but without pauses or time when no student was in the activity.
      wallClockMs: sessionStartAt != null && lastActivityAt != null
        ? activeWithin(excluded, sessionStartAt, lastActivityAt, lastActivityAt)
        : null,
      // Available for every run, including those before turn logging.
      submitSpanMs: submits.length
        ? cappedSpan(submits[0].at, submits[submits.length - 1].at, activityPoints, opts.idleThresholdMs, excluded)
        : null,
    },
  };
}

module.exports = { reconstructInstance, inClassWindow, buildSubmits, cappedSpan, compareVersions, DEFAULT_OPTIONS };
