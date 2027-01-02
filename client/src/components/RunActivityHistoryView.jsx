import React, { useMemo, useState } from 'react';
import { Alert, Badge, Button, ButtonGroup } from 'react-bootstrap';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import Prism from 'prismjs';
import 'prismjs/components/prism-clike';
import 'prismjs/components/prism-c';
import 'prismjs/components/prism-cpp';
import 'prismjs/components/prism-python';
import { FILE_KEY_PREFIX, fileLanguage, isFileResponseKey } from '../utils/fileBlocks';
import { questionKey } from '../utils/parseSheet';
import { collapseUnchanged, countChanges, diffLines } from '../utils/lineDiff';

function asString(value) {
  return value == null ? '' : String(value);
}

function stripHtml(s = '') {
  return String(s)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<\/?[A-Za-z][A-Za-z0-9-]*(\s[^<>]*?)?>/g, '');
}

function normalizeCode(s = '') {
  return String(s).replace(/\r\n/g, '\n').trim();
}

function getBaseQid(questionIdRaw) {
  const qid = String(questionIdRaw || '').trim();
  if (!qid) return null;

  if (/^\d+[a-z]+f\d+$/i.test(qid)) return qid.replace(/f\d+$/i, '');
  if (/^\d+[a-z]+fa\d+$/i.test(qid)) return qid.replace(/fa\d+$/i, '');
  if (/^\d+[a-z]+code\d+$/i.test(qid)) return qid.replace(/code\d+$/i, '');
  if (/^\d+[a-z]+output\d*$/i.test(qid)) return qid.replace(/output\d*$/i, '');
  if (/^\d+[a-z]+Output$/i.test(qid)) return qid.replace(/Output$/i, '');
  if (/^\d+[a-z]+CodeFeedback$/i.test(qid)) return qid.replace(/CodeFeedback$/i, '');
  if (/^\d+[a-z]+RunFeedback$/i.test(qid)) return qid.replace(/RunFeedback$/i, '');
  if (/^\d+[a-z]+ResponseFeedback$/i.test(qid)) return qid.replace(/ResponseFeedback$/i, '');
  if (/^\d+[a-z]+CodeScore$/i.test(qid)) return qid.replace(/CodeScore$/i, '');
  if (/^\d+[a-z]+RunScore$/i.test(qid)) return qid.replace(/RunScore$/i, '');
  if (/^\d+[a-z]+ResponseScore$/i.test(qid)) return qid.replace(/ResponseScore$/i, '');
  if (/^\d+[a-z]+S$/i.test(qid)) return qid.replace(/S$/i, '');
  if (/^\d+[a-z]+AF$/i.test(qid)) return qid.replace(/AF$/i, '');
  if (/^\d+[a-z]+FM$/i.test(qid)) return qid.replace(/FM$/i, '');

  // Case-sensitive: "4aCodeAccepted" is also digits+letters but is not a question.
  if (/^\d+[a-z]+$/.test(qid)) return qid;

  return null;
}


function groupTranscriptRowsBySubmit(rows = []) {
  const groups = new Map();

  for (const row of rows) {
    const submitId = row?.submit_id || `row-${row.id}`;
    if (!groups.has(submitId)) groups.set(submitId, []);
    groups.get(submitId).push(row);
  }

  return Array.from(groups.entries()).map(([submitId, rows]) => ({
    submitId,
    rows: rows.sort((a, b) => (Number(a.id) || 0) - (Number(b.id) || 0)),
  }));
}

function isHiddenMetadataKey(questionIdRaw) {
  const qid = String(questionIdRaw || '').trim();
  if (!qid) return true;

  if (/^Rmax:\d+$/i.test(qid)) return true;
  if (/^Rcnt:\d+$/i.test(qid)) return true;
  if (/^Rhash:\d+$/i.test(qid)) return true;
  if (/^attempt:\d+$/i.test(qid)) return true;
  if (/^\d+state$/i.test(qid)) return true;

  if (/^\d+[a-z]+AF$/i.test(qid)) return true;
  if (/^\d+[a-z]+FM$/i.test(qid)) return true;
  if (/^\d+[a-z]+S$/i.test(qid)) return true;
  if (/SubmissionString$/i.test(qid)) return true;
  if (/^\d+[a-z]+Code(?:Accepted|CanContinue|RetryCount|RetriesRequired)$/.test(qid)) return true;

  if (/Score$/i.test(qid)) return true;

  return false;
}

function classifyRow(row) {
  const key = String(row?.question_id || '').trim();
  if (!key || isHiddenMetadataKey(key)) return null;

  if (/^\d+[a-z]+F\d+$/i.test(key)) {
    return { type: 'ai_feedback', label: 'AI' };
  }

  if (/^\d+[a-z]+CodeFeedback$/i.test(key)) {
    return { type: 'code_feedback', label: 'AI' };
  }
  if (/^\d+[a-z]+RunFeedback$/i.test(key)) {
    return { type: 'ai_feedback', label: 'AI' };
  }

  if (/^\d+[a-z]+ResponseFeedback$/i.test(key)) {
    return { type: 'ai_feedback', label: 'AI' };
  }

  if (/^\d+[a-z]+code\d+$/i.test(key)) {
    return { type: 'student_code', label: 'Student' };
  }

  if (/^\d+[a-z]+output\d*$/i.test(key) || /^\d+[a-z]+Output$/i.test(key)) {
    return { type: 'code_output', label: 'Program Output' };
  }

  if (/^\d+[a-z]+$/.test(key)) {
    return { type: 'student_text', label: 'Student' };
  }

  return null;
}

function buildQuestionList(groups = []) {
  const out = [];

  for (const group of groups || []) {
    const blocks = [group?.intro, ...(group?.content || [])];
    for (const block of blocks) {
      if (block?.type !== 'question') continue;
      const qid = questionKey(block);
      out.push({ qid, block });
    }
  }

  return out;
}

function getQuestionPrompt(block, qid) {
  if (!block) return `Question ${qid}`;

  const pieces = [
    block.prompt,
    block.content,
    block.title,
    block.introText,
    block.header,
    block.text,
  ]
    .map((x) => stripHtml(asString(x)).trim())
    .filter(Boolean);

  return pieces[0] || `Question ${qid}`;
}

function uniqueOriginalCode(block) {
  if (!block) return [];

  const raw = [
    ...(block.pythonBlocks || []).map((b) => ({ lang: 'python', content: asString(b?.content).trim() })),
    ...(block.turtleBlocks || []).map((b) => ({ lang: 'python', content: asString(b?.content).trim() })),
    ...(block.cppBlocks || []).map((b) => ({ lang: 'cpp', content: asString(b?.content).trim() })),
    ...(block.codeBlocks || []).map((b) => ({
      lang: asString(b?.lang || 'text').trim() || 'text',
      content: asString(b?.content).trim(),
    })),
  ].filter((x) => x.content);

  const seen = new Set();
  const out = [];

  for (const item of raw) {
    const sig = `${item.lang}:::${normalizeCode(item.content)}`;
    if (seen.has(sig)) continue;
    seen.add(sig);
    out.push(item);
  }

  return out;
}

function speakerName(row, userNameById = {}) {
  const id = row?.answered_by_user_id;
  if (row?.transcriptType === 'ai_feedback') return 'AI';
  if (id != null && userNameById[id]) return userNameById[id];
  return row?.transcriptLabel || 'Student';
}

function isAnswerRow(row) {
  return row?.transcriptType === 'student_text' || row?.transcriptType === 'student_code';
}

function isFeedbackRow(row) {
  return row?.transcriptType === 'ai_feedback' || row?.transcriptType === 'code_feedback';
}

function isOutputRow(row) {
  return row?.transcriptType === 'code_output';
}

function normalizeTranscriptValue(row) {
  if (!row) return '';
  if (row.transcriptType === 'student_code') return normalizeCode(row.value);
  if (row.transcriptType === 'code_output') return normalizeCode(row.value);
  return stripHtml(asString(row.value)).trim();
}

function formatSubmitWhen(rows = []) {
  const first = rows.find((row) => row?.submitted_at || row?.updated_at);
  return first?.submitted_at || first?.updated_at || '';
}

function formatSubmitter(rows = [], userNameById = {}) {
  const humanRow =
    rows.find((row) => row?.answered_by_user_id != null) ||
    rows[0] ||
    null;
  return speakerName(humanRow, userNameById);
}

// AI turns are stored one row per exchange, as JSON, under <baseQid>AI<n>.
// They deliberately sit outside the answer/feedback/output state machine that
// buildQuestionThread models: a conversation is not a sequence of revisions to
// an answer, so it reads far better as its own transcript per question.
const AI_TURN_KEY = /^(\d+[A-Za-z]+)AI(\d+)$/i;

function buildAiConversations(historyRows = []) {
  const byQuestion = new Map();

  for (const row of historyRows) {
    const match = AI_TURN_KEY.exec(String(row?.question_id || '').trim());
    if (!match) continue;

    let turn;
    try {
      turn = JSON.parse(asString(row.response));
    } catch {
      continue;
    }
    if (!turn || (!turn.prompt && !turn.reply)) continue;

    const baseQid = match[1];
    if (!byQuestion.has(baseQid)) byQuestion.set(baseQid, []);
    byQuestion.get(baseQid).push({
      index: Number(match[2]) || 0,
      rowId: Number(row.id) || 0,
      prompt: asString(turn.prompt),
      reply: asString(turn.reply),
      at: turn.at || row.submitted_at || row.updated_at || '',
      by: turn.by ?? row.answered_by_user_id ?? null,
    });
  }

  return Array.from(byQuestion.entries())
    .map(([qid, turns]) => ({
      qid,
      turns: turns.sort((a, b) => a.index - b.index || a.rowId - b.rowId),
    }))
    .sort((a, b) => a.qid.localeCompare(b.qid, undefined, { numeric: true }));
}

function AiConversationCard({ conversation, userNameById = {} }) {
  const { qid, turns } = conversation;

  return (
    <div className="border rounded-3 bg-light p-3 mb-3">
      <div className="d-flex justify-content-between gap-3 align-items-start flex-wrap">
        <div className="fw-semibold">{qid}. AI conversation</div>
        <div className="small text-muted text-nowrap">
          {turns.length} exchange{turns.length === 1 ? '' : 's'}
        </div>
      </div>

      <div className="mt-3 d-grid gap-3">
        {turns.map((turn) => {
          const who = (turn.by != null && userNameById[turn.by]) || 'Student';
          return (
            <div key={`${qid}-ai-${turn.index}`}>
              <div className="small text-muted mb-1">
                {who}
                {turn.at ? ` \u00b7 ${new Date(turn.at).toLocaleString()}` : ''}
              </div>
              <div
                className="rounded-3 px-3 py-2 mb-2 bg-primary-subtle border border-primary-subtle"
                style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}
              >
                <div className="small text-uppercase fw-semibold opacity-75 mb-1">Student</div>
                {turn.prompt}
              </div>
              <div
                className="rounded-3 px-3 py-2 bg-white border"
                style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}
              >
                <div className="small text-uppercase fw-semibold opacity-75 mb-1">AI</div>
                {turn.reply}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

// Saved \file versions ("file:<name>" rows), oldest first. Each is paired with
// the version before it, or the activity's starter text for version 1.
// Code boxes that sit in a question group outside any question ("1code1")
// belong to no question thread, so they are listed here the same way.
const GROUP_CODE_KEY = /^(\d+)code(\d+)$/;

function buildFileVersions(historyRows = [], starterFiles = {}) {
  const sorted = [...historyRows].sort((a, b) => (Number(a.id) || 0) - (Number(b.id) || 0));
  const latest = new Map();
  const versions = [];

  for (const row of sorted) {
    const key = String(row?.question_id || '').trim();
    const groupCode = key.match(GROUP_CODE_KEY);
    if (!groupCode && !isFileResponseKey(key)) continue;

    const kind = groupCode ? 'code' : 'file';
    const name = groupCode
      ? `group ${groupCode[1]}, code box ${groupCode[2]}`
      : key.slice(FILE_KEY_PREFIX.length);
    const content = asString(row.response);
    const hasPrevious = latest.has(name);
    const starter = kind === 'file' ? starterFiles[name] : undefined;
    const previous = hasPrevious ? latest.get(name).content : (starter ?? '');
    if (hasPrevious && previous === content) continue;

    const version = hasPrevious ? latest.get(name).version + 1 : 1;
    latest.set(name, { content, version });
    versions.push({
      id: Number(row.id) || 0,
      submitId: row?.submit_id || `row-${row.id}`,
      kind,
      name,
      version,
      content,
      previous,
      comparable: hasPrevious || (kind === 'file' && Object.prototype.hasOwnProperty.call(starterFiles, name)),
      row,
    });
  }

  return versions;
}

const DIFF_LINE_STYLE = {
  add: { background: '#e6ffec', prefix: '+' },
  del: { background: '#ffebe9', prefix: '-' },
  same: { background: 'transparent', prefix: ' ' },
};

// Edit history for code and files: the lines added and removed since the
// previous version, with a toggle to see the whole text.
function ChangeView({ previous, content, language, comparable }) {
  const diff = useMemo(() => diffLines(previous ?? '', content), [previous, content]);
  const [view, setView] = useState(comparable ? 'changes' : 'full');
  const highlighted = useMemo(() => {
    const grammar = language && Prism.languages[language];
    if (!grammar || view !== 'full') return null;
    try {
      return Prism.highlight(content, grammar, language);
    } catch {
      return null;
    }
  }, [content, language, view]);

  return (
    <div>
      {comparable && (
        <ButtonGroup size="sm" className="mb-1">
          <Button
            variant={view === 'changes' ? 'secondary' : 'outline-secondary'}
            onClick={() => setView('changes')}
          >
            Changes
          </Button>
          <Button
            variant={view === 'full' ? 'secondary' : 'outline-secondary'}
            onClick={() => setView('full')}
          >
            Full text
          </Button>
        </ButtonGroup>
      )}
      {view === 'changes' ? (
        <pre className="border rounded bg-white mb-0 p-0" style={{ fontSize: '0.8rem', maxHeight: '32em', overflow: 'auto' }}>
          {collapseUnchanged(diff, 3).map((line, index) => (
            line.type === 'skip' ? (
              <div key={`skip-${index}`} className="text-muted fst-italic px-2 border-top border-bottom">
                {`\u22ef ${line.count} unchanged line${line.count === 1 ? '' : 's'}`}
              </div>
            ) : (
              <div
                key={`${line.type}-${index}`}
                className="px-2"
                style={{ background: DIFF_LINE_STYLE[line.type].background, whiteSpace: 'pre' }}
              >
                {DIFF_LINE_STYLE[line.type].prefix} {line.text}
              </div>
            )
          ))}
        </pre>
      ) : (
        <pre
          className={`language-${highlighted != null ? language : 'none'} mb-0`}
          style={{ fontSize: '0.8rem', maxHeight: '32em', overflow: 'auto' }}
        >
          {highlighted != null
            ? <code dangerouslySetInnerHTML={{ __html: highlighted }} />
            : <code>{content}</code>}
        </pre>
      )}
    </div>
  );
}

function changeSummary(previous, content) {
  const { added, removed } = countChanges(diffLines(previous ?? '', content));
  return `+${added} \u2212${removed} lines`;
}

function FileVersionCard({ file, userNameById = {} }) {
  return (
    <div className="border rounded-3 bg-light p-3 mb-3">
      <div className="fw-semibold">
        {file.kind === 'code' ? 'Code' : 'File'}: <code>{file.name}</code>
        <Badge bg="secondary" className="ms-2">version {file.version}</Badge>
      </div>
      <div className="small text-muted mb-2">
        {speakerName(file.row, userNameById)}
        {file.comparable ? ` \u00b7 ${changeSummary(file.previous, file.content)}` : ''}
      </div>
      <ChangeView
        previous={file.previous}
        content={file.content}
        language={file.kind === 'code' ? codeLanguage(file.content) : fileLanguage(file.name)}
        comparable={file.comparable}
      />
    </div>
  );
}

function buildSubmitGroups(historyRows = []) {
  const sorted = [...historyRows].sort((a, b) => (Number(a.id) || 0) - (Number(b.id) || 0));
  const groups = new Map();
  const order = [];

  for (const row of sorted) {
    const baseQid = getBaseQid(row.question_id);
    if (!baseQid) continue;

    const c = classifyRow(row);
    if (!c) continue;

    const value = asString(row.response).trim();
    if (!value) continue;

    const submitId = row?.submit_id || `row-${row.id}`;
    if (!groups.has(submitId)) {
      groups.set(submitId, {
        submitId,
        firstRowId: Number(row.id) || 0,
        rows: [],
      });
      order.push(submitId);
    }

    const normalizedRow = {
      ...row,
      transcriptType: c.type,
      transcriptLabel: c.label,
      value,
      baseQid,
    };

    groups.get(submitId).rows.push(normalizedRow);
  }

  return order.map((submitId) => groups.get(submitId));
}

// starterCode: the question's authored code when it has exactly one code block,
// so a cell's first version can be shown as changes from the starter.
function buildQuestionThread(qid, rows, previousSnapshot = null, starterCode = null) {
  const sorted = [...rows].sort((a, b) => (Number(a.id) || 0) - (Number(b.id) || 0));
  const steps = [];
  const lastCode = new Map(previousSnapshot?.code || []);
  let lastAnswer = previousSnapshot?.answer ?? null;
  let lastFeedback = previousSnapshot?.feedback ?? null;
  let lastOutput = previousSnapshot?.output ?? null;
  let sawMeaningfulChange = false;
  let currentAnswer = previousSnapshot?.answer ?? null;

  for (const row of sorted) {
    if (isAnswerRow(row) && row.transcriptType === 'student_code') {
      // Each code cell keeps its own history, shown as changes.
      const normalized = normalizeTranscriptValue(row);
      const cellKey = row.question_id;
      if (!normalized || lastCode.get(cellKey) === normalized) continue;

      const hasPrevious = lastCode.has(cellKey);
      const previousCode = hasPrevious ? lastCode.get(cellKey) : starterCode;
      steps.push({
        ...row,
        stepType: 'answer',
        code: normalized,
        previousCode,
        comparable: hasPrevious || previousCode != null,
      });
      lastCode.set(cellKey, normalized);
      sawMeaningfulChange = true;
      continue;
    }

    if (isAnswerRow(row)) {
      const normalized = normalizeTranscriptValue(row);
      if (!normalized || normalized === lastAnswer) continue;

      steps.push({ ...row, stepType: 'answer' });
      lastAnswer = normalized;
      currentAnswer = normalized;
      sawMeaningfulChange = true;
      continue;
    }

    if (isFeedbackRow(row)) {
      const normalized = normalizeTranscriptValue(row);
      if (!normalized || normalized === lastFeedback) continue;

      steps.push({ ...row, stepType: 'feedback' });
      lastFeedback = normalized;
      sawMeaningfulChange = true;
      continue;
    }

    if (isOutputRow(row)) {
      const normalized = normalizeTranscriptValue(row);
      if (!normalized || normalized === lastOutput) continue;

      steps.push({ ...row, stepType: 'output' });
      lastOutput = normalized;
      sawMeaningfulChange = true;
    }
  }

  if (!sawMeaningfulChange || steps.length === 0) {
    return null;
  }

  return {
    qid,
    rows: sorted,
    steps,
    currentAnswer,
    latestFeedback: lastFeedback,
    latestOutput: lastOutput,
    latestCode: lastCode,
  };
}

function codeLanguage(code) {
  return /#include\s*[<"]|\bstd::|\bint\s+main\s*\(/.test(code) ? 'cpp' : 'python';
}

// The authored code of a question with exactly one code block, else null.
function singleStarterCode(block) {
  const originals = uniqueOriginalCode(block);
  return originals.length === 1 ? normalizeCode(originals[0].content) : null;
}

function TimelineStep({ row, userNameById = {} }) {
  const who = speakerName(row, userNameById);

  if (row.stepType === 'answer' && row.transcriptType === 'student_code') {
    return (
      <div>
        <div className="fw-semibold">
          {who} code
          {row.comparable && (
            <span className="small text-muted fw-normal ms-2">
              {changeSummary(row.previousCode, row.code)}
            </span>
          )}
        </div>
        <ChangeView
          previous={row.previousCode}
          content={row.code}
          language={codeLanguage(row.code)}
          comparable={row.comparable}
        />
      </div>
    );
  }

  if (row.stepType === 'answer') {
    return (
      <div>
        <div className="fw-semibold">{who} answer</div>
        <ReactMarkdown remarkPlugins={[remarkGfm]}>
          {row.value}
        </ReactMarkdown>
      </div>
    );
  }

  if (row.stepType === 'feedback') {
    return (
      <div>
        <div className="fw-semibold">AI feedback</div>
        <ReactMarkdown remarkPlugins={[remarkGfm]}>
          {row.value}
        </ReactMarkdown>
      </div>
    );
  }

  if (row.stepType === 'output') {
    return (
      <div>
        <div className="fw-semibold">Program output</div>
        <pre className="border rounded p-2 bg-white mb-0" style={{ whiteSpace: 'pre-wrap' }}>
          <code>{row.value}</code>
        </pre>
      </div>
    );
  }

  return null;
}

function QuestionThread({ thread, block, userNameById = {} }) {
  const prompt = getQuestionPrompt(block, thread.qid);
  const stepCount = thread.steps.length;
  const answerCount = thread.steps.filter((step) => step.stepType === 'answer').length;

  return (
    <div className="border rounded-3 bg-light p-3 mb-3">
      <div className="d-flex justify-content-between gap-3 align-items-start flex-wrap">
        <div>
          <div className="fw-semibold">
            {thread.qid}. {prompt}
          </div>
          <div className="small text-muted">
            {answerCount > 0 ? `${answerCount} answer${answerCount === 1 ? '' : 's'}` : 'No new answer'}
          </div>
        </div>
        <div className="small text-muted text-nowrap">
          {stepCount} step{stepCount === 1 ? '' : 's'}
        </div>
      </div>

      <div className="mt-3 d-grid gap-3">
        {thread.steps.map((step) => (
          <div key={step.id} className="d-flex gap-3 align-items-start">
            <div
              style={{
                width: 12,
                paddingTop: 8,
                flex: '0 0 12px',
              }}
            >
              <div
                style={{
                  width: 10,
                  height: 10,
                  borderRadius: 999,
                  background:
                    step.stepType === 'feedback'
                      ? '#198754'
                      : step.stepType === 'output'
                      ? '#6c757d'
                      : '#0d6efd',
                }}
              />
            </div>
            <div className="flex-grow-1">
              <TimelineStep row={step} userNameById={userNameById} />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

export default function RunActivityHistoryView({
  historyRows = [],
  groups = [],
  starterFiles = {},
  title = 'Full Submission History',
  userNameById = {},
}) {
  const questionList = useMemo(() => buildQuestionList(groups), [groups]);
  const questionMap = useMemo(() => new Map(questionList.map((entry) => [entry.qid, entry.block])), [questionList]);
  const fileVersions = useMemo(
    () => buildFileVersions(historyRows, starterFiles),
    [historyRows, starterFiles]
  );
  const filesBySubmit = useMemo(() => {
    const map = new Map();
    for (const file of fileVersions) {
      if (!map.has(file.submitId)) map.set(file.submitId, []);
      map.get(file.submitId).push(file);
    }
    return map;
  }, [fileVersions]);
  // Submits that changed only a file have no question rows; add them so they
  // still appear in the timeline.
  const submitGroups = useMemo(() => {
    const list = buildSubmitGroups(historyRows);
    const known = new Set(list.map((submit) => submit.submitId));
    for (const file of fileVersions) {
      if (known.has(file.submitId)) continue;
      known.add(file.submitId);
      list.push({ submitId: file.submitId, firstRowId: file.id, rows: [] });
    }
    return list.sort((a, b) => a.firstRowId - b.firstRowId);
  }, [historyRows, fileVersions]);
  const timeline = useMemo(() => {
    const snapshots = new Map();

    return submitGroups.map((submit, index) => {
      const rowsByQid = new Map();
      for (const row of submit.rows) {
        if (!rowsByQid.has(row.baseQid)) rowsByQid.set(row.baseQid, []);
        rowsByQid.get(row.baseQid).push(row);
      }

      const threads = [];
      const qids = Array.from(rowsByQid.keys()).sort((a, b) => {
        const firstA = rowsByQid.get(a)?.[0]?.id || 0;
        const firstB = rowsByQid.get(b)?.[0]?.id || 0;
        return firstA - firstB;
      });

      for (const qid of qids) {
        const thread = buildQuestionThread(
          qid,
          rowsByQid.get(qid),
          snapshots.get(qid),
          singleStarterCode(questionMap.get(qid))
        );
        if (!thread) continue;
        threads.push(thread);
        snapshots.set(qid, {
          answer: thread.currentAnswer,
          feedback: thread.latestFeedback,
          output: thread.latestOutput,
          code: thread.latestCode,
        });
      }

      const files = filesBySubmit.get(submit.submitId) || [];
      const metaRows = submit.rows.length ? submit.rows : files.map((file) => file.row);

      return {
        submitId: submit.submitId,
        firstRowId: submit.firstRowId,
        index,
        when: formatSubmitWhen(metaRows),
        submitter: formatSubmitter(metaRows, userNameById),
        rows: submit.rows,
        threads,
        files,
      };
    });
  }, [submitGroups, filesBySubmit, questionMap, userNameById]);

  const aiConversations = useMemo(() => buildAiConversations(historyRows), [historyRows]);

  if (!historyRows.length) {
    return (
      <Alert variant="secondary">
        No history rows found for this activity instance.
      </Alert>
    );
  }

  return (
    <div className="mt-3">
      <div className="d-flex justify-content-between align-items-end gap-3 flex-wrap mb-3">
        <h4 className="mb-0">{title}</h4>
        <div className="small text-muted">
          {timeline.length} submit{timeline.length === 1 ? '' : 's'} recorded
        </div>
      </div>
      <style>{`
        .history-submit-details {
          border: 1px solid #dee2e6;
          border-radius: 0.75rem;
          background: #fff;
          overflow: hidden;
          margin-bottom: 1rem;
        }

        .history-submit-details > summary {
          list-style: none;
          cursor: pointer;
          padding: 1rem 1.1rem;
        }

        .history-submit-details > summary::-webkit-details-marker {
          display: none;
        }

        .history-submit-body {
          border-top: 1px solid #dee2e6;
          padding: 1rem 1.1rem 0.9rem;
          background: #f8f9fa;
        }
      `}</style>

      {aiConversations.length > 0 && (
        <details className="history-submit-details" open>
          <summary>
            <div className="d-flex justify-content-between align-items-start gap-3 flex-wrap">
              <div>
                <div className="fw-semibold">AI conversations</div>
                <div className="small text-muted">
                  Every question the student asked the AI, and what it answered.
                </div>
              </div>
              <div className="small text-muted text-nowrap">
                {aiConversations.reduce((total, conversation) => total + conversation.turns.length, 0)}
                {' '}exchange
                {aiConversations.reduce((total, conversation) => total + conversation.turns.length, 0) === 1 ? '' : 's'}
                {' across '}
                {aiConversations.length} question{aiConversations.length === 1 ? '' : 's'}
              </div>
            </div>
          </summary>
          <div className="history-submit-body">
            {aiConversations.map((conversation) => (
              <AiConversationCard
                key={`ai-convo-${conversation.qid}`}
                conversation={conversation}
                userNameById={userNameById}
              />
            ))}
          </div>
        </details>
      )}

      {timeline.map((submit, index) => {
        const changedQids = submit.threads.map((thread) => thread.qid);
        const changedSummary = changedQids.length
          ? changedQids.slice(0, 4).join(', ') + (changedQids.length > 4 ? '…' : '')
          : 'No updated question threads';

        return (
          <details
            key={submit.submitId}
            className="history-submit-details"
            open={submit.threads.length > 0 || submit.files.length > 0}
          >
            <summary>
              <div className="d-flex justify-content-between align-items-start gap-3 flex-wrap">
                <div>
                  <div className="fw-semibold">
                    Submit {index + 1}
                  </div>
                  <div className="small text-muted">
                    {submit.when || 'Timestamp unavailable'} · {submit.submitter}
                  </div>
                </div>
                <div className="text-end">
                  <div className="small fw-semibold">
                    {changedQids.length} updated question thread{changedQids.length === 1 ? '' : 's'}
                  </div>
                  <div className="small text-muted">
                    {changedSummary}
                  </div>
                  {submit.files.length > 0 && (
                    <div className="small text-muted">
                      Files: {submit.files.map((file) => file.name).join(', ')}
                    </div>
                  )}
                </div>
              </div>
            </summary>

            <div className="history-submit-body">
              {submit.threads.length > 0 ? (
                submit.threads.map((thread) => (
                  <QuestionThread
                    key={`${submit.submitId}:${thread.qid}`}
                    thread={thread}
                    block={questionMap.get(thread.qid)}
                    userNameById={userNameById}
                  />
                ))
              ) : submit.files.length === 0 ? (
                <Alert variant="light" className="mb-0">
                  No updated question threads were recorded in this submit.
                </Alert>
              ) : null}
              {submit.files.map((file) => (
                <FileVersionCard
                  key={`${submit.submitId}:file:${file.name}`}
                  file={file}
                  userNameById={userNameById}
                />
              ))}
            </div>
          </details>
        );
      })}
    </div>
  );
}
