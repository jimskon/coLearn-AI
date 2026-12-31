// parseSheet.jsx

import React, { useState, useEffect, useMemo, useRef } from 'react';
import Prism from 'prismjs';
import 'prismjs/components/prism-clike';
import 'prismjs/components/prism-c';
import 'prismjs/components/prism-cpp';
import 'prismjs/components/prism-python';
import ActivityQuestionBlock from '../components/activity/ActivityQuestionBlock';
import ActivityHeader from '../components/activity/ActivityHeader';
import ActivityEnvironment from '../components/activity/ActivityEnvironment';
import ActivityPythonBlock from '../components/activity/ActivityPythonBlock';
import ActivityRemotePythonBlock from '../components/activity/ActivityRemotePythonBlock';
import InfoBubble from '../components/activity/InfoBubble';
import { normalizeInfoBubbleTarget } from './infoBubbleSession';
import {
  parseMultipleChoiceSelections,
  serializeMultipleChoiceSelections,
  validateMultipleChoice,
} from './multipleChoice';
import {
  getMultipleChoiceTestModeIssueMessage,
  getUnsupportedScoreTypeMessage,
  parseScoreCommand,
} from './scoreValidation';
import { makeResponseAttrs } from './responseDom';
import { API_BASE_URL } from '../config';

import { Badge, Form, Button, Spinner } from 'react-bootstrap';

import ActivityCppBlock from '../components/activity/ActivityCppBlock';
import { Alert } from 'react-bootstrap';
import { createDisplayCodeBlock, parseDisplayCodeBlockCommand } from './displayCodeBlocks';
import { fileLanguage, fileResponseKey, isSaveableFilename, parseFileOptions } from './fileBlocks';
import { readBracedArg } from './bracedArg';
import codeBlockFamilies from '../../../shared/codeBlockFamilies.cjs';
import activityGrammar from '../../../shared/activityGrammar.cjs';
import collapseModule from '../../../shared/collapseBracedCommands.cjs';
import questionEngine from '../../../shared/questionEngine.cjs';
import { questionTypeLabel } from './questionTypes';

const { closesBlock, familyOfCloser } = codeBlockFamilies;
const AI_MODE_FLAGS = new Set(activityGrammar.COMMA_LIST_VALUES.aimode.values);
const QUESTION_TYPES = new Set(activityGrammar.ENUMS.questiontype);
const COGNITIVE_TAGS = new Set(activityGrammar.ENUMS.cognitivetag);

function unsupportedAiModeFlags(value = '') {
  return String(value || '')
    .split(',')
    .map((flag) => flag.trim().toLowerCase())
    .filter((flag) => flag && !AI_MODE_FLAGS.has(flag));
}




// --- helpers ---
const coerceDrive = (url) => {
  // https://drive.google.com/file/d/<ID>/view?usp=...
  const m1 = url.match(/drive\.google\.com\/file\/d\/([^/]+)/i);
  if (m1) return `https://drive.google.com/uc?export=view&id=${m1[1]}`;
  // https://drive.google.com/open?id=<ID>  OR any ?id=<ID>
  const m2 = url.match(/[?&]id=([^&]+)/i);
  if (m2) return `https://drive.google.com/uc?export=view&id=${m2[1]}`;
  return url;
};

const formatTimeLimit = (ms) => {
  if (ms == null) return '';
  if (ms % 60000 === 0) return `${ms / 60000} min`;
  if (ms >= 60000) return `${(ms / 60000).toFixed(1)} min`;
  if (ms % 1000 === 0) return `${ms / 1000} s`;
  return `${ms} ms`;
};

const SUPPORTED_INFO_TARGETS = new Set([
  'questiongroup',
  'question',
  'textresponse',
  'coderesponse',
  'submitbutton',
  'aifeedback',
]);

// \aimodel{} is kept as written; '' means the deployment default. The server
// checks it against AI_BLOCK_MODELS (server/.env) and uses the default for any
// model not listed there, such as a retired one.

export const INLINE_AI_MODE_GUIDE = [
  {
    value: 'explain',
    label: 'Explain',
    description: 'Guide the student with hints and clear reasoning.',
  },
  {
    value: 'critique',
    label: 'Critique',
    description: 'Review student work and point out what to improve.',
  },
  {
    value: 'testgen',
    label: 'Testgen',
    description: 'Suggest checks or test cases the student can run.',
  },
  {
    value: 'generate',
    label: 'Generate',
    description: 'Create the requested deliverable directly.',
  },
];


const parseInfoSeconds = (value) => {
  const seconds = Number.parseInt(String(value || '').trim(), 10);
  return Number.isFinite(seconds) && seconds > 0 ? seconds : 8;
};

const getInfosForTarget = (block, target) =>
  (block?.infos || []).filter((info) => info?.target === target);

export function collectInfosForTarget(source, target) {
  const out = [];
  const visit = (node) => {
    if (!node) return;
    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }

    if (Array.isArray(node.infos)) {
      node.infos.forEach((info) => {
        if (!target || info?.target === target) {
          out.push(info);
        }
      });
    }

    visit(node.prelude);
    visit(node.content);
    visit(node.blocks);
    visit(node.questions);
  };

  visit(source);
  return out;
}

function ImgWithFallback({ src, alt, widthStyle, captionHtml }) {
  const [errored, setErrored] = useState(false);

  return (
    <figure className="my-3">
      {!errored ? (
        <img
          src={src}
          alt={alt || ''}
          style={{ maxWidth: '100%', height: 'auto', ...(widthStyle ? { width: widthStyle } : {}) }}
          className="img-fluid rounded border"
          onError={() => setErrored(true)}
        />
      ) : (
        <div className="border rounded p-3 bg-light">
          <div>⚠️ <strong>Image failed to load</strong></div>
          <code style={{ wordBreak: 'break-all' }}>{src}</code>
          <div className="mt-2">
            <a href={src} target="_blank" rel="noopener noreferrer">Open image in new tab</a>
          </div>
          {/drive\.google\.com/i.test(src) && (
            <div className="small text-muted mt-1">
              Tip: Make sure the file is shared publicly or use a direct-view link:
              <br />
              <code>https://drive.google.com/uc?export=view&id=&lt;FILE_ID&gt;</code>
            </div>
          )}
        </div>
      )}

      {captionHtml && (
        <figcaption
          className="text-muted small mt-1"
          dangerouslySetInnerHTML={{ __html: captionHtml }}
        />
      )}
    </figure>
  );
}

// ---------------------------------------------------------------------------
// Inline AI assistance
//
// An AI turn is one student prompt plus the AI's reply. Turns are persisted
// server-side, append-only, as `responses` rows keyed <baseQid>AI<n>. This
// component therefore keeps NO conversation state of its own when it is running
// inside a live activity instance: it renders whatever the answers map says.
//
// That is deliberate, and it is what delivers three requirements at once:
//   * observers (including instructors) see the transcript, because they read
//     the same answers map the active student writes to;
//   * a change of active student is a non-event, because the thread lives on
//     the instance rather than in one student's browser;
//   * the instructor history report gets the exchanges for free.
//
// In the activity editor's preview there is no instance to write to, so the
// component falls back to local state and the stateless /api/ai/assist route.
// ---------------------------------------------------------------------------

// Pulls the persisted transcript for one question out of the answers map.
// Turn rows are <baseQid>AI<n>; anything unparseable is skipped rather than
// throwing, so one bad row cannot blank out a whole conversation.
export function readAiTranscript(prefill, baseQid) {
  if (!prefill || !baseQid) return [];

  const pattern = new RegExp(`^${baseQid}AI(\\d+)$`, 'i');
  const turns = [];

  for (const [key, entry] of Object.entries(prefill)) {
    const match = pattern.exec(key);
    if (!match) continue;

    const raw = entry && typeof entry === 'object' ? entry.response : entry;
    let parsed;
    try {
      parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== 'object') continue;
    if (!parsed.prompt && !parsed.reply) continue;

    turns.push({ ...parsed, index: Number(match[1]) });
  }

  turns.sort((a, b) => (a.index || 0) - (b.index || 0));
  return turns;
}

// The response key an AI block's turns are stored under. AI blocks attached to
// a question share that question's key, so several \ai blocks in one question
// form a single thread and land under the right question in the history report.
export function aiBaseQidFor(aiBlock, questionBlock) {
  if (questionBlock?.groupId != null && questionBlock?.id) {
    return questionKey(questionBlock);
  }
  // Standalone (group-level) AI panel: `2ai`, `2aib`, `2aic`, ... Always
  // digits-then-letters so it satisfies the server's question_id validator.
  const suffix = aiBlock?.previewKey?.match(/:(\d+)$/)?.[1];
  const nth = Math.max(1, parseInt(suffix, 10) || 1);
  return `${aiBlock?.groupId ?? 0}ai${nth > 1 ? String.fromCharCode(96 + nth) : ''}`;
}

export function InlineAiAssistBlock({
  aiBlock,
  questionBlock,
  activityLanguage = '',
  runMode,
  selectedPreviewKey,
  onSelectBlock,
  // Live-instance wiring. Absent in the editor preview.
  baseQid = '',
  instanceId = null,
  userId = null,
  transcript = null,
  canAsk = true,
  lockReason = '',
  onTurnSaved,
  isInstructor = false,
}) {
  const [inputValue, setInputValue] = useState('');
  const [localTurns, setLocalTurns] = useState([]);
  const [pendingPrompt, setPendingPrompt] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const historyScrollRef = useRef(null);
  // Whether the reader is parked at the end of the transcript and wants to
  // follow it, or has scrolled up and wants to stay where they are.
  const followTailRef = useRef(true);

  // Persisted mode needs both an instance to attribute the turn to and a key to
  // file it under; without either we are in the editor preview.
  const persisted = Number(instanceId) > 0 && !!baseQid;
  const turns = persisted ? (transcript || []) : localTurns;

  const aiSelected = runMode === 'preview' && selectedPreviewKey === aiBlock.previewKey;
  const modeMeta = INLINE_AI_MODE_GUIDE.find((entry) => entry.value === String(aiBlock.mode || '').toLowerCase())
    || INLINE_AI_MODE_GUIDE[0];

  /**
   * Follow the transcript, but only for a reader who is already at the end of
   * it.
   *
   * This used to scroll to the bottom whenever `turns` changed identity, and
   * the live transcript arrives as a fresh array on every poll -- so a reader
   * who scrolled up to copy a code block was yanked back to the end every few
   * seconds, whether or not anything had actually been said. Scrolling up is
   * the reader saying "hold still"; nothing arriving from the socket overrides
   * that. Scrolling back down opts back in.
   */
  const TAIL_SLACK_PX = 48;

  const handleHistoryScroll = () => {
    const el = historyScrollRef.current;
    if (!el) return;
    followTailRef.current = (el.scrollHeight - el.scrollTop - el.clientHeight) <= TAIL_SLACK_PX;
  };

  // On arrival, start at the newest turn -- that is what the reader came for.
  useEffect(() => {
    const el = historyScrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    followTailRef.current = true;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const el = historyScrollRef.current;
    if (!el || !followTailRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [turns, pendingPrompt, busy]);

  const submitPrompt = async () => {
    const trimmed = inputValue.trim();
    if (!trimmed || busy || !canAsk) return;

    // Replay the thread so the model keeps context across turns and across a
    // change of active student.
    const conversationHistory = turns.flatMap((turn) => ([
      { role: 'user', content: String(turn.prompt || '') },
      { role: 'assistant', content: String(turn.reply || '') },
    ])).filter((entry) => entry.content);

    // Asking is an explicit request to see the answer, so rejoin the tail even
    // if this student had scrolled up to re-read something first.
    followTailRef.current = true;
    setPendingPrompt(trimmed);
    setInputValue('');
    setBusy(true);
    setError('');

    const payload = {
      mode: aiBlock.mode,
      model: aiBlock.model,
      title: aiBlock.title || 'AI Assistant',
      assistantPrompt: aiBlock.prompt || '',
      guardrail: aiBlock.guardrail || '',
      contextSources: aiBlock.contextSources || [],
      questionText: questionBlock?.prompt || '',
      sampleResponse: questionBlock?.samples?.[0] || '',
      studentCode: Array.isArray(questionBlock?.pythonBlocks)
        ? questionBlock.pythonBlocks.map((block) => block.content || '').join('\n\n').trim()
        : '',
      studentInput: trimmed,
      conversationHistory,
      activityLanguage,
    };
    if (persisted) {
      payload.instanceId = instanceId;
      payload.userId = userId;
      payload.questionKey = baseQid;
    }

    try {
      const res = await fetch(`${API_BASE_URL}/api/ai/${persisted ? 'activity-assist' : 'assist'}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error || 'AI help failed.');

      const replyText = String(data?.response || '').trim() || 'The AI did not return a response.';

      if (persisted) {
        // The row is already written; hand it up so the answers map reflects it
        // immediately rather than waiting on the socket echo.
        const savedTurn = data?.turn || { prompt: trimmed, reply: replyText };
        onTurnSaved?.(data?.qid || `${baseQid}AI${turns.length + 1}`, savedTurn);
      } else {
        setLocalTurns((previous) => ([
          ...previous,
          { index: previous.length + 1, prompt: trimmed, reply: replyText },
        ]));
      }
    } catch (err) {
      const message = err?.message || 'AI help failed.';
      setError(message);
      // Put the text back so a failed turn is not silently lost.
      setInputValue((current) => current || trimmed);
    } finally {
      setPendingPrompt('');
      setBusy(false);
    }
  };

  const turnCount = turns.length + (pendingPrompt ? 1 : 0);

  return (
    <div
      className="border rounded p-3 my-3"
      data-preview-key={aiBlock.previewKey}
      data-ai-base-qid={baseQid || undefined}
      onClick={(event) => {
        if (runMode !== 'preview' || typeof onSelectBlock !== 'function') return;
        if (event.target.closest('textarea, input, button, select, a')) return;
        event.stopPropagation();
        onSelectBlock(aiBlock);
      }}
      style={
        runMode === 'preview'
          ? {
            cursor: onSelectBlock ? 'pointer' : 'default',
            borderColor: aiSelected ? '#0d6efd' : '#d9dee3',
            boxShadow: aiSelected ? '0 0 0 3px rgba(13,110,253,0.12)' : 'none',
            background: aiSelected ? 'rgba(13,110,253,0.04)' : '#fcfcfd',
          }
          : {
            background: '#fcfcfd',
          }
      }
    >
      <div className="d-flex align-items-center gap-2 mb-2">
        {aiBlock.title ? (
          <h5 className="mb-0" dangerouslySetInnerHTML={{ __html: aiBlock.title }} />
        ) : (
          <h5 className="mb-0">AI Coach</h5>
        )}
        {(isInstructor || runMode === 'preview') && (
          <Badge bg="secondary" pill className="ms-1">{modeMeta.label}</Badge>
        )}
        {persisted && !canAsk ? (
          <Badge bg="light" text="dark" className="border">Read only</Badge>
        ) : null}
        {(isInstructor || runMode === 'preview') && (
          <span className="ms-auto small text-muted">
            {turnCount ? `${turnCount} exchange${turnCount === 1 ? '' : 's'}` : 'No questions yet'}
          </span>
        )}
      </div>

      {aiBlock.prompt && (isInstructor || runMode === 'preview') ? (
        <div className="mb-2 small text-muted fst-italic border-start ps-2" dangerouslySetInnerHTML={{ __html: aiBlock.prompt }} />
      ) : null}

      {/* The full mode guide is an authoring aid; students never see mode metadata. */}
      {runMode === 'preview' ? (
        <div className="d-flex flex-wrap gap-2 mb-3">
          {INLINE_AI_MODE_GUIDE.map((entry) => (
            <Badge
              key={entry.value}
              bg={entry.value === modeMeta.value ? 'primary' : 'light'}
              text={entry.value === modeMeta.value ? undefined : 'dark'}
              className="border text-wrap"
              style={{ whiteSpace: 'normal' }}
            >
              <span className="fw-semibold">{entry.label}</span>
              <span className="ms-1">{entry.description}</span>
            </Badge>
          ))}
        </div>
      ) : isInstructor ? (
        <div className="small text-muted mb-3">{modeMeta.description}</div>
      ) : null}

      <div
        ref={historyScrollRef}
        onScroll={handleHistoryScroll}
        className="border rounded p-2 bg-body-tertiary"
        style={{ maxHeight: '360px', minHeight: '120px', overflowY: 'auto' }}
      >
        {turns.length || pendingPrompt ? (
          <>
            {turns.map((turn) => (
              <React.Fragment key={`turn-${turn.index}`}>
                <div className="d-flex mb-2 justify-content-end">
                  <div
                    className="rounded-3 px-3 py-2 bg-primary text-white"
                    style={{ maxWidth: '92%', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}
                  >
                    <div className="small text-uppercase fw-semibold opacity-75 mb-1">Student</div>
                    <div>{String(turn.prompt || '')}</div>
                  </div>
                </div>
                <div className="d-flex mb-2 justify-content-start">
                  <div
                    className="rounded-3 px-3 py-2 bg-white border"
                    style={{ maxWidth: '92%', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}
                  >
                    <div className="small text-uppercase fw-semibold opacity-75 mb-1">AI</div>
                    <div>{String(turn.reply || '')}</div>
                  </div>
                </div>
              </React.Fragment>
            ))}

            {pendingPrompt ? (
              <>
                <div className="d-flex mb-2 justify-content-end">
                  <div
                    className="rounded-3 px-3 py-2 bg-primary text-white"
                    style={{ maxWidth: '92%', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}
                  >
                    <div className="small text-uppercase fw-semibold opacity-75 mb-1">Student</div>
                    <div>{pendingPrompt}</div>
                  </div>
                </div>
                <div className="d-flex mb-2 justify-content-start">
                  <div className="rounded-3 px-3 py-2 bg-white border" style={{ maxWidth: '92%' }}>
                    <div className="small text-uppercase fw-semibold opacity-75 mb-1">AI</div>
                    <div className="d-flex align-items-center gap-2 small">
                      <Spinner animation="border" size="sm" />
                      Thinking...
                    </div>
                  </div>
                </div>
              </>
            ) : null}
          </>
        ) : (
          <div className="text-muted small">
            {canAsk
              ? 'Your conversation with the AI will stay here as you ask follow-up questions.'
              : 'No questions have been asked yet.'}
          </div>
        )}
      </div>

      {error ? (
        <div className="alert alert-danger mt-2 mb-0 py-2 small">{error}</div>
      ) : null}

      {canAsk ? (
        <>
          <Form.Group className="mt-3">
            <Form.Label className="small text-muted mb-1">Query</Form.Label>
            <Form.Control
              as="textarea"
              rows={Math.max(aiBlock.inputRows || 4, 2)}
              value={inputValue}
              onChange={(event) => setInputValue(event.target.value)}
              placeholder="Type your AI query here..."
              disabled={busy}
            />
          </Form.Group>
          <div className="d-flex align-items-center mt-2">
            {persisted ? (
              <span className="small text-muted">
                Saved with your work and visible to your instructor.
              </span>
            ) : null}
            <Button
              size="sm"
              variant="primary"
              className="ms-auto"
              disabled={busy || !inputValue.trim()}
              onClick={submitPrompt}
            >
              {busy ? <Spinner animation="border" size="sm" className="me-2" /> : null}
              Ask AI
            </Button>
          </div>
        </>
      ) : (
        <div className="d-flex align-items-start gap-2 mt-3 small text-muted">
          <span aria-hidden="true">🔒</span>
          <span>{lockReason || 'Only the active student can ask the AI.'}</span>
        </div>
      )}
    </div>
  );
}

// Multi-line \tag{...} commands are joined into single logical lines by the
// shared joiner, the same one the server's readers use.
const { collapseWithStarts } = collapseModule;

/**
 * The key a question's answers are stored under: its name. A question written
 * \question[2a]{...} keeps that name wherever it sits; an unnamed question is
 * named by its position, group number + letter. Use this, never
 * `${block.groupId}${block.id}`, which is only the position.
 */
export function questionKey(block) {
  if (block?.qid) return block.qid;
  return `${block?.groupId ?? ''}${block?.id ?? ''}`;
}

function parseCommandArgs(line, commandName) {
  const commandMatch = line.match(new RegExp(`^\\\\${commandName}\\*?`));
  if (!commandMatch) return null;

  let i = commandMatch[0].length;
  const args = [];

  while (i < line.length && /\s/.test(line[i])) i += 1;

  while (i < line.length && line[i] === '{') {
    i += 1;
    const start = i;
    let depth = 1;

    while (i < line.length && depth > 0) {
      if (line[i] === '{') depth += 1;
      else if (line[i] === '}') depth -= 1;
      i += 1;
    }

    if (depth !== 0) return null;

    args.push(line.slice(start, i - 1));

    while (i < line.length && /\s/.test(line[i])) i += 1;
  }

  return i === line.length ? args : null;
}

// Editor for \file blocks. Shows the file with syntax highlighting chosen from
// its extension, and switches to a plain textarea while the user edits.
//
// Two modes:
// - Saved (onTextChange given): the parent owns the text, as with code cells.
//   `value` is what to show, edits go to onTextChange, and fileContents is kept
//   in step so Run compiles the version on screen.
// - Local (no onTextChange): edits live only in this browser's fileContents.
export default function FileBlock({
  filename,
  initialContent = '',
  fileContents,
  editable,
  setFileContents,
  onFileChange,
  value,
  onTextChange,
  badgeText = null,
  headerExtra = null,
}) {
  const savedMode = typeof onTextChange === 'function';
  // Saved mode: text a program run wrote that this viewer can't save
  // (observers, instructors following). Shown until the saved text changes.
  const [runText, setRunText] = useState(null);
  const savedText = value ?? initialContent;
  const effective = savedMode
    ? (runText ?? savedText)
    : (fileContents && Object.prototype.hasOwnProperty.call(fileContents, filename)
      ? fileContents[filename]
      : initialContent);
  const lineCount = Math.max(1, String(effective || '').split('\n').length);
  const visibleRows = Math.max(4, Math.min(lineCount, 30));
  const shouldScroll = lineCount > 30;
  const language = fileLanguage(filename);

  const [localValue, setLocalValue] = useState(effective);
  const [isEditing, setIsEditing] = useState(false);
  const editing = isEditing && editable;

  // NEW: refs to manage caret position
  const textareaRef = useRef(null);
  const pendingSelectionRef = useRef(null);
  // Marks that the next change to `effective` came from THIS textarea
  const localEditRef = useRef(false);

  // Keep local in sync when parent state or initial content changes
  useEffect(() => {
    if (localEditRef.current) {
      localEditRef.current = false;
      return;
    }
    setLocalValue(effective);
  }, [effective]);

  // Local mode: seed fileContents once so the runner sees authored files
  useEffect(() => {
    if (
      !savedMode &&
      setFileContents &&
      initialContent &&
      (!fileContents || !Object.prototype.hasOwnProperty.call(fileContents, filename))
    ) {
      setFileContents(prev => ({
        ...prev,
        [filename]: initialContent,
      }));
    }
  }, [savedMode, filename, initialContent, fileContents, setFileContents]);

  // Saved mode: the runner must compile the version on screen (the active
  // student's, or this observer's sandbox copy). When a run writes the file,
  // fileContents changes to something we never synced: save that as the
  // student's text instead of overwriting it.
  const syncedRef = useRef(null); // { value } last seen in fileContents
  useEffect(() => { setRunText(null); }, [savedText]);
  useEffect(() => {
    if (!savedMode || !setFileContents) return;
    const current = fileContents?.[filename];
    const last = syncedRef.current;
    syncedRef.current = { value: current };
    if (
      last &&
      current !== undefined &&
      current !== last.value &&
      current !== effective
    ) {
      if (editable) onTextChange(current);
      else setRunText(current);
      return;
    }
    if (current === effective) return;
    setFileContents(prev => (
      prev && prev[filename] === effective ? prev : { ...prev, [filename]: effective }
    ));
  }, [savedMode, effective, filename, fileContents, setFileContents]);

  // After we update localValue due to custom key handling, restore caret
  useEffect(() => {
    if (pendingSelectionRef.current && textareaRef.current) {
      const { start, end } = pendingSelectionRef.current;
      try {
        textareaRef.current.setSelectionRange(start, end);
      } catch {
        // ignore
      }
      pendingSelectionRef.current = null;
    }
  }, [localValue]);

  const highlighted = useMemo(() => {
    const grammar = language && Prism.languages[language];
    if (!grammar) return null;
    try {
      return Prism.highlight(String(effective || ''), grammar, language);
    } catch {
      return null;
    }
  }, [effective, language]);

  const commit = (newValue) => {
    // mark that the next parent sync is caused by THIS local edit
    localEditRef.current = true;
    setLocalValue(newValue);

    if (savedMode) {
      onTextChange(newValue);
      return;
    }

    if (setFileContents) {
      setFileContents(prev => ({
        ...prev,
        [filename]: newValue,
      }));
    }

    if (onFileChange) {
      onFileChange(filename, newValue);
    }
  };

  const handleChange = (e) => {
    if (!editable) return;
    commit(e.target.value);
  };

  // TAB inserts tab; ENTER auto-indents
  const handleKeyDown = (e) => {
    if (!editable) return;

    const el = e.target;
    const current = localValue;
    const start = el.selectionStart ?? 0;
    const end = el.selectionEnd ?? start;

    // Tab: insert a tab instead of leaving the textarea
    if (e.key === 'Tab') {
      e.preventDefault();
      const indent = '\t'; // or '    ' for 4 spaces
      const newPos = start + indent.length;
      pendingSelectionRef.current = { start: newPos, end: newPos };
      commit(current.slice(0, start) + indent + current.slice(end));
      return;
    }

    // Enter: auto-indent based on current line's leading whitespace
    if (e.key === 'Enter') {
      e.preventDefault();

      const lineStart = current.lastIndexOf('\n', start - 1) + 1;
      const line = current.slice(lineStart, start);
      const indentMatch = line.match(/^[\t ]*/);
      const indent = indentMatch ? indentMatch[0] : '';

      const insert = '\n' + indent;
      const newPos = start + insert.length;
      pendingSelectionRef.current = { start: newPos, end: newPos };
      commit(current.slice(0, start) + insert + current.slice(end));
    }
  };

  const viewClass = `language-${highlighted != null ? language : 'none'}`;

  return (
    <div className="mb-3">
      <div className="d-flex align-items-center gap-2 flex-wrap">
        <strong>
          File: <code>{filename}</code>
        </strong>
        {badgeText ? <Badge bg="secondary">{badgeText}</Badge> : null}
        <div className="ms-auto d-flex gap-2">
          {headerExtra}
          {editable && (
            <Button
              size="sm"
              variant={editing ? 'primary' : 'outline-secondary'}
              onClick={() => setIsEditing((prev) => !prev)}
            >
              {editing ? 'Done Editing' : 'Edit File'}
            </Button>
          )}
        </div>
      </div>
      {editing ? (
        <Form.Control
          as="textarea"
          value={localValue}
          onChange={handleChange}
          onKeyDown={handleKeyDown}
          rows={visibleRows}
          className="font-monospace bg-light mt-1"
          style={{ overflowY: shouldScroll ? 'auto' : 'hidden' }}
          ref={textareaRef}
          autoFocus
        />
      ) : (
        <pre
          className={`${viewClass} mt-1 mb-0`}
          style={{ maxHeight: shouldScroll ? '32em' : undefined, overflow: 'auto', fontSize: '0.875rem' }}
        >
          {highlighted != null
            ? <code className={viewClass} dangerouslySetInnerHTML={{ __html: highlighted }} />
            : <code className={viewClass}>{effective || ' '}</code>}
        </pre>
      )}
    </div>
  );
}



export function parseSheetToBlocks(lines, options = {}) {
  //console.log("🧑‍💻 parseSheetToBlocks invoked");
  // A tag written over several lines is read as one, but every line number
  // reported is the author's: the editor replaces those lines in the source.
  const sourceLineCount = lines.length;
  const collapsed = collapseWithStarts(lines);
  lines = collapsed.lines;
  const sourceLine = (index) => collapsed.starts[index] + 1;

  const issues = [];
  const pushIssue = (severity, line, message, context) => {
    issues.push({
      severity,               // 'error' | 'warn' | 'info'
      line,                   // 1-based line number (best-effort)
      message,
      context: context || null
    });
  };

  // Question names come from the question engine, the reader the server uses
  // for grading and research, so the page and the server always agree on the
  // key each answer is stored under. Its naming problems (bad or duplicate
  // names, unnamed questions among named ones) are reported here too.
  const questionOutline = questionEngine.outlineActivity(lines, { collapsed: true });
  const questionAtLine = new Map(questionOutline.questions.map((q) => [q.line, q]));
  for (const nameIssue of questionOutline.issues.filter((i) => i.kind === 'name')) {
    pushIssue(nameIssue.level, sourceLine(nameIssue.line - 1), nameIssue.message, lines[nameIssue.line - 1] || null);
    issues[issues.length - 1].code = nameIssue.code; // e.g. 'unnamed': the editor offers to name it
  }
  const normalizeMode = (rawMode) => activityGrammar.canonicalMode(rawMode) || 'group';
  let isTest = false;
  const legacyTestNumbering = options.legacyTestNumbering === true;
  // default true unless explicitly set to false

  const blocks = [];
  let groupNumber = 0;
  let sectionNumber = 0;
  let questionLetterCode = 97;
  let responseId = 1;
  let globalRetriesRequired = 0;          // ✅ sheet default
  let currentGroupRetriesRequired = 0;    // ✅ current group effective value
  const meta = {
    isTest: false,
    retriesDefault: 0,
    groupRetries: {},
    mode: 'group',
    // Empty means the author did not say. Filling this in with 'English'
    // would make an unset activity indistinguishable from one that chose
    // English, and the deployment default could never apply.
    language: '',
    aiMode: 'positive',
  };
  let currentQuestion = null;
  let currentField = 'prompt';
  let currentBlock = [];
  let inList = false;
  let listType = null;
  let listItems = [];
  let listBelongsToQuestion = false;
  let inFileBlock = false;
  let currentFile = null;
  let inScoreBlock = false;
  let currentScore = null;
  let inGroup = false;
  let currentGroupIntro = null;
  let pendingIncludeFiles = null;
  let currentAiBlock = null;
  let currentMultipleChoice = null;
  let currentDisplayCodeBlock = null;

  // track some structural state to report missing closures
  let openGroupLine = null;
  let openQuestionLine = null;
  let openFileLine = null;
  let openScoreLine = null;
  let openListLine = null;
  let openAiLine = null;
  let openMultipleChoiceLine = null;
  let openDisplayCodeLine = null;

  const finalizeMultipleChoice = (closingLine) => {
    if (!currentMultipleChoice || !currentQuestion) return;

    const choices = currentMultipleChoice.choices;
    const validation = validateMultipleChoice(currentMultipleChoice.correctAnswer, choices);
    for (const message of validation.errors) {
      pushIssue('error', currentMultipleChoice.sourceMeta.multipleChoiceLine, message, null);
    }

    currentMultipleChoice.sourceMeta.endMultipleChoiceLine = closingLine;
    currentQuestion.multipleChoice = {
      correctAnswer: validation.correctAnswer,
      selectionMode: currentMultipleChoice.selectionMode,
      choices,
      hasChoiceScores: validation.hasChoiceScores,
      maxChoicePoints: validation.maxChoicePoints,
      sourceMeta: currentMultipleChoice.sourceMeta,
    };
    currentMultipleChoice = null;
    openMultipleChoiceLine = null;
  };

  // AI panels may be attached to a question (legacy markup) or may stand on
  // their own as a learning-tool block in a question group.
  const finalizeAiBlock = (closingLine) => {
    if (!currentAiBlock) return;

    currentAiBlock.sourceMeta.endAiLine = closingLine;
    if (currentAiBlock.parentQuestionId && currentQuestion) {
      currentQuestion.aiBlocks.push(currentAiBlock);
    } else {
      blocks.push(currentAiBlock);
    }
    currentAiBlock = null;
    openAiLine = null;
  };

  const finalizeDisplayCodeBlock = (closingLine) => {
    if (!currentDisplayCodeBlock) return;

    currentDisplayCodeBlock.sourceMeta.endDisplayLine = closingLine;
    const finalized = {
      ...currentDisplayCodeBlock,
      content: currentDisplayCodeBlock.lines.join('\n'),
    };

    if (currentQuestion) {
      if (!currentQuestion.displayCodeBlocks) currentQuestion.displayCodeBlocks = [];
      currentQuestion.displayCodeBlocks.push(finalized);
    } else {
      blocks.push(finalized);
    }

    currentDisplayCodeBlock = null;
    openDisplayCodeLine = null;
  };


  const flushCurrentBlock = () => {
    if (currentBlock.length > 0) {
      blocks.push({
        type: 'text',
        // lines in currentBlock are ALREADY run through format()
        content: currentBlock.join(' ').trim()
      });
      currentBlock = [];
    }
  };


  const stripHtml = (s = '') =>
    s.replace(/<br\s*\/?>/gi, '\n').replace(/<\/?[^>]+>/g, '');

  const format = (text = '') => {
    const esc = (s) =>
      s
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');

    if (!text) return '';

    let s = text;
    const stash = [];
    const push = (html) => {
      const token = `__HTML_${stash.length}__`;
      stash.push(html);
      return token;
    };

    // --- 1) Handle formatted segments by STASHING real HTML ---

    // \mono{...} → monospace, preserve line breaks inside
    s = s.replace(/\\mono\{([\s\S]*?)\}/g, (_, body) =>
      push(
        `<span class="mono">${esc(body)
          .replace(/\\\\/g, '<br>')
          .replace(/\n/g, '<br>')}</span>`
      )
    );

    // \texttt{...} → same as mono
    s = s.replace(/\\texttt\{([\s\S]*?)\}/g, (_, body) =>
      push(
        `<span class="mono">${esc(body)
          .replace(/\\\\/g, '<br>')
          .replace(/\n/g, '<br>')}</span>`
      )
    );

    // \textbf{...}
    s = s.replace(/\\textbf\{([\s\S]+?)\}/g, (_, body) =>
      push(`<strong>${esc(body)}</strong>`)
    );

    // \textit{...}
    s = s.replace(/\\textit\{([\s\S]+?)\}/g, (_, body) =>
      push(`<em>${esc(body)}</em>`)
    );

    // \text{...} → just escaped text, no extra tag
    s = s.replace(/\\text\{([\s\S]+?)\}/g, (_, body) => esc(body));

    // --- 2) Escape everything that remains (plain authored text) ---

    s = esc(s);

    // --- 3) Turn \\ and newlines into <br> ---

    s = s
      .replace(/\\\\/g, '<br>')
      .replace(/\n/g, '<br>');

    // --- 4) Restore stashed HTML snippets (which are already escaped safely) ---

    stash.forEach((html, i) => {
      const token = new RegExp(`__HTML_${i}__`, 'g');
      s = s.replace(token, html);
    });

    return s;
  };


  // type is one of 'response', 'code', 'output'
  const setScore = ({ type, points }, rubric) => {
    if (!currentQuestion.scores) currentQuestion.scores = {};
    currentQuestion.scores[type] = {
      points,
      instructionsHtml: format(rubric), // for display (instructor, preview)
      instructionsRaw: rubric,          // for AI prompt building
    };
  };

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    const lineNo = sourceLine(idx);
    const trimmed = line.trim();
    // mark this activity as a test
    if (trimmed === '\\test') {
      isTest = true;
      meta.isTest = true;
      meta.mode = 'test';
      continue;
    }
    // --- inside a \score ... \endscore block ---
    if (inScoreBlock && currentScore && currentQuestion) {
      if (trimmed === '\\endscore') {
        if (currentScore.supported) setScore(currentScore, currentScore.lines.join('\n').trim());

        inScoreBlock = false;
        currentScore = null;
        openScoreLine = null;
        continue;
      } else {
        currentScore.lines.push(line);
        continue;
      }
    }
    // \include{file1.cpp,file2.cpp}
    if (trimmed.startsWith('\\include{')) {
      const m = trimmed.match(/^\\include\{([\s\S]+)\}$/);
      if (m) {
        pendingIncludeFiles = m[1]
          .split(',')
          .map(s => s.trim())
          .filter(Boolean);
      } else {
        pendingIncludeFiles = null;
      }
      continue;
    }

    if (trimmed.startsWith('\\info{')) {
      const args = parseCommandArgs(trimmed, 'info');
      if (!args || args.length < 2) {
        pushIssue('warn', lineNo, 'Malformed \\info{target,seconds}{message}.', line);
        continue;
      }

      const [targetSpec = '', messageRaw = ''] = args;
      const [rawTarget = '', rawSeconds = ''] = String(targetSpec)
        .split(',')
        .map((part) => part.trim());
      const target = normalizeInfoBubbleTarget(rawTarget);

      if (!SUPPORTED_INFO_TARGETS.has(target)) {
        pushIssue(
          'warn',
          lineNo,
          `Unsupported \\info target "${rawTarget}". Supported targets are questiongroup, question, textresponse, coderesponse, submitbutton, and aifeedback.`,
          line
        );
        continue;
      }

      const info = {
        target,
        seconds: parseInfoSeconds(rawSeconds),
        message: format(String(messageRaw || '').trim()),
      };

      if (currentQuestion?.type === 'question') {
        if (!currentQuestion.infos) currentQuestion.infos = [];
        currentQuestion.infos.push(info);
      } else if (currentGroupIntro?.type === 'groupIntro') {
        if (!currentGroupIntro.infos) currentGroupIntro.infos = [];
        currentGroupIntro.infos.push(info);
      } else {
        pushIssue('warn', lineNo, '\\info found outside a \\questiongroup. Ignoring.', line);
      }

      continue;
    }

    // If we're currently inside a multi-line header, keep collecting lines
    const linkMatch = trimmed.match(/^\\link\{([\s\S]+?)\}\{([\s\S]+?)\}$/);
    if (linkMatch) {
      flushCurrentBlock();
      const url = linkMatch[1].trim();
      const label = linkMatch[2].trim();
      blocks.push({ type: 'link', url, label });
      continue;
    }

    // Image: \image{url}{alt?}{size?}
    // size can be "300" (px) or "50%" (%)
    const imageMatch = trimmed.match(/^\\image\{([^}]+)\}(?:\{([^}]*)\})?(?:\{([^}]*)\})?$/);
    if (imageMatch) {
      flushCurrentBlock();
      let url = imageMatch[1].trim();
      const alt = (imageMatch[2] ?? '').trim();
      const size = (imageMatch[3] ?? '').trim(); // e.g., "300" or "50%"

      // Normalize common Google Drive links
      if (/drive\.google\.com/i.test(url)) {
        url = coerceDrive(url);
      }

      // basic allowlist: http(s) and data:image URIs
      const safe = /^(https?:\/\/|data:image\/)/i.test(url);
      if (safe) {
        blocks.push({
          type: 'image',
          src: url,
          altHtml: format(alt),     // caption (rich)
          alt: stripHtml(alt),      // alt attribute (plain)
          size
        });
      } else {
        // Emit an explicit error block so the UI shows something
        blocks.push({
          type: 'imageError',
          src: url,
          reason: 'unsupported-scheme'
        });
      }
      continue;
    }

    if (trimmed === '\\begin{itemize}' || trimmed === '\\begin{enumerate}') {
      if (inList) {
        pushIssue('warn', lineNo, 'Nested list detected. Nested lists are not supported.', line);
      }
      inList = true;
      openListLine = lineNo;
      listType = trimmed.includes('itemize') ? 'ul' : 'ol';
      listItems = [];
      listBelongsToQuestion = !!currentQuestion;
      continue;
    }

    if (trimmed === '\\end{itemize}' || trimmed === '\\end{enumerate}') {
      if (!inList) {
        pushIssue('error', lineNo, 'List end found without a matching \\begin{itemize}/\\begin{enumerate}.', line);
        continue;
      }
      if (listBelongsToQuestion && currentQuestion) {
        // list lives inside the current question: append HTML directly
        const itemsHtml = listItems
          .map(text => `<li>${format(text)}</li>`)
          .join('');
        const listHtml = `<${listType}>${itemsHtml}</${listType}>`;

        // add a line break before the list to keep spacing reasonable
        currentQuestion.prompt += '<br>' + listHtml;
      } else {
        // plain top-level list block (same behavior as before)
        blocks.push({
          type: 'list',
          listType,
          items: listItems.map(format),
        });
      }
      openListLine = null;
      inList = false;
      listType = null;
      listItems = [];
      listBelongsToQuestion = false;
      continue;
    }

    if (inList && trimmed.startsWith('\\item')) {
      listItems.push(trimmed.replace(/^\\item\s*/, ''));
      continue;
    }

    // --- display-only code blocks ---
    const displayCommand = parseDisplayCodeBlockCommand(trimmed);

    if (displayCommand?.kind === 'open') {
      flushCurrentBlock();

      if (currentDisplayCodeBlock) {
        pushIssue('error', openDisplayCodeLine ?? lineNo, 'New display-only code block started before the previous one was closed.', line);
        finalizeDisplayCodeBlock(lineNo - 1);
      }

      currentField = displayCommand.type;
      currentDisplayCodeBlock = createDisplayCodeBlock({
        type: displayCommand.type,
        language: displayCommand.language,
        displayLine: lineNo,
      });
      openDisplayCodeLine = lineNo;
      continue;
    }

    // A display block also closes on any closer from its own family, so
    // \pythondisplay may end with \endpython. Guarded on a display block being
    // open so a plain \endpython cannot be hijacked from a regular code block.
    if (currentDisplayCodeBlock && closesBlock(trimmed, currentDisplayCodeBlock.type)) {
      finalizeDisplayCodeBlock(lineNo);
      currentField = 'prompt';
      continue;
    }

    if (displayCommand?.kind === 'close') {
      if (currentDisplayCodeBlock && currentDisplayCodeBlock.type === displayCommand.type) {
        finalizeDisplayCodeBlock(lineNo);
      } else {
        pushIssue('error', lineNo, `${trimmed} without a matching \\pythondisplay or \\cppdisplay block.`, line);
      }
      currentField = 'prompt';
      continue;
    }

    if (currentDisplayCodeBlock) {
      if (trimmed === '\\endquestion' || trimmed === '\\endquestiongroup') {
        pushIssue('error', openDisplayCodeLine ?? lineNo, 'Unclosed display-only code block: missing matching end tag.', null);
        finalizeDisplayCodeBlock(lineNo - 1);
      } else {
        currentDisplayCodeBlock.lines.push(line);
        continue;
      }
    }

    // --- C++ blocks ---
    const cppMatch = trimmed.match(/^\\cpp(?:\{(\d+)\})?$/);
    if (cppMatch) {
      flushCurrentBlock();
      currentField = 'cpp';
      const timeLimit = cppMatch[1] ? parseInt(cppMatch[1]) : 5000;
      const blockObj = {
        type: 'cpp',
        lines: [],
        timeLimit,
        includeFiles: pendingIncludeFiles || null,
      };
      pendingIncludeFiles = null;
      if (currentQuestion && currentQuestion.type === 'question') {
        if (!currentQuestion.cppBlocks) currentQuestion.cppBlocks = [];
        currentQuestion.cppBlocks.push(blockObj);
        // ALSO append to canonical codeBlocks with a provisional entry (content set on \endcpp)
        const nextIndex =
          (currentQuestion.codeBlocks?.length || 0) + 1;
        if (!currentQuestion.codeBlocks) currentQuestion.codeBlocks = [];
        currentQuestion.codeBlocks.push({
          lang: 'cpp',
          index: nextIndex,
          editable: true,
          content: '',          // fill on \endcpp
          timeLimit,
          includeFiles: blockObj.includeFiles || null,
        });
      } else {
        blocks.push({ ...blockObj, localOnly: !inGroup });
      }
      continue;
    }

    if (familyOfCloser(trimmed) === 'cpp') {
      if (closesBlock(trimmed, currentField)) {
        const lastBlock = blocks.at(-1);
        if (lastBlock?.type === 'cpp' && lastBlock.lines) {
          lastBlock.content = lastBlock.lines.join('\n');
          delete lastBlock.lines;
        } else if (currentQuestion?.cppBlocks?.length > 0) {
          const block = currentQuestion.cppBlocks.pop();
          const content = block.lines.join('\n');
          currentQuestion.cppBlocks.push({
            type: 'cpp',
            content,
            timeLimit: block.timeLimit || 5000,
            includeFiles: block.includeFiles || null,
          });
          // mirror the content into the most-recent cpp entry in codeBlocks
          const idx = [...currentQuestion.codeBlocks]
            .reverse()
            .findIndex(cb => cb.lang === 'cpp' && !cb.content);
          if (idx !== -1) {
            const real = currentQuestion.codeBlocks.length - 1 - idx;
            currentQuestion.codeBlocks[real].content = content;
          }
        }
        currentField = 'prompt';
      }
      continue;
    }

    if (currentField === 'cpp') {
      const lastBlock = blocks.at(-1);
      if (lastBlock?.type === 'cpp' && lastBlock.lines) lastBlock.lines.push(line);
      else if (currentQuestion?.cppBlocks?.length > 0)
        currentQuestion.cppBlocks.at(-1).lines.push(line);
      continue;
    }

    const pythonMatch = trimmed.match(/^\\python(?:\{([^}]*)\})?$/);
    const pythonRemoteMatch = trimmed.match(/^\\pythonremote(?:\{([^}]*)\})?$/i);
    const turtleMatch = trimmed.match(/^\\pythonturtle(?:\{([^}]*)\})?$/i);

    if (pythonMatch) {
      flushCurrentBlock();
      currentField = 'python';

      const argStr = pythonMatch[1] ? pythonMatch[1].trim() : '';
      let timeLimit = 50000;
      let imports = null;

      if (argStr) {
        const parts = argStr
          .split(',')
          .map(s => s.trim())
          .filter(Boolean);

        // If first chunk is purely digits, treat it as timeLimit
        if (parts.length > 0 && /^\d+$/.test(parts[0])) {
          timeLimit = parseInt(parts[0], 10);
          parts.shift();
        }

        // Look for imports=...
        const impPart = parts.find(p => p.toLowerCase().startsWith('imports='));
        if (impPart) {
          const listStr = impPart.slice('imports='.length).trim();
          if (listStr) {
            imports = listStr
              .split(/[;,]/)
              .map(s => s.trim())
              .filter(Boolean);
          }
        }
      }

      const blockObj = { type: 'python', lines: [], timeLimit, imports };

      if (currentQuestion && currentQuestion.type === 'question') {
        if (!currentQuestion.pythonBlocks) currentQuestion.pythonBlocks = [];
        currentQuestion.pythonBlocks.push(blockObj);

        const nextIndex = (currentQuestion.codeBlocks?.length || 0) + 1;
        currentQuestion.codeBlocks.push({
          lang: 'python',
          index: nextIndex,
          editable: true,
          content: '',        // fill on \endpython
          timeLimit,
          includeFiles: imports || null,   // not strictly needed, but consistent
        });
      } else {
        blocks.push({ ...blockObj, localOnly: !inGroup });
      }

      continue;
    }
    if (pythonRemoteMatch) {
      flushCurrentBlock();
      currentField = 'pythonremote';

      const argStr = pythonRemoteMatch[1] ? pythonRemoteMatch[1].trim() : '';
      let timeLimit = 50000;
      let imports = null;

      if (argStr) {
        const parts = argStr
          .split(',')
          .map(s => s.trim())
          .filter(Boolean);

        if (parts.length > 0 && /^\d+$/.test(parts[0])) {
          timeLimit = parseInt(parts[0], 10);
          parts.shift();
        }

        const impPart = parts.find(p => p.toLowerCase().startsWith('imports='));
        if (impPart) {
          const listStr = impPart.slice('imports='.length).trim();
          if (listStr) {
            imports = listStr
              .split(/[;,]/)
              .map(s => s.trim())
              .filter(Boolean);
          }
        }
      }

      const blockObj = { type: 'pythonremote', lines: [], timeLimit, imports };

      if (currentQuestion && currentQuestion.type === 'question') {
        if (!currentQuestion.pythonBlocks) currentQuestion.pythonBlocks = [];
        currentQuestion.pythonBlocks.push(blockObj);

        const nextIndex = (currentQuestion.codeBlocks?.length || 0) + 1;
        currentQuestion.codeBlocks.push({
          lang: 'python',
          runner: 'remote',
          index: nextIndex,
          editable: true,
          content: '',
          timeLimit,
          includeFiles: imports || null,
        });
      } else {
        blocks.push({ ...blockObj, localOnly: !inGroup });
      }

      continue;
    }
    if (turtleMatch) {
      flushCurrentBlock();
      currentField = 'pythonturtle';

      const argStr = (turtleMatch[1] || '').trim();

      let timeLimit = 50000;
      let w = 600;
      let h = 400;

      if (argStr) {
        const parts = argStr
          .split(',')
          .map(s => s.trim())
          .filter(Boolean);

        // Find a WxH token anywhere (e.g., "900x700")
        const dimToken = parts.find(p => /^\d+\s*[xX]\s*\d+$/.test(p));
        if (dimToken) {
          const m = dimToken.match(/^(\d+)\s*[xX]\s*(\d+)$/);
          w = parseInt(m[1], 10);
          h = parseInt(m[2], 10);
        }

        // Find a pure numeric token anywhere (e.g., "100000") and treat it as timeout
        // If there are multiple numeric tokens, pick the first one that is NOT part of WxH.
        const tlToken = parts.find(p => /^\d+$/.test(p));
        if (tlToken) {
          timeLimit = parseInt(tlToken, 10);
        }
      }

      const blockObj = { type: 'pythonturtle', lines: [], width: w, height: h, timeLimit };

      if (currentQuestion && currentQuestion.type === 'question') {
        if (!currentQuestion.pythonBlocks) currentQuestion.pythonBlocks = [];
        currentQuestion.pythonBlocks.push(blockObj);

        const nextIndex = (currentQuestion.codeBlocks?.length || 0) + 1;
        currentQuestion.codeBlocks.push({
          lang: 'python',          // turtle is still python
          index: nextIndex,
          editable: true,
          content: '',             // fill on \endpythonturtle
          timeLimit,
          width: w,
          height: h
        });
      } else {
        blocks.push({ ...blockObj, localOnly: !inGroup });
      }

      continue;
    }

    // Any python-family closer ends any python-family block: \endpython is the
    // canonical form, the longer historical spellings stay valid on read.
    if (familyOfCloser(trimmed) === 'python') {
      if (closesBlock(trimmed, currentField)) {
        const lastBlock = blocks.at(-1);
        if ((lastBlock?.type === 'python' || lastBlock?.type === 'pythonturtle' || lastBlock?.type === 'pythonremote') && lastBlock.lines) {
          lastBlock.content = lastBlock.lines.join('\n');
          delete lastBlock.lines;
        } else if (currentQuestion?.pythonBlocks?.length > 0) {
          const block = currentQuestion.pythonBlocks.pop();
          const content = block.lines.join('\n');
          currentQuestion.pythonBlocks.push({
            type: currentField,
            content,
            timeLimit: block.timeLimit || 50000,
            width: block.width,
            height: block.height,
            imports: block.imports || null,   // 👈 preserve imports
          });

          // mirror into latest python/turtle entry in codeBlocks
          const idx = [...currentQuestion.codeBlocks]
            .reverse()
            .findIndex(cb => cb.lang === 'python' && !cb.content);
          if (idx !== -1) {
            const real = currentQuestion.codeBlocks.length - 1 - idx;
            currentQuestion.codeBlocks[real].content = content;
            // carry over turtle dimensions if present
            if (currentField === 'pythonturtle') {
              currentQuestion.codeBlocks[real].width = block.width;
              currentQuestion.codeBlocks[real].height = block.height;
            }
            if (currentField === 'pythonremote') {
              currentQuestion.codeBlocks[real].runner = 'remote';
            }
          }
        }
        currentField = 'prompt';
      }
      continue;
    }

    if (currentField === 'python' || currentField === 'pythonturtle' || currentField === 'pythonremote') {
      const lastBlock = blocks.at(-1);
      if ((lastBlock?.type === 'python' || lastBlock?.type === 'pythonturtle' || lastBlock?.type === 'pythonremote') && lastBlock.lines) {
        lastBlock.lines.push(line);
      } else if (currentQuestion?.pythonBlocks?.length > 0) {
        const lastQuestionBlock = currentQuestion.pythonBlocks.at(-1);
        lastQuestionBlock.lines.push(line);
      }
      continue;
    }

    // Start of a header (now always single logical line thanks to collapseBracedCommands)
    const headerStart = trimmed.match(/^\\(title|name|activitycontext|studentlevel|aicodeguidance|aimode|mode|language)\{([\s\S]*?)\}$/);
    if (headerStart && !currentQuestion) {
      flushCurrentBlock();
      const tag = headerStart[1];
      const content = headerStart[2];

      if (tag === 'mode') {
        meta.mode = normalizeMode(content);

        if (meta.mode === 'test') {
          meta.isTest = true;
        }

        blocks.push({ type: 'header', tag, content: format(meta.mode) });
        continue;
      }

      if (tag === 'language') {
        meta.language = String(content || '').trim();
      }

      if (tag === 'aimode') {
        // Keep the authored comma-separated flags intact. The evaluator
        // resolves `positive` / `no-positive`; unknown future flags (such as
        // `brief`) survive parsing rather than becoming visible worksheet text.
        meta.aiMode = String(content || '').trim() || 'positive';
        const invalidFlags = unsupportedAiModeFlags(meta.aiMode);
        if (invalidFlags.length) {
          pushIssue(
            'error',
            lineNo,
            `Unsupported \\aimode value${invalidFlags.length === 1 ? '' : 's'}: ${invalidFlags.join(', ')}. Use: ${[...AI_MODE_FLAGS].join(', ')}.`,
            line,
          );
        }
      }

      blocks.push({ type: 'header', tag, content: format(content) });
      continue;
    }

    const textArgs = parseCommandArgs(trimmed, 'text');
    if (textArgs) {
      flushCurrentBlock();
      const [content = ''] = textArgs;
      const formatted = format(content);

      if (currentQuestion) {
        currentQuestion.prompt += (currentQuestion.prompt ? ' ' : '') + formatted;
      } else {
        blocks.push({
          type: 'text',
          content: formatted,
        });
      }
      continue;
    }

    // Backward-compatible section timing:
    // \section{Title} or \section{Title}{10}
    const sectionArgs = parseCommandArgs(trimmed, 'section');
    if (sectionArgs) {
      flushCurrentBlock();
      const [title, minutesRaw] = sectionArgs;

      if (sectionArgs.length === 1) {
        sectionNumber += 1;
        blocks.push({
          type: 'section',
          key: `section-${sectionNumber}`,
          title: format(title),
          minutes: null,
        });
        continue;
      }

      if (sectionArgs.length === 2 && /^\d+$/.test((minutesRaw || '').trim())) {
        sectionNumber += 1;
        blocks.push({
          type: 'section',
          key: `section-${sectionNumber}`,
          title: format(title),
          minutes: Math.max(1, parseInt(minutesRaw.trim(), 10) || 0),
        });
        continue;
      }
    }

    const sectionPrefixMatch = trimmed.match(/^\\section\*?\{/);
    if (sectionPrefixMatch) {
      flushCurrentBlock();
      pushIssue('error', lineNo, 'Malformed \\section command. Use \\section{Title} or \\section{Title}{10}.', line);
      blocks.push({
        type: 'text',
        content: format(trimmed),
      });
      continue;
    }

    // questiongroup: \questiongroup{...}
    if (trimmed.startsWith('\\questiongroup{')) {
      flushCurrentBlock();

      if (inGroup) {
        pushIssue('warn', lineNo, 'Nested \\questiongroup encountered. Did you forget \\endquestiongroup?', line);
      }

      const contentRaw = readBracedArg(trimmed, 'questiongroup') || '';
      const content = format(contentRaw.trimStart());

      groupNumber++;
      inGroup = true;
      openGroupLine = lineNo;

      questionLetterCode = 97;

      // ✅ reset per group
      currentGroupRetriesRequired = globalRetriesRequired;

      blocks.push({
        type: 'groupIntro',
        groupId: groupNumber,
        previewKey: `group:${groupNumber}`,
        content,
        written: { title: contentRaw.trim() },
        infos: [],
        retriesRequired: currentGroupRetriesRequired, // ✅ include it
        sourceMeta: {
          groupLine: lineNo,
          endGroupLine: null,
          retriesLine: null,
        },
      });
      currentGroupIntro = blocks.at(-1);
      meta.groupRetries[groupNumber] = currentGroupRetriesRequired;
      continue;
    }

    if (trimmed === '\\endquestiongroup') {
      if (!inGroup) {
        pushIssue('error', lineNo, '\\endquestiongroup without a matching \\questiongroup', line);
      }
      if (currentAiBlock) {
        pushIssue('error', lineNo, 'Closing group while an \\ai block is still open. Missing \\endai before \\endquestiongroup.', line);
        finalizeAiBlock(lineNo - 1);
      }
      if (currentQuestion) {
        pushIssue('error', lineNo, 'Closing group while a \\question is still open. Missing \\endquestion before \\endquestiongroup.', line);
      }
      if (currentMultipleChoice) {
        pushIssue('error', openMultipleChoiceLine ?? lineNo, 'Unclosed \\multiplechoice block: missing \\endmultiplechoice before \\endquestiongroup.', null);
        finalizeMultipleChoice(lineNo - 1);
      }
      if (currentDisplayCodeBlock) {
        pushIssue('error', openDisplayCodeLine ?? lineNo, 'Unclosed display-only code block: missing matching end tag before \\endquestiongroup.', null);
        finalizeDisplayCodeBlock(lineNo - 1);
      }
      if (currentGroupIntro?.sourceMeta) {
        currentGroupIntro.sourceMeta.endGroupLine = lineNo;
      }
      blocks.push({
        type: 'endGroup',
        groupId: groupNumber,
        sourceMeta: { endGroupLine: lineNo },
      });
      inGroup = false;
      openGroupLine = null;
      currentGroupIntro = null;
      continue;
    }

    if (trimmed.startsWith('\\retries')) {
      const match = trimmed.match(/^\\retries\{(\d+)\}\s*$/);

      if (!match) {
        pushIssue('error', lineNo, 'Malformed \\retries{n}. Expected \\retries{<nonnegative integer>}.', line);
        continue;
      }

      const n = Math.max(0, parseInt(match[1], 10) || 0);

      // ✅ If not in a group, this is the sheet-global default
      if (!inGroup) {
        globalRetriesRequired = n;
        meta.retriesDefault = n;
        // also update currentGroupRetriesRequired only if we haven't started a group yet (optional)
        continue;
      }

      // ✅ If in a group but inside a question, ignore (keep your rule)
      if (currentQuestion) {
        pushIssue('warn', lineNo, '\\retries{n} found inside a \\question. Put it before questions. Ignoring.', line);
        continue;
      }

      // ✅ Group-level override
      currentGroupRetriesRequired = n;
      meta.groupRetries[groupNumber] = n;

      // patch groupIntro so render/run can see it
      const gi = [...blocks].reverse().find(b => b.type === 'groupIntro' && b.groupId === groupNumber);
      if (gi) {
        gi.retriesRequired = n;
        if (gi.sourceMeta) gi.sourceMeta.retriesLine = lineNo;
      }

      continue;
    }
    const questionOpening = activityGrammar.questionOpen(trimmed);
    if (questionOpening) {
      if (!inGroup) {
        pushIssue('error', lineNo, '\\question found outside of any \\questiongroup. (All interactive content must be inside a group.)', line);
      }
      if (currentQuestion) {
        pushIssue('error', lineNo, 'New \\question started before previous \\question was closed. Missing \\endquestion.', line);
      }

      const plain = questionOpening.plain; // without any [name]
      const open = plain.indexOf('{');
      const close = plain.lastIndexOf('}');
      const raw = (open >= 0 && close > open)
        ? plain.slice(open + 1, close)
        : plain.slice(open + 1);

      const id = String.fromCharCode(questionLetterCode++);
      const rawClean = raw.trimStart();
      const engineQuestion = questionAtLine.get(idx + 1);

      currentQuestion = {
        type: 'question',
        id,
        groupId: groupNumber,
        // The answer key (see questionKey). id and groupId stay the position,
        // used for display and for which group the question is in.
        qid: engineQuestion?.name || `${groupNumber}${id}`,
        named: questionOpening.named,
        // The name exactly as written, so editors can write it back unchanged.
        questionName: questionOpening.named ? questionOpening.name : null,
        previewKey: `question:${groupNumber}:${id}`,
        label: `${id}.`,
        responseId: responseId++,
        prompt: format(rawClean),
        written: { prompt: rawClean }, // as the author wrote it, for the editor
        responseLines: 1,
        samples: [],
        feedback: [],
        followups: [],
        aiMode: '',
        responseMode: 'answer',
        aiBlocks: [],
        infos: [],
        codeBlocks: [],
        displayCodeBlocks: [],
        scores: {},
        retriesRequired: currentGroupRetriesRequired,
        sourceMeta: {
          questionLine: lineNo,
          responseModeLine: null,
          responseMode: 'answer',
          textResponseLine: null,
          sampleLines: [],
          feedbackLines: [],
          followupLines: [],
          aiModeLine: null,
          endQuestionLine: null,
        },
      };

      openQuestionLine = lineNo;
      continue;
    }

    if (currentMultipleChoice) {
      if (trimmed === '\\endmultiplechoice') {
        finalizeMultipleChoice(lineNo);
        continue;
      }

      // Accept a legacy/escaped point delimiter (\\{2}) as well as the documented {2}
      // form, then store only the option text and numeric point value.
      const choiceMatch = trimmed.match(/^\\choice\{([\s\S]*?)\}(?:\\?\{(\d+)\})?\s*$/);
      if (choiceMatch) {
        const value = String(choiceMatch[1] || '').trim();
        if (!value) {
          pushIssue('error', lineNo, '\\choice{value} requires a non-empty value.', line);
        } else {
          currentMultipleChoice.choices.push({
            value,
            content: format(value),
            points: choiceMatch[2] === undefined ? null : Number.parseInt(choiceMatch[2], 10),
            line: lineNo,
          });
          currentMultipleChoice.sourceMeta.choiceLines.push(lineNo);
        }
        continue;
      }

      if (trimmed === '\\endquestion' || trimmed === '\\endquestiongroup') {
        pushIssue('error', openMultipleChoiceLine ?? lineNo, 'Unclosed \\multiplechoice block: missing \\endmultiplechoice.', null);
        finalizeMultipleChoice(lineNo - 1);
      } else {
          pushIssue('error', lineNo, 'Only \\choice{value} or \\choice{value}{points}, or \\endmultiplechoice is allowed inside a \\multiplechoice block.', line);
        continue;
      }
    }

    if (trimmed.startsWith('\\multiplechoice')) {
      if (!currentQuestion) {
        pushIssue('error', lineNo, '\\multiplechoice found outside of a \\question.', line);
        continue;
      }
      if (currentMultipleChoice || currentQuestion.multipleChoice) {
        pushIssue('error', lineNo, 'A question can contain only one \\multiplechoice block.', line);
        continue;
      }

      const match = trimmed.match(/^\\multiplechoice\{([\s\S]*?)\}\s*$/);
      if (!match) {
        pushIssue('error', lineNo, 'Malformed \\multiplechoice. Use \\multiplechoice{correct answer}.', line);
        continue;
      }

      currentMultipleChoice = {
        correctAnswer: String(match[1] || '').trim().toLowerCase() === 'multiple'
          ? ''
          : String(match[1] || '').trim(),
        selectionMode: String(match[1] || '').trim().toLowerCase() === 'multiple'
          ? 'multiple'
          : 'single',
        choices: [],
        sourceMeta: {
          multipleChoiceLine: lineNo,
          choiceLines: [],
          endMultipleChoiceLine: null,
        },
      };
      openMultipleChoiceLine = lineNo;
      continue;
    }

    if (trimmed === '\\endmultiplechoice') {
      pushIssue('error', lineNo, '\\endmultiplechoice without a matching \\multiplechoice{...}.', line);
      continue;
    }

    if (trimmed.startsWith('\\choice')) {
      pushIssue('error', lineNo, '\\choice{value} found outside of a \\multiplechoice block.', line);
      continue;
    }

    if (trimmed === '\\endquestion') {
      if (!currentQuestion) {
        pushIssue('error', lineNo, '\\endquestion without a matching \\question{...}', line);
        continue;
      }

      if (currentAiBlock) {
        pushIssue('error', lineNo, 'Closing question while an \\ai block is still open. Missing \\endai before \\endquestion.', line);
        finalizeAiBlock(lineNo - 1);
      }

      if (currentMultipleChoice) {
        pushIssue('error', openMultipleChoiceLine ?? lineNo, 'Unclosed \\multiplechoice block: missing \\endmultiplechoice before \\endquestion.', null);
        finalizeMultipleChoice(lineNo - 1);
      }

      const multipleChoiceScoreIssue = getMultipleChoiceTestModeIssueMessage({
        isTest,
        hasMultipleChoice: !!currentQuestion.multipleChoice,
        correctAnswer: currentQuestion.multipleChoice?.correctAnswer,
        hasResponseScore: !!currentQuestion.scores?.response,
        hasChoiceScores: !!currentQuestion.multipleChoice?.hasChoiceScores,
      });
      if (multipleChoiceScoreIssue) {
        pushIssue('error', openQuestionLine ?? lineNo, multipleChoiceScoreIssue, line);
      }

      if (currentQuestion.multipleChoice?.hasChoiceScores && !currentQuestion.scores?.response) {
        currentQuestion.scores.response = {
          points: currentQuestion.multipleChoice.maxChoicePoints,
          instructionsHtml: '',
          instructionsRaw: '',
          derivedFromChoices: true,
        };
      }

      // finalize as you already do
      const hasAnyCode =
        (currentQuestion.codeBlocks?.length || 0) > 0 ||
        (currentQuestion.pythonBlocks?.length || 0) > 0 ||
        (currentQuestion.cppBlocks?.length || 0) > 0;
      const hasTable = !!currentQuestion.hasTableResponse;

      currentQuestion.hasPython = !!(currentQuestion.pythonBlocks && currentQuestion.pythonBlocks.length);
      currentQuestion.hasCpp = !!(currentQuestion.cppBlocks && currentQuestion.cppBlocks.length);
      currentQuestion.hasPythonOnly = currentQuestion.hasPython && !currentQuestion.hasTextResponse;
      currentQuestion.hasCodeOnly = hasAnyCode && !currentQuestion.hasTextResponse && !hasTable;
      if (currentQuestion.sourceMeta) {
        currentQuestion.sourceMeta.endQuestionLine = lineNo;
      }

      currentQuestion._initialCode =
        (currentQuestion.codeBlocks?.map(cb => cb.content || '') || []).filter(x => x !== undefined);

      blocks.push(currentQuestion);
      currentQuestion = null;
      openQuestionLine = null;
      continue;
    }

    // Optional research category; absent means 'unknown'. Never changes behavior.
    if (trimmed.startsWith('\\questiontype{')) {
      if (!currentQuestion) {
        pushIssue('warn', lineNo, '\\questiontype found outside of a \\question. Ignoring.', line);
        continue;
      }
      const match = trimmed.match(/^\\questiontype\{([\s\S]*?)\}\s*$/);
      const questionType = String(match?.[1] || '').trim().toLowerCase();
      if (!QUESTION_TYPES.has(questionType)) {
        pushIssue(
          'warn',
          lineNo,
          `Unknown \\questiontype{${questionType}}. Use one of: ${[...QUESTION_TYPES].join(', ')}.`,
          line
        );
        continue;
      }
      currentQuestion.questionType = questionType;
      continue;
    }

    // Optional research tag; absent means 'unknown'. Never changes behavior.
    if (trimmed.startsWith('\\cognitivetag{')) {
      if (!currentQuestion) {
        pushIssue('warn', lineNo, '\\cognitivetag found outside of a \\question. Ignoring.', line);
        continue;
      }
      const match = trimmed.match(/^\\cognitivetag\{([\s\S]*?)\}\s*$/);
      const cognitiveTag = String(match?.[1] || '').trim().toLowerCase();
      if (!COGNITIVE_TAGS.has(cognitiveTag)) {
        pushIssue(
          'warn',
          lineNo,
          `Unknown \\cognitivetag{${cognitiveTag}}. Use one of: ${[...COGNITIVE_TAGS].join(', ')}.`,
          line
        );
        continue;
      }
      currentQuestion.cognitiveTag = cognitiveTag;
      continue;
    }

    if (trimmed.startsWith('\\responsemode{')) {
      if (!currentQuestion) {
        pushIssue('error', lineNo, '\\responsemode found outside of a \\question.', line);
        continue;
      }

      const match = trimmed.match(/^\\responsemode\{([\s\S]*?)\}\s*$/);
      const responseMode = String(match?.[1] || '').trim().toLowerCase();
      if (!responseMode) {
        pushIssue('error', lineNo, '\\responsemode must be \\responsemode{answer} or \\responsemode{questions}.', line);
        continue;
      }

      if (!['answer', 'questions'].includes(responseMode)) {
        pushIssue('error', lineNo, `Unsupported \\responsemode{${responseMode}}. Use \\responsemode{answer} or \\responsemode{questions}.`, line);
        continue;
      }

      currentQuestion.responseMode = responseMode;
      currentQuestion.sourceMeta.responseMode = responseMode;
      currentQuestion.sourceMeta.responseModeLine = lineNo;
      continue;
    }

    if (trimmed.startsWith('\\aimode{')) {
      if (!currentQuestion) {
        pushIssue('error', lineNo, '\\aimode must be in the activity preamble or inside a \\question.', line);
        continue;
      }
      const match = trimmed.match(/^\\aimode\{([\s\S]*?)\}\s*$/);
      const value = String(match?.[1] || '').trim();
      if (!value) {
        pushIssue('error', lineNo, '\\aimode requires at least one comma-separated flag, such as \\aimode{positive}.', line);
        continue;
      }
      const invalidFlags = unsupportedAiModeFlags(value);
      if (invalidFlags.length) {
        pushIssue(
          'error',
          lineNo,
          `Unsupported \\aimode value${invalidFlags.length === 1 ? '' : 's'}: ${invalidFlags.join(', ')}. Use: ${[...AI_MODE_FLAGS].join(', ')}.`,
          line,
        );
      }
      currentQuestion.aiMode = value;
      currentQuestion.sourceMeta.aiModeLine = lineNo;
      continue;
    }

    if (trimmed.startsWith('\\ai{')) {
      if (!inGroup) {
        pushIssue('error', lineNo, '\\ai found outside of a \\questiongroup. Put AI blocks inside a question group.', line);
        continue;
      }

      if (currentAiBlock) {
        pushIssue('error', lineNo, 'New \\ai block started before the previous \\ai block was closed. Missing \\endai.', line);
        finalizeAiBlock(lineNo - 1);
      }

      const match = trimmed.match(/^\\ai\{([\s\S]*?)\}\s*$/);
      const mode = String(match?.[1] || 'explain').trim().toLowerCase() || 'explain';
      const isQuestionAttached = !!currentQuestion;
      const aiIndex = isQuestionAttached
        ? (currentQuestion.aiBlocks?.length || 0) + 1
        : blocks.filter((block) => block?.type === 'ai' && block?.groupId === groupNumber).length + 1;

      currentAiBlock = {
        type: 'ai',
        parentQuestionId: isQuestionAttached ? currentQuestion.id : null,
        groupId: isQuestionAttached ? currentQuestion.groupId : groupNumber,
        previewKey: isQuestionAttached
          ? `ai:${currentQuestion.groupId}:${currentQuestion.id}:${aiIndex}`
          : `ai:${groupNumber}:standalone:${aiIndex}`,
        mode,
        model: '',
        title: format('AI Coach'),
        prompt: '',
        guardrail: '',
        contextSources: [],
        inputRows: 4,
        written: {},
        sourceMeta: {
          aiLine: lineNo,
          modelLine: null,
          titleLine: null,
          promptLine: null,
          guardrailLine: null,
          contextLine: null,
          inputLine: null,
          endAiLine: null,
        },
      };
      openAiLine = lineNo;
      continue;
    }

    if (trimmed === '\\endai') {
      if (!currentAiBlock) {
        pushIssue('error', lineNo, '\\endai without a matching \\ai{...}', line);
        continue;
      }

      finalizeAiBlock(lineNo);
      continue;
    }

    if (currentAiBlock) {
      const modelMatch = trimmed.match(/^\\aimodel\{([\s\S]*?)\}\s*$/);
      if (modelMatch) {
        currentAiBlock.model = String(modelMatch[1] || '').trim();
        currentAiBlock.sourceMeta.modelLine = lineNo;
        continue;
      }

      const titleMatch = trimmed.match(/^\\aititle\{([\s\S]*?)\}\s*$/);
      if (titleMatch) {
        currentAiBlock.title = format(titleMatch[1] || '');
        currentAiBlock.written.title = titleMatch[1];
        currentAiBlock.sourceMeta.titleLine = lineNo;
        continue;
      }

      const promptMatch = trimmed.match(/^\\aiprompt\{([\s\S]*?)\}\s*$/);
      if (promptMatch) {
        currentAiBlock.prompt = format(promptMatch[1] || '');
        currentAiBlock.written.prompt = promptMatch[1];
        currentAiBlock.sourceMeta.promptLine = lineNo;
        continue;
      }

      const guardrailMatch = trimmed.match(/^\\aiguardrail\{([\s\S]*?)\}\s*$/);
      if (guardrailMatch) {
        currentAiBlock.guardrail = format(guardrailMatch[1] || '');
        currentAiBlock.written.guardrail = guardrailMatch[1];
        currentAiBlock.sourceMeta.guardrailLine = lineNo;
        continue;
      }

      const contextMatch = trimmed.match(/^\\aicontext\{([\s\S]*?)\}\s*$/);
      if (contextMatch) {
        currentAiBlock.contextSources = String(contextMatch[1] || '')
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean);
        currentAiBlock.sourceMeta.contextLine = lineNo;
        continue;
      }

      const inputMatch = trimmed.match(/^\\aiinput\{(\d+)\}\s*$/);
      if (inputMatch) {
        currentAiBlock.inputRows = Math.max(2, parseInt(inputMatch[1], 10) || 4);
        currentAiBlock.sourceMeta.inputLine = lineNo;
        continue;
      }

      if (trimmed) {
        pushIssue('warn', lineNo, `Unrecognized content inside \\ai block ignored: ${trimmed}`, line);
      }
      continue;
    }

    // --- scoring blocks: \score{n,type} ... \endscore, or \score{n,type}{rubric} ---
    const scoreMatch = parseScoreCommand(trimmed);
    if (scoreMatch && currentQuestion) {
      const { points, type: scoreType, supported } = scoreMatch;
      if (!supported) {
        pushIssue('error', lineNo, getUnsupportedScoreTypeMessage(scoreType), line);
      }

      if (scoreMatch.rubric !== null) {
        if (supported) setScore(scoreMatch, scoreMatch.rubric);
        continue;
      }

      inScoreBlock = true;
      openScoreLine = lineNo;
      currentScore = { type: scoreType, points, lines: [], supported };
      continue;
    }

    // Never part of the question: it would show the students the rubric.
    if (currentQuestion && /^\\(end)?score(?![a-z])/i.test(trimmed)) {
      pushIssue('error', lineNo, trimmed.startsWith('\\end')
        ? '\\endscore without a matching \\score{points,type}.'
        : 'This \\score line cannot be read, so it gives no points. Write \\score{points,type}, then the rubric, then \\endscore, each on its own line.', line);
      continue;
    }

    if (trimmed.startsWith('\\textresponse')) {
      const match = trimmed.match(/\\textresponse\{(\d+)\}/);
      if (match && currentQuestion) {
        currentQuestion.responseLines = parseInt(match[1]);
        currentQuestion.hasTextResponse = true;
        if (currentQuestion.sourceMeta) {
          currentQuestion.sourceMeta.textResponseLine = lineNo;
        }
      }
      continue;
    }

    if (trimmed.startsWith('\\sampleresponses{')) {
      const sample = readBracedArg(trimmed, 'sampleresponses');
      if (sample && currentQuestion) {
        currentQuestion.samples.push(format(sample));
        currentQuestion.written.sample ??= sample;
        currentQuestion.sourceMeta?.sampleLines.push(lineNo);
      }
      continue;
    }
    if (trimmed.startsWith('\\feedbackprompt{')) {
      const feedback = readBracedArg(trimmed, 'feedbackprompt');
      if (feedback && currentQuestion) {
        currentQuestion.feedback.push(format(feedback));
        currentQuestion.written.feedback ??= feedback;
        currentQuestion.sourceMeta?.feedbackLines.push(lineNo);
      }
      continue;
    }
    if (trimmed.startsWith('\\followupprompt{')) {
      const followup = readBracedArg(trimmed, 'followupprompt');
      if (followup && currentQuestion) {
        const raw = followup.trim();
        if (raw) {
          currentQuestion.followups.push(format(raw));
          currentQuestion.written.followup ??= raw;
          currentQuestion.sourceMeta?.followupLines.push(lineNo);
        }
      }
      continue;
    }


    const textbfMatch = trimmed.match(/^\\textbf\{(.+?)\}$/);
    if (textbfMatch) {
      flushCurrentBlock();
      blocks.push({ type: 'text', content: `<strong>${textbfMatch[1]}</strong>` });
      continue;
    }

    // --- Handle tables ---
    if (trimmed.startsWith('\\table{')) {
      flushCurrentBlock();
      const m = trimmed.match(/\\table\{([\s\S]+?)\}/);
      const title = m ? m[1] : '';
      const newTable = { type: 'table', title: format(title), rows: [] };

      if (currentQuestion?.type === 'question') {
        if (!currentQuestion.tableBlocks) currentQuestion.tableBlocks = [];
        currentQuestion.tableBlocks.push(newTable);
      } else {
        currentQuestion = newTable; // standalone table
      }
      continue;
    }

    if (trimmed === '\\endtable') {
      if (currentQuestion?.type === 'table') {
        blocks.push(currentQuestion);
        currentQuestion = null;
      }
      continue;
    }

    if (trimmed.startsWith('\\row')) {
      const target = currentQuestion?.type === 'question'
        ? currentQuestion.tableBlocks?.at(-1)
        : currentQuestion;

      if (target?.type === 'table') {
        const rawCells = trimmed.replace(/^\\row\s*/, '').split('&');
        const cells = rawCells.map(cell => {
          const trimmedCell = cell.trim();
          const isInput = trimmedCell === '\\tresponse';

          if (isInput && currentQuestion?.type === 'question') {
            currentQuestion.hasTableResponse = true;
          }

          return isInput
            ? { type: 'input' }
            : { type: 'static', content: format(trimmedCell) };
        });

        target.rows.push(cells);
      }
      continue;
    }

    if (trimmed.startsWith('\\file{')) {
      flushCurrentBlock();

      if (inFileBlock) {
        pushIssue('error', lineNo, 'Nested \\file encountered. Missing \\endfile for previous file block.', line);
      }

      inFileBlock = true;
      openFileLine = lineNo;

      const m = trimmed.match(/\\file\{([\s\S]+?)\}/);
      const { filename, readonly, shared } = parseFileOptions(m?.[1]);

      if (!filename) {
        pushIssue('error', lineNo, '\\file{...} is missing a filename.', line);
      } else if (shared && !isSaveableFilename(filename)) {
        pushIssue(
          'warn',
          lineNo,
          'Shared file names may use only letters, digits, ".", "_" and "-". This file will not be saved.',
          line
        );
      }

      currentFile = { type: 'file', filename, readonly, shared, lines: [] };
      continue;
    }

    if (trimmed === '\\endfile') {
      if (!inFileBlock || !currentFile) {
        pushIssue('error', lineNo, '\\endfile without a matching \\file{...}', line);
        continue;
      }

      blocks.push({ ...currentFile, content: currentFile.lines.join('\n') });
      currentFile = null;
      inFileBlock = false;
      openFileLine = null;
      continue;
    }

    if (inFileBlock && currentFile) {
      currentFile.lines.push(line);
      continue;
    }

    if (currentQuestion) {
      currentQuestion.prompt += ' ' + format(line);
    } else {
      currentBlock.push(format(line));
    }
  }

  flushCurrentBlock();

  // ✅ report any unclosed structures
  if (currentMultipleChoice) {
    pushIssue('error', openMultipleChoiceLine ?? null, 'Unclosed \\multiplechoice block: missing \\endmultiplechoice at end of document.', null);
    finalizeMultipleChoice(sourceLineCount);
  }
  if (currentDisplayCodeBlock) {
    pushIssue('error', openDisplayCodeLine ?? null, 'Unclosed display-only code block: missing matching end tag at end of document.', null);
    finalizeDisplayCodeBlock(sourceLineCount);
  }
  if (currentQuestion) {
    pushIssue('error', openQuestionLine ?? null, 'Unclosed \\question: missing \\endquestion at end of document.', null);
  }
  if (inGroup) {
    pushIssue('error', openGroupLine ?? null, 'Unclosed \\questiongroup: missing \\endquestiongroup at end of document.', null);
  }
  if (inFileBlock) {
    pushIssue('error', openFileLine ?? null, 'Unclosed \\file block: missing \\endfile at end of document.', null);
  }
  if (inScoreBlock) {
    pushIssue('error', openScoreLine ?? null, 'Unclosed \\score block: missing \\endscore at end of document.', null);
  }
  if (currentAiBlock) {
    pushIssue('error', openAiLine ?? null, 'Unclosed \\ai block: missing \\endai at end of document.', null);
  }
  if (inList) {
    pushIssue('error', openListLine ?? null, 'Unclosed list: missing \\end{itemize} or \\end{enumerate}.', null);
  }

  const questions = blocks.filter((b) => b.type === 'question');
  if (meta.mode === 'test' && questions.length && !questions.some((q) => Object.values(q.scores || {}).some((s) => s?.points > 0))) {
    pushIssue('error', null, 'No question in this test has points, so it cannot be graded. Give each question a \\score{points,type} block.', null);
  }

  // Legacy tests only: renumber all questions sequentially: 1., 2., 3., ...
  if (isTest && legacyTestNumbering) {
    let q = 0;
    for (const b of blocks) {
      if (b.type === 'question') {
        q += 1;
        b.label = `${q}.`;
      }
    }
  }


  // ✅ backward compatible return
  meta.isTest = !!isTest;
  meta.retriesDefault = globalRetriesRequired;

  if (options.returnIssues) {
    return { blocks, issues, meta };
  }

  return blocks;
}


// turn rich prompt HTML into plain text for the AI
const stripHtml = (s = '') =>
  s.replace(/<br\s*\/?>/gi, '\n')   // <br> -> newline
    .replace(/<\/?[^>]+>/g, '');     // drop other tags

// utils/parseSheet.jsx
const HIDE_FROM_STUDENTS_HEADERS = new Set([
  'aicodeguidance',
  'activitycontext',
  'studentlevel',
  'mode',
  'language',
  'aimode',
]);

export function renderBlocks(blocks, options = {}) {
  const {
    editable = false,
    isActive = false,
    isObserver = false,
    isInstructor = false,
    isTestMode = false,
    allowLocalToggle = true,
    prefill = {},
    mode: runMode = 'preview',
    currentGroupIndex = null,
    followupsShown = {},
    followupAnswers = {},
    setFollowupAnswers = () => { },
    onCodeChange = null,
    codeFeedbackShown = {},
    fileContents,
    setFileContents,
    textFeedbackShown = {},
    unansweredShown = {},
    onFileChange = null,
    infoBubbleSession = null,
    runtimeFeatures = {},
    onSelectBlock = null,
    selectedPreviewKey = null,
    renderInsertBeforeQuestion = null,
    renderInsertAfterQuestion = null,
    renderInsertBeforeGroup = null,
    renderInsertAfterGroup = null,
    suppressStudentTestFeedbackUi = false,
    hideStudentTestSections = false,
    activityLanguage = '',
  } = options;

  // Code blocks that sit in a group but outside a question are saved as
  // <group>code<n>. A caller that renders one block at a time passes
  // standaloneCodeStart so each block keeps its own n.
  let standaloneCodeCounter = Number(options.standaloneCodeStart) || 1;
  let infoBubbleSequence = 1;
  const hiddenTypes = ['sampleresponses', 'feedbackprompt', 'followupprompt'];
  const canEditTable =
    runMode === 'preview'
      ? editable
      : (editable && isActive);   // only active student edits in RUN

  const renderInfoBubbles = (block, target, keyPrefix, anchorRef, bubbleOptions = {}) => {
    if (suppressStudentTestFeedbackUi && !isInstructor) return null;
    const bubbleSession = bubbleOptions.infoBubbleSession || infoBubbleSession;
    const bubbleKey = `${keyPrefix}-${target}`;
    const infos = getInfosForTarget(block, target);
    if (!infos.length) return null;

    const placement = bubbleOptions.placement || 'top';
    const dismissOnTargetInput = !!bubbleOptions.dismissOnTargetInput;
    const firstInfo = infos[0];

    return (
      <InfoBubble
        key={bubbleKey}
        info={firstInfo}
        showKey={bubbleKey}
        anchorRef={anchorRef}
        placement={placement}
        dismissOnTargetInput={dismissOnTargetInput}
        infoBubbleSession={bubbleSession}
        sequence={infoBubbleSequence++}
      />
    );
  };

  return blocks.map((block, index) => {
    if (hiddenTypes.includes(block.type) && runMode !== 'preview') return null;
    if (block.type === 'endGroup') {
      const nextBlock = blocks[index + 1];
      return nextBlock?.type === 'groupIntro' || typeof renderInsertAfterGroup !== 'function'
        ? null
        : renderInsertAfterGroup(block);
    }

    // A standalone AI panel is a group-level learning tool, not a question and
    // not a response. It therefore has no grading, retry, or response state.
    if (block.type === 'ai') {
      if (options.suppressAiBlocks) return null;
      const aiQid = aiBaseQidFor(block, null);
      return (
        <InlineAiAssistBlock
          key={`group-ai-${block.groupId}-${block.previewKey}`}
          aiBlock={block}
          questionBlock={null}
          activityLanguage={activityLanguage}
          runMode={runMode}
          selectedPreviewKey={selectedPreviewKey}
          onSelectBlock={onSelectBlock}
          baseQid={aiQid}
          instanceId={options.instanceId}
          userId={options.answeredBy}
          transcript={readAiTranscript(options.prefill, aiQid)}
          canAsk={options.mode === 'run' ? !!isActive && !options.isObserver && !options.isSubmitted : true}
          lockReason={options.aiLockReason}
          onTurnSaved={options.onAiTurnSaved}
          isInstructor={isInstructor}
        />
      );
    }

    // 🔹 Render headers (title/name/activitycontext/studentlevel) inline where they appear
    if (block.type === 'header') {
      // Hide metadata headers from students in RUN mode.
      // In PREVIEW mode (authoring), show to everyone.
      const isMeta = HIDE_FROM_STUDENTS_HEADERS.has(block.tag);
      const isPreview = runMode === 'preview';

      if (!isPreview && isMeta && !isInstructor) {
        // Student in RUN mode → hide these headers
        return null;
      }

      // Labels for display
      const labelMap = {
        title: 'Title',
        name: 'Name',
        activitycontext: 'Context',
        studentlevel: 'Student level',
        language: 'Language',
        aimode: 'AI feedback mode',
        aicodeguidance: 'AI code guidance',
      };
      const label = labelMap[block.tag] || block.tag;

      // Make guidance extra-readable for instructors (formatted block)
      if (block.tag === 'aicodeguidance' && (isInstructor || isPreview)) {
        const text = (block.content || '')
          .replace(/<br\s*\/?>/gi, '\n')
          .replace(/<\/?[^>]+>/g, '')
          .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
          .replace(/&quot;/g, '"').replace(/&#39;/g, "'")
          .replace(/&amp;/g, '&');
        return (
          <div key={`guidance-${index}`} className="alert alert-info my-2">
            <strong>{label}:</strong>
            <pre className="mb-0 mt-2" style={{ whiteSpace: 'pre-wrap' }}>{text}</pre>
          </div>
        );
      }

      // Default inline header rendering
      return (
        <p key={`hdr-${index}`} className="my-1 text-muted">
          <strong>{label}:</strong>{' '}
          <span dangerouslySetInnerHTML={{ __html: block.content }} />
        </p>
      );
    }

    if (block.type === 'section') {
      if (hideStudentTestSections && runMode !== 'preview' && !isInstructor) {
        return null;
      }
      return (
        <h2 key={`section-${index}`} className="my-3">
          {block.title}
          {block.minutes ? (
            <small className="text-muted ms-2 fw-normal">
              (Section timer: {block.minutes} minute{block.minutes === 1 ? '' : 's'})
            </small>
          ) : null}
        </h2>
      );
    }

    if (block.type === 'text') {
      return (
        <p key={`text-${index}`} className="my-2">
          <span dangerouslySetInnerHTML={{ __html: block.content }} />
        </p>
      );
    }

    if (block.type === 'list') {
      const ListTag = block.listType === 'ul' ? 'ul' : 'ol';
      return (
        <ListTag key={`list-${index}`} className="my-2 list-disc list-inside">
          {block.items.map((item, i) => (
            <li
              key={`list-item-${i}`}
              dangerouslySetInnerHTML={{ __html: item }}
            />))}
        </ListTag>
      );
    }

    if (block.type === 'link') {
      return (
        <p key={`link-${index}`}>
          <a href={block.url} target="_blank" rel="noopener noreferrer">
            {block.label}
          </a>
        </p>
      );
    }

    if (block.type === 'image') {
      let widthStyle;
      if (block.size) {
        if (/^\d+%$/.test(block.size)) widthStyle = block.size;       // percent
        else if (/^\d+$/.test(block.size)) widthStyle = `${block.size}px`; // pixels
      }

      return (
        <ImgWithFallback
          key={`img-${index}`}
          src={block.src}
          alt={block.alt}
          widthStyle={widthStyle}
          captionHtml={block.altHtml}
        />
      );
    }
    if (block.type === 'imageError') {
      return (
        <div key={`imgerr-${index}`} className="border rounded p-3 bg-light my-3">
          <div>⚠️ <strong>Image error</strong> — unsupported or unsafe source</div>
          <code style={{ wordBreak: 'break-all' }}>{block.src}</code>
        </div>
      );
    }


    if (block.type === 'groupIntro') {
      const groupIntroAnchorRef = React.createRef();
      const isSelectedPreviewGroup = runMode === 'preview' && selectedPreviewKey === block.previewKey;
      return (
        <React.Fragment key={`groupIntro-${index}`}>
          {typeof renderInsertBeforeGroup === 'function' ? renderInsertBeforeGroup(block) : null}
          <div
            className="mb-2"
            ref={groupIntroAnchorRef}
            data-preview-key={block.previewKey}
            onClick={(event) => {
              if (runMode !== 'preview' || typeof onSelectBlock !== 'function') return;
              if (event.target.closest('button, input, textarea, select, a')) return;
              onSelectBlock(block);
            }}
            style={
              runMode === 'preview'
                ? {
                  cursor: onSelectBlock ? 'pointer' : 'default',
                  border: isSelectedPreviewGroup ? '2px solid #0d6efd' : '1px solid transparent',
                  borderRadius: 8,
                  padding: '0.35rem 0.5rem',
                  background: isSelectedPreviewGroup ? 'rgba(13,110,253,0.03)' : 'transparent',
                }
                : undefined
            }
          >
            <strong>{block.groupId}. <span dangerouslySetInnerHTML={{ __html: block.content }} /></strong>
            {!suppressStudentTestFeedbackUi && renderInfoBubbles(block, 'questiongroup', `groupIntro-${index}`, groupIntroAnchorRef)}
            {runMode === 'preview' && !suppressStudentTestFeedbackUi && renderInfoBubbles(
              block,
              'submitbutton',
              `groupIntro-submit-${index}`,
              groupIntroAnchorRef
            )}
          </div>
        </React.Fragment>

      );
    }

    if (block.type === 'file') {
      const isReadonly = !!block.readonly;
      const filename = block.filename;
      const initialContent = block.content || '';
      const fileKey = fileResponseKey(filename);

      // Every editable file is saved as the student's work, in every mode.
      // Files use the same response-key path as code cells: live sync to
      // teammates, draft autosave, and saving with the submission.
      // `savedFiles` comes from the run page, which passes it to every render
      // area because files often sit outside question groups.
      const savedFiles = options.savedFiles || null;
      const isSaved =
        runMode === 'run' &&
        !isReadonly &&
        !!fileKey &&
        !!savedFiles;

      if (!isSaved) {
        return (
          <div key={`file-wrap-${filename}-${index}`} className="mb-3">
            <FileBlock
              filename={filename}
              initialContent={initialContent}
              fileContents={fileContents || {}}
              setFileContents={setFileContents}
              editable={!isReadonly}
            />
          </div>
        );
      }

      const activeText = prefill?.[fileKey]?.response ?? initialContent;
      const allowToggle = !!savedFiles.shared && (savedFiles.isObserver || savedFiles.isInstructor);
      const viewMode = savedFiles.codeViewMode?.[fileKey] || 'active'; // 'active' | 'local'
      const showLocal = allowToggle && viewMode === 'local';
      const shownText = showLocal ? (savedFiles.localCode?.[fileKey] ?? activeText) : activeText;
      const canEdit = !!savedFiles.editable || showLocal;

      return (
        <div key={`file-wrap-${filename}-${index}`} className="mb-3">
          <FileBlock
            filename={filename}
            initialContent={initialContent}
            fileContents={fileContents || {}}
            setFileContents={setFileContents}
            editable={canEdit}
            value={shownText}
            onTextChange={(text) => {
              // observers in Local mode: keep it client-side only
              if (showLocal && !savedFiles.editable) {
                savedFiles.onLocalCodeChange?.(fileKey, text);
                return;
              }
              savedFiles.onChange(fileKey, text);
            }}
            badgeText={savedFiles.shared ? 'Shared' : null}
            headerExtra={allowToggle ? (
              <button
                type="button"
                className="btn btn-sm btn-outline-secondary"
                onClick={() => savedFiles.onToggleViewMode?.(fileKey, viewMode === 'active' ? 'local' : 'active')}
                title="Switch between following the active student and a private sandbox"
              >
                {viewMode === 'active' ? 'Following Active' : 'Local Sandbox'}
              </button>
            ) : null}
          />
        </div>
      );
    }





    if (block.type === 'pythondisplay' || block.type === 'cppdisplay') {
      const DisplayComponent =
        block.type === 'cppdisplay' ? ActivityCppBlock : ActivityPythonBlock;
      return (
        <div key={`${block.type}-${index}`} className="mb-3">
          <DisplayComponent
            code={block.content || ''}
            blockIndex={`${block.type}-${index}`}
            editable={false}
            displayOnly={true}
          />
        </div>
      );
    }

    if (block.type === 'pythonturtle') {
      // Local-only top-level turtle: no DB keys, no prefill, always reflect sheet
      if (block.localOnly) {
        const tl = block.timeLimit ?? 50000;
        const w = block.width ?? 600;
        const h = block.height ?? 400;
        const localKey = `localpyt-${index}-${(block.content || '').length}`; // re-mount on content change
        const turtleId = `sk-turtle-${localKey}`;
        const canEdit = true; // always editable locally

        return (
          <div key={localKey}>
            {runMode === 'preview' && (
              <div className="text-muted small mb-1">
                ⏱ Time limit: {formatTimeLimit(tl)} · 🐢 {w}×{h} · <span className="badge bg-secondary">Local (not saved)</span>
              </div>
            )}
            <div id={turtleId} style={{ width: w, height: h, border: '1px solid #ddd', borderRadius: 6, marginBottom: 8 }} />
            <ActivityPythonBlock
              code={block.content || ''}           // ← always the sheet content
              blockIndex={localKey}
              editable={canEdit}
              localOnly={true}                     // ← tell the component it's ephemeral
              fileContents={fileContents}
              setFileContents={setFileContents}
              timeLimit={tl}
              turtleTargetId={turtleId}
              turtleWidth={w}
              turtleHeight={h}
            />
          </div>
        );
      }
      const groupPrefix = String((currentGroupIndex ?? 0) + 1);
      const codeKey = `${groupPrefix}code${standaloneCodeCounter++}`;
      const turtleId = `sk-turtle-${groupPrefix}-${index}`;

      // Context text like you do for python
      const prevContext = [...blocks].slice(0, index).reverse().find(b =>
        (b.type === 'section') ||
        (b.type === 'text') ||
        (b.type === 'header' && (b.tag === 'title' || b.tag === 'activitycontext'))
      );
      const questionText =
        prevContext?.type === 'section' ? prevContext.title :
          prevContext?.type === 'text' ? prevContext.content :
            prevContext?.type === 'header' ? prevContext.content :
              'Write and run Python code.';

      const meta = {
        questionText: stripHtml(questionText),
        sampleResponse: '',
        feedbackPrompt: '',
        hasTextResponse: !!block.hasTextResponse,
        hasTableResponse: !!block.hasTableResponse,
      };

      const tl = block.timeLimit ?? 50000;
      const w = block.width ?? 600;
      const h = block.height ?? 400;
      // --- toggle plumbing (same as python) ---
      const isObserver = !!options.isObserver;
      const allowToggle = !!allowLocalToggle && (options.isObserver || isInstructor);
      const viewMode = options.codeViewMode?.[codeKey] || 'active'; // 'active' | 'local'
      const activeCode = (prefill?.[codeKey]?.response ?? block.content ?? '');
      const displayedCode = (allowToggle && viewMode === 'local')
        ? (options.localCode?.[codeKey] ?? activeCode)
        : activeCode;
      const canEdit = (editable && isActive) || (allowToggle && viewMode === 'local');

      return (
        <div key={`pyt-${index}`}>
          {runMode === 'preview' && (
            <div className="text-muted small mb-1">
              ⏱ Time limit: {formatTimeLimit(tl)} · 🐢 {w}×{h}
            </div>
          )}
          {/* Turtle canvas mount */}
          <div id={turtleId} style={{ width: w, height: h, border: '1px solid #ddd', borderRadius: 6, marginBottom: 8 }} />
          {allowToggle && (
            <div className="d-flex justify-content-end mb-1">
              <button
                type="button"
                className="btn btn-sm btn-outline-secondary"
                onClick={() => options.onToggleViewMode?.(codeKey, viewMode === 'active' ? 'local' : 'active')}
                title="Switch between following the active student and a private sandbox"
              >
                {viewMode === 'active' ? 'Following Active' : 'Local Sandbox'}
              </button>
            </div>
          )}
          <ActivityPythonBlock
            key={`pyt-${index}-${activeCode.slice(0, 10)}`}
            code={displayedCode}
            blockIndex={`pyt-${codeKey}-${index}`}
            editable={canEdit}
            responseKey={codeKey}
            onEditStart={() => { if (!isActive && viewMode === 'active') options.onToggleViewMode?.(codeKey, 'local'); }}
            onCodeChange={(rk, code, extra) => {

              // observers in Local mode: keep it client-side only
              if (allowToggle && viewMode === 'local' && !isActive) {
                options.onLocalCodeChange?.(rk, code);
                return;
              }
              onCodeChange && onCodeChange(rk, code, { ...meta, ...extra });
            }} codeFeedbackShown={codeFeedbackShown}
            fileContents={fileContents}
            setFileContents={setFileContents}
            timeLimit={tl}
            // 👇 pass through for the runner
            turtleTargetId={turtleId}
            turtleWidth={w}
            turtleHeight={h}
          />
        </div>
      );
    }

    if (block.type === 'python' || block.type === 'pythonremote') {
      const PythonBlockComponent =
        block.type === 'pythonremote' ? ActivityRemotePythonBlock : ActivityPythonBlock;
      const remotePythonEnabled = runtimeFeatures.remotePython ?? true;

      // Local-only top-level python: no DB keys, no prefill, always reflect sheet
      if (block.localOnly) {
        const tl = block.timeLimit ?? 50000;
        const localKey = `localpy-${index}-${(block.content || '').length}`; // re-mount on content change
        const canEdit = true; // always editable locally
        return (
          <div key={localKey}>
            {runMode === 'preview' && (
              <div className="text-muted small mb-1">
                ⏱ Time limit: {formatTimeLimit(tl)} · <span className="badge bg-secondary">Local (not saved)</span>
              </div>
            )}
            <PythonBlockComponent
              code={block.content || ''}   // ← always the sheet content
              blockIndex={localKey}
              editable={canEdit}
              localOnly={true}             // ← no persistence
              runnerEnabled={block.type === 'pythonremote' ? remotePythonEnabled : true}
              fileContents={fileContents}
              setFileContents={setFileContents}
              timeLimit={tl}
              includeFiles={block.imports || []}
            />
          </div>
        );
      }
      const groupPrefix = String((currentGroupIndex ?? 0) + 1);
      const codeKey = `${groupPrefix}code${standaloneCodeCounter++}`;

      // find a nearby bit of human text to use as the "question"
      const prevContext = [...blocks]
        .slice(0, index)
        .reverse()
        .find(b =>
          (b.type === 'section') ||
          (b.type === 'text') ||
          (b.type === 'header' && (b.tag === 'title' || b.tag === 'activitycontext'))
        );

      const questionText =
        prevContext?.type === 'section' ? prevContext.title :
          prevContext?.type === 'text' ? prevContext.content :
            prevContext?.type === 'header' ? prevContext.content :
              'Write and run Python code.';

      const meta = {
        // ✅ use the derived nearby text, not block.prompt (which is undefined here)
        questionText: stripHtml(questionText),
        // Standalone python blocks usually don't carry these:
        sampleResponse: '',
        feedbackPrompt: '',
        hasTextResponse: !!block.hasTextResponse,
        hasTableResponse: !!block.hasTableResponse,
        lang: 'python',
        retriesRequired: block.retriesRequired ?? 0,
      };

      const tl = block.timeLimit ?? 50000;

      const codeMode = options.codeViewMode?.[codeKey] || 'active';
      const showToggle = !!allowLocalToggle && (options.isObserver || isInstructor);
      // what code to show
      const activeCode = prefill?.[codeKey]?.response || block.content || '';
      const displayedCode = (showToggle && codeMode === 'local')
        ? (options.localCode?.[codeKey] ?? activeCode)
        : activeCode;
      // who can edit?
      const canEdit =
        runMode === 'preview'
          ? editable
          : (editable && isActive) || (showToggle && codeMode === 'local');
      const showTL = runMode === 'preview';

      return (
        <div key={`py-${index}-${block.content?.slice(0, 10) || ''}`}>
          {runMode === 'preview' && (
            <div className="text-muted small mb-1">
              ⏱ Time limit: {formatTimeLimit(tl)}
            </div>
          )}
          {showToggle && (
            <div className="d-flex justify-content-end mb-1">
              <button
                type="button"
                className="btn btn-sm btn-outline-secondary"
                onClick={() => options.onToggleViewMode?.(codeKey, codeMode === 'active' ? 'local' : 'active')}
                title="Switch between following the active student and a private sandbox"
              >
                {codeMode === 'active' ? 'Following Active' : 'Local Sandbox'}
              </button>
            </div>
          )}
          <PythonBlockComponent
            key={`py-${index}-${block.content?.slice(0, 10) || ''}`}
            code={displayedCode}
            blockIndex={`py-${codeKey}-${index}`}
            editable={canEdit}
            runnerEnabled={block.type === 'pythonremote' ? remotePythonEnabled : true}
            responseKey={codeKey}
            onEditStart={() => { if (!isActive && codeMode === 'active') options.onToggleViewMode?.(codeKey, 'local'); }}
            // 👇 forward meta so the server sees the actual task
            onCodeChange={(rk, code, extra) => {
              // local sandbox -> store locally, no network
              if (showToggle && codeMode === 'local' && !isActive) {
                options.onLocalCodeChange?.(rk, code);
                return;
              }
              onCodeChange && onCodeChange(rk, code, { ...meta, ...extra });
            }}
            codeFeedbackShown={codeFeedbackShown}
            fileContents={fileContents}
            setFileContents={setFileContents}
            timeLimit={block.timeLimit || 50000}
            includeFiles={block.imports || []}
          />
        </div>
      );
    }
    if (block.type === 'cpp') {
      const tl = block.timeLimit ?? 5000;
      const includeFiles = block.includeFiles || null;


      // Local-only top-level C++: ephemeral, not saved
      if (block.localOnly) {
        const localKey = `localcpp-${index}-${(block.content || '').length}`;
        return (
          <div key={localKey}>
            {runMode === 'preview' && (
              <div className="text-muted small mb-1">
                ⏱ Time limit: {tl} ms · <span className="badge bg-secondary">C++</span> · <span className="badge bg-secondary">Local (not saved)</span>
              </div>
            )}
            <ActivityCppBlock
              code={block.content || ''}
              blockIndex={localKey}
              editable={true}
              localOnly={true}
              runnerEnabled={runtimeFeatures.remoteCpp ?? true}
              responseKey={localKey}
              onCodeChange={onCodeChange}
              fileContents={fileContents}
              setFileContents={setFileContents}
              timeLimit={tl}
              includeFiles={includeFiles}
            />
          </div>
        );
      }

      // Persisted top-level C++ (rare): use canonical ...code# key
      const groupPrefix = String((currentGroupIndex ?? 0) + 1);
      const codeKey = `${groupPrefix}code${standaloneCodeCounter++}`;

      const codeMode = options.codeViewMode?.[codeKey] || 'active';
      const showToggle = !!allowLocalToggle && (options.isObserver || isInstructor);

      const activeCode = prefill?.[codeKey]?.response || block.content || '';
      const displayedCode = (showToggle && codeMode === 'local')
        ? (options.localCode?.[codeKey] ?? activeCode)
        : activeCode;

      const canEdit =
        runMode === 'preview'
          ? editable
          : (editable && isActive) || (showToggle && codeMode === 'local');

      return (
        <div key={`cpp-${index}`}>
          {runMode === 'preview' && (
            <div className="text-muted small mb-1">
              ⏱ Time limit: {tl} ms · <span className="badge bg-secondary">C++</span>
            </div>
          )}
          {showToggle && (
            <div className="d-flex justify-content-end mb-1">
              <button
                type="button"
                className="btn btn-sm btn-outline-secondary"
                onClick={() => options.onToggleViewMode?.(codeKey, codeMode === 'active' ? 'local' : 'active')}
              >
                {codeMode === 'active' ? 'Following Active' : 'Local Sandbox'}
              </button>
            </div>
          )}
          <ActivityCppBlock
            code={displayedCode}
            blockIndex={`cpp-${codeKey}-${index}`}
            editable={canEdit}
            runnerEnabled={runtimeFeatures.remoteCpp ?? true}
            responseKey={codeKey}
            onEditStart={() => { if (!isActive && codeMode === 'active') options.onToggleViewMode?.(codeKey, 'local'); }}
            onCodeChange={(rk, code, extra) => {
              if (showToggle && codeMode === 'local' && !isActive) {
                options.onLocalCodeChange?.(rk, code);
                return;
              }
              onCodeChange && onCodeChange(rk, code, {
                ...extra,
                questionText: 'Write and run C++ code.',
                hasTextResponse: false,
                hasTableResponse: false,
                lang: 'cpp',
              });
            }}
            fileContents={fileContents}
            setFileContents={setFileContents}
            timeLimit={tl}
            includeFiles={includeFiles}

            /* 👇 pass guidance like Python does */
            codeFeedbackShown={codeFeedbackShown}
            feedback={codeFeedbackShown?.[codeKey] || null}
          />

        </div>
      );
    }


    if (block.type === 'table') {
      // Base id for this standalone table instance
      const tableBaseKey = `table${index}`;
      return (
        <div key={`table-${index}`} className="my-4">
          <h4 className="mb-2" dangerouslySetInnerHTML={{ __html: block.title }} />
          <table className="table table-bordered">
            <tbody>
              {block.rows.map((row, i) => (
                <tr key={`table-${index}-row-${i}`}>
                  {row.map((cell, j) => {
                    const cellKey = `${tableBaseKey}cell${i}_${j}`;
                    if (cell.type === 'input') {
                      return (
                        <td key={cellKey}>
                          <Form.Control
                            type="text"
                            {...makeResponseAttrs({ key: cellKey, kind: "table", qid: cellKey })}
                            value={prefill?.[cellKey]?.response || ''}
                            onChange={(e) => {
                              const val = e.target.value;
                              options.onTextChange?.(cellKey, val);
                            }}
                            readOnly={!canEditTable}
                          />

                        </td>
                      );
                    } else {
                      return (
                        <td
                          key={cellKey}
                          dangerouslySetInnerHTML={{ __html: cell.content }}
                        />
                      );
                    }
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    }




    if (block.type === 'question') {
      const questionAnchorRef = React.createRef();
      const codeIndicesByLang = { python: [], cpp: [] };
      (block.codeBlocks || []).forEach(cb => {
        if (cb.lang === 'python') codeIndicesByLang.python.push(cb.index);
        if (cb.lang === 'cpp') codeIndicesByLang.cpp.push(cb.index);
      });

      const responseKey = questionKey(block);
      const followupAppeared = !!followupsShown?.[responseKey];
      const groupComplete = prefill?.[`${responseKey}S`] === 'complete';
      const unansweredMessage = unansweredShown?.[responseKey];

      const hasPython = (block.pythonBlocks?.length || 0) > 0;
      const hasCpp = (block.cppBlocks?.length || 0) > 0;
      const hasMultipleChoice = (block.multipleChoice?.choices?.length || 0) > 0;
      const allowsMultipleChoices = block.multipleChoice?.selectionMode === 'multiple';
      const hasInlineAi = (block.aiBlocks?.length || 0) > 0;
      const isCodeOnly =
        (hasPython || hasCpp) && !block.hasTextResponse && !block.hasTableResponse;

      // A multiple-choice response replaces the default free-text response. Authors can
      // still add code, tables, or other response elements to the same question. An
      // inline AI block is itself an interaction, so it does not receive the legacy
      // default text area unless the author explicitly adds \textresponse.
      const showTextArea =
        !hasMultipleChoice &&
        (block.hasTextResponse || (!hasInlineAi && !hasPython && !hasCpp && !block.hasTableResponse));

      const lockMainResponse =
        runMode === 'preview'
          ? !!followupsShown?.[responseKey] && !!block.hasTextResponse
          : false;


      // NEW: formatted score badges
      const scoreBadges = [];
      if (block.scores) {
        const scoreEntries = [
          ['response', 'Response'],
          ['choice', 'Choice'],
          ['code', 'Code'],
          ['output', 'Output'],
        ];
        for (const [key, label] of scoreEntries) {
          const s = block.scores[key];
          if (s && Number.isFinite(Number(s.points))) {
            const points = Number(s.points);
            scoreBadges.push(
              <span
                key={`score-${responseKey}-${key}`}
                className="badge bg-light text-muted border ms-2"
              >
                {points} pt{points !== 1 ? 's' : ''} {label}
              </span>
            );
          }
        }
      } else if (runMode === 'preview' && isInstructor) {
        scoreBadges.push(
          <span
            key={`score-${responseKey}-missing`}
            className="badge bg-warning text-dark border ms-2"
          >
            No rubric yet
          </span>
        );
      }

      const isSelectedPreviewBlock = runMode === 'preview' && selectedPreviewKey === block.previewKey;

      return (
        <React.Fragment key={`q-wrap-${block.groupId}-${block.id}`}>
          {typeof renderInsertBeforeQuestion === 'function' && blocks[index - 1]?.type !== 'question'
            ? renderInsertBeforeQuestion(block)
            : null}
          <div
          key={`q-${block.groupId}-${block.id}`}  // ✅ unique per question
          className="mb-4"
          ref={questionAnchorRef}
          data-preview-key={block.previewKey}
          onClick={(event) => {
            if (runMode !== 'preview' || typeof onSelectBlock !== 'function') return;
            if (event.target.closest('textarea, input, button, select, a')) return;
            onSelectBlock(block);
          }}
          style={
            runMode === 'preview'
              ? {
                cursor: onSelectBlock ? 'pointer' : 'default',
                border: isSelectedPreviewBlock ? '2px solid #0d6efd' : '1px solid transparent',
                borderRadius: 10,
                padding: '0.75rem',
                boxShadow: isSelectedPreviewBlock ? '0 0 0 3px rgba(13,110,253,0.12)' : 'none',
                background: isSelectedPreviewBlock ? 'rgba(13,110,253,0.03)' : 'transparent',
              }
              : undefined
          }
        >
          <p>
            <strong>{block.label}</strong>{' '}
            <span
              dangerouslySetInnerHTML={{ __html: block.prompt }}
            />
            {scoreBadges.length > 0 && (
              <span className="ms-2">
                {scoreBadges}
              </span>
            )}
            {runMode === 'preview' && (
              <span
                className={`badge border ms-2 ${block.questionType ? 'bg-info-subtle text-info-emphasis' : 'bg-light text-muted'}`}
                title="Question type, used only by Research Statistics"
              >
                {block.questionType ? questionTypeLabel(block.questionType) : 'No type'}
              </span>
            )}
            {runMode === 'preview' && block.cognitiveTag && (
              <span
                className="badge border ms-1 bg-secondary-subtle text-secondary-emphasis"
                title="Cognitive tag, used only by Research Statistics"
              >
                {block.cognitiveTag}
              </span>
            )}
            {lockMainResponse && (
              <span
                className="ms-2"
                title="Response locked due to follow-up"
                style={{ color: '#888', cursor: 'not-allowed' }}
              >
                🔒
              </span>
            )}
          </p>

          {renderInfoBubbles(
            block,
            'question',
            `question-${block.groupId}-${block.id}`,
            questionAnchorRef
          )}

          {block.displayCodeBlocks?.map((displayBlock, displayIndex) => {
            const DisplayComponent =
              displayBlock.type === 'cppdisplay' ? ActivityCppBlock : ActivityPythonBlock;
            return (
              <div key={`q-${block.groupId}-${block.id}-display-${displayIndex}`} className="mb-3">
                <DisplayComponent
                  code={displayBlock.content || ''}
                  blockIndex={`q-${block.groupId}-${block.id}-display-${displayIndex}`}
                  editable={false}
                  displayOnly={true}
                />
              </div>
            );
          })}

          {block.pythonBlocks?.map((py, i) => {
            const codeAnchorRef = React.createRef();
            const PythonBlockComponent =
              py.type === 'pythonremote' ? ActivityRemotePythonBlock : ActivityPythonBlock;
            const remotePythonEnabled = runtimeFeatures.remotePython ?? true;
            const cbIndex = codeIndicesByLang.python[i] ?? (i + 1);
            const responseKey = `${questionKey(block)}code${cbIndex}`;
            const savedResponse = prefill?.[responseKey]?.response || py.content;
            const isTurtle = py.type === 'pythonturtle';
            const turtleId = isTurtle ? `sk-turtle-${questionKey(block)}-${i}` : null;
            const w = py.width ?? 600;
            const h = py.height ?? 400;
            const isCodeOnly = !block.hasTextResponse && !block.hasTableResponse;
            const codeMode = options.codeViewMode?.[responseKey] || 'active';
            const showToggle = !!allowLocalToggle && (options.isObserver || isInstructor);

            const displayedCode = (showToggle && codeMode === 'local')
              ? (options.localCode?.[responseKey] ?? savedResponse)
              : savedResponse;
            const canEdit =
              runMode === 'preview'
                ? editable
                : (editable && isActive) || (showToggle && codeMode === 'local');
            const meta = {
              questionText: stripHtml(block.prompt || ''),                 // ✅ use the question’s prompt
              sampleResponse: stripHtml(block.samples?.[0] || ''),         // ✅ include per-question sample
              feedbackPrompt: stripHtml(block.feedback?.[0] || ''),        // ✅ include per-question guidance
              hasTextResponse: !!block.hasTextResponse,
              hasTableResponse: !!block.hasTableResponse,
              lang: 'python',
              retriesRequired: block.retriesRequired ?? 0,
            };

            const tl = py.timeLimit ?? block.timeLimit ?? 50000;

            return (
              <div key={`q-${block.groupId}-${block.id}-py-${i}`} ref={codeAnchorRef}>
                {!suppressStudentTestFeedbackUi && renderInfoBubbles(
                  block,
                  'coderesponse',
                  `question-${block.groupId}-${block.id}-py-${i}`,
                  codeAnchorRef,
                  { dismissOnTargetInput: true }
                )}
                {runMode === 'preview' && (
                  <div className="text-muted small mb-1">
                    ⏱ Time limit: {formatTimeLimit(tl)}
                  </div>
                )}
                {/* For turtle blocks, render a canvas mount just above */}
                {isTurtle && (
                  <div id={turtleId} style={{ width: w, height: h, border: '1px solid #ddd', borderRadius: 6, marginBottom: 8 }} />
                )}
                {showToggle && (
                  <div className="d-flex justify-content-end mb-1">
                    <button
                      type="button"
                      className="btn btn-sm btn-outline-secondary"
                      onClick={() => options.onToggleViewMode?.(responseKey, codeMode === 'active' ? 'local' : 'active')}
                    >
                      {codeMode === 'active' ? 'Following Active' : 'Local Sandbox'}
                    </button>
                  </div>
                )}
                <PythonBlockComponent
                  key={`q-${block.groupId}-${block.id}-py-${i}`}
                  code={displayedCode}
                  blockIndex={`q-${currentGroupIndex}-${block.id}-${i}`}
                  editable={canEdit}
                  runnerEnabled={py.type === 'pythonremote' ? remotePythonEnabled : true}
                  localOnly={runMode === 'preview'}
                  responseKey={responseKey}
                  onEditStart={() => { if (!isActive && codeMode === 'active') options.onToggleViewMode?.(responseKey, 'local'); }}
                  onCodeChange={(rk, code, extra) => {
                    if (showToggle && codeMode === 'local' && !isActive) {
                      options.onLocalCodeChange?.(rk, code);
                      return;
                    }
                    onCodeChange && onCodeChange(rk, code, {
                      ...meta,
                      ...extra,
                      creatorSource: { questionBlock: block, codeType: py.type },
                    });
                  }}
                  codeFeedbackShown={codeFeedbackShown}
                  fileContents={fileContents}
                  setFileContents={setFileContents}
                  timeLimit={py.timeLimit ?? block.timeLimit ?? 50000}
                  turtleTargetId={isTurtle ? turtleId : undefined}
                  turtleWidth={w}
                  turtleHeight={h}
                  includeFiles={py.imports || []}
                />
              </div>
            );

          })}

          {block.cppBlocks?.map((cpp, i) => {
            const codeAnchorRef = React.createRef();
            const cbIndex = codeIndicesByLang.cpp[i] ?? (i + 1);
            const responseKey = `${questionKey(block)}code${cbIndex}`;

            const saved = prefill?.[responseKey]?.response || cpp.content;
            const includeFiles = cpp.includeFiles || null;

            const codeMode = options.codeViewMode?.[responseKey] || 'active';
            const showToggle = !!allowLocalToggle && (options.isObserver || isInstructor);

            const displayedCode = (showToggle && codeMode === 'local')
              ? (options.localCode?.[responseKey] ?? saved)
              : saved;

            const canEdit =
              runMode === 'preview'
                ? editable
                : (editable && isActive) || (showToggle && codeMode === 'local');

            return (
              <div key={`q-${block.groupId}-${block.id}-cpp-${i}`} ref={codeAnchorRef}>
                {!suppressStudentTestFeedbackUi && renderInfoBubbles(
                  block,
                  'coderesponse',
                  `question-${block.groupId}-${block.id}-cpp-${i}`,
                  codeAnchorRef,
                  { dismissOnTargetInput: true }
                )}
                {runMode === 'preview' && (
                  <div className="text-muted small mb-1">
                    ⏱ Time limit: {cpp.timeLimit ?? 5000}{' '}
                    <span className="badge bg-secondary">C++</span>
                  </div>
                )}

                {showToggle && (
                  <div className="d-flex justify-content-end mb-1">
                    <button
                      type="button"
                      className="btn btn-sm btn-outline-secondary"
                      onClick={() =>
                        options.onToggleViewMode?.(
                          responseKey,
                          codeMode === 'active' ? 'local' : 'active'
                        )
                      }
                    >
                      {codeMode === 'active' ? 'Following Active' : 'Local Sandbox'}
                    </button>
                  </div>
                )}

                <ActivityCppBlock
                  code={displayedCode}
                  blockIndex={`cpp-${block.groupId}-${block.id}-${i}`}
                  editable={canEdit}
                  runnerEnabled={runtimeFeatures.remoteCpp ?? true}
                  localOnly={runMode === 'preview'}
                  responseKey={responseKey}
                  onCodeChange={(rk, code, extra) => {
                    if (showToggle && codeMode === 'local' && !isActive) {
                      options.onLocalCodeChange?.(rk, code);
                      return;
                    }
                    onCodeChange &&
                      onCodeChange(rk, code, {
                        ...extra,
                        questionText: stripHtml(block.prompt || ''),
                        sampleResponse: stripHtml(block.samples?.[0] || ''),
                        feedbackPrompt: stripHtml(block.feedback?.[0] || ''),

                        hasTextResponse: !!block.hasTextResponse,
                        hasTableResponse: !!block.hasTableResponse,
                        lang: 'cpp',
                        retriesRequired: block.retriesRequired ?? 0,
                        creatorSource: { questionBlock: block, codeType: 'cpp' },
                      });
                  }}
                  timeLimit={cpp.timeLimit ?? 5000}
                  includeFiles={includeFiles}
                  codeFeedbackShown={codeFeedbackShown}
                  feedback={codeFeedbackShown?.[responseKey] || null}
                  fileContents={fileContents}
                  setFileContents={setFileContents}
                  onEditStart={() => { if (!isActive && codeMode === 'active') options.onToggleViewMode?.(responseKey, 'local'); }}
                />
              </div>
            );
          })}

          {block.tableBlocks?.map((table, i) => (
            <div key={`q-table-${index}-${i}`} className="my-3">
              <h5 dangerouslySetInnerHTML={{ __html: table.title }} />
              <table className="table table-bordered">
                <tbody>
                  {table.rows.map((row, ri) => (
                    <tr key={`row-${ri}`}>
                      {row.map((cell, ci) => {
                        const cellKey = `${questionKey(block)}table${i}cell${ri}_${ci}`;
                        if (cell.type === 'input') {
                          return (
                            <td key={cellKey}>
                              <Form.Control
                                type="text"
                                value={prefill?.[cellKey]?.response || ''}
                                onChange={(e) => {
                                  const val = e.target.value;
                                  if (options.onTextChange) {
                                    options.onTextChange(cellKey, val);
                                  }
                                }}
                                readOnly={!canEditTable}
                                data-response-key={cellKey}
                              />
                            </td>
                          );
                        } else {
                          return (
                            <td
                              key={cellKey}
                              dangerouslySetInnerHTML={{ __html: cell.content }}
                            />
                          );
                        }
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ))}

          {(options.suppressAiBlocks ? [] : (block.aiBlocks || [])).map((aiBlock, i) => {
            // All \ai blocks on a question share the question's response key, so
            // they read and write one thread and group under that question in
            // the instructor history report.
            const aiQid = aiBaseQidFor(aiBlock, block);
            return (
              <InlineAiAssistBlock
                key={`q-ai-${block.groupId}-${block.id}-${i}`}
                aiBlock={aiBlock}
                questionBlock={block}
                activityLanguage={activityLanguage}
                runMode={runMode}
                selectedPreviewKey={selectedPreviewKey}
                onSelectBlock={onSelectBlock}
                baseQid={aiQid}
                instanceId={options.instanceId}
                userId={options.answeredBy}
                transcript={readAiTranscript(options.prefill, aiQid)}
                canAsk={options.mode === 'run' ? !!isActive && !options.isObserver && !options.isSubmitted : true}
                lockReason={options.aiLockReason}
                onTurnSaved={options.onAiTurnSaved}
                isInstructor={isInstructor}
              />
            );
          })}

          {hasMultipleChoice ? (
            <fieldset className="mt-3" aria-label={allowsMultipleChoices ? 'Select all that apply' : 'Choose one answer'}>
              <legend className="fs-6 mb-2">{allowsMultipleChoices ? 'Select all that apply' : 'Choose one answer'}</legend>
              {block.multipleChoice.choices.map((choice, choiceIndex) => {
                const choiceId = `multiple-choice-${responseKey}-${choiceIndex}`;
                const isMultilineCodeChoice = /\\\\|\n/.test(String(choice.value || ''));
                const choiceLabel = isMultilineCodeChoice ? (
                  <code style={{ display: 'block', whiteSpace: 'pre-wrap', lineHeight: 1.45 }}>
                    {String(choice.value || '').replace(/\\\\/g, '\n')}
                  </code>
                ) : (
                  <span dangerouslySetInnerHTML={{ __html: choice.content || choice.value }} />
                );
                const selectedChoices = allowsMultipleChoices
                  ? parseMultipleChoiceSelections(prefill?.[responseKey]?.response)
                  : [];
                const isSelected = allowsMultipleChoices
                  ? selectedChoices.includes(choice.value)
                  : (prefill?.[responseKey]?.response || '') === choice.value;
                return (
                  <Form.Check
                    key={choiceId}
                    id={choiceId}
                    type={allowsMultipleChoices ? 'checkbox' : 'radio'}
                    name={`multiple-choice-${responseKey}`}
                    value={choice.value}
                    checked={isSelected}
                    disabled={!editable || lockMainResponse}
                    className="mb-2"
                    label={choiceLabel}
                    onChange={(event) => {
                      const nextValue = allowsMultipleChoices
                        ? serializeMultipleChoiceSelections(
                          event.target.checked
                            ? [...selectedChoices, choice.value]
                            : selectedChoices.filter((value) => value !== choice.value)
                        )
                        : choice.value;
                      options.onTextChange?.(responseKey, nextValue, {
                        questionText: stripHtml(block.prompt || ''),
                        sampleResponse: stripHtml(block.samples?.[0] || ''),
                        feedbackPrompt: stripHtml(block.feedback?.[0] || ''),
                        hasMultipleChoice: true,
                        allowsMultipleChoices,
                        retriesRequired: block.retriesRequired ?? 0,
                      });
                    }}
                  />
                );
              })}
            </fieldset>
          ) : null}

          {showTextArea ? (
            (() => {
              const textAnchorRef = React.createRef();
              const meta = {
                questionText: stripHtml(block.prompt || ''),
                sampleResponse: stripHtml(block.samples?.[0] || ''),
                feedbackPrompt: stripHtml(block.feedback?.[0] || ''),
                hasTextResponse: !!block.hasTextResponse,
                hasTableResponse: !!block.hasTableResponse,
                retriesRequired: block.retriesRequired ?? 0,
              };

              const guidance = textFeedbackShown?.[responseKey];

              return (
                <div ref={textAnchorRef}>
                  {renderInfoBubbles(
                    block,
                    'textresponse',
                    `question-${block.groupId}-${block.id}-text`,
                    textAnchorRef,
                    { dismissOnTargetInput: true }
                  )}
                  <Form.Control
                    as="textarea"
                    rows={Math.max((block.responseLines || 1), 2)}
                    {...makeResponseAttrs({ key: responseKey, kind: "text", qid: responseKey })}
                    value={prefill?.[responseKey]?.response || ''}
                    readOnly={
                      !editable ||
                      lockMainResponse
                    }
                    className="mt-2"
                    style={{ resize: 'vertical' }}
                    onChange={(e) => {
                      const val = e.target.value;
                      options.onTextChange?.(responseKey, val, meta);
                    }}
                  />
                </div>
              );
            })()
          ) : null}




          {(() => {
            if (suppressStudentTestFeedbackUi && !isInstructor) return null;
            const aiFeedbackVisible =
              Boolean(textFeedbackShown?.[responseKey]) ||
              (runMode === 'preview' &&
                ((block.samples?.length || 0) > 0 ||
                  (block.feedback?.length || 0) > 0 ||
                  (block.followups?.length || 0) > 0));
            if (!aiFeedbackVisible) return null;

            const aiFeedbackAnchorRef = React.createRef();

            return (
              <div ref={aiFeedbackAnchorRef}>
                {runMode === 'preview' && (
                  <>
                    {block.samples?.length > 0 && <p className="text-muted"><em>Sample: {block.samples.join('; ')}</em></p>}
                    {block.feedback?.length > 0 && <p className="text-muted"><em>Feedback: {block.feedback.join('; ')}</em></p>}
                    {block.followups?.length > 0 && <p className="text-muted"><em>Follow-up: {block.followups.join('; ')}</em></p>}
                  </>
                )}

                {textFeedbackShown?.[responseKey] && (() => {
                  const fb = textFeedbackShown[responseKey];
                  const fbText = typeof fb === 'object' ? fb.text : fb;
                  const fbVariant = (typeof fb === 'object' && fb.positive) ? 'success' : 'warning';
                  return (
                    <Alert
                      variant={fbVariant}
                      className="mt-2"
                      style={{ whiteSpace: 'pre-wrap' }}
                    >
                      <strong>AI Guidance</strong>
                      <div>{fbText}</div>
                    </Alert>
                  );
                })()}

                {renderInfoBubbles(
                  block,
                  'aifeedback',
                  `question-${block.groupId}-${block.id}-ai`,
                  aiFeedbackAnchorRef,
                  { placement: 'top' }
                )}
              </div>
            );
          })()}

          {unansweredMessage && !suppressStudentTestFeedbackUi && (
            <Alert
              variant="warning"
              className="mt-2 border border-warning"
              style={{ whiteSpace: 'pre-wrap', backgroundColor: '#fff3cd' }}
            >
              <strong>This question has not been answered</strong>
              <div>{unansweredMessage}</div>
            </Alert>
          )}

          {runMode === 'preview' && !suppressStudentTestFeedbackUi &&
            renderInfoBubbles(
              block,
              'submitbutton',
              `question-${block.groupId}-${block.id}-submit`,
              questionAnchorRef
            )}

          {/* Show saved followup Q&A in read-only format */}


          {/* Follow-up UI */}
          {followupsShown?.[responseKey] && !suppressStudentTestFeedbackUi && (
            !showTextArea && hasPython ? (
              <div className="mt-3 alert alert-warning py-2">
                <strong>Follow-up:</strong> {followupsShown[responseKey]}
                <div className="small mt-1">
                  Update your program and run again to complete this question.
                </div>
              </div>
            ) : (
              (() => {
                const followupKey = `${responseKey}FA1`;
                const hasSavedFU = !!prefill?.[followupKey]?.response;
                const canEditFU = editable && isActive && !hasSavedFU;
                return (
                  <>
                    <div className="mt-3 text-muted">
                      <strong>Follow-up:</strong> {followupsShown[responseKey]}
                      {!canEditFU && (
                        <span className="ms-2" title={hasSavedFU ? "Follow-up answered" : "Read-only"} style={{ color: '#888' }}>
                          🔒
                        </span>
                      )}
                    </div>
                    {canEditFU ? (
                      <Form.Control
                        as="textarea"
                        rows={2}
                        {...makeResponseAttrs({ key: followupKey, kind: "followup-answer", qid: responseKey })}
                        value={followupAnswers?.[followupKey] || ''}
                        placeholder="Respond to the follow-up question here..."
                        onChange={(e) => {
                          const val = e.target.value;
                          setFollowupAnswers(prev => ({ ...prev, [followupKey]: val }));
                          if (options.isActive && options.socket) {
                            options.socket.emit('response:update', {
                              instanceId: options.instanceId,
                              responseKey: followupKey,
                              value: val,
                              answeredBy: options.answeredBy,
                              followupPrompt: options.followupsShown?.[responseKey]
                            });
                          }
                        }}
                        className="mt-1"
                        style={{ resize: 'vertical' }}
                      />

                    ) : (
                      <div className="bg-light p-2 rounded mt-1">
                        {prefill?.[followupKey]?.response || followupAnswers?.[followupKey] || ''}
                      </div>
                    )}
                  </>
                );
              })()
            )
          )}




          </div>
          {typeof renderInsertAfterQuestion === 'function' ? renderInsertAfterQuestion(block) : null}
        </React.Fragment>
      );
    }

    return null;
  });
}


// End parseSheet.jsx
