// client/src/pages/RunActivityPage.jsx
import React, { useCallback, useEffect, useState, useMemo, useRef } from 'react';
import { Link, useParams, useLocation } from 'react-router-dom';
import { Container, Alert, Button, ButtonGroup, Spinner, Modal } from 'react-bootstrap';
import Prism from 'prismjs';
import 'prismjs/themes/prism.css';
import 'prismjs/components/prism-python';

import useRunViewer from '../hooks/useRunViewer';
import { API_BASE_URL } from '../config';
import { isSurveyMultipleChoice } from '../utils/multipleChoice';
import { renderBlocks, questionKey } from '../utils/parseSheet';
import { formatUtcToLocal, parseUtcDbDatetime } from '../utils/time';
import { normalizeRunActivityMode } from './run-activity/modes';
import {
  shouldHideStudentTestSections,
  shouldSuppressStudentTestFeedbackUi,
} from './run-activity/testModeUi';
import { asksForCode, keepAsking, testClock } from './run-activity/testStart';
import useRunModePolicy from './run-activity/useRunModePolicy';
import useRunActivityData from './run-activity/useRunActivityData';
import useRunActivitySync from './run-activity/useRunActivitySync';
import useRunActivityResponses from './run-activity/useRunActivityResponses';
import useCoaching from './run-activity/useCoaching';
import RunActivityWorkspace from './run-activity/RunActivityWorkspace';
import { authorSettings, coachingMarks, groupQuestions, questionForCheck, sectionPlan } from '../utils/coaching';
import { createInfoBubbleSession } from '../utils/infoBubbleSession';

import RunActivityTestStatusBanner from '../components/RunActivityTestStatusBanner';
import RunActivityFloatingTimer from '../components/RunActivityFloatingTimer';
import RunActivityHistoryView from '../components/RunActivityHistoryView';
import ActivityLoadingOverlay from '../components/ActivityLoadingOverlay';
import { collectStarterFiles, editedFilesUsedBy, isFileResponseKey } from '../utils/fileBlocks';


function lowerResp(obj, key) {
  return String(obj?.[key]?.response ?? '').trim().toLowerCase();
}

function RUNTRACE(tag, obj) {
  console.log(`[RUNTRACE] ${tag}`, obj);
}


// --- DEBUG ---
const DEBUG_FILES = false;
const PAGE_TAG = 'RUN';

// Longer than the server takes to try the AI model and then its fallback.
const GROUP_CODE_TYPES = ['python', 'pythonremote', 'pythonturtle', 'cpp'];

let globalRetriesRequired = 1;


// Map short role keys to full names
const roleLabels = {
  qc: 'Quality Control',
};

function isNoAI(val) {
  return String(val ?? '').trim().toLowerCase() === 'none';
}

// Infer lang for a code cell like "2acode1" by looking up the matching question block.
function getLangForResponseKey(responseKey, groups) {
  const baseQid = String(responseKey || '').replace(/code\d+$/i, '');

  let found = null;
  outer: for (const g of groups) {
    for (const b of [g.intro, ...(g.content || [])]) {
      if (b?.type === 'question' && questionKey(b) === baseQid) {
        found = b;
        break outer;
      }
    }
  }
  if (!found) return 'python'; // safe default

  // prefer explicit block types
  if (Array.isArray(found.cppBlocks) && found.cppBlocks.length > 0) return 'cpp';
  if (Array.isArray(found.pythonBlocks) && found.pythonBlocks.length > 0)
    return 'python';
  if (Array.isArray(found.turtleBlocks) && found.turtleBlocks.length > 0) return 'python';


  // generic blocks with an explicit lang field
  if (Array.isArray(found.codeBlocks) && found.codeBlocks.length > 0) {
    const lang = String(found.codeBlocks[0].lang || '').toLowerCase();
    if (lang) return lang;
  }
  return 'python';
}

/*function dbg(label, obj) {
  try {
    console.log(`[RUNDBG] ${label}`, JSON.parse(JSON.stringify(obj)));
  } catch {
    console.log(`[RUNDBG] ${label}`, obj);
  }
}*/



function buildGroupSubmissionString({ groupNum, blocks, container, existingAnswers }) {
  const parts = [];

  for (const block of (blocks || [])) {
    if (block?.type !== 'question') continue;

    const qid = questionKey(block);

    const textEl = container?.querySelector(`textarea[data-response-key="${qid}"]`);
    const textVal =
      String(textEl?.value ?? existingAnswers?.[qid]?.response ?? '').trim();

    const codeTAs = Array.from(
      container?.querySelectorAll(`textarea[data-response-key^="${qid}code"]`) || []
    ).sort((a, b) => {
      const ka = a.getAttribute('data-response-key') || '';
      const kb = b.getAttribute('data-response-key') || '';
      return ka.localeCompare(kb);
    });

    const codeVals = codeTAs.map((ta) => [
      ta.getAttribute('data-response-key'),
      String(ta.value ?? '').trim(),
    ]);

    const tableEls = Array.from(
      container?.querySelectorAll(`[data-response-key^="${qid}table"]`) || []
    ).sort((a, b) => {
      const ka = a.getAttribute('data-response-key') || '';
      const kb = b.getAttribute('data-response-key') || '';
      return ka.localeCompare(kb);
    });

    const tableVals = tableEls.map((el) => [
      el.getAttribute('data-response-key'),
      String(el.value ?? '').trim(),
    ]);

    parts.push([qid, { textVal, codeVals, tableVals }]);
  }

  return JSON.stringify({ groupNum, parts });
}

function getQuestionText(block, qid) {
  const candidates = [
    block?.prompt,
    block?.content,
    block?.title,
    block?.introText,
    block?.header,
  ].filter(Boolean);
  const raw =
    candidates.find((s) => String(s).trim().length > 0) || `Question ${qid}`;
  return stripHtml(raw).trim();
}

function detectLanguageFromCode(code = '') {
  const s = code.trim();
  if (!s) return null;
  if (
    /\b#include\s*<[^>]+>/.test(s) ||
    /\bint\s+main\s*\(/.test(s) ||
    /std::(cout|cin|string)/.test(s)
  )
    return 'cpp';
  if (/\bdef\s+\w+\s*\(|\bprint\s*\(|^\s*#/.test(s)) return 'python';
  return null;
}

function isCodeOnlyByBlock(block) {
  const anyCode =
    (block?.pythonBlocks?.length || 0) +
    (block?.cppBlocks?.length || 0) +
    (block?.turtleBlocks?.length || 0) +
    (block?.codeBlocks?.length || 0) > 0;

  const hasText = !!block?.hasTextResponse;
  const hasTable = !!block?.hasTableResponse;

  return anyCode && !hasText && !hasTable;
}

// NEW: pretty formatting for countdown
function formatRemainingSeconds(sec) {
  if (sec == null || sec < 0) return '';
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  if (m <= 0) return `${s}s`;
  if (s === 0) return `${m}m`;
  return `${m}m ${s}s`;
}

function formatSectionMinutesLabel(remainingMs) {
  if (remainingMs <= 0) return 'Time out';

  const remainingMinutes = Math.max(1, Math.ceil(remainingMs / 60000));
  return `${remainingMinutes} minute${remainingMinutes === 1 ? '' : 's'} left`;
}

function stripHtml(s = '') {
  return String(s)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<\/?[A-Za-z][A-Za-z0-9-]*(\s[^<>]*?)?>/g, '');
}

function RunActivity({
  user,
  setRoleLabel,
  setStatusText,
  groupMembers,
  setGroupMembers,
  activeStudentId,
  setActiveStudentId,
}) {
  const [viewMode, setViewMode] = useState('latest');

  const canViewHistory =
    user?.role === 'root' ||
    user?.role === 'creator' ||
    user?.role === 'instructor';

  const [historyRows, setHistoryRows] = useState([]);

  const effectiveViewMode = canViewHistory ? viewMode : 'latest';

  function baseQidFromResponseKey(key) {
    const k = String(key || '').toLowerCase();

    // group state key: "1state", "12state"
    if (/^\d+state$/.test(k)) return null;

    // AI / follow-up / state keys for a question:
    // 2aAF, 2aF1, 2aFA1, 2aS
    if (/^\d+[a-z]+af$/.test(k)) return null;
    if (/^\d+[a-z]+f\d+$/.test(k)) return null;
    if (/^\d+[a-z]+fa\d+$/.test(k)) return null;
    if (/^\d+[a-z]+s$/.test(k)) return null;

    // base qid: "2a", "12ab"
    const base = k.match(/^(\d+[a-z]+)$/);
    if (base) return base[1];

    // table/output/code keys
    const m = k.match(/^(\d+[a-z]+)(table|output|code)\d*/);
    if (m) return m[1];

    return null;
  }



  /*  function clearTextSuggestionForQid(qid) {
      setTextFeedbackShown((prev) => {
        const next = { ...prev };
        delete next[qid];
        return next;
      });
  
      // optional but safe if anything still uses followupsShown for text
      setFollowupsShown((prev) => {
        const next = { ...prev };
        delete next[qid];
        return next;
      });
    }*/

  const [lastEditTs, setLastEditTs] = useState(0);
  const { instanceId } = useParams();
  const location = useLocation();
  const requestedMode = new URLSearchParams(location.search).get('mode');
  const courseName = location.state?.courseName;
  const loadingRef = useRef(false);
  const codeVersionsRef = useRef({});
  const qidsNoFURef = useRef(new Set());
  const infoBubbleSessionRef = useRef(createInfoBubbleSession());

  const [activity, setActivity] = useState(null);
  const [refused, setRefused] = useState(null); // why the activity cannot be opened now
  // The server keeps a test's questions back until it starts.
  const [questionsLoaded, setQuestionsLoaded] = useState(false);
  const [closedAt, setClosedAt] = useState(null); // the end of a test this student never took
  const clockOffsetRef = useRef(0); // the server's time minus this computer's
  const activityMode = activity?.meta?.mode || activity?.mode || 'group';
  const isDemoMode = activityMode === 'demo';
  // Practice runs like a test: submit the whole thing for a grade with
  // feedback, then "Clear and Retry" to take it again.
  const isPracticeMode = activityMode === 'practice';
  const isAssignmentMode = activityMode === 'assignment' || isPracticeMode;
  const [isResettingPractice, setIsResettingPractice] = useState(false);
  const [gradingQuestionQid, setGradingQuestionQid] = useState(null);
  const [gradingAllQuestions, setGradingAllQuestions] = useState(false);
  const [questionGradePreviews, setQuestionGradePreviews] = useState({});

  const [groups, setGroups] = useState([]);
  const [activeStudentName, setActiveStudentName] = useState('');
  const [preamble, setPreamble] = useState([]);
  const [sandboxGroupIndex, setSandboxGroupIndex] = useState(0);

  const currentGroupIndex = useMemo(() => {
    const completed = Number(activity?.completed_groups ?? 0);
    const safeCompleted = Number.isFinite(completed) && completed >= 0 ? completed : 0;

    const len = Array.isArray(groups) ? groups.length : 0;
    if (len <= 0) return 0;

    // ✅ next group index; when all groups complete this becomes len
    return safeCompleted >= len ? len : safeCompleted;
  }, [activity?.completed_groups, groups?.length]);


  const [skulptLoaded, setSkulptLoaded] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);


  // Access-code gate: the server gives out the questions once the code is entered.
  const [codeInput, setCodeInput] = useState('');
  const [codeError, setCodeError] = useState('');
  const [codeChecking, setCodeChecking] = useState(false);

  const [testLockState, setTestLockState] = useState({
    lockedBefore: false,
    lockedAfter: false,
    remainingSeconds: null,
  });

  // NEW: UI-only “time expired” flag for tests (locks editing, shows submit alert)
  const [timeExpired, setTimeExpired] = useState(false);
  // ✅ add this (prevents repeat auto-submit calls)
  const [autoSubmitted, setAutoSubmitted] = useState(false);
  const [focusWarning, setFocusWarning] = useState(null);
  const [showFocusModal, setShowFocusModal] = useState(false);
  const focusLossRequestRef = useRef(false);
  const focusAutoSubmitRef = useRef(false);
  const [sectionTimerNowMs, setSectionTimerNowMs] = useState(() => Date.now());


  const [nonLegacyForUI, setNonLegacyForUI] = useState(false);

  const isLockedFU = (qid) => qidsNoFURef.current?.has(qid);

  const currentTimedSection = useMemo(() => {
    const isTestStyleActivity =
      activityMode === 'test' ||
      Number(activity?.is_test) === 1 ||
      (
        activity?.test_start_at &&
        Number(activity?.test_duration_minutes) > 0
      );

    if (isTestStyleActivity) return null;
    if (!Array.isArray(groups) || currentGroupIndex >= groups.length) return null;

    const group = groups[currentGroupIndex];
    const section = group?.section || null;
    if (!section?.key || !section?.minutes) return null;

    return {
      key: section.key,
      minutes: Number(section.minutes),
    };
  }, [activity?.is_test, activity?.test_duration_minutes, activity?.test_start_at, activityMode, groups, currentGroupIndex]);

  const sectionTimer = useMemo(() => {
    const startedAt = activity?.section_timer_started_at
      ? parseUtcDbDatetime(activity.section_timer_started_at)
      : null;
    const pausedAt = activity?.section_timer_paused_at
      ? parseUtcDbDatetime(activity.section_timer_paused_at)
      : null;
    const isPaused = Number(activity?.section_timer_paused) === 1;

    if (isPaused && !startedAt) {
      return {
        visible: true,
        label: 'Paused',
        background: '#6c757d',
        color: '#fff',
        paused: true,
      };
    }

    if (
      !currentTimedSection?.key ||
      !currentTimedSection?.minutes ||
      activity?.section_timer_key !== currentTimedSection.key ||
      !startedAt
    ) {
      return { visible: false };
    }

    const durationMs = currentTimedSection.minutes * 60 * 1000;
    const effectiveNowMs = isPaused && pausedAt ? pausedAt.getTime() : sectionTimerNowMs;
    const elapsedMs = effectiveNowMs - startedAt.getTime();
    const remainingMs = durationMs - elapsedMs;
    const ratio = durationMs > 0 ? remainingMs / durationMs : 0;

    let background = '#198754';
    let color = '#fff';
    let label = formatSectionMinutesLabel(remainingMs);
    if (isPaused) {
      background = '#6c757d';
      label = 'Paused';
    } else if (remainingMs <= 0) {
      background = '#dc3545';
    } else if (ratio <= 0.2) {
      background = '#ffc107';
      color = '#212529';
    }

    return {
      visible: true,
      label,
      background,
      color,
      paused: isPaused,
    };
  }, [
    activity?.section_timer_key,
    activity?.section_timer_paused,
    activity?.section_timer_paused_at,
    activity?.section_timer_started_at,
    currentTimedSection,
    sectionTimerNowMs,
  ]);




  const userRoles = groupMembers
    .filter((m) => String(m.student_id) === String(user.id))
    .map((m) => m.role)
    .filter(Boolean);
  const userRole =
    userRoles.length > 0
      ? userRoles.map((role) => roleLabels[role] || role).join(', ')
      : 'unknown';

  const activeStudentRoles = groupMembers
    .filter((m) => String(m.student_id) === String(activeStudentId))
    .map((m) => m.role)
    .filter(Boolean);
  const activeStudentRole =
    activeStudentRoles.length > 0
      ? activeStudentRoles.map((role) => roleLabels[role] || role).join(', ')
      : 'unknown';

  /*const currentGroupIndex = useMemo(() => {
    if (!existingAnswers || Object.keys(existingAnswers).length === 0) return 0;
    let count = 0;

    while (count < groups.length) {
      const raw = existingAnswers[`${count + 1}state`]?.response;
      const status = normalizeStatus(raw);

      if (status !== 'complete') break;
      count++;
    }

    return count;
  }, [existingAnswers, groups]);*/


  const isTestMode = useMemo(() => {
    if (requestedMode === 'creator_test') return true;
    if (activityMode === 'test') return true;

    // Primary: any instance with a time window is a test
    if (
      activity?.test_start_at &&
      Number(activity?.test_duration_minutes) > 0
    ) {
      return true;
    }

    // Secondary: explicit DB flag
    if (activity?.is_test === 1) return true;
    if (activity?.is_test === 0) return false;

    // Fallback heuristic
    if (!groups || groups.length !== 1) return false;
    return groups.some((g) =>
      (g.content || []).some(
        (b) =>
          b?.type === 'question' &&
          b.scores &&
          Object.keys(b.scores).length > 0
      )
    );
  }, [requestedMode, activityMode, activity, groups]);
  // ✅ Non-legacy test if its test_start_at is on/after 2026-01-01 UTC
  const isNonLegacyTest = useMemo(() => {
    if (!isTestMode) return false;

    const start = activity?.test_start_at
      ? parseUtcDbDatetime(activity.test_start_at)
      : null;

    if (!start) return false; // unknown => treat as legacy

    const cutoff = new Date(Date.UTC(2026, 0, 1, 0, 0, 0)); // 2026-01-01 UTC
    return start.getTime() >= cutoff.getTime();
  }, [isTestMode, activity?.test_start_at]);

  useEffect(() => {
    console.log('[RUN] isTestMode:', isTestMode);
  }, [isTestMode]);

  useEffect(() => {
    if (!sectionTimer.visible || sectionTimer.paused) return undefined;

    const interval = setInterval(() => {
      setSectionTimerNowMs(Date.now());
    }, 5000);

    return () => clearInterval(interval);
  }, [sectionTimer.visible]);

  const runMode = normalizeRunActivityMode(requestedMode, { user });
  const {
    isSandbox,
    isCreatorSandbox,
    isCreatorTestRun,
    isInstructor,
    isStudent,
    isActive,
    isObserver,
    activityPaused,
    activityEnded,
    canPollActiveStudent,
    canSendHeartbeat,
    canUseLiveSync,
    allowFreeNavigation,
    canEditAnswers,
    canSubmitGroup,
    canSubmitTest,
    canSubmitAssignment,
    canRunAI,
    canPersistDrafts,
    canPersistSubmissions,
    canPersistAIResults,
    canRegradeTests,
    canSaveInstructorScores,
    canGradeQuestionPreview,
    canGradeAllQuestions,
    canRefreshInstanceMetadata,
    loadPersistedResponses,
  } = useRunModePolicy({
    mode: runMode,
    user,
    activeStudentId,
    activity,
    isDemoMode,
    isTestMode,
    isAssignmentMode,
  });

  const {
    codeByKeyRef,
    dirtyKeysRef,
    dirtyTextQidsRef,
    followupsShown,
    setFollowupsShown,
    followupAnswers,
    setFollowupAnswers,
    codeFeedbackShown,
    setCodeFeedbackShown,
    fileContents,
    setFileContents,
    fileContentsRef,
    codeViewMode,
    localCode,
    unansweredShown,
    setUnansweredShown,
    submitAlert,
    setSubmitAlert,
    existingAnswers,
    setExistingAnswers,
    textFeedbackShown,
    setTextFeedbackShown,
    getLatestCode,
    clearTextSuggestionForQid,
    toggleCodeViewMode,
    updateLocalCode,
    handleUpdateFileContents,
    handleFileChange,
    handleTextChange,
    handleCodeChange,
    clearLocalSandbox,
  } = useRunActivityResponses({
    instanceId,
    user,
    isActive,
    setLastEditTs,
    persistResponses: canPersistDrafts,
    emitLiveUpdates: canUseLiveSync,
  });

  // When this student becomes the active student, discard local sandbox edits
  // and reload from the DB so they see the last-saved version, not stale local state.
  const prevIsActiveRef = useRef(false);
  useEffect(() => {
    const justBecameActive = !prevIsActiveRef.current && isActive;
    prevIsActiveRef.current = isActive;
    if (!justBecameActive) return;
    clearLocalSandbox();
    loadActivityRef.current();
  // Deliberately keyed on isActive alone: this fires on the false -> true edge.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isActive]);

  useEffect(() => {
    if (!allowFreeNavigation) return;
    setSandboxGroupIndex((prev) => {
      const maxIndex = Math.max(0, groups.length - 1);
      return prev > maxIndex ? maxIndex : prev;
    });
  }, [allowFreeNavigation, groups.length]);

  const loadActivity = useRunActivityData({
    instanceId,
    user,
    loadResponses: loadPersistedResponses,
    canRefreshInstanceMetadata,
    setActivity,
    setRefused,
    setQuestionsLoaded,
    setClosedAt,
    clockOffsetRef,
    setActiveStudentId,
    setGroupMembers,
    setExistingAnswers,
    setCodeFeedbackShown,
    setTextFeedbackShown,
    setFollowupAnswers,
    setNonLegacyForUI,
    setFileContents,
    setGroups,
    setPreamble,
    setFollowupsShown,
    dirtyKeysRef,
    dirtyTextQidsRef,
    qidsNoFURef,
    fileContentsRef,
    loadingRef,
    stripHtml,
    isNoAI,
    isTestMode,
  });

  useEffect(() => {
    if (!activityPaused) return;
    const activeEl = document.activeElement;
    if (activeEl && typeof activeEl.blur === 'function') {
      activeEl.blur();
    }
  }, [activityPaused]);
  // NEW: compute test window from activity fields (if present)
  const testWindow = useMemo(() => {
    if (!isTestMode) return null;

    const startStr = activity?.test_start_at;
    const dur = activity?.test_duration_minutes;
    if (!startStr || !dur) return null;

    const start = parseUtcDbDatetime(startStr);
    if (!start) return null;

    let end = new Date(start.getTime() + Number(dur) * 60 * 1000);

    if (activity?.test_reopen_until) {
      const reopen = parseUtcDbDatetime(activity.test_reopen_until);
      if (reopen && reopen > end) {
        end = reopen;
      }
    }

    return { start, end };
  }, [
    isTestMode,
    activity?.test_start_at,
    activity?.test_duration_minutes,
    activity?.test_reopen_until,
  ]);
  useEffect(() => {
    console.log('[RUN] testWindow:', testWindow);
  }, [testWindow]);

  const waitingForQuestions = isStudent && !!testWindow && !questionsLoaded;
  // Until the instructor gives the test another time.
  const missedTest = waitingForQuestions && closedAt === testWindow.end.getTime();
  const needsCode = asksForCode(activity, { isStudent, over: timeExpired });

  /* useEffect(() => {
     if (!isTestMode || !testWindow) {
       setTestLockState({
         lockedBefore: false,
         lockedAfter: false,
         remainingSeconds: null,
       });
       return;
     }
 
     const hasSubmitted = !!activity?.submitted_at;
     const { start, end } = testWindow;
 
     const update = () => {
       const now = new Date();
 
       let lockedBefore = false;
       let lockedAfter = hasSubmitted;
       let remainingSeconds = null;
 
       if (!lockedAfter) {
         if (now < start && !hasSubmitted) {
           // Before start window
           lockedBefore = true;
           lockedAfter = false;
           remainingSeconds = Math.floor(
             (start.getTime() - now.getTime()) / 1000
           );
         } else {
           // Inside or after window
           const diff = Math.floor((end.getTime() - now.getTime()) / 1000);
           remainingSeconds = diff > 0 ? diff : 0;
           lockedBefore = false;
 
           // IMPORTANT:
           // - While time remains, we keep lockedAfter = false.
           // - When time has run out (diff <= 0) *and* not yet submitted,
           //   we leave lockedAfter = false but remainingSeconds = 0.
           //   That gives the auto-submit effect a chance to run.
           // - Once submitted (hasSubmitted true in a later tick), we lock it.
           if (hasSubmitted) {
             lockedAfter = true;
           }
         }
 
       } else {
         remainingSeconds = 0;
       }
 
       setTestLockState({ lockedBefore, lockedAfter, remainingSeconds });
     };
 
     update();
     const id = setInterval(update, 1000);
     return () => clearInterval(id);
   }, [isTestMode, testWindow, activity?.submitted_at]);*/


  // NEW: if aicodeguidance says "Follow-ups: requirements-only", don't gate on AI feedback
  const isRequirementsOnly = useMemo(() => {
    const g = activity?.aicodeguidance || '';
    return /follow-ups:\s*requirements-only/i.test(g);
  }, [activity?.aicodeguidance]);

  // ✅ NEW: overall totals useMemo
  const overallTestTotals = useMemo(() => {
    if ((!isTestMode && !isAssignmentMode) || !groups || groups.length === 0) {
      return { earned: 0, max: 0 };
    }

    const storedEarned = Number(activity?.points_earned);
    const storedMax = Number(activity?.points_possible);
    if (
      !!activity?.submitted_at &&
      Number.isFinite(storedEarned) &&
      Number.isFinite(storedMax) &&
      storedMax > 0
    ) {
      return { earned: storedEarned, max: storedMax };
    }

    let earned = 0;
    let max = 0;

    for (const g of groups) {
      for (const b of g.content || []) {
        if (b?.type !== 'question') continue;
        const qid = questionKey(b);
        const { hasAnyScore, earnedTotal, maxTotal } = getQuestionScores(qid, b);
        if (!hasAnyScore) continue;
        if (Number.isFinite(earnedTotal)) earned += earnedTotal;
        if (Number.isFinite(maxTotal)) max += maxTotal;
      }
    }
    return { earned, max };
  }, [isTestMode, isAssignmentMode, groups, existingAnswers, activity?.submitted_at, activity?.points_earned, activity?.points_possible]);

  useEffect(() => {
    if (!DEBUG_FILES) return;
    const sizes = Object.fromEntries(
      Object.entries(fileContents).map(([k, v]) => [k, (v ?? '').length])
    );
    console.debug(`[${PAGE_TAG}] fileContents changed:`, sizes);
  }, [fileContents]);

  useEffect(() => {
    const loadScript = (src) =>
      new Promise((resolve, reject) => {
        if (document.querySelector(`script[src="${src}"]`)) return resolve();
        const script = document.createElement('script');
        script.src = src;
        script.async = true;
        script.onload = () => resolve();
        script.onerror = () => reject(new Error(`Failed to load ${src}`));
        document.head.appendChild(script);
      });
    const loadSkulpt = async () => {
      try {
        await loadScript(
          'https://cdn.jsdelivr.net/npm/skulpt@1.2.0/dist/skulpt.min.js'
        );
        await loadScript(
          'https://cdn.jsdelivr.net/npm/skulpt@1.2.0/dist/skulpt-stdlib.js'
        );
        if (window.Sk && window.Sk.builtinFiles) setSkulptLoaded(true);
      } catch { }
    };
    loadSkulpt();
  }, []);

  // Keep a live handle to loadActivity WITHOUT making it an effect dependency.
  //
  // loadActivity is a useCallback over ~20 dependencies. Listing it below meant
  // the initial-load effect re-ran whenever any one of them changed identity --
  // and loadActivity itself calls setActivity, setGroups, setActiveStudentId and
  // more, so a single load could invalidate its own effect and immediately load
  // again. The console stack for the runaway showed exactly that shape:
  // mount -> effect -> loadActivity -> await -> setState -> commit -> effect ->
  // loadActivity, repeating until the circuit breaker tripped.
  //
  // The intent here is "load once for this user and instance", which is what
  // the primitive dependency list below now expresses literally.
  const loadActivityRef = useRef(loadActivity);
  useEffect(() => {
    loadActivityRef.current = loadActivity;
  });

  useEffect(() => {
    if (user?.id) {
      loadActivityRef.current();
    }
  }, [user?.id, instanceId]);


  useEffect(() => {
    if (effectiveViewMode === 'history' && canViewHistory && instanceId) {
      loadHistory();
    }
  }, [effectiveViewMode, canViewHistory, instanceId]);

  // NOTE: findQuestionBlockByQid moved inside component so it can see `groups`
  function findQuestionBlockByQid(qid) {
    for (const g of groups) {
      for (const b of [g.intro, ...(g.content || [])]) {
        if (b?.type === 'question' && questionKey(b) === qid) return b;
      }
    }
    return null;
  }

  function buildPreviewRubric(block, payload) {
    const hasExplicitRubric = block?.scores && Object.keys(block.scores).length > 0;
    if (hasExplicitRubric) {
      return { scores: block.scores, inferred: false };
    }

    const scores = {};
    const addBand = (key, points, instructionsRaw) => {
      scores[key] = {
        points,
        instructionsRaw,
        instructionsHtml: instructionsRaw,
      };
    };

    const responseText = String(payload?.responseText || '').trim();
    const outputText = String(payload?.outputText || '').trim();
    const hasCode = Array.isArray(payload?.codeCells) && payload.codeCells.length > 0;
    const hasWrittenResponse = !!block?.hasTextResponse || responseText.length > 0 || !!block?.multipleChoice;

    if (hasCode) {
      addBand('code', 1, 'Judge whether the submitted code solves the task correctly. Give brief, concrete feedback about what works and what still needs attention.');
    }
    if (hasCode || outputText) {
      addBand('output', 1, 'Judge whether the program output or test behavior matches the requested task. Give brief, concrete feedback about any mismatch or success.');
    }
    if (hasWrittenResponse) {
      addBand('response', 1, 'Judge whether the written response answers the question directly and clearly. Give brief, concrete feedback about the quality of the explanation.');
    }

    if (!Object.keys(scores).length) {
      addBand('response', 1, 'Judge whether the student response addresses the question. Give brief, concrete feedback.');
    }

    return { scores, inferred: true };
  }

  // Code files as the grader should see them (same rule as the server's
  // buildGradingFiles): the saved copy when there is one, else the starter.
  function gradingFilesForPreview() {
    const starters = collectStarterFiles(preamble, groups);
    const names = new Set(Object.keys(starters));
    for (const key of Object.keys(existingAnswers || {})) {
      if (isFileResponseKey(key)) names.add(key.slice('file:'.length));
    }
    return [...names]
      .filter((name) => /\.(py|c|cc|cpp|cxx|h|hh|hpp|hxx)$/i.test(name))
      .map((name) => {
        const starter = String(starters[name] ?? '');
        const saved = existingAnswers?.[`file:${name}`]?.response;
        const content = saved != null ? String(saved) : starter;
        return { name, content, edited: saved != null && content.trimEnd() !== starter.trimEnd() };
      });
  }

  async function fetchQuestionGradePreview(block) {
    const qid = questionKey(block);
    const payloadContainer = document;
    const { questions } = buildTestSubmissionPayload([block], payloadContainer, existingAnswers);
    const payload = questions?.[0];
    if (!payload) return null;

    const rubric = buildPreviewRubric(block, payload);

    const res = await fetch(`${API_BASE_URL}/api/ai/grade-test-question`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({
        questionText: payload.questionText,
        scores: rubric.scores || payload.scores || block.scores || {},
        responseText: payload.responseText || '',
        codeCells: payload.codeCells || [],
        outputText: payload.outputText || '',
        rubric: rubric.scores || payload.scores || block.scores || {},
        supportingFiles: gradingFilesForPreview(),
      }),
    });

    const raw = await res.text();
    if (!res.ok) {
      throw new Error(raw || `Question grading failed (${res.status})`);
    }

    let parsed;
    try {
      parsed = raw ? JSON.parse(raw) : {};
    } catch (err) {
      throw new Error('Question grading returned invalid JSON.');
    }

    return {
      ...normalizeQuestionGradeResult({
        block,
        payload,
        result: parsed,
        scores: rubric.scores,
      }),
      rubricSource: rubric.inferred ? 'inferred' : 'explicit',
      aiTokens: parsed?.aiTokens || null,
    };
  }

  const { socket, signedOut, isDemoGuest } = useRunActivitySync({
    enableLiveSync: canUseLiveSync,
    instanceId,
    user,
    groups,
    waitingForQuestions,
    canPollActiveStudent,
    canSendHeartbeat,
    progressStatus: activity?.progress_status,
    currentTimedSection,
    setActivity,
    activeStudentId,
    setActiveStudentId,
    setExistingAnswers,
    setTextFeedbackShown,
    setCodeFeedbackShown,
    setFollowupsShown,
    findQuestionBlockByQid,
    dirtyKeysRef,
    // Catch up on what the group did while the connection was down. Not for
    // someone who is typing here: a load could replace work not saved yet.
    onRejoined: () => {
      if (!isActive && !canSaveInstructorScores) loadActivityRef.current();
    },
  });

  // Group activities only: tests, labs and practice are graded elsewhere.
  const isCoached = groups.length > 0 && !isTestMode && !isAssignmentMode && !isDemoMode && !isSandbox;
  const hasCurrentQuestions = isCoached && groupQuestions(groups[currentGroupIndex]).length > 0;
  const isRunning = !activityEnded && String(activity?.progress_status || '').toLowerCase() !== 'completed';
  const sandboxCoachingRef = useRef({}); // what a sandbox check needs to know of the last one
  const coaching = useCoaching({
    instanceId,
    socket,
    show: isCoached && canUseLiveSync,
    tick: isCoached && canSendHeartbeat && isRunning,
    groupNum: hasCurrentQuestions ? currentGroupIndex + 1 : null,
    plan: hasCurrentQuestions ? sectionPlan(groups, currentGroupIndex) : null,
    autoMoveOn: isCoached && isActive && isStudent && isRunning && !activityPaused,
    busy: isSubmitting,
    onTimeUp: () => handleSubmit('time'),
  });

  // An AI turn the active student just completed. The row is already persisted
  // server-side and broadcast over the socket; applying it locally as well means
  // the asker sees their own exchange immediately instead of waiting on the
  // round trip, and re-applying the socket echo is a no-op because turns are
  // keyed by qid.
  const handleAiTurnSaved = useCallback((qid, turn) => {
    if (!qid || !turn) return;
    setExistingAnswers((prev) => ({
      ...prev,
      [qid]: { response: JSON.stringify(turn), type: 'text' },
    }));
  }, []);


  // Keep a stable ref to the latest draft answers so the periodic save reads
  // current values without resetting the timer on every keystroke.
  const draftAnswersRef = useRef({ existingAnswers, followupAnswers });
  useEffect(() => {
    draftAnswersRef.current = { existingAnswers, followupAnswers };
  }, [existingAnswers, followupAnswers]);

  const flushDrafts = useCallback(() => {
    if (!canPersistDrafts || !isActive || !user?.id || !instanceId) return;
    const { existingAnswers: ea, followupAnswers: fa } = draftAnswersRef.current;
    const textToSave = {};
    for (const [key, val] of Object.entries(ea)) {
      if (/^\d+[A-Za-z]+AI\d+$/i.test(key)) continue;
      if (val?.type === 'text' && val.response?.trim()) {
        textToSave[key] = val.response.trim();
      }
    }
    for (const [key, val] of Object.entries(fa)) {
      if (val?.trim()) {
        textToSave[key] = val.trim();
      }
    }
    if (Object.keys(textToSave).length === 0) return;
    fetch(`${API_BASE_URL}/api/responses/bulk-save`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ instanceId, userId: user.id, answers: textToSave }),
    }).catch(() => {});
  }, [canPersistDrafts, isActive, user?.id, instanceId]);

  // Flush drafts whenever the student leaves or hides the tab.
  useEffect(() => {
    if (!canPersistDrafts || !isActive) return;
    const handleLeave = () => flushDrafts();
    document.addEventListener('visibilitychange', handleLeave);
    window.addEventListener('beforeunload', handleLeave);
    return () => {
      document.removeEventListener('visibilitychange', handleLeave);
      window.removeEventListener('beforeunload', handleLeave);
    };
  }, [canPersistDrafts, isActive, flushDrafts]);

  useEffect(() => {
    if (!canPersistDrafts) return;
    if (!isActive || !user?.id || !instanceId) return;

    const interval = setInterval(() => {
      flushDrafts();
    }, 10000);

    return () => clearInterval(interval);
  }, [canPersistDrafts, isActive, user?.id, instanceId, flushDrafts]);

  useEffect(() => {
    if (!activeStudentId) return;
    const student = groupMembers.find(
      (m) => String(m.student_id) === String(activeStudentId)
    );
    if (student) {
      setActiveStudentName(student.name);
    } else {
      fetch(`${API_BASE_URL}/api/users/${activeStudentId}`, { credentials: 'include' })
        .then((res) => res.json())
        .then((userData) => setActiveStudentName(userData.name || '(unknown)'))
        .catch(() => setActiveStudentName('(unknown)'));
    }
  }, [activeStudentId, groupMembers]);

  useEffect(() => {
    Prism.highlightAll();
  }, [groups]);

  useEffect(() => {
    if (setRoleLabel) setRoleLabel(userRole);
    if (setStatusText)
      setStatusText(
        isActive ? 'You are the active student' : 'You are currently observing'
      );
  }, [userRole, isActive, setRoleLabel, setStatusText]);

  useEffect(() => {
    const navbar = document.querySelector('.navbar');
    if (navbar) {
      if (user?.id === activeStudentId) {
        navbar.classList.remove('bg-primary', 'bg-dark');
        navbar.classList.add('bg-success');
      } else {
        navbar.classList.remove('bg-success', 'bg-dark');
        navbar.classList.add('bg-primary');
      }
    }
    return () => {
      if (navbar) {
        navbar.classList.remove('bg-success', 'bg-primary');
        navbar.classList.add('bg-dark');
      }
    };
  }, [user?.id, activeStudentId]);


  useEffect(() => {
    if (!isTestMode || !testWindow) {
      setTestLockState({ lockedBefore: false, lockedAfter: false, remainingSeconds: null });
      setTimeExpired(false);
      setAutoSubmitted(false); // ✅ reset when leaving test window
      return;
    }


    const { start, end } = testWindow;

    const tick = () => {
      const { expired, ...lockState } = testClock({
        start,
        end,
        submitted: !!activity?.submitted_at, // DB truth only
        now: Date.now() + clockOffsetRef.current,
      });
      setTestLockState(lockState);
      setTimeExpired(expired);
    };

    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [isTestMode, testWindow, activity?.submitted_at]);

  // The test has started and its questions are not here yet: ask until they are.
  const mustAskForQuestions = waitingForQuestions && !missedTest && !needsCode && !testLockState.lockedBefore && testLockState.remainingSeconds != null;
  useEffect(() => {
    if (!mustAskForQuestions) return undefined;
    return keepAsking(() => loadActivityRef.current());
  }, [mustAskForQuestions, instanceId]);

  // ✅ Auto-submit exactly once when time expires (test mode only)
  // MUST be top-level (not nested)
  useEffect(() => {
    if (!isTestMode) return;
    if (!isStudent) return;
    if (!!activity?.submitted_at) return;        // use DB truth
    if (testLockState.lockedBefore) return;
    if (!questionsLoaded) return; // or an empty test would be handed in
    if (!timeExpired) return;
    if (autoSubmitted) return;

    (async () => {
      try {
        setAutoSubmitted(true);
        await handleSubmit(); // uses your TEST MODE PATH
      } catch (err) {
        console.error('Auto-submit failed:', err);
        // don't retry in a loop
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    isTestMode,
    isStudent,
    activity?.submitted_at,
    testLockState.lockedBefore,
    questionsLoaded,
    timeExpired,
    autoSubmitted,
    instanceId,
  ]);

  // A web page cannot prevent a tab/app switch, but it can reliably detect
  // that the page became hidden. The server persists the count so refreshing
  // the page cannot reset the first-warning/second-submit policy.
  useEffect(() => {
    const canMonitor =
      isTestMode &&
      isStudent &&
      Number(activity?.test_focus_enforcement) === 1 &&
      !!instanceId &&
      !activity?.submitted_at &&
      !testLockState.lockedBefore &&
      questionsLoaded &&
      !needsCode;

    if (!canMonitor) return undefined;

    const recordFocusLoss = async (event) => {
      // visibilitychange fires twice (hidden + visible); only act when hiding
      if (event?.type === 'visibilitychange' && !document.hidden) return;
      if (focusLossRequestRef.current || focusAutoSubmitRef.current) return;

      focusLossRequestRef.current = true;
      try {
        const response = await fetch(
          `${API_BASE_URL}/api/activity-instances/${instanceId}/focus-loss`,
          {
            method: 'POST',
            credentials: 'include',
            keepalive: true,
          },
        );
        const result = await response.json().catch(() => ({}));
        if (!response.ok || !result.ok) {
          console.warn('Could not record test focus loss:', result?.error || response.status);
          return;
        }

        if (result.action === 'submit') {
          focusAutoSubmitRef.current = true;
          setFocusWarning('Your test is being submitted because you left the exam window a second time.');
          await handleSubmit();
          return;
        }

        // First violation — show blocking modal
        setShowFocusModal(true);
      } catch (err) {
        console.warn('Could not record test focus loss:', err);
      } finally {
        focusLossRequestRef.current = false;
      }
    };

    document.addEventListener('visibilitychange', recordFocusLoss);
    window.addEventListener('blur', recordFocusLoss);
    return () => {
      document.removeEventListener('visibilitychange', recordFocusLoss);
      window.removeEventListener('blur', recordFocusLoss);
    };
    // handleSubmit is a function declaration below, as in the timed-submit effect above.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    isTestMode,
    isStudent,
    instanceId,
    activity?.submitted_at,
    activity?.test_focus_enforcement,
    needsCode,
    testLockState.lockedBefore,
    questionsLoaded,
  ]);


  async function saveResponse(instanceId, key, value) {
    if (!canPersistDrafts) return;
    await fetch(`${API_BASE_URL}/api/responses/draft-bulk`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({
        instanceId,
        userId: user.id,
        answers: { [key]: value },
      }),
    });
  }

  async function loadHistory() {
    try {
      const url = `${API_BASE_URL}/api/activity-instances/${instanceId}/responses/history`;
      console.log('[HISTORY] fetching', { url, instanceId });

      const res = await fetch(url, {
        credentials: 'include',
      });

      const raw = await res.text();
      console.log('[HISTORY] response', {
        ok: res.ok,
        status: res.status,
        rawHead: raw.slice(0, 500),
      });

      if (!res.ok) {
        throw new Error(`Failed to load history: ${res.status}`);
      }

      let data = null;
      try {
        data = raw ? JSON.parse(raw) : null;
      } catch (e) {
        console.error('[HISTORY] JSON parse failed', e);
        throw e;
      }

      console.log('[HISTORY] parsed', data);
      const rows = Array.isArray(data) ? data : data?.rows || [];

      console.log(
        '[HISTORY rows for 2a]',
        rows.filter((r) => String(r.question_id || '').startsWith('2a'))
      );

      if (Array.isArray(data)) {
        setHistoryRows(data);
      } else if (Array.isArray(data?.rows)) {
        setHistoryRows(data.rows);
      } else {
        console.warn('[HISTORY] unexpected payload shape', data);
        setHistoryRows([]);
      }
    } catch (err) {
      console.error('Failed to load response history', err);
      setHistoryRows([]);
    }
  }

  if (!user) {
    return (
      <Container className="mt-4">
        <Alert variant="danger">User not loaded. Please log in again.</Alert>
      </Container>
    );
  }

  // What the AI grader reads for a question's written part. A question can ask
  // for a table and a written answer together; both must reach the grader, not
  // whichever one happens to be filled in first.
  function combineTableAndText(baseAnswer, tableMarkdown) {
    const text = String(baseAnswer || '').trim();
    const table = String(tableMarkdown || '').trim();
    if (text && table && text !== table) return `${table}\n\n### Written response\n\n${text}`;
    return text || table;
  }

  function buildMarkdownTableFromBlock(block, container) {
    if (!block.tableBlocks?.length) return '';
    let result = '';
    for (let t = 0; t < block.tableBlocks.length; t++) {
      const table = block.tableBlocks[t];
      result += `### ${table.title || 'Table'}\n\n`;
      const colCount = table.rows[0]?.length || 0;
      const markdownRows = [];
      for (let row = 0; row < table.rows.length; row++) {
        const cells = table.rows[row].map((cell, col) => {
          if (cell.type === 'static') return cell.content || '';
          if (cell.type === 'input') {
            const key = `${questionKey(block)}table${t}cell${row}_${col}`;
            const domVal = container.querySelector(`[data-response-key="${key}"]`)?.value?.trim() || '';
            const val = domVal || existingAnswers?.[key]?.response?.trim() || '';
            return val;
          }
          return '';
        });
        markdownRows.push(`| ${cells.join(' | ')} |`);
      }
      if (markdownRows.length > 0) {
        const header = markdownRows[0];
        const separator = `| ${'--- |'.repeat(colCount)}`;
        result += [header, separator, ...markdownRows.slice(1)].join('\n') + '\n\n';
      }
    }
    return result;
  }

  // Normalize code for "changed?" checks
  function normalizeCode(s = '') {
    return String(s)
      .replace(/\r\n/g, '\n')
      .replace(/[ \t]+$/gm, '')
      .trim();
  }

  function collectQuestionCodeBlocks(block, qid, container, existingAnswers) {
    const prefix = `${qid}code`;

    // 1) Build authored blocks list in order
    const authoredBlocks = [
      ...(block?.pythonBlocks ?? []).map(b => ({ lang: 'python', content: b.content })),
      ...(block?.turtleBlocks ?? []).map(b => ({ lang: 'python', content: b.content })),
      ...(block?.cppBlocks ?? []).map(b => ({ lang: 'cpp', content: b.content })),
      ...(block?.codeBlocks ?? []).map(b => ({ lang: (b.lang || 'python'), content: b.content })),
    ];

    // ✅ YOUR POLICY: only keep the most recent authored code block
    const lastAuthored = authoredBlocks.length ? authoredBlocks[authoredBlocks.length - 1] : null;

    // Helper: get current code for a specific key, preferring live DOM/editor state
    const getLiveCodeForKey = (key) => {
      // A) Prefer DOM textarea if it exists (works for your current renderBlocks textarea approach)
      const ta = container?.querySelector?.(`textarea[data-response-key="${key}"]`);
      if (ta && typeof ta.value === 'string') return ta.value;

      // B) Otherwise prefer your in-memory ref (set by handleCodeChange)
      const fromRef = codeByKeyRef?.current?.[key];
      if (typeof fromRef === 'string') return fromRef;

      // C) Otherwise fallback to what’s already saved
      const fromDB = existingAnswers?.[key]?.response;
      if (typeof fromDB === 'string') return fromDB;

      return null;
    };

    // 2) If parser indicates code exists, we expose ONE cell: qidcode1
    if (lastAuthored) {
      const key = `${prefix}1`;

      const live = getLiveCodeForKey(key);
      const template = lastAuthored.content || '';
      const lang = lastAuthored.lang || 'python';

      // live > db/ref > template
      const code = (live != null ? live : template);

      return [{ key, lang, code: code ?? '', template }];
    }

    // 3) Fallback: if parser didn't annotate, discover keys from DB/DOM
    const keysFromDB = Object.keys(existingAnswers || {})
      .filter(k => k.startsWith(prefix))
      .sort((a, b) => (Number(a.replace(prefix, '')) || 0) - (Number(b.replace(prefix, '')) || 0));

    // If we found multiple keys, keep ONLY the most recent one (highest index)
    const chosenKey =
      keysFromDB.length ? keysFromDB[keysFromDB.length - 1]
        : `${prefix}1`;

    const live = getLiveCodeForKey(chosenKey);
    const code = live ?? '';

    return [{ key: chosenKey, lang: 'python', code, template: '' }];
  }


  // Prefer parser hints; otherwise fallback to simple detection
  function pickLangForBlock(block, studentCode) {
    if (Array.isArray(block?.cppBlocks) && block.cppBlocks.length) return 'cpp';
    if (Array.isArray(block?.pythonBlocks) && block.pythonBlocks.length) return 'python';
    if (Array.isArray(block?.turtleBlocks) && block.turtleBlocks.length) return 'python'; // ✅ fix
    const generic =
      Array.isArray(block?.codeBlocks) && block.codeBlocks[0]?.lang
        ? String(block.codeBlocks[0].lang).toLowerCase()
        : null;
    return generic || detectLanguageFromCode(studentCode) || 'python';
  }

  function buildTestSubmissionPayload(blocks, container, existingAnswers) {
    const answers = {};
    const questions = [];

    for (const block of blocks) {
      if (block.type !== 'question') continue;

      const qid = questionKey(block);
      const questionText = getQuestionText(block, qid);

      // 1) Base written/text response (if any)
      const textEl = container.querySelector(`textarea[data-response-key="${qid}"]`);
      const checkedChoice = container.querySelector(
        `input[name="multiple-choice-${qid}"]:checked`
      );

      const baseAnswer =
        textEl?.value?.trim() ||
        checkedChoice?.value?.trim() ||
        existingAnswers?.[qid]?.response?.trim?.() ||
        '';

      // 2) Table inputs (if any)
      let tableHasInput = false;
      let tableMarkdown = '';

      if (block.tableBlocks?.length > 0) {
        for (let t = 0; t < block.tableBlocks.length; t++) {
          const table = block.tableBlocks[t];

          for (let row = 0; row < table.rows.length; row++) {
            for (let col = 0; col < table.rows[row].length; col++) {
              const cell = table.rows[row][col];
              if (cell.type === 'input') {
                const key = `${qid}table${t}cell${row}_${col}`;
                const domVal = container.querySelector(`[data-response-key="${key}"]`)?.value?.trim() || '';
                // Fall back to existingAnswers so table cells are captured even if the DOM
                // element is momentarily absent (e.g. React hasn't flushed yet).
                const val = domVal || existingAnswers?.[key]?.response?.trim() || '';
                if (val !== '') {
                  answers[key] = val;
                  tableHasInput = true;
                }
              }
            }
          }
        }

        if (tableHasInput) {
          // Build a markdown snapshot of the student's table for grading
          tableMarkdown = buildMarkdownTableFromBlock(block, container);
        }
      }

      // 3) Harness output — gather mirrors like 1aoutput1, 1aoutput2, ...
      const outputEls = container.querySelectorAll(
        `[data-output-key^="${qid}output"]`
      );

      let combinedOutput = '';
      outputEls.forEach((el) => {
        const text = (el.textContent || '').trim();
        if (text) {
          combinedOutput += (combinedOutput ? '\n' : '') + text;
        }
      });

      const outputKey = `${qid}output`;
      const outputText =
        combinedOutput ||
        (existingAnswers[outputKey]?.response || '').trim();

      if (outputText) {
        answers[outputKey] = outputText;
      }

      // 4) Collect code cells for this question
      const rawCodeCells = collectQuestionCodeBlocks(
        block,
        qid,
        container,
        existingAnswers
      );

      // Save each code cell into answers as well (so it’s snapshotted)
      rawCodeCells.forEach(({ key, code }) => {
        answers[key] = code || '';
      });

      // Shape for the grader: only keep non-empty code cells, with lang + label
      const codeCells = rawCodeCells
        .map(({ key, code }) => {
          const src = code || '';
          return {
            code: src,
            lang: pickLangForBlock(block, src),
            label: key,      // lets the grader know which cell this is
          };
        })
        .filter((c) => c.code.trim() !== '');

      // 5) Decide what becomes the written "responseText" for grading.
      //    Keep artifact types separate: program output and code submissions
      //    must not be stored under the main written-response key.
      const finalResponse = baseAnswer || tableMarkdown || '';

      if (finalResponse) {
        // Store main response for this question under its qid
        answers[qid] = finalResponse;
      }
      const gradedResponse = combineTableAndText(baseAnswer, tableMarkdown);

      // 6) Push question object for gradeTestQuestion
      questions.push({
        qid,
        questionText,
        scores: block.scores || {},
        responseText: gradedResponse,
        codeCells,
        outputText,
        // rubric: block.scores || {}, // optional; gradeTestQuestion already falls back to scores
      });
    }

    return { answers, questions };
  }

  function bucketPoints(bucket) {
    if (bucket == null) return 0;
    if (typeof bucket === 'number') return bucket;
    if (typeof bucket === 'object' && typeof bucket.points === 'number') return bucket.points;
    return 0;
  }

  function normalizeScoreBands(scores = {}) {
    return {
      response: scores.response || null,
      code: scores.code || null,
      output: scores.output || null,
    };
  }

  function normalizeQuestionGradeResult({ block, payload, result, scores: previewScores = null }) {
    const scores = normalizeScoreBands(previewScores || block?.scores || {});
    const maxCodePts = bucketPoints(scores.code);
    const maxRunPts = bucketPoints(scores.output);
    const maxRespPts = bucketPoints(scores.response);

    const multipleChoice = block?.multipleChoice || null;
    const isMultipleChoice =
      Array.isArray(multipleChoice?.choices) && multipleChoice.choices.length >= 2;
    const hasChoiceScores =
      !!multipleChoice?.hasChoiceScores ||
      multipleChoice?.choices?.some((choice) => Number.isInteger(choice?.points));

    const responseText = String(payload?.responseText || '').trim();
    const selectedChoice = responseText;

    let codeScore = Number(result?.codeScore ?? 0);
    let runScore = Number(result?.runScore ?? 0);
    let responseScore = Number(result?.responseScore ?? 0);
    let codeFeedback = String(result?.codeFeedback ?? '').trim();
    let runFeedback = String(result?.runFeedback ?? '').trim();
    let responseFeedback = String(result?.responseFeedback ?? '').trim();

    if (isMultipleChoice && maxRespPts > 0) {
      if (hasChoiceScores) {
        const selected = multipleChoice.choices.find((choice) => choice.value === selectedChoice);
        responseScore = Number(selected?.points || 0);
        responseFeedback = selected
          ? `Selected answer earned ${responseScore}/${maxRespPts} points.`
          : 'No answer was selected.';
      } else {
        const correctAnswer = String(multipleChoice?.correctAnswer || '').trim();
        if (!correctAnswer) {
          responseScore = 0;
          responseFeedback = 'This multiple-choice question is missing a correct answer, so it cannot be graded as a test item.';
        } else {
          const isCorrect = selectedChoice === correctAnswer;
          responseScore = isCorrect ? maxRespPts : 0;
          responseFeedback = isCorrect ? '' : 'Selected answer does not match the correct choice.';
        }
      }
    }

    codeScore = Math.max(0, Math.min(maxCodePts, Number.isFinite(codeScore) ? codeScore : 0));
    runScore = Math.max(0, Math.min(maxRunPts, Number.isFinite(runScore) ? runScore : 0));
    responseScore = Math.max(
      0,
      Math.min(maxRespPts, Number.isFinite(responseScore) ? responseScore : 0)
    );

    const earnedTotal = codeScore + runScore + responseScore;
    const maxTotal = maxCodePts + maxRunPts + maxRespPts;

    return {
      status: 'ready',
      qid: payload?.qid || null,
      questionText: payload?.questionText || '',
      selectedChoice,
      codeScore,
      runScore,
      responseScore,
      codeFeedback,
      runFeedback,
      responseFeedback,
      maxCode: maxCodePts,
      maxRun: maxRunPts,
      maxResp: maxRespPts,
      earnedTotal,
      maxTotal,
      gradedAt: new Date().toISOString(),
    };
  }


  function isGroupCodeOnlyQuestion(block) {
    const hasTextOrTable = !!block?.hasTextResponse || !!block?.hasTableResponse;
    if (hasTextOrTable) return false;

    const hasAnyCode =
      (block?.pythonBlocks?.length || 0) > 0 ||
      (block?.turtleBlocks?.length || 0) > 0 ||
      (block?.cppBlocks?.length || 0) > 0 ||
      (block?.codeBlocks?.length || 0) > 0;

    return hasAnyCode;
  }

  // Saved \file contents: shared files in group runs, every edited file in tests.
  // They are not inside the submitted group's DOM, so add them explicitly.
  function addSavedFileAnswers(answers) {
    for (const [key, entry] of Object.entries(existingAnswers || {})) {
      if (isFileResponseKey(key)) answers[key] = String(entry?.response ?? '');
    }
    return answers;
  }

  // Code boxes placed in a question group but outside any \question (keys
  // like "1code1") belong to no question, so the per-question loop never
  // collects them. Without this the group submit drops them, and since the
  // submit clears drafts, the edits are lost.
  function addGroupCodeAnswers(answers, container) {
    const els = container?.querySelectorAll?.('textarea[data-response-key]') || [];
    for (const el of els) {
      const key = el.getAttribute('data-response-key') || '';
      if (!/^\d+code\d+$/.test(key) || key in answers) continue;
      answers[key] = String(el.value ?? codeByKeyRef.current?.[key] ?? '');
    }
    return answers;
  }

  // Files the program runs with, for the AI code check.
  function supportingFilesForAi() {
    return Object.entries(fileContentsRef.current || {})
      .map(([name, content]) => ({ name, content: String(content ?? '') }))
      .filter((f) => f.name && f.content.trim());
  }

  function collectAllVisibleAnswers() {
    const answers = {};

    document
      .querySelectorAll('[data-response-key]')
      .forEach((el) => {
        const key = el.getAttribute('data-response-key');

        if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
          answers[key] = el.value || '';
        } else {
          answers[key] = el.textContent || '';
        }
      });

    return answers;
  }
  function collectVisibleAnswersFromContainer(container) {
    const answers = {};
    container.querySelectorAll('[data-response-key]').forEach((el) => {
      const key = el.getAttribute('data-response-key');
      if (!key) return;
      answers[key] = 'value' in el ? (el.value ?? '') : (el.textContent ?? '');
    });
    return answers;
  }
  /**
   * One question's work, as { kind, answer, output, codeContext, files, missing }.
   * What must be saved is added to `answers`. `missing` says what is still to do.
   * A question with a written or table answer is judged on that; only a question
   * with nothing but code is judged on its program.
   */
  function collectGroupQuestion(block, qid, container, answers) {
    const cells = collectQuestionCodeBlocks(block, qid, container, existingAnswers);
    cells.forEach(({ key, code }) => { answers[key] = code; });
    const output = [...container.querySelectorAll(`[data-output-key^="${qid}output"]`)]
      .map((el) => (el.textContent || '').trim()).filter(Boolean).join('\n') ||
      String(existingAnswers?.[`${qid}output`]?.response ?? '').trim();

    if (isGroupCodeOnlyQuestion(block)) {
      const code = String(cells.at(-1)?.code ?? '').trim();
      const files = supportingFilesForAi();
      if (!code) return { kind: 'code', answer: '', missing: 'Unanswered: add or change code before submitting.' };
      // The work may be all in the activity files this code uses (the box is
      // only a test), so an edit there counts as a change too.
      const changed = cells.some(({ code: now, template }) => normalizeCode(now) !== normalizeCode(template || '')) ||
        editedFilesUsedBy(
          cells.map((cell) => cell.code).join('\n'),
          (block?.codeBlocks ?? []).at(-1)?.includeFiles,
          fileContentsRef.current || {},
          collectStarterFiles(preamble, groups)
        ).length > 0;
      return {
        kind: 'code', answer: code, output, files,
        missing: changed ? null : 'Unanswered: change the starter program to solve the task, then submit.',
      };
    }

    const written =
      String(container.querySelector(`[data-response-key="${qid}"]`)?.value ?? '').trim() ||
      String(existingAnswers?.[qid]?.response ?? '').trim();
    let hasTable = false;
    (block.tableBlocks || []).forEach((table, t) => {
      table.rows.forEach((row, r) => row.forEach((cell, c) => {
        if (cell.type !== 'input') return;
        const key = `${qid}table${t}cell${r}_${c}`;
        const value = container.querySelector(`[data-response-key="${key}"]`)?.value?.trim() || '';
        if (value) { answers[key] = value; hasTable = true; }
      }));
    });
    const table = block.hasTableResponse && hasTable ? buildMarkdownTableFromBlock(block, container) : '';
    const answer = table ? combineTableAndText(written, table) : written;
    // The text box must not be overwritten with the table when there is text.
    if (answer) answers[qid] = written || answer;
    return {
      kind: 'text', answer, output,
      codeContext: cells.map((cell) => cell.code).filter(Boolean).join('\n\n'),
      codeChanged: cells.some(({ code, template }) => normalizeCode(code) !== normalizeCode(template || '')),
      missing: answer ? null : 'Unanswered: enter a response before submitting.',
    };
  }

  // What the group sees above its questions: the introduction, and code and
  // output that belong to no single question.
  function groupMaterial(container, group, questions) {
    const boxes = [...container.querySelectorAll('textarea[data-response-key]')]
      .filter((el) => /^\d+code\d+$/.test(el.getAttribute('data-response-key') || ''))
      .map((el) => el.value);
    const code = boxes.length ? boxes : (group?.content || [])
      .filter((block) => GROUP_CODE_TYPES.includes(block?.type)).map((block) => block.content);
    const output = [...container.querySelectorAll('[data-output-key]')]
      .filter((el) => !questions.some(({ qid }) => (el.getAttribute('data-output-key') || '').startsWith(`${qid}output`)))
      .map((el) => (el.textContent || '').trim());
    const part = (title, list) => {
      const text = list.filter((item) => String(item || '').trim()).join('\n\n');
      return text ? `${title}:\n${text}` : '';
    };
    return [
      part('Introduction', [group?.intro?.content]),
      part('Code', code),
      part('Output the group saw', output),
    ].filter(Boolean).join('\n\n');
  }

  // After a submit: bring the first question to work on, or to talk about, into view.
  function showWhatIsLeft(groupNum) {
    window.setTimeout(() => {
      const group = document.querySelector(`[data-question-group="${groupNum}"]`);
      (group?.querySelector('[data-remark="work"]') || group?.querySelector('[data-remark="follow_up"], [data-remark="question"]'))
        ?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }, 50);
  }

  // Remarks saved by version 1.
  function clearShownFeedback(qids) {
    const without = (prev) => Object.fromEntries(
      Object.entries(prev).filter(([key]) => !qids.some((qid) => key === qid || key.startsWith(`${qid}code`)))
    );
    setTextFeedbackShown(without);
    setCodeFeedbackShown(without);
    setFollowupsShown(without);
  }

  /**
   * trigger (group activities): 'check' (Submit), 'continue' (their button) or
   * 'time' (the page takes the group on). Tests, labs and practice ignore it.
   */
  async function handleSubmit(trigger = 'check', targetGroupIndex = null) {
    let groupNum;
    let submitGroupIndex = null;
    if (isSubmitting) return;
    // ✅ DEMO MODE: skip ALL evaluation logic
    if (isSubmitting) return;
    setSubmitAlert(null);
    setIsSubmitting(true);

    if (isDemoMode) {
      try {
        const container = document.querySelector('[data-current-group="true"]');
        if (!container) return;

        const answers = collectVisibleAnswersFromContainer(container);

        if (canPersistDrafts) {
          await fetch(`${API_BASE_URL}/api/responses/bulk-save`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'include',
            body: JSON.stringify({
              instanceId,
              userId: user.id,
              answers,
            }),
          });
        } else {
          setExistingAnswers((prev) => {
            const next = { ...prev };
            Object.entries(answers).forEach(([key, value]) => {
              next[key] = {
                ...(next[key] || {}),
                response: value,
                type: 'text',
              };
            });
            return next;
          });
        }

        // do NOT call setCurrentGroupIndex(...)
        // instead update the activity state that actually drives progression
        setActivity((prev) =>
          prev
            ? { ...prev, completed_groups: Number(prev.completed_groups ?? 0) + 1 }
            : prev
        );
      } catch (e) {
        console.error('Demo submit failed:', e);
      } finally {
        setIsSubmitting(false);
      }
      return;
    }
    setSubmitAlert(null);
    setIsSubmitting(true);

    let groupSubmissionString = null;
    let container = null;
    let blocks = null;
    const useTestSubmissionFlow = (isTestMode && canSubmitTest) || (isAssignmentMode && canSubmitAssignment);
    // ✅ TEST MODE: collect from the whole page + all question blocks
    if (useTestSubmissionFlow) {
      container = document;

      // Grab ALL blocks from ALL groups so we grade everything.
      blocks = groups.flatMap((g) => [g.intro, ...(g.content || [])]);
    } else {
      // ✅ LEARNING MODE: unchanged behavior (one group at a time)
      submitGroupIndex = isSandbox ? Number(targetGroupIndex ?? 0) : currentGroupIndex;
      container = isSandbox
        ? document.querySelector(`[data-sandbox-group="${submitGroupIndex}"]`)
        : document.querySelector('[data-current-group="true"]');
      if (!container) {
        alert('Error: No editable group found.');
        setIsSubmitting(false);
        return;
      }

      /*dbg('handleSubmit start', {
        isTestMode,
        currentGroupIndex,
        groupCount: groups.length,
        editableContainerFound: !!container,
        editableContainerAttr: container?.getAttribute('data-current-group'),
      });*/

      if (submitGroupIndex >= groups.length) {
        setIsSubmitting(false);
        return;
      }

      const currentGroup = groups[submitGroupIndex];

      // ✅ backend groupNum must be derived from instance progress (NOT block.groupId)
      const completedCount = Number(activity?.completed_groups ?? 0);
      groupNum = isSandbox ? submitGroupIndex + 1 : completedCount + 1; // ✅ 1-based, ALWAYS

      blocks = [currentGroup.intro, ...currentGroup.content];

      groupSubmissionString = buildGroupSubmissionString({
        groupNum,
        blocks,
        container,
        existingAnswers,
      });
      /*console.log('[RETRY_FINGERPRINT]', {
        groupNum,
        retriesRequired,
        len: groupSubmissionString.length,
      });*/

      /*dbg('handleSubmit blocks', {
        blocksLen: blocks?.length,
        qids: (blocks || [])
          .filter(b => b?.type === 'question')
          .map(b => questionKey(b)),
      });*/
    }


    // ---------- TEST MODE PATH ----------
    if (useTestSubmissionFlow) {
      try {
        const { answers, questions } = buildTestSubmissionPayload(
          blocks,
          container,
          existingAnswers
        );
        addSavedFileAnswers(answers);
        console.log('[TEST SUBMIT payload]', {
          answersKeys: Object.keys(answers),
          questionsCount: questions.length,
          tableKeys: Object.keys(answers).filter(k => /table\d+cell/.test(k)),
        });

        const submissionEndpoint = isAssignmentMode ? 'submit-assignment' : 'submit-test';
        const res = await fetch(
          `${API_BASE_URL}/api/activity-instances/${instanceId}/${submissionEndpoint}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'include',
            body: JSON.stringify({
              studentId: user.id,
              answers,
              questions,
            }),
          }
        );

        const kindLabel = isPracticeMode ? 'Practice test' : isAssignmentMode ? 'Lab' : 'Test';
        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          alert(
          `${kindLabel} submission failed: ${err.error || 'Unknown error submitting this activity.'
            }`
          );
          setIsSubmitting(false);
          return;
        }

        // console.log('[RUNDBG] after submit, about to reload', { loading: loadingRef.current, t: Date.now() });
        await loadActivity();
        //console.log('[RUNDBG] after submit, reload done');
        alert(
          isPracticeMode
            ? 'Practice test graded. Your score is at the top, and each question shows what you got right, what you missed, and why.'
            : `${kindLabel} submitted. Your answers have been recorded.`
        );
      } catch (err) {
        console.error('❌ Assessment submission failed:', err);
        alert(`An error occurred submitting the ${isPracticeMode ? 'practice test' : isAssignmentMode ? 'lab' : 'test'}.`);
      } finally {
        setIsSubmitting(false);
      }
      return; // 🚪 do not run learning-mode group logic
    }

    // ---------- GROUP ACTIVITIES ----------
    // Save the work, ask for coaching on the whole question group, and go on
    // when the server says so (server/coaching/).
    const group = groups[submitGroupIndex];
    const leaving = trigger !== 'check';
    const answers = {};
    const questions = [];     // for the saved marks
    const forCheck = [];      // for the AI
    const missing = {};

    for (const block of blocks) {
      if (block?.type !== 'question') continue;
      const qid = questionKey(block);
      const work = collectGroupQuestion(block, qid, container, answers);
      if (work.missing) missing[qid] = work.missing;

      const coached = canRunAI && !isSurveyMultipleChoice(block) && !isLockedFU(qid) &&
        !isNoAI(block.followups?.[0]) && !isNoAI(block.feedback?.[0]);
      questions.push({ qid, kind: work.kind, coached });
      if (coached) {
        forCheck.push(questionForCheck(block, {
          ...work, qid, questionText: getQuestionText(block, qid), answer: work.missing ? '' : work.answer,
        }));
      }
    }

    setUnansweredShown(missing);
    if (Object.keys(missing).length && (!leaving || coaching.askForBlank(groupNum))) {
      setSubmitAlert(leaving
        ? 'Before you go on, write your best thinking so far, even if you are not sure.'
        : `Please answer every question first. Missing: ${Object.keys(missing).join(', ')}`);
      setIsSubmitting(false);
      return;
    }

    setUnansweredShown({});

    let result = { advance: true, forced: leaving && Object.keys(missing).length > 0, open: {}, state: null };
    if (forCheck.length) {
      try {
        const previous = sandboxCoachingRef.current[groupNum];
        result = await coaching.check({
          groupNum,
          trigger,
          plan: sectionPlan(groups, submitGroupIndex),
          questions: forCheck,
          material: groupMaterial(container, group, questions),
          ...authorSettings(activity),
          ...(canPersistAIResults ? {} : { previous }),
        }, { preview: !canPersistAIResults });
      } catch (err) {
        setSubmitAlert(err.message);
        setIsSubmitting(false);
        return;
      }
      if (!result) {
        // The server could not be reached: nobody is stuck, and nothing says "wrong".
        const state = {
          ...coaching.states[groupNum], groupNum, canContinue: true, finished: leaving,
          reply: { kind: 'unavailable', text: null },
        };
        coaching.applyState(state);
        result = { advance: leaving, forced: leaving, open: {}, state };
      }
      if (result.previous) sandboxCoachingRef.current[groupNum] = result.previous;
    }

    const { advance } = result;
    const marks = coachingMarks(questions, { advance, open: result.open, remarks: result.state?.questions });
    Object.assign(answers, marks.answers);
    addSavedFileAnswers(answers);
    addGroupCodeAnswers(answers, container);
    clearShownFeedback(questions.map((question) => question.qid));

    if (!canPersistSubmissions) {
      setExistingAnswers((prev) => {
        const next = { ...prev };
        Object.entries(answers).forEach(([key, value]) => {
          next[key] = { ...(next[key] || {}), response: value, type: 'text' };
        });
        return next;
      });
      setIsSubmitting(false);
      if (!advance) showWhatIsLeft(groupNum);
      return;
    }

    try {
      const response = await fetch(`${API_BASE_URL}/api/activity-instances/${instanceId}/submit-group`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          studentId: user.id,
          groupNum,
          retriesRequired: 0,
          forceOverride: advance && result.forced,
          attempt: {
            submissionString: groupSubmissionString,
            blocked: !advance,
            canAdvance: advance,
            unanswered: marks.unanswered,
            answers,
          },
        }),
        signal: AbortSignal.timeout(30000),
      });
      if (!response.ok) {
        const { error } = await response.json().catch(() => ({}));
        setSubmitAlert(`Your answers could not be saved: ${error || 'please try again.'}`);
        return;
      }

      // The submitted answers are now saved, so a later reload may restore them.
      dirtyTextQidsRef.current.clear();

      const saved = await response.json().catch(() => ({}));
      const before = Number(activity?.completed_groups ?? 0);
      const after = saved?.completed_groups != null ? Number(saved.completed_groups) : null;
      const advanced = Number.isFinite(after) && after > before;

      setActivity((prev) => (prev ? {
        ...prev,
        ...(Number.isFinite(after) ? { completed_groups: after } : {}),
        ...(saved?.progress_status ? { progress_status: saved.progress_status } : {}),
      } : prev));
      if (Object.prototype.hasOwnProperty.call(saved || {}, 'activeStudentId')) {
        setActiveStudentId(saved.activeStudentId != null ? Number(saved.activeStudentId) : null);
      }

      if (!advanced) {
        await loadActivity();
        showWhatIsLeft(groupNum);
        return;
      }
      window.setTimeout(() => {
        loadActivity().catch((err) => console.error('❌ Background reload after submit failed:', err));
      }, 250);

      if (submitGroupIndex + 1 === groups.length) {
        await fetch(`${API_BASE_URL}/api/responses/mark-complete`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({ instanceId }),
        });
      }
    } catch (err) {
      console.error('❌ Submission failed:', err);
      setSubmitAlert('Your answers could not be saved. Check your connection and try again.');
    } finally {
      setIsSubmitting(false);
    }
  } // END handleSubmit

  async function handleRegradeTest() {
    if (isSubmitting) return;
    if (!canRegradeTests) return;

    console.log('[REGRD] click', {
      t: Date.now(),
      instanceId,
      isTestMode,
      isInstructor,
      submitted_at: activity?.submitted_at,
      submitted_by_user_id: activity?.submitted_by_user_id,
    });

    setIsSubmitting(true);

    const controller = new AbortController();
    // A full-test regrade can include several AI-scored code/written responses.
    // Keep the request alive long enough for the server to process the whole attempt.
    const regradeTimeoutMs = 180000;
    const timeoutId = setTimeout(() => controller.abort(), regradeTimeoutMs);

    try {
      const studentId = activity?.submitted_by_user_id || null;

      const blocks = groups.flatMap((g) => [g.intro, ...(g.content || [])]);

      const answers = {};
      const questions = [];

      for (const block of blocks) {
        if (block?.type !== 'question') continue;

        const qid = questionKey(block);
        const questionText = getQuestionText(block, qid);

        const responseText = String(existingAnswers?.[qid]?.response ?? '').trim();

        const codeKeys = Object.keys(existingAnswers || {})
          .filter((k) => k.toLowerCase().startsWith(`${qid}code`))
          .sort();

        codeKeys.forEach((k) => { answers[k] = String(existingAnswers?.[k]?.response ?? ''); });

        const outputKey = `${qid}output`;
        const outputText = String(existingAnswers?.[outputKey]?.response ?? '').trim();
        if (outputText) answers[outputKey] = outputText;

        answers[qid] = responseText;

        // Table cells, so the regrade keeps them and the grader sees the table.
        const tableKeys = Object.keys(existingAnswers || {})
          .filter((k) => k.startsWith(`${qid}table`) && String(existingAnswers?.[k]?.response ?? '').trim());
        tableKeys.forEach((k) => { answers[k] = String(existingAnswers[k].response); });
        const gradedResponse = tableKeys.length
          ? combineTableAndText(responseText, buildMarkdownTableFromBlock(block, document))
          : responseText;

        const codeCells = codeKeys
          .map((k) => {
            const code = String(existingAnswers?.[k]?.response ?? '');
            return { code, lang: pickLangForBlock(block, code), label: k };
          })
          .filter((c) => c.code.trim() !== '');

        questions.push({ qid, questionText, scores: block.scores || {}, responseText: gradedResponse, codeCells, outputText });
      }
      // The student's saved \file copies; without them the grader sees the starters.
      addSavedFileAnswers(answers);

      const submissionEndpoint = isAssignmentMode ? 'submit-assignment' : 'submit-test';
      console.log('[REGRD] about to POST', {
        url: `${API_BASE_URL}/api/activity-instances/${instanceId}/${submissionEndpoint}`,
        studentId,
        answersCount: Object.keys(answers).length,
        questionsCount: questions.length,
      });

      const res = await fetch(
        `${API_BASE_URL}/api/activity-instances/${instanceId}/${submissionEndpoint}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          signal: controller.signal,
          body: JSON.stringify({
            studentId,
            regrade: true,
            answers,
            questions,
          }),
        }
      );

      const raw = await res.text();
      console.log('[REGRD] response', { ok: res.ok, status: res.status, rawHead: raw.slice(0, 200) });

      if (!res.ok) {
        alert(`Regrade failed: ${raw.slice(0, 200) || 'Unknown error'}`);
        return;
      }

      await fetch(`${API_BASE_URL}/api/activity-instances/${instanceId}/recompute-test-totals`, {
        method: 'POST',
        credentials: 'include',
      });
      await loadActivity();

      alert('Regrade complete.');
    } catch (e) {
      console.error('[REGRD] error', e);
      alert(e?.name === 'AbortError' ? 'Regrade timed out after 3 minutes. Please try again or check the server log.' : 'Regrade failed.');
    } finally {
      clearTimeout(timeoutId);
      setIsSubmitting(false);
      console.log('[REGRD] done');
    }
  }

  async function handleMarkTestReviewed() {
    if (!canSaveInstructorScores || !instanceId) return;
    setIsSubmitting(true);
    try {
      const response = await fetch(`${API_BASE_URL}/api/activity-instances/${instanceId}/mark-reviewed`, {
        method: 'POST',
        credentials: 'include',
      });
      if (!response.ok) {
        const error = await response.json().catch(() => ({}));
        throw new Error(error.error || 'Unable to mark the test as reviewed.');
      }
      await loadActivity();
    } catch (err) {
      console.error('Failed to mark test reviewed:', err);
      alert(err.message || 'Unable to mark the test as reviewed.');
    } finally {
      setIsSubmitting(false);
    }
  }

  // Practice: "Clear and retry". Wipes this attempt (answers, grades, drafts)
  // on the server, then reloads the page so no stale answers stay on screen.
  async function handlePracticeReset() {
    if (isResettingPractice) return;
    const ok = window.confirm(
      'Clear and retry?\n\nThis erases all of your answers and your score so you can take the practice test again from the start. This cannot be undone.'
    );
    if (!ok) return;
    setIsResettingPractice(true);
    try {
      const res = await fetch(
        `${API_BASE_URL}/api/activity-instances/${instanceId}/practice-reset`,
        { method: 'POST', credentials: 'include' }
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        alert(`Could not clear the practice test: ${data.error || 'Please try again.'}`);
        setIsResettingPractice(false);
        return;
      }
      window.location.reload();
    } catch (err) {
      console.error('Practice reset failed:', err);
      alert('Could not clear the practice test. Please try again.');
      setIsResettingPractice(false);
    }
  }

  async function handleGradeSingleQuestion(qid) {
    if (gradingQuestionQid || gradingAllQuestions) return;
    if (!isTestMode && !isAssignmentMode) return;

    const block = findQuestionBlockByQid(qid);
    if (!block) return;

    setGradingQuestionQid(qid);

    try {
      const preview = await fetchQuestionGradePreview(block);
      if (!preview) return;

      setQuestionGradePreviews((prev) => ({
        ...prev,
        [qid]: preview,
      }));
    } catch (err) {
      console.error('Single-question grading failed:', err);
      setQuestionGradePreviews((prev) => ({
        ...prev,
        [qid]: {
          status: 'error',
          qid,
          questionText: getQuestionText(block, qid),
          error: err?.message || 'Question grading failed.',
          gradedAt: new Date().toISOString(),
        },
      }));
    } finally {
      setGradingQuestionQid(null);
    }
  }

  async function handleGradeAllQuestions() {
    if (gradingQuestionQid || gradingAllQuestions) return;
    if (!isTestMode && !isAssignmentMode) return;

    const blocksToGrade = groups.flatMap((group) => [group.intro, ...(group.content || [])])
      .filter((block) => block?.type === 'question');
    if (!blocksToGrade.length) return;

    setGradingAllQuestions(true);
    try {
      const nextPreviews = {};
      for (const block of blocksToGrade) {
        const qid = questionKey(block);
        try {
          const preview = await fetchQuestionGradePreview(block);
          if (preview) {
            nextPreviews[qid] = preview;
          }
        } catch (err) {
          console.error('Question grading failed:', err);
          nextPreviews[qid] = {
            status: 'error',
            qid,
            questionText: getQuestionText(block, qid),
            error: err?.message || 'Question grading failed.',
            gradedAt: new Date().toISOString(),
          };
        }
      }

      setQuestionGradePreviews((prev) => ({
        ...prev,
        ...nextPreviews,
      }));
    } finally {
      setGradingAllQuestions(false);
    }
  }

  function clearQuestionGradePreview(qid) {
    setQuestionGradePreviews((prev) => {
      const next = { ...prev };
      delete next[qid];
      return next;
    });
  }

  function clearQuestionGradePreviewForResponseKey(responseKey) {
    const qid = baseQidFromResponseKey(responseKey);
    if (qid) clearQuestionGradePreview(qid);
  }
  // Instructor override: save edited per-question scores & feedback
  async function handleSaveQuestionScores(qid, local) {
    if (!activity || !instanceId || !user?.id) return;
    if (!canSaveInstructorScores) return;

    const answers = {};

    // Normalize numeric scores (allow blank to mean "no score")
    const toNumOrNull = (val) => {
      if (val === '' || val == null) return '';
      const n = Number(val);
      return Number.isNaN(n) ? '' : String(n);
    };

    answers[`${qid}ResponseScore`] = toNumOrNull(local.respScore);
    answers[`${qid}RunScore`] = toNumOrNull(local.runScore);
    answers[`${qid}CodeScore`] = toNumOrNull(local.codeScore);

    // Free-text feedback
    answers[`${qid}ResponseFeedback`] = local.respExplain ?? '';
    answers[`${qid}RunFeedback`] = local.runExplain ?? '';
    answers[`${qid}CodeFeedback`] = local.codeExplain ?? '';

    try {
      // Persist overrides to DB
      await fetch(`${API_BASE_URL}/api/responses/bulk-save`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          instanceId,
          userId: user.id,
          answers,
        }),
      });

      // Update local state so UI reflects changes immediately
      setExistingAnswers((prev) => {
        const next = { ...prev };

        Object.entries(answers).forEach(([key, value]) => {
          next[key] = {
            ...(next[key] || {}),
            response: value,
            type: 'text',
          };
        });

        return next;
      });

      // Recompute overall score on the server so ViewTestsPage and the
      // score banner on this page both reflect the manual override.
      try {
        console.log('[ScoreSave] calling recompute-test-totals for instance', instanceId);
        const recomputeRes = await fetch(
          `${API_BASE_URL}/api/activity-instances/${instanceId}/recompute-test-totals`,
          { method: 'POST', credentials: 'include' }
        );
        console.log('[ScoreSave] recompute status:', recomputeRes.status);
        if (recomputeRes.ok) {
          const totals = await recomputeRes.json();
          console.log('[ScoreSave] recompute totals:', totals);
          if (totals?.ok) {
            setActivity((prev) =>
              prev
                ? { ...prev, points_earned: totals.earned, points_possible: totals.possible }
                : prev
            );
          }
        }
      } catch (recomputeErr) {
        console.warn('[ScoreSave] Score recompute failed (non-fatal):', recomputeErr);
      }

      alert(`Saved updated scores/feedback for ${qid}.`);
    } catch (err) {
      console.error('Failed to save question scores:', err);
      alert('Error saving updated scores. Please try again.');
    }
  }

  // Helper: tri-band scores + feedback for a base question id like "1a"
  function getQuestionScores(qid, block) {
    const codeScoreRaw =
      existingAnswers[`${qid}CodeScore`]?.response ??
      existingAnswers[`${qid}codeScore`]?.response;

    const runScoreRaw =
      existingAnswers[`${qid}RunScore`]?.response ??
      existingAnswers[`${qid}runScore`]?.response;

    const respScoreRaw =
      existingAnswers[`${qid}ResponseScore`]?.response ??
      existingAnswers[`${qid}responseScore`]?.response;

    const codeScore = codeScoreRaw != null ? Number(codeScoreRaw) : null;
    const runScore = runScoreRaw != null ? Number(runScoreRaw) : null;
    const respScore = respScoreRaw != null ? Number(respScoreRaw) : null;

    const codeExplain =
      existingAnswers[`${qid}CodeFeedback`]?.response ||
      existingAnswers[`${qid}CodeExplain`]?.response ||
      '';

    const runExplain =
      existingAnswers[`${qid}RunFeedback`]?.response ||
      existingAnswers[`${qid}RunExplain`]?.response ||
      '';

    const respExplain =
      existingAnswers[`${qid}ResponseFeedback`]?.response ||
      existingAnswers[`${qid}ResponseExplain`]?.response ||
      '';

    const bucketPoints = (bucket) => {
      if (!bucket) return 0;
      if (typeof bucket === 'number') return bucket;
      if (typeof bucket === 'object' && typeof bucket.points === 'number') {
        return bucket.points;
      }
      return 0;
    };

    const scores = block?.scores || {};
    const maxCode = bucketPoints(scores.code);
    const maxRun = bucketPoints(scores.output);
    const maxResp = bucketPoints(scores.response);

    const hasAnyScore =
      codeScoreRaw != null ||
      runScoreRaw != null ||
      respScoreRaw != null ||
      Object.prototype.hasOwnProperty.call(existingAnswers, `${qid}CodeScore`) ||
      Object.prototype.hasOwnProperty.call(existingAnswers, `${qid}RunScore`) ||
      Object.prototype.hasOwnProperty.call(
        existingAnswers,
        `${qid}ResponseScore`
      );

    const earnedTotal =
      (codeScore != null ? codeScore : 0) +
      (runScore != null ? runScore : 0) +
      (respScore != null ? respScore : 0);

    const maxTotal = maxCode + maxRun + maxResp;

    return {
      hasAnyScore,
      // "used/limit" AI output tokens from the last AI grade (instructors only).
      aiTokens: String(existingAnswers[`${qid}AiTokens`]?.response || ''),
      codeScore,
      runScore,
      respScore,
      codeExplain,
      runExplain,
      respExplain,
      maxCode,
      maxRun,
      maxResp,
      earnedTotal,
      maxTotal,
    };
  }

  const isSubmitted = !!activity?.submitted_at;


  const handleVerifyCode = async () => {
    if (!codeInput.trim()) { setCodeError('Please enter the access code.'); return; }
    setCodeChecking(true);
    setCodeError('');
    try {
      const res = await fetch(`${API_BASE_URL}/api/activity-instances/${instanceId}/verify-access-code`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ code: codeInput.trim() }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.ok) {
        setCodeInput('');
        setActivity((prev) => ({ ...prev, code_entered: true }));
        loadActivityRef.current(); // now with the questions
      } else {
        setCodeError(data.error || 'Incorrect code. Try again.');
      }
    } catch {
      setCodeError('Could not verify code. Check your connection.');
    } finally {
      setCodeChecking(false);
    }
  };

  return (
    <>
      <ActivityLoadingOverlay
        show={isSubmitting}
      />
      {refused && !activity ? (
        <Container className="pt-3 mt-2">
          <Alert variant="info">
            {refused.opens_at ? `This activity opens on ${formatUtcToLocal(refused.opens_at)}.` : refused.error}
            {' '}<Alert.Link href="/classes">Back to your classes</Alert.Link>
          </Alert>
        </Container>
      ) : needsCode ? (
        <Container className="pt-3 mt-2">
          <div className="d-flex justify-content-center align-items-center" style={{minHeight:'50vh'}}>
            <div className="card shadow" style={{maxWidth:420,width:'100%'}}>
              <div className="card-body text-center p-4">
                <h4 className="mb-1">🔑 Exam Access Code</h4>
                <p className="text-muted mb-3">Enter the 6-character code your professor has displayed to begin.</p>
                <input
                  className="form-control form-control-lg text-center mb-2"
                  style={{letterSpacing:'0.35em',fontFamily:'monospace',fontSize:'1.6rem',textTransform:'uppercase'}}
                  maxLength={6}
                  value={codeInput}
                  onChange={(e) => setCodeInput(e.target.value.toUpperCase())}
                  onKeyDown={(e) => { if (e.key === 'Enter') handleVerifyCode(); }}
                  placeholder="XXXXXX"
                  autoFocus
                />
                {codeError && <div className="alert alert-danger py-2 small mb-2">{codeError}</div>}
                <button
                  className="btn btn-primary btn-lg w-100"
                  onClick={handleVerifyCode}
                  disabled={codeChecking}
                >
                  {codeChecking ? 'Checking…' : 'Enter Exam'}
                </button>
              </div>
            </div>
          </div>
        </Container>
      ) : (
        <>
      <Container className="pt-3 mt-2">
        <h2>
          {activity?.title
            ? `Activity: ${activity.title}`
            : courseName
              ? `Course: ${courseName}`
              : 'Untitled Activity'}
        </h2>

        <RunActivityTestStatusBanner
          isTestMode={isTestMode}
          isAssignmentMode={isAssignmentMode}
          isPracticeMode={isPracticeMode}
          onPracticeReset={handlePracticeReset}
          isResettingPractice={isResettingPractice}
          testWindow={testWindow}
          missed={missedTest}
          testLockState={testLockState}
          isStudent={isStudent}
          submittedAt={activity?.submitted_at}
          assignmentDueAt={activity?.assignment_due_at}
          submittedLate={Number(activity?.submitted_late) === 1 || activity?.submitted_late === true}
          reviewComplete={Number(activity?.review_complete) === 1}
          score={overallTestTotals}
          formatRemainingSeconds={formatRemainingSeconds}
        />

        {canViewHistory && (
          <div className="d-flex align-items-center justify-content-between mb-3">
            <div>
              <strong>View:</strong>
            </div>
            <ButtonGroup size="sm">
              <Button
                variant={viewMode === 'latest' ? 'primary' : 'outline-primary'}
                onClick={() => setViewMode('latest')}
              >
                Current View
              </Button>
              <Button
                variant={viewMode === 'history' ? 'primary' : 'outline-primary'}
                onClick={() => setViewMode('history')}
              >
                History View
              </Button>
            </ButtonGroup>
          </div>
        )}
        {signedOut && (
          <Alert variant="danger" className="mt-3 sticky-top">
            {isDemoGuest ? (
              <>Your demo session has ended, so nothing here is being saved. Please start the demo again.</>
            ) : (
              <>
                You are no longer signed in{user.name ? ` as ${user.name}` : ''}, so this page is not
                updating and nothing is being saved. Keep it open,{' '}
                <Link to="/login" target="_blank">log in again in a new tab</Link>, then come back here.
              </>
            )}
          </Alert>
        )}
        {submitAlert && (
          <Alert
            variant="warning"
            dismissible
            onClose={() => setSubmitAlert(null)}
            className="mt-3"
          >
            {submitAlert}
          </Alert>
        )}
        {/* First focus-loss: blocking modal the student must acknowledge */}
        <Modal show={showFocusModal} backdrop="static" keyboard={false} centered>
          <Modal.Header>
            <Modal.Title>⚠️ Exam Warning</Modal.Title>
          </Modal.Header>
          <Modal.Body>
            <p>
              <strong>You left the exam window.</strong> This has been recorded by your instructor.
            </p>
            <p>
              If you leave the exam window again, your test will be <strong>automatically submitted</strong>.
            </p>
          </Modal.Body>
          <Modal.Footer>
            <Button variant="warning" onClick={() => setShowFocusModal(false)}>
              I Understand — Return to Exam
            </Button>
          </Modal.Footer>
        </Modal>

        {/* Second focus-loss: auto-submit banner */}
        {focusWarning && (
          <Alert
            variant="danger"
            className="mt-3"
          >
            {focusWarning}
          </Alert>
        )}
        {mustAskForQuestions && (
          <div className="d-flex align-items-center gap-2 mt-3" role="status">
            <Spinner animation="border" size="sm" />
            Loading the questions…
          </div>
        )}
        {effectiveViewMode === 'history' ? (
          <RunActivityHistoryView
            historyRows={historyRows}
            groups={groups}
            starterFiles={collectStarterFiles(preamble, groups)}
            userNameById={Object.fromEntries(
              (groupMembers || []).map((m) => [m.student_id, m.name])
            )}
            title="Full Submission History"
          />
        ) : (
          <RunActivityWorkspace
            onAiTurnSaved={handleAiTurnSaved}
            activeStudentName={activeStudentName}
            activityPaused={activityPaused}
            activityEnded={activityEnded}
            renderBlocks={renderBlocks}
            preamble={preamble}
            codeFeedbackShown={codeFeedbackShown}
            unansweredShown={unansweredShown}
            isInstructor={isInstructor}
            isActive={isActive}
            toggleCodeViewMode={toggleCodeViewMode}
            updateLocalCode={updateLocalCode}
            existingAnswers={existingAnswers}
            fileContents={fileContents}
            handleUpdateFileContents={handleUpdateFileContents}
            handleFileChange={handleFileChange}
            groups={groups}
            activity={activity}
            isTestMode={isTestMode}
            isAssignmentMode={isAssignmentMode}
            isPracticeMode={isPracticeMode}
            isResettingPractice={isResettingPractice}
            handlePracticeReset={handlePracticeReset}
            isStudent={isStudent}
            isSubmitted={isSubmitted}
            timeExpired={timeExpired}
            testLockState={testLockState}
            socket={socket}
            instanceId={instanceId}
            user={user}
            baseQidFromResponseKey={baseQidFromResponseKey}
            isObserver={isObserver}
            isSandbox={isSandbox}
            isCreatorTestRun={isCreatorTestRun}
            allowFreeNavigation={allowFreeNavigation}
            canEditAnswers={canEditAnswers}
            canSubmitGroup={canSubmitGroup}
            canSubmitTest={canSubmitTest && !waitingForQuestions && !testLockState.lockedBefore}
            canSubmitAssignment={canSubmitAssignment}
            canRegradeTests={canRegradeTests}
            canSaveInstructorScores={canSaveInstructorScores}
            canGradeQuestionPreview={canGradeQuestionPreview}
            canGradeAllQuestions={canGradeAllQuestions}
            gradingAllQuestions={gradingAllQuestions}
            isCreatorSandbox={isCreatorSandbox}
            handleGradeAllQuestions={handleGradeAllQuestions}
            sandboxGroupIndex={sandboxGroupIndex}
            setSandboxGroupIndex={setSandboxGroupIndex}
            codeViewMode={codeViewMode}
            localCode={localCode}
            textFeedbackShown={textFeedbackShown}
            nonLegacyForUI={nonLegacyForUI}
            getQuestionScores={getQuestionScores}
            handleSaveQuestionScores={handleSaveQuestionScores}
            handleSubmit={handleSubmit}
            isSubmitting={isSubmitting}
            isDemoMode={isDemoMode}
            coachingStates={coaching.states}
            handleRegradeTest={handleRegradeTest}
            handleMarkTestReviewed={handleMarkTestReviewed}
            handleTextChange={(responseKey, value, extra) => {
              clearQuestionGradePreviewForResponseKey(responseKey);
              return handleTextChange(responseKey, value, extra);
            }}
            handleCodeChange={(responseKey, code, extra) => {
              clearQuestionGradePreviewForResponseKey(responseKey);
              return handleCodeChange(responseKey, code, extra);
            }}
            overallTestTotals={overallTestTotals}
            questionGradePreviews={questionGradePreviews}
            gradingQuestionQid={gradingQuestionQid}
            handleGradeSingleQuestion={handleGradeSingleQuestion}
            clearQuestionGradePreview={clearQuestionGradePreview}
            infoBubbleSession={infoBubbleSessionRef.current}
            suppressStudentTestFeedbackUi={shouldSuppressStudentTestFeedbackUi({
              isTestMode,
              isStudent,
              isCreatorTestRun,
              runMode,
            })}
            hideStudentTestSections={shouldHideStudentTestSections({
              isTestMode,
              isStudent,
              isCreatorTestRun,
              runMode,
            })}
          />
        )}
      </Container>

      {DEBUG_FILES && (
        <div className="small text-muted" style={{ whiteSpace: 'pre-wrap' }}>
          <strong>🧪 Files:</strong>{' '}
          {Object.keys(fileContents).length === 0
            ? '(none)'
            : Object.entries(fileContents)
              .map(([k, v]) => `${k}(${(v ?? '').length})`)
              .join(', ')}
        </div>
      )}



      <RunActivityFloatingTimer
        isTestMode={isTestMode}
        isStudent={isStudent}
        testWindow={missedTest ? null : testWindow}
        testLockState={testLockState}
        submittedAt={activity?.submitted_at}
        formatRemainingSeconds={formatRemainingSeconds}
        sectionTimer={sectionTimer}
      />

        </>
      )}

    </>
  );
}

/** An activity, to work on or to watch: which one depends on the user's part in its class. */
export default function RunActivityPage(props) {
  const { instanceId } = useParams();
  const { user, loading } = useRunViewer(instanceId);
  if (loading) return <Container className="mt-4"><Spinner animation="border" role="status" aria-label="Loading the activity" /></Container>;
  return <RunActivity {...props} user={user} />;
}
