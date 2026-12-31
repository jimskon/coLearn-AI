import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import CreatorTutorialOverlay, { useCreatorTutorial } from '../components/tutorial/CreatorTutorialOverlay';
import {
  Alert,
  Badge,
  Button,
  ButtonGroup,
  Container,
  Form,
  Modal,
  Spinner,
} from 'react-bootstrap';
import {
  ArrowLeft,
  ArrowCounterclockwise,
  ArrowDown,
  ArrowUp,
  Check2,
  ChatDots,
  ClockHistory,
  Eye,
  GearFill,
  PencilSquare,
  PlayCircle,
  PlusLg,
  Save,
  Stars,
  Trash,
  X,
} from 'react-bootstrap-icons';
import { useUser } from '../context/UserContext';
import { formatLocalDateTime } from '../utils/time';
import { API_BASE_URL } from '../config';
import useRuntimeFeatures, { modelMenuOptions } from '../hooks/useRuntimeFeatures';
import TrialRunModal from '../components/activity/TrialRunModal';
import {
  INLINE_AI_MODE_GUIDE,
  parseSheetToBlocks,
  renderBlocks,
} from '../utils/parseSheet';
import { createInfoBubbleSession } from '../utils/infoBubbleSession';
import { getSectionKeyAtLine, swapSourceRanges } from '../utils/creatorVisualEdits';
import { validateMultipleChoice } from '../utils/multipleChoice';
import markupValidator from '../../../shared/activityMarkupValidation.cjs';
import codeBlockFamilies from '../../../shared/codeBlockFamilies.cjs';
import activityStructureDiff from '../../../shared/activityStructureDiff.cjs';
import activityGrammar from '../../../shared/activityGrammar.cjs';
import questionEngine from '../../../shared/questionEngine.cjs';
import llmRevisionPrimer from '../../../shared/llmRevisionPrimer.cjs';
import { COGNITIVE_TAG_OPTIONS, QUESTION_TYPE_OPTIONS } from '../utils/questionTypes';
import { readActivitySettings, readAiMode, writeActivitySettings, writeAiMode } from '../utils/activitySettings';
import ActivitySettingsModal from '../components/creator/ActivitySettingsModal';
import SettingNote from '../components/creator/SettingNote';
import VersionHistoryModal from '../components/creator/VersionHistoryModal';
import { behindNotice } from '../utils/versions';

const { closesBlock } = codeBlockFamilies;
const { diffActivityStructure, describeRemovals } = activityStructureDiff;
const { buildLlmRevisionPrompt, extractMarkupFromPaste } = llmRevisionPrimer;
import {
  serializeAiComponent,
  serializeQuestionComponent,
  serializeQuestionGroupComponent,
} from '../utils/creatorComponentSerialization';

const { validateActivityMarkup } = markupValidator;

const emptyDraft = {
  title: '',
  duration_minutes: '45',
  mode: 'group',
  selected_model: '', // '' = first of CREATOR_MODELS (server/.env)
  major_sections: [
    'Learning Objectives',
    'Exploration',
    'Concept Invention',
    'Application',
    'Reflection',
  ],
  description: '',
};


const emptyAdvancedDraft = {
  // Filled from the deployment default once /api/runtime/config answers. A
  // literal here would quietly stamp every new activity English on a
  // Swedish-language deployment.
  language: '',
  include_timing: false,
  timed_section_minutes: {},
  include_info: false,
  difficulty: 'medium',
};

const majorSectionOptions = [
  'Learning Objectives',
  'Exploration',
  'Concept Invention',
  'Application',
  'Reflection',
];

function cloneEmptyDraft(overrides = {}) {
  return {
    ...emptyDraft,
    major_sections: [...emptyDraft.major_sections],
    ...overrides,
  };
}

function cloneEmptyAdvancedDraft() {
  return {
    ...emptyAdvancedDraft,
    timed_section_minutes: { ...emptyAdvancedDraft.timed_section_minutes },
  };
}

function slugifyActivityName(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 120);
}

function markupHeaderValue(value) {
  return String(value || '')
    .replace(/[{}]/g, '')
    .replace(/[\r\n]+/g, ' ')
    .trim();
}

function allocateTimedSectionMinutes(sectionNames, totalMinutes) {
  const sections = Array.isArray(sectionNames) ? sectionNames : [];
  const total = Math.round(Number(totalMinutes));
  if (!sections.length || !Number.isFinite(total) || total < sections.length) return {};

  const base = Math.floor(total / sections.length);
  const remainder = total % sections.length;
  return Object.fromEntries(sections.map((sectionName, index) => [
    sectionName,
    String(base + (index < remainder ? 1 : 0)),
  ]));
}

function buildAdvancedPromptText(advanced) {
  const lines = [];
  const language = String(advanced?.language || '').trim();
  if (language && language.toLowerCase() !== 'english') {
    lines.push(`Make the activity in ${language}.`);
  }
  if (advanced?.include_info) {
    lines.push('Include info boxes when helpful.');
  }
  if (advanced?.difficulty === 'easy') {
    lines.push('Aim for easy difficulty and simpler student answers.');
  } else if (advanced?.difficulty === 'challenging') {
    lines.push('Aim for challenging difficulty and deeper, more precise student answers.');
  }
  return lines.join(' ');
}

function appendAdvancedPrompt(baseText, advancedText) {
  return [String(baseText || '').trim(), String(advancedText || '').trim()].filter(Boolean).join('\n\n');
}

async function readJsonResponse(res) {
  const raw = await res.text();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch (err) {
    const head = raw.trim().slice(0, 120).replace(/\s+/g, ' ');
    throw new Error(head.startsWith('<html') || head.startsWith('<!doctype')
      ? 'Server returned HTML instead of JSON.'
      : `Unexpected server response: ${head || 'non-JSON body'}`);
  }
}

function collectFileContents(blocks) {
  const files = {};
  for (const block of blocks || []) {
    if (block?.type === 'file' && block?.filename) {
      files[block.filename] = block.content ?? '';
    }
  }
  return files;
}

function parseActivityText(text) {
  const parsed = parseSheetToBlocks(String(text || '').split('\n'), { returnIssues: true });
  const blocks = Array.isArray(parsed?.blocks)
    ? parsed.blocks
    : Array.isArray(parsed)
      ? parsed
      : [];
  const parserIssues = Array.isArray(parsed?.issues) ? parsed.issues : [];
  const structuralIssues = validateActivityMarkup(text).issues.map((issue) => ({
    ...issue,
    context: null,
  }));
  // The renderer provides detailed display warnings; this shared validator is
  // authoritative for errors that would make a deterministic visual edit unsafe.
  const issues = [...parserIssues, ...structuralIssues];
  return { blocks, issues, files: collectFileContents(blocks) };
}

function getComponentSource(sourceText, block) {
  const meta = block?.sourceMeta;
  let startLine = null;
  let endLine = null;
  if (block?.type === 'question') {
    startLine = meta?.questionLine;
    endLine = meta?.endQuestionLine;
  } else if (block?.type === 'groupIntro') {
    startLine = meta?.groupLine;
    endLine = meta?.endGroupLine;
  } else if (block?.type === 'ai') {
    startLine = meta?.aiLine;
    endLine = meta?.endAiLine;
  }
  if (!Number.isInteger(startLine) || !Number.isInteger(endLine) || startLine <= 0 || endLine < startLine) return '';
  return String(sourceText || '').split('\n').slice(startLine - 1, endLine).join('\n');
}

function htmlToEditorText(value) {
  return String(value || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/?[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .trim();
}

// The author's text with its formatting tags. Falls back to the displayed text,
// which has lost them, for a part that was not written.
const editorText = (written, html) => (written ?? htmlToEditorText(html)).trim();

function buildQuestionInspectorDraft(block) {
  const multipleChoice = block?.multipleChoice;
  const scoreDraft = (type) => ({
    points: Number.isFinite(Number(block?.scores?.[type]?.points))
      ? String(block?.scores?.[type].points)
      : '',
    instructions: htmlToEditorText(
      block?.scores?.[type]?.instructionsRaw || block?.scores?.[type]?.instructionsHtml || ''
    ),
  });
  return {
    prompt: editorText(block?.written?.prompt, block?.prompt),
    responseLines: multipleChoice ? '' : (block?.hasTextResponse ? (Number(block?.responseLines) || 1) : ''),
    sampleResponse: editorText(block?.written?.sample, block?.samples?.[0]),
    feedbackPrompt: editorText(block?.written?.feedback, block?.feedback?.[0]),
    followupPrompt: editorText(block?.written?.followup, block?.followups?.[0]),
    questionType: block?.questionType || '',
    cognitiveTag: block?.cognitiveTag || '',
    aiMode: block?.aiMode || '',
    responseMode: block?.responseMode || 'answer',
    multipleChoiceEnabled: !!multipleChoice,
    multipleChoiceSelectionMode: multipleChoice?.selectionMode || 'single',
    multipleChoiceAnswer: multipleChoice?.correctAnswer ?? '',
    multipleChoiceChoices: multipleChoice?.choices?.map((choice) => ({
      value: choice.value,
      points: choice.points,
    })) || [{ value: 'First option', points: null }, { value: 'Second option', points: null }],
    responseScorePoints: multipleChoice?.hasChoiceScores ? '' : scoreDraft('response').points,
    responseScoreInstructions: multipleChoice?.hasChoiceScores ? '' : scoreDraft('response').instructions,
    codeScorePoints: scoreDraft('code').points,
    codeScoreInstructions: scoreDraft('code').instructions,
    outputScorePoints: scoreDraft('output').points,
    outputScoreInstructions: scoreDraft('output').instructions,
  };
}

function findSectionCommandBeforeLine(sourceText, lineNumber) {
  const lines = String(sourceText || '').split('\n');
  const end = Math.max(0, Math.min(lines.length, Number(lineNumber) - 1));

  for (let index = end - 1; index >= 0; index -= 1) {
    const match = lines[index].match(/^\s*\\section\{([^{}]+)\}(?:\{(\d+)\})?\s*$/);
    if (match) {
      return {
        line: index + 1,
        title: match[1].trim(),
        minutes: match[2] ? Number.parseInt(match[2], 10) : null,
      };
    }
  }
  return null;
}

function buildQuestionGroupInspectorDraft(block, sourceText) {
  const section = findSectionCommandBeforeLine(sourceText, block?.sourceMeta?.groupLine);
  return {
    title: editorText(block?.written?.title, block?.content) || 'New Question Group',
    sectionTitle: section?.title || '',
    sectionTimerEnabled: Number.isFinite(section?.minutes),
    sectionMinutes: Number.isFinite(section?.minutes) ? String(section.minutes) : '',
  };
}

function buildAiInspectorDraft(block) {
  return {
    mode: String(block?.mode || 'explain').trim().toLowerCase() || 'explain',
    model: String(block?.model || ''), // '' = first of AI_BLOCK_MODELS
    title: editorText(block?.written?.title, block?.title) || 'AI Coach',
    prompt: editorText(block?.written?.prompt, block?.prompt),
    guardrail: editorText(block?.written?.guardrail, block?.guardrail),
    contextSources: Array.isArray(block?.contextSources) ? block.contextSources.join(', ') : '',
    inputRows: Number(block?.inputRows) || 4,
  };
}

function findSelectableBlockByPreviewKey(blocks, previewKey) {
  if (!previewKey) return null;
  for (const block of blocks || []) {
    if (block?.previewKey === previewKey) return block;
    if (Array.isArray(block?.aiBlocks)) {
      const aiMatch = block.aiBlocks.find((aiBlock) => aiBlock?.previewKey === previewKey);
      if (aiMatch) return aiMatch;
    }
  }
  return null;
}

const starterQuestionTemplates = {
  written: [
  '\\question{New question prompt.}',
  '\\textresponse{3}',
  '\\sampleresponses{Example response.}',
  '\\feedbackprompt{Explain what a strong answer includes.}',
  '\\endquestion',
  ],
  multiplechoice: [
    '\\question{Choose the best answer.}',
    '\\multiplechoice{First option}',
    '\\choice{First option}',
    '\\choice{Second option}',
    '\\endmultiplechoice',
    '\\sampleresponses{First option}',
    '\\feedbackprompt{Review the choices and explain why the selected answer is correct.}',
    '\\endquestion',
  ],
  python: [
    '\\question{Write and run a Python program that solves this task.}',
    '\\python',
    '# Write your Python code here',
    '\\endpython',
    '\\sampleresponses{A working Python solution.}',
    '\\feedbackprompt{Test the program and explain how it solves the task.}',
    '\\endquestion',
  ],
  pythonremote: [
    '\\question{Write and run a remote Python program that solves this task.}',
    '\\pythonremote',
    '# Write your remote Python code here',
    '\\endpythonremote',
    '\\sampleresponses{A working remote Python solution.}',
    '\\feedbackprompt{Test the program and explain how it solves the task.}',
    '\\endquestion',
  ],
  pythonturtle: [
    '\\question{Write and run a turtle program that creates the requested drawing.}',
    '\\pythonturtle{600x400}',
    'import turtle',
    '',
    '# Write your turtle code here',
    '\\endpythonturtle',
    '\\sampleresponses{A working turtle program that creates the requested drawing.}',
    '\\feedbackprompt{Run the drawing and explain how your code controls it.}',
    '\\endquestion',
  ],
  cpp: [
    '\\question{Write and run a C++ program that solves this task.}',
    '\\cpp',
    '#include <iostream>',
    '',
    'int main() {',
    '  // Write your C++ code here',
    '  return 0;',
    '}',
    '\\endcpp',
    '\\sampleresponses{A working C++ solution.}',
    '\\feedbackprompt{Compile the program and explain how it solves the task.}',
    '\\endquestion',
  ],
  ai: [
    '\\ai{explain}',
    '\\aititle{AI Coach}',
    '\\aiprompt{Ask for help reasoning through this activity without asking for the final answer.}',
    '\\aiguardrail{Ask guiding questions and keep the discussion focused on this activity.}',
    '\\aicontext{nearby-text}',
    '\\aiinput{4}',
    '\\endai',
  ],
};

function getStarterQuestionLines(questionType) {
  return starterQuestionTemplates[questionType] || starterQuestionTemplates.written;
}

// This is intentionally concrete rather than AI-generated.  It gives creators a
// reliable starting point for testing every major lab building block, then lets
// them replace the prompts with their own assignment.
const labBoilerplateSource = [
  '\\title{Programming Lab Boilerplate}',
  '\\name{programming_lab_boilerplate}',
  '\\mode{assignment}',
  '\\studentlevel{Introductory programming}',
  '\\activitycontext{Build a small program in milestones. Save and test your work as you go, then submit the complete lab once at the end. The scores shown after submission are preliminary until your instructor reviews them.}',
  '\\aicodeguidance{Act as a lab coach. Help students plan, debug, and test their own solution. Do not write the complete final solution for them.}',
  '',
  '\\questiongroup{Lab goal and plan}',
  '\\text{Goal: create a program that reads whole numbers, keeps the valid values, and prints their total and average.}',
  '\\question{In your own words, describe the input, processing, and output your final program will need.}',
  '\\textresponse{5}',
  '\\sampleresponses{The program reads values, validates them, accumulates a total and count, then prints the total and average.}',
  '\\feedbackprompt{Give constructive feedback on whether the student identified input, processing, and output.}',
  '\\score{3,response}',
  '3: Clearly describes all three stages.',
  '2: Describes most stages.',
  '1: Vague or incomplete plan.',
  '0: No usable plan.',
  '\\endscore',
  '\\endquestion',
  '',
  '\\question{Which expression correctly tests whether value is at least zero?}',
  '\\multiplechoice{}',
  '\\choice{value = 0}{0}',
  '\\choice{value >= 0}{2}',
  '\\choice{value ==> 0}{0}',
  '\\choice{value < 0}{0}',
  '\\endmultiplechoice',
  '\\feedbackprompt{Briefly explain why the selected comparison does or does not include zero.}',
  '\\endquestion',
  '\\endquestiongroup',
  '',
  '\\questiongroup{Build and test a component}',
  '\\pythondisplay',
  '# Example: a running total starts at zero',
  'total = 0',
  '\\endpythondisplay',
  '\\question{Write a function named add_valid that returns the sum of the non-negative values in a list. Run several tests before moving on.}',
  '\\python',
  'def add_valid(values):',
  '    # Replace this starter code.',
  '    return 0',
  '',
  'print(add_valid([4, -1, 6]))  # expected: 10',
  '\\endpython',
  '\\sampleresponses{A function that loops through values, adds non-negative ones, and returns the sum.}',
  '\\feedbackprompt{Check the submitted code for correct filtering, accumulation, and a useful test.}',
  '\\score{6,code}',
  '6: Correct component with a meaningful test.',
  '3-5: Mostly correct but has a minor logic or test gap.',
  '1-2: Some relevant code but does not solve the component.',
  '0: Missing or unrelated.',
  '\\endscore',
  '\\endquestion',
  '',
  '\\question{Record two test cases for your function: one ordinary case and one edge case. Explain the expected result for each.}',
  '\\table{Component test cases}',
  '\\row Test input & Expected result & Why this test matters',
  '\\row \\tresponse & \\tresponse & \\tresponse',
  '\\row \\tresponse & \\tresponse & \\tresponse',
  '\\endtable',
  '\\sampleresponses{Includes an ordinary list and an edge case such as an empty list or all negative values.}',
  '\\feedbackprompt{Assess whether the test cases are specific and include an edge case.}',
  '\\score{3,response}',
  '3: Two useful cases including an edge case.',
  '2: Two cases with limited explanation.',
  '1: One useful case.',
  '0: Missing.',
  '\\endscore',
  '\\endquestion',
  '\\endquestiongroup',
  '',
  '\\questiongroup{Files and larger-program options}',
  '\\file{numbers.txt,readonly}',
  '4',
  '-1',
  '6',
  '\\endfile',
  '\\file{notes.txt}',
  '# Keep design notes or test results here.',
  '\\endfile',
  '\\question{Use the supplied numbers.txt data (or your own list) to write a complete Python program that reports the total and average of valid values.}',
  '\\pythonremote',
  '# You may read numbers.txt or use a list while developing.',
  '# Print both a total and an average for the valid values.',
  '\\endpythonremote',
  '\\sampleresponses{A complete program that reads or defines values, ignores negatives, and prints total and average.}',
  '\\feedbackprompt{Evaluate the complete solution, including handling of no valid values and evidence of testing.}',
  '\\score{10,code}',
  '10: Complete, correct, readable program with appropriate edge-case handling.',
  '7-9: Largely correct with a minor issue.',
  '3-6: Meaningful partial implementation.',
  '0-2: Minimal or missing implementation.',
  '\\endscore',
  '\\endquestion',
  '',
  '\\question{Optional extension: implement the same calculation in C++.}',
  '\\cpp',
  '#include <iostream>',
  'int main() {',
  '  // Optional extension.',
  '  return 0;',
  '}',
  '\\endcpp',
  '\\sampleresponses{A C++ implementation that computes and prints the requested result.}',
  '\\feedbackprompt{Award credit only for a working, tested C++ extension.}',
  '\\score{2,code}',
  '2: Working extension.',
  '1: Meaningful start.',
  '0: Not attempted or incorrect.',
  '\\endscore',
  '\\endquestion',
  '',
  '\\question{Optional visual extension: use Python Turtle to draw one square for each valid value.}',
  '\\pythonturtle{600x300}',
  'import turtle',
  '',
  '# Optional extension: draw a square for each valid value.',
  '\\endpythonturtle',
  '\\sampleresponses{A turtle program that uses a loop and produces a visible drawing.}',
  '\\feedbackprompt{Award credit for a working turtle extension that meaningfully uses the lab data or logic.}',
  '\\score{2,code}',
  '2: Working, meaningful extension.',
  '1: Meaningful start.',
  '0: Not attempted or incorrect.',
  '\\endscore',
  '\\endquestion',
  '\\endquestiongroup',
  '',
  '\\questiongroup{Reflection and final submission}',
  '\\ai{critique}',
  '\\aititle{Lab Coach}',
  '\\aiprompt{Ask for help evaluating a test case or explaining a bug you found.}',
  '\\aiguardrail{Coach the student through debugging and testing without providing the final program.}',
  '\\aicontext{nearby-text}',
  '\\aiinput{4}',
  '\\endai',
  '',
  '\\question{What test result gave you the most useful information while building this program, and what did you change because of it?}',
  '\\textresponse{5}',
  '\\sampleresponses{Names a concrete test, result, and revision or confirmation.}',
  '\\feedbackprompt{Give concise feedback on the student reflection and use of testing evidence.}',
  '\\score{3,response}',
  '3: Specific evidence and clear reflection.',
  '2: Some evidence but limited detail.',
  '1: General reflection only.',
  '0: Missing.',
  '\\endscore',
  '\\endquestion',
  '\\endquestiongroup',
].join('\n');

function getQuestionSource(sourceText, block) {
  const sourceMeta = block?.sourceMeta;
  if (!sourceMeta?.questionLine || !sourceMeta?.endQuestionLine) return '';
  return String(sourceText || '')
    .split('\n')
    .slice(sourceMeta.questionLine - 1, sourceMeta.endQuestionLine)
    .join('\n');
}

function getQuestionCodeBlock(sourceText, block, requestedType = '') {
  const sourceMeta = block?.sourceMeta;
  if (!sourceMeta?.questionLine || !sourceMeta?.endQuestionLine) return null;
  const lines = String(sourceText || '').split('\n');
  const startIndex = sourceMeta.questionLine - 1;
  const endIndex = sourceMeta.endQuestionLine - 1;
  const openingPatterns = [
    ['pythonremote', /^\\pythonremote(?:\{[^}]*\})?\s*$/i, 'Python Remote'],
    ['pythonturtle', /^\\pythonturtle(?:\{[^}]*\})?\s*$/i, 'Python Turtle'],
    ['python', /^\\python(?:\{[^}]*\})?\s*$/i, 'Python'],
    ['cpp', /^\\cpp(?:\{[^}]*\})?\s*$/i, 'C++'],
  ];

  for (let index = startIndex; index <= endIndex; index += 1) {
    const line = lines[index]?.trim();
    const match = openingPatterns.find(([, pattern]) => pattern.test(line));
    if (!match || (requestedType && match[0] !== requestedType)) continue;
    const [type, , label] = match;
    // Accept any closer from this block's family rather than one exact tag.
    // Requiring the exact spelling is what made the inspector return null for a
    // \pythonremote block closed with \endpython -- and a null here means no
    // code editor is offered for that question at all.
    const closeIndex = lines.findIndex((candidate, candidateIndex) => (
      candidateIndex > index
      && candidateIndex <= endIndex
      && closesBlock(candidate.trim(), type)
    ));
    if (closeIndex === -1) return null;
    return {
      type,
      label,
      openLine: index + 1,
      closeLine: closeIndex + 1,
      content: lines.slice(index + 1, closeIndex).join('\n'),
    };
  }
  return null;
}

/** Names that already hold stored answers in some run of this activity. */
async function loadUsedQuestionNames(classId, activityId) {
  try {
    const res = await fetch(`${API_BASE_URL}/api/classes/${classId}/creator-draft/${activityId}/question-names`, { credentials: 'include' });
    const data = res.ok ? await res.json() : {};
    return Array.isArray(data?.usedNames) ? data.usedNames : [];
  } catch {
    return [];
  }
}

/** An activity's text with its questions named, if none of them are yet. */
function openForEditing(text, usedNames = []) {
  return questionEngine.isNamed(text) ? text : questionEngine.nameQuestions(text, { usedNames }).text;
}

export default function CreatorWorkbenchPage() {
  const { classId, activityId } = useParams();
  const navigate = useNavigate();
  const location = useLocation();
  const { user } = useUser();
  const isDemoCreator = new URLSearchParams(location.search).get('demo') === '1';
  const isBlankCreate = new URLSearchParams(location.search).get('blank') === '1';

  const [classInfo, setClassInfo] = useState(null);
  const [activity, setActivity] = useState(null);
  const [draft, setDraft] = useState(() => cloneEmptyDraft({
    duration_minutes: isDemoCreator ? '10' : emptyDraft.duration_minutes,
    selected_model: emptyDraft.selected_model,
  }));
  const [advancedDraft, setAdvancedDraft] = useState(() => cloneEmptyAdvancedDraft());
  const [rawText, setRawText] = useState('');
  const declaredSourceMode = useMemo(() => {
    const match = String(rawText || '').match(/^\s*\\mode\{([^}]+)\}/mi);
    return match ? activityGrammar.canonicalMode(match[1]) || match[1].trim().toLowerCase() : '';
  }, [rawText]);
  const normalizedDraftMode = declaredSourceMode || String(draft.mode || '').trim().toLowerCase();
  const isTestDraft = normalizedDraftMode === 'test';
  const isAssignmentDraft = normalizedDraftMode === 'assignment';
  const isSectionlessDraft = normalizedDraftMode === 'test' || normalizedDraftMode === 'assignment';
  const currentModeLabel = isAssignmentDraft
    ? 'Lab Assignment'
    : isTestDraft
      ? 'Test'
      : normalizedDraftMode === 'demo'
        ? 'Demo'
        : normalizedDraftMode === 'practice'
          ? 'Practice Test'
          : 'Group Activity';
  const [blocks, setBlocks] = useState([]);
  const [parseIssues, setParseIssues] = useState([]);
  const [fileContents, setFileContents] = useState({});
  const { features: runtimeFeatures, defaults: runtimeDefaults, models: runtimeModels } = useRuntimeFeatures();

  // What a new activity is stamped with when the author does not choose. The
  // server owns this (DEFAULT_ACTIVITY_LANGUAGE); 'English' only covers the
  // moment before the runtime config has answered.
  const defaultLanguage = markupHeaderValue(runtimeDefaults?.language) || 'English';
  const [skulptLoaded, setSkulptLoaded] = useState(false);

  const [rightMode, setRightMode] = useState('preview');
  const [createBusy, setCreateBusy] = useState(false);
  const [saveBusy, setSaveBusy] = useState(false);
  const [revisionBusy, setRevisionBusy] = useState(false);
  const [sandboxBusy, setSandboxBusy] = useState(false);
  const [trialOpen, setTrialOpen] = useState(false);
  const [trialFixTarget, setTrialFixTarget] = useState(null); // { previewKey, request }
  const [showSettings, setShowSettings] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  const [pastedRevision, setPastedRevision] = useState('');
  const [copyNotice, setCopyNotice] = useState('');
  const [messages, setMessages] = useState([]);
  const [proposal, setProposal] = useState(null);
  const [sandboxUrl, setSandboxUrl] = useState('');
  const [selectedPreviewKey, setSelectedPreviewKey] = useState('');
  const [questionInspectorDraft, setQuestionInspectorDraftState] = useState(null);
  const [questionGroupInspectorDraft, setQuestionGroupInspectorDraftState] = useState(null);
  const [insertTarget, setInsertTarget] = useState(null);
  const [questionRevisionRequest, setQuestionRevisionRequest] = useState('');
  const [questionRevisionBusy, setQuestionRevisionBusy] = useState(false);
  const [questionRevisionProposal, setQuestionRevisionProposal] = useState(null);
  const [starterCodeDraft, setStarterCodeDraft] = useState('');
  const [aiInspectorDraft, setAiInspectorDraftState] = useState(null);
  const [questionPanelDirty, setQuestionPanelDirty] = useState(false);
  const [questionGroupPanelDirty, setQuestionGroupPanelDirty] = useState(false);
  const [aiPanelDirty, setAiPanelDirty] = useState(false);
  const [showPreviewInspector, setShowPreviewInspector] = useState(true);
  const [showIssuesModal, setShowIssuesModal] = useState(false);
  const [showRemoteSync, setShowRemoteSync] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [groupsNotice, setGroupsNotice] = useState(''); // groups still on the version before the last save
  const [remoteStatus, setRemoteStatus] = useState(null);
  const [remoteBusy, setRemoteBusy] = useState(false);
  const [remoteError, setRemoteError] = useState('');
  const [visualUndoStack, setVisualUndoStack] = useState([]);
  const [savedSourceText, setSavedSourceText] = useState('');
  const [savedSourceRevision, setSavedSourceRevision] = useState(null);
  const [pendingNavigation, setPendingNavigation] = useState(null);
  const [editLease, setEditLease] = useState({ status: 'idle' });

  // User-facing panel updates go through these wrappers. Loading a selected
  // component uses the raw state setters below, so Try Changes is enabled only
  // after an author has actually edited a field.
  const setQuestionInspectorDraft = (updater) => {
    setQuestionPanelDirty(true);
    setQuestionInspectorDraftState(updater);
  };
  const setQuestionGroupInspectorDraft = (updater) => {
    setQuestionGroupPanelDirty(true);
    setQuestionGroupInspectorDraftState(updater);
  };
  const setAiInspectorDraft = (updater) => {
    setAiPanelDirty(true);
    setAiInspectorDraftState(updater);
  };

  const autoTimerRef = useRef(null);
  const sourceTextareaRef = useRef(null);
  const sourceGutterRef = useRef(null);
  const selectedComponentBaselineRef = useRef(null);
  const editLeaseTokenRef = useRef('');
  const infoBubbleSessionRef = useRef(createInfoBubbleSession());
  const creatorTutorial = useCreatorTutorial({ demoMode: isDemoCreator });

  const tutorialRefs = {
    classLink: useRef(null),
    title: useRef(null),
    minutes: useRef(null),
    brief: useRef(null),
    sandbox: useRef(null),
    revision: useRef(null),
  };
  const effectiveClassId = classId || activity?.class_id;

  // Question names that already hold stored answers in some run of this
  // activity. New questions never get one (see nameQuestionsForEdit).
  const [usedQuestionNames, setUsedQuestionNames] = useState([]);

  // Every question has a name while it is edited. An activity saved without
  // names gets them when it is opened (openForEditing), by position, so no
  // stored answer's key changes; they are stored with the next save. A question
  // added later gets a fresh name that no question has used. So moving
  // questions, here or in another LLM, never moves their answers. Only question
  // lines change, in place, so source line numbers stay valid.
  const nameQuestionsForEdit = (text) => questionEngine.nameQuestions(text, { usedNames: usedQuestionNames }).text;
  const editLockedByAnotherUser = editLease.status === 'locked';
  const activeBlocks = proposal?.blocks || blocks;
  const activeIssues = proposal?.issues || parseIssues;
  const activeText = proposal?.text || rawText;
  const sourceLineCount = useMemo(
    () => Math.max(1, String(activeText || '').split('\n').length),
    [activeText],
  );
  const hasProposalErrors = !!proposal?.issues?.some((issue) => issue.severity === 'error');
  const markupValidation = useMemo(() => validateActivityMarkup(rawText), [rawText]);
  const hasMarkupErrors = !markupValidation.valid;
  const firstMarkupError = markupValidation.issues[0] || null;
  const hasUnsavedChanges = !!activity?.id && rawText !== savedSourceText;
  const activityAiMode = useMemo(() => readAiMode(readActivitySettings(rawText).aiMode), [rawText]);
  const questionAiMode = readAiMode(questionInspectorDraft?.aiMode);
  const advancedPromptText = useMemo(() => buildAdvancedPromptText(advancedDraft), [advancedDraft]);
  const multipleChoiceValidation = useMemo(() => {
    if (!questionInspectorDraft?.multipleChoiceEnabled) return { errors: [] };
    return validateMultipleChoice(
      questionInspectorDraft.multipleChoiceSelectionMode === 'multiple' ? '' : questionInspectorDraft.multipleChoiceAnswer,
      questionInspectorDraft.multipleChoiceChoices,
    );
  }, [questionInspectorDraft]);

  const updateFileContents = useCallback((updaterFn) => {
    setFileContents((prev) => updaterFn(prev));
  }, []);

  // Demo creators get only the default (first, and normally cheapest) model.
  const creatorModelChoices = useMemo(() => (
    isDemoCreator
      ? modelMenuOptions(runtimeModels.creator.slice(0, 1))
      : modelMenuOptions(runtimeModels.creator, draft.selected_model)
  ), [isDemoCreator, runtimeModels.creator, draft.selected_model]);

  useEffect(() => {
    if (sourceGutterRef.current && sourceTextareaRef.current) {
      sourceGutterRef.current.scrollTop = sourceTextareaRef.current.scrollTop;
    }
  }, [activeText, rightMode]);

  function selectInsertedQuestion(parsed, questionLine) {
    const inserted = parsed.blocks.find((block) => (
      block?.type === 'question' && block?.sourceMeta?.questionLine === questionLine
    ));
    setSelectedPreviewKey(inserted?.previewKey || '');
  }

  function selectMovedQuestion(parsed, questionLine) {
    const moved = parsed.blocks.find((block) => (
      block?.type === 'question' && block?.sourceMeta?.questionLine === questionLine
    ));
    setSelectedPreviewKey(moved?.previewKey || '');
  }

  function selectMovedQuestionGroup(parsed, groupLine) {
    const moved = parsed.blocks.find((block) => (
      block?.type === 'groupIntro' && block?.sourceMeta?.groupLine === groupLine
    ));
    setSelectedPreviewKey(moved?.previewKey || '');
  }

  function recordVisualEdit(label) {
    setVisualUndoStack((previous) => ([
      ...previous,
      { sourceText: rawText, label },
    ].slice(-40)));
  }

  function insertStarterQuestion(block, placement, questionType = 'written') {
    const sourceMeta = block?.sourceMeta;
    if (!sourceMeta?.questionLine || !sourceMeta?.endQuestionLine) return;

    const baseText = nameQuestionsForEdit(rawText);
    const lines = String(baseText || '').split('\n');
    const insertionIndex = placement === 'before'
      ? sourceMeta.questionLine - 1
      : sourceMeta.endQuestionLine;
    const nextText = [...lines];
    nextText.splice(insertionIndex, 0, ...getStarterQuestionLines(questionType));
    const nextSource = nameQuestionsForEdit(nextText.join('\n'));
    const parsed = compileText(nextSource);

    recordVisualEdit('adding a question');
    setRawText(nextSource);
    setSandboxUrl('');
    selectInsertedQuestion(parsed, insertionIndex + 1);
    setNotice('Added a new question. Use the Question Panel to edit it.');
    setTimeout(() => setNotice(''), 2400);
  }

  function insertStarterQuestionGroup(block, placement, questionType = 'written') {
    const sourceMeta = block?.sourceMeta;
    const groupLine = sourceMeta?.groupLine;
    const endGroupLine = sourceMeta?.endGroupLine;
    const insertionIndex = placement === 'before'
      ? groupLine - 1
      : endGroupLine;

    if (!Number.isFinite(insertionIndex) || insertionIndex < 0) return;

    const baseText = nameQuestionsForEdit(rawText);
    const lines = String(baseText || '').split('\n');
    const nextText = [...lines];
    nextText.splice(
      insertionIndex,
      0,
      '\\questiongroup{New Question Group}',
      ...getStarterQuestionLines(questionType),
      '\\endquestiongroup'
    );
    const nextSource = nameQuestionsForEdit(nextText.join('\n'));
    const parsed = compileText(nextSource);

    recordVisualEdit('adding a question group');
    setRawText(nextSource);
    setSandboxUrl('');
    selectInsertedQuestion(parsed, insertionIndex + 2);
    setNotice('Added a new question group. Use the Question Panel to edit its starter question.');
    setTimeout(() => setNotice(''), 2400);
  }

  function persistVisualCodeChange(_responseKey, code, meta = {}) {
    if (meta.__broadcastOnly || proposal || editLockedByAnotherUser) return;
    const sourceRef = meta.creatorSource;
    const codeBlock = getQuestionCodeBlock(rawText, sourceRef?.questionBlock, sourceRef?.codeType);
    if (!codeBlock) return;

    const lines = String(rawText || '').split('\n');
    lines.splice(
      codeBlock.openLine,
      codeBlock.closeLine - codeBlock.openLine - 1,
      ...String(code || '').split('\n')
    );
    const nextText = lines.join('\n');
    recordVisualEdit(`updating ${codeBlock.label} starter code`);
    setRawText(nextText);
    setStarterCodeDraft(String(code || ''));
    compileText(nextText);
    setNotice(`${codeBlock.label} starter code updated.`);
    setTimeout(() => setNotice(''), 1800);
  }

  function renderInsertionMarker(key, label, target) {
    return (
      <div key={key} className="creator-insert-slot">
        <Button
          type="button"
          size="sm"
          variant="outline-primary"
          className="creator-insert-button"
          aria-label={label}
          title={label}
          disabled={editLockedByAnotherUser}
          onClick={(event) => {
            event.stopPropagation();
            setInsertTarget(target);
          }}
        >
          <PlusLg />
        </Button>
      </div>
    );
  }

  const renderedActivity = useMemo(() => renderBlocks(activeBlocks, {
    mode: 'preview',
    editable: true,
    isInstructor: true,
    allowLocalToggle: false,
    fileContents,
    setFileContents: updateFileContents,
    infoBubbleSession: infoBubbleSessionRef.current,
    runtimeFeatures,
    onSelectBlock: proposal || editLockedByAnotherUser ? null : (block) => setSelectedPreviewKey(block?.previewKey || ''),
    onCodeChange: persistVisualCodeChange,
    selectedPreviewKey,
    renderInsertBeforeQuestion: proposal || editLockedByAnotherUser ? null : (block) => renderInsertionMarker(
      `before-question-${block.previewKey}`,
      'Add question before',
      { kind: 'question', block, placement: 'before' }
    ),
    renderInsertAfterQuestion: proposal || editLockedByAnotherUser ? null : (block) => renderInsertionMarker(
      `after-question-${block.previewKey}`,
      'Add question after',
      { kind: 'question', block, placement: 'after' }
    ),
    renderInsertBeforeGroup: proposal || editLockedByAnotherUser ? null : (block) => renderInsertionMarker(
      `before-group-${block.groupId}`,
      'Add question group before',
      { kind: 'group', block, placement: 'before' }
    ),
    renderInsertAfterGroup: proposal || editLockedByAnotherUser ? null : (block) => renderInsertionMarker(
      `after-group-${block.groupId}`,
      'Add question group after',
      { kind: 'group', block, placement: 'after' }
    ),
  }), [activeBlocks, editLockedByAnotherUser, fileContents, proposal, selectedPreviewKey, updateFileContents, infoBubbleSessionRef, runtimeFeatures, insertStarterQuestion, insertStarterQuestionGroup]);

  const selectedPreviewBlock = useMemo(() => (
    findSelectableBlockByPreviewKey(activeBlocks, selectedPreviewKey)
  ), [activeBlocks, selectedPreviewKey]);

  const selectedQuestionBlock = selectedPreviewBlock?.type === 'question' ? selectedPreviewBlock : null;
  const selectedQuestionCodeBlock = useMemo(() => (
    getQuestionCodeBlock(rawText, selectedQuestionBlock)
  ), [rawText, selectedQuestionBlock]);
  const selectedQuestionGroupBlock = selectedPreviewBlock?.type === 'groupIntro' ? selectedPreviewBlock : null;
  const selectedAiBlock = selectedPreviewBlock?.type === 'ai' ? selectedPreviewBlock : null;
  const captureSelectedComponentBaseline = (sourceText, block = selectedPreviewBlock) => {
    const text = getComponentSource(sourceText, block);
    selectedComponentBaselineRef.current = text && block?.previewKey
      ? { previewKey: block.previewKey, text }
      : null;
  };
  const selectedComponentIsCurrent = (block) => {
    const baseline = selectedComponentBaselineRef.current;
    if (!block?.previewKey || baseline?.previewKey !== block.previewKey) {
      setError('This panel is no longer attached to the selected component. Select it again before trying changes.');
      return false;
    }
    if (getComponentSource(rawText, block) !== baseline.text) {
      setError('This component changed while its panel was open. Your panel edits were not applied; reselect the component and try again.');
      return false;
    }
    return true;
  };
  const selectedQuestionMoveState = useMemo(() => {
    if (!selectedQuestionBlock) return { index: -1, questions: [] };
    const questions = blocks
      .filter((block) => block?.type === 'question' && block?.groupId === selectedQuestionBlock.groupId)
      .sort((left, right) => left.sourceMeta.questionLine - right.sourceMeta.questionLine);
    return { index: questions.indexOf(selectedQuestionBlock), questions };
  }, [blocks, selectedQuestionBlock]);
  const selectedGroupMoveState = useMemo(() => {
    if (!selectedQuestionGroupBlock) return { index: -1, groups: [] };
    const selectedSection = getSectionKeyAtLine(rawText, selectedQuestionGroupBlock.sourceMeta?.groupLine);
    const groups = blocks
      .filter((block) => block?.type === 'groupIntro'
        && getSectionKeyAtLine(rawText, block.sourceMeta?.groupLine) === selectedSection)
      .sort((left, right) => left.sourceMeta.groupLine - right.sourceMeta.groupLine);
    return { index: groups.indexOf(selectedQuestionGroupBlock), groups };
  }, [blocks, rawText, selectedQuestionGroupBlock]);
  const proposedQuestionPreview = useMemo(() => {
    const markup = questionRevisionProposal?.proposedMarkup;
    if (!markup) return null;

    // Questions are only valid inside a group in the activity markup. Wrap the
    // proposal for parsing, then render just the question in this read-only preview.
    const parsed = parseActivityText([
      '\\questiongroup{Proposed question preview}',
      markup,
      '\\endquestiongroup',
    ].join('\n'));
    const questionBlocks = parsed.blocks.filter((block) => block?.type === 'question');
    return renderBlocks(questionBlocks, {
      mode: 'preview',
      editable: false,
      isInstructor: true,
      fileContents: parsed.files,
      runtimeFeatures,
    });
  }, [questionRevisionProposal?.proposedMarkup, runtimeFeatures]);

  const canManage = user?.role === 'root' || user?.role === 'creator';

  useEffect(() => {
    if (!activity?.id || !canManage) {
      editLeaseTokenRef.current = '';
      setEditLease({ status: 'idle' });
      return undefined;
    }

    let disposed = false;
    let heartbeatTimer = null;
    let token = '';

    const renewLease = async () => {
      if (!token || disposed) return;
      try {
        const res = await fetch(`${API_BASE_URL}/api/activities/${activity.id}/edit-lease/heartbeat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({ lease_token: token }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data?.error || 'The editing lease was lost.');
        if (!disposed) setEditLease({ status: 'held', expiresAt: data?.expires_at || null });
      } catch (err) {
        if (!disposed) {
          editLeaseTokenRef.current = '';
          setEditLease({ status: 'error', message: err?.message || 'The editing lease was lost.' });
        }
      }
    };

    const acquireLease = async () => {
      setEditLease({ status: 'checking' });
      try {
        const res = await fetch(`${API_BASE_URL}/api/activities/${activity.id}/edit-lease`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({}),
        });
        const data = await res.json().catch(() => ({}));
        if (disposed) return;
        if (res.status === 423) {
          setEditLease({
            status: 'locked',
            ownerName: data?.owner_name || 'Another instructor',
            expiresAt: data?.expires_at || null,
          });
          return;
        }
        if (!res.ok) throw new Error(data?.error || 'Could not start the editing session.');

        token = String(data?.lease_token || '');
        if (!token) throw new Error('Could not start the editing session.');
        editLeaseTokenRef.current = token;
        setEditLease({ status: 'held', expiresAt: data?.expires_at || null });
        heartbeatTimer = window.setInterval(renewLease, 60000);
      } catch (err) {
        if (!disposed) setEditLease({ status: 'error', message: err?.message || 'Could not start the editing session.' });
      }
    };

    acquireLease();
    return () => {
      disposed = true;
      if (heartbeatTimer) window.clearInterval(heartbeatTimer);
      if (!token) return;
      editLeaseTokenRef.current = '';
      void fetch(`${API_BASE_URL}/api/activities/${activity.id}/edit-lease`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ lease_token: token }),
      }).catch(() => {});
    };
  }, [activity?.id, canManage]);

  useEffect(() => {
    if (isDemoCreator && draft.selected_model) {
      setDraft((prev) => ({
        ...prev,
        selected_model: '',
      }));
    }
  }, [draft.selected_model, isDemoCreator]);

  useEffect(() => {
    if (isTestDraft && rightMode === 'sandbox') {
      setRightMode('preview');
    } else if (!isTestDraft && rightMode === 'test-run') {
      setRightMode('preview');
    }
  }, [isTestDraft, rightMode]);

  const compileText = useCallback((sourceText) => {
    const parsed = parseActivityText(sourceText);
    setBlocks(parsed.blocks);
    setParseIssues(parsed.issues);
    setFileContents(parsed.files);
    return parsed;
  }, []);

  const undoVisualEdit = () => {
    const previousEdit = visualUndoStack.at(-1);
    if (!previousEdit || proposal) return;

    const parsed = compileText(previousEdit.sourceText);
    setRawText(previousEdit.sourceText);
    setSandboxUrl('');
    setSelectedPreviewKey('');
    setQuestionRevisionProposal(null);
    setVisualUndoStack((previous) => previous.slice(0, -1));
    setNotice(`Undid ${previousEdit.label}.`);
    setTimeout(() => setNotice(''), 1800);
    return parsed;
  };

  useEffect(() => {
    const loadScript = (src) =>
      new Promise((resolve, reject) => {
        if (document.querySelector(`script[src="${src}"]`)) {
          resolve();
          return;
        }
        const script = document.createElement('script');
        script.src = src;
        script.async = true;
        script.onload = resolve;
        script.onerror = () => reject(new Error(`Failed to load script ${src}`));
        document.head.appendChild(script);
      });

    const loadSkulpt = async () => {
      try {
        await loadScript('https://cdn.jsdelivr.net/npm/skulpt@1.2.0/dist/skulpt.min.js');
        await loadScript('https://cdn.jsdelivr.net/npm/skulpt@1.2.0/dist/skulpt-stdlib.js');
        setSkulptLoaded(true);
      } catch (err) {
        console.error('Skulpt failed to load', err);
        setSkulptLoaded(true);
      }
    };

    loadSkulpt();
  }, []);

  useEffect(() => {
    if (user && !canManage) {
      navigate('/dashboard');
    }
  }, [canManage, navigate, user]);

  useEffect(() => {
    const loadClassInfo = async (id) => {
      if (!id) return;
      const res = await fetch(`${API_BASE_URL}/api/classes/${id}`, { credentials: 'include' });
      const data = await res.json();
      if (res.ok && !data.error) setClassInfo(data);
    };

    const loadActivity = async () => {
      if (!activityId || !skulptLoaded) {
        if (classId) loadClassInfo(classId).catch(console.error);
        return;
      }

      try {
        setError('');
        const activityRes = await fetch(`${API_BASE_URL}/api/activities/${activityId}`, {
          credentials: 'include',
        });
        const activityData = await activityRes.json();
        if (!activityRes.ok) throw new Error(activityData?.error || 'Failed to load activity.');

        const [sourceRes, usedNames] = await Promise.all([
          fetch(`${API_BASE_URL}/api/activities/${activityId}/source`, { credentials: 'include' }),
          loadUsedQuestionNames(activityData.class_id, activityId),
        ]);
        const sourceData = await sourceRes.json();
        if (!sourceRes.ok) throw new Error(sourceData?.error || 'Failed to load activity source.');

        const text = openForEditing(Array.isArray(sourceData?.lines)
          ? sourceData.lines.join('\n')
          : String(sourceData?.text || activityData?.content_text || ''), usedNames);
        setUsedQuestionNames(usedNames);

        setActivity({
          ...activityData,
          source_updated_at: sourceData?.metadata?.source_updated_at
            ?? sourceData?.source_updated_at
            ?? activityData?.source_updated_at
            ?? null,
          source_revision: sourceData?.metadata?.source_revision
            ?? activityData?.source_revision
            ?? 0,
        });
        setDraft((previous) => ({
          ...previous,
          title: activityData?.title || previous.title,
          mode: String(activityData?.mode || activityData?.activity_type || previous.mode || 'group').trim().toLowerCase(),
        }));
        setRawText(text);
        setSavedSourceText(text);
        setSavedSourceRevision(Number(sourceData?.metadata?.source_revision ?? activityData?.source_revision ?? 0));
        compileText(text);
        await loadClassInfo(activityData.class_id);
      } catch (err) {
        console.error('Creator workbench load failed:', err);
        setError(err?.message || String(err));
      }
    };

    loadActivity();
  }, [activityId, classId, compileText, skulptLoaded]);

  useEffect(() => {
    if (!skulptLoaded || !rawText.trim() || proposal) return undefined;
    clearTimeout(autoTimerRef.current);
    autoTimerRef.current = setTimeout(() => compileText(rawText), 250);
    return () => clearTimeout(autoTimerRef.current);
  }, [compileText, proposal, rawText, skulptLoaded]);

  useEffect(() => {
    if (!hasUnsavedChanges) return undefined;
    const warnBeforeUnload = (event) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warnBeforeUnload);
    return () => window.removeEventListener('beforeunload', warnBeforeUnload);
  }, [hasUnsavedChanges]);

  useEffect(() => {
    if (!activity?.id || proposal) return;
    if (rightMode !== 'preview') return;
    if (isBlankCreate || !String(rawText || '').trim()) {
      setRightMode('edit');
    }
  }, [activity?.id, isBlankCreate, proposal, rawText, rightMode]);

  useEffect(() => {
    if (!selectedQuestionBlock) {
      setQuestionInspectorDraftState(null);
      setQuestionPanelDirty(false);
    } else {
      setShowPreviewInspector(true);
      setQuestionInspectorDraftState(buildQuestionInspectorDraft(selectedQuestionBlock));
      setQuestionPanelDirty(false);
      setStarterCodeDraft(getQuestionCodeBlock(rawText, selectedQuestionBlock)?.content || '');
    }
  }, [rawText, selectedQuestionBlock]);

  useEffect(() => {
    if (!selectedQuestionGroupBlock) {
      setQuestionGroupInspectorDraftState(null);
      setQuestionGroupPanelDirty(false);
    } else {
      setShowPreviewInspector(true);
      setQuestionGroupInspectorDraftState(buildQuestionGroupInspectorDraft(selectedQuestionGroupBlock, rawText));
      setQuestionGroupPanelDirty(false);
    }
  }, [rawText, selectedQuestionGroupBlock]);

  useEffect(() => {
    if (!selectedAiBlock) {
      setAiInspectorDraftState(null);
      setAiPanelDirty(false);
    } else {
      setShowPreviewInspector(true);
      setAiInspectorDraftState(buildAiInspectorDraft(selectedAiBlock));
      setAiPanelDirty(false);
    }
  }, [selectedAiBlock]);

  useEffect(() => {
    captureSelectedComponentBaseline(rawText);
  // A baseline belongs to the user's selection, not to every keystroke in
  // source mode.  A later source change must therefore invalidate the panel.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedPreviewKey]);

  useEffect(() => {
    if (!proposal) return;
    setSelectedPreviewKey('');
  }, [proposal]);

  const handleDraftChange = (field, value) => {
    setDraft((prev) => {
      if (field === 'mode') {
        const nextMode = String(value || '').trim().toLowerCase();
        const nextIsSectionless = nextMode === 'test' || nextMode === 'assignment';
        return {
          ...prev,
          mode: nextMode,
          major_sections: nextIsSectionless ? [] : [...majorSectionOptions],
        };
      }
      return { ...prev, [field]: value };
    });

    if (field === 'duration_minutes' || field === 'mode') {
      setAdvancedDraft((prev) => {
        if (field === 'mode' && (String(value || '').trim().toLowerCase() === 'test' || String(value || '').trim().toLowerCase() === 'assignment')) {
          return {
            ...prev,
            include_timing: false,
          };
        }
        return prev.include_timing
          ? {
            ...prev,
            timed_section_minutes: allocateTimedSectionMinutes(
              field === 'mode' ? majorSectionOptions : draft.major_sections,
              field === 'duration_minutes' ? value : draft.duration_minutes
            ),
          }
          : prev;
      });
    }
  };

  const toggleMajorSection = (sectionName) => {
    if (isSectionlessDraft) return;
    const selected = new Set(draft.major_sections || []);
    if (selected.has(sectionName)) selected.delete(sectionName);
    else selected.add(sectionName);
    const majorSections = majorSectionOptions.filter((option) => selected.has(option));

    setDraft((prev) => {
      return {
        ...prev,
        major_sections: majorSections,
      };
    });
    setAdvancedDraft((prev) => prev.include_timing
      ? {
        ...prev,
        timed_section_minutes: allocateTimedSectionMinutes(majorSections, draft.duration_minutes),
      }
      : prev);
  };

  const createDraft = async ({ useLabBoilerplate = false } = {}) => {
    setNotice('');
    setError('');

    const draftTitle = draft.title.trim() || (useLabBoilerplate ? 'Programming Lab Boilerplate' : '');
    const draftDescription = draft.description.trim() || (useLabBoilerplate
      ? 'A comprehensive programming lab example with milestones, code, files, tests, feedback, and final submission.'
      : '');

    if (!draftTitle || !draftDescription) {
      setError('Enter a title and creator brief.');
      return;
    }

    const durationMinutes = parseInt(draft.duration_minutes, 10);
    if (!Number.isFinite(durationMinutes) || durationMinutes <= 0) {
      setError('Enter a valid duration.');
      return;
    }

    if (!isSectionlessDraft && !draft.major_sections?.length) {
      setError('Select at least one section.');
      return;
    }

    const useTimedSections = isSectionlessDraft ? false : advancedDraft.include_timing;
    const timedSections = useTimedSections
      ? draft.major_sections.map((title) => ({
        title,
        minutes: parseInt(advancedDraft.timed_section_minutes?.[title], 10),
      }))
      : [];
    if (useTimedSections) {
      if (durationMinutes < timedSections.length) {
        setError('The activity duration must allow at least one minute for each timed section.');
        return;
      }
      if (timedSections.some((section) => !Number.isFinite(section.minutes) || section.minutes <= 0)) {
        setError('Give every selected timed section a positive whole number of minutes.');
        return;
      }
      const totalTimedMinutes = timedSections.reduce((total, section) => total + section.minutes, 0);
      if (totalTimedMinutes !== durationMinutes) {
        setError(`Section timers total ${totalTimedMinutes} minutes; they must equal the activity duration of ${durationMinutes} minutes.`);
        return;
      }
    }

    setCreateBusy(true);
    try {
      const res = await fetch(`${API_BASE_URL}/api/classes/${classId}/creator-draft`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          title: draftTitle,
          duration_minutes: durationMinutes,
          mode: draft.mode,
          selected_model: draft.selected_model,
          major_sections: isSectionlessDraft ? [] : draft.major_sections,
          use_timed_sections: useTimedSections,
          timed_sections: isSectionlessDraft ? [] : timedSections,
          language: markupHeaderValue(advancedDraft.language) || defaultLanguage,
          description: appendAdvancedPrompt(draftDescription, advancedPromptText),
          createdBy: user?.id,
        }),
      });
      const data = await readJsonResponse(res);
      if (!res.ok) throw new Error(data?.error || 'Failed to create draft.');

      // The language setting is activity metadata, not merely a generation
      // instruction.  Preserve it in the source even if a model or an older
      // server response supplies a different (usually English) header.
      const selectedLanguage = markupHeaderValue(advancedDraft.language) || defaultLanguage;
      const generatedSourceText = data.content_text || '';
      const sourceText = openForEditing(writeActivitySettings(
        useLabBoilerplate ? labBoilerplateSource : generatedSourceText,
        { language: selectedLanguage },
      ));
      if (useLabBoilerplate || sourceText !== generatedSourceText) {
        const sourceRes = await fetch(`${API_BASE_URL}/api/activities/${data.id}/source`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({ text: sourceText, expected_revision: 0 }),
        });
        const sourceData = await sourceRes.json().catch(() => ({}));
        if (!sourceRes.ok) throw new Error(sourceData?.error || 'The draft was created, but its selected language could not be saved.');
        data.source_updated_at = sourceData?.metadata?.source_updated_at
          ?? sourceData?.source_updated_at
          ?? data.source_updated_at
          ?? null;
        data.source_revision = sourceData?.metadata?.source_revision
          ?? sourceData?.source_revision
          ?? data.source_revision
          ?? 0;
      }

      setActivity({ ...data, content_text: sourceText });
      if (useLabBoilerplate) {
        setDraft((previous) => ({ ...previous, title: draftTitle, description: draftDescription }));
      }
      setRawText(sourceText);
      setSavedSourceText(sourceText);
      setSavedSourceRevision(Number(data.source_revision ?? 0));
      compileText(sourceText);
      setMessages([{ role: 'assistant', text: useLabBoilerplate ? 'Lab boilerplate created.' : 'Draft created.' }]);
      creatorTutorial.startAfterGenerate();
      if (data.generation_status === 'fallback') {
        setNotice(data.generation_error || 'A fallback draft was created.');
      }
      navigate(`/creator/${data.id}`, { replace: true });
    } catch (err) {
      console.error('Create draft failed:', err);
      setError(err?.message || String(err));
    } finally {
      setCreateBusy(false);
    }
  };

  const createBlankActivity = async () => {
    setNotice('');
    setError('');

    const title = markupHeaderValue(draft.title);
    if (!title) {
      setError('Enter a title before creating a blank activity.');
      return;
    }

    const mode = String(draft.mode || 'group').trim().toLowerCase() || 'group';
    const baseName = slugifyActivityName(title) || 'untitled_activity';
    const name = `${baseName}_${Date.now().toString(36)}`;
    const sourceText = [
      `\\title{${title}}`,
      `\\name{${name}}`,
      `\\mode{${mode}}`,
      `\\language{${markupHeaderValue(advancedDraft.language) || defaultLanguage}}`,
      '',
      '% Paste or write your activity markup below.',
      '',
    ].join('\n');

    setCreateBusy(true);
    try {
      const response = await fetch(`${API_BASE_URL}/api/classes/${classId}/activities`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          name,
          title,
          source_type: 'local',
          content_text: sourceText,
          order_index: 0,
          createdBy: user?.id,
        }),
      });
      const data = await readJsonResponse(response);
      if (!response.ok) throw new Error(data?.error || 'Failed to create blank activity.');

      setActivity({ ...data, mode, content_text: sourceText });
      setRawText(sourceText);
      setSavedSourceText(sourceText);
      setSavedSourceRevision(Number(data.source_revision ?? 0));
      compileText(sourceText);
      setMessages([{ role: 'assistant', text: 'Blank activity created without AI generation.' }]);
      setRightMode('edit');
      setNotice('Blank activity created. Paste your markup into Source, then click Save.');
      navigate(`/creator/${data.id}?blank=1`, { replace: true });
    } catch (err) {
      console.error('Blank activity creation failed:', err);
      setError(err?.message || String(err));
    } finally {
      setCreateBusy(false);
    }
  };

  const loadLabBoilerplate = () => {
    if (proposal) return;
    recordVisualEdit('loading lab boilerplate');
    setRawText(labBoilerplateSource);
    compileText(labBoilerplateSource);
    setSandboxUrl('');
    setRightMode('preview');
    setNotice('Lab boilerplate loaded. Review it, then click Save to replace this draft.');
  };

  const saveSource = async (editedText = rawText) => {
    if (!activity?.id) throw new Error('Create a draft before saving.');
    // Text pasted over the whole activity without its names is numbered by
    // position again, so earlier answers may no longer fit.
    if (usedQuestionNames.length && questionEngine.isNamed(savedSourceText)
      && editedText.trim() && !questionEngine.isNamed(editedText)
      && !window.confirm(
        'This text has none of the question names (\\question[1a]{...}) that keep students\' answers attached. '
        + 'The questions will be numbered by position again, so earlier answers may land on the wrong question '
        + 'if any were added, removed or moved.\n\nSave anyway?'
      )) {
      throw new Error('Not saved. Nothing was changed.');
    }
    const sourceText = nameQuestionsForEdit(editedText); // questions typed in Source
    const validation = validateActivityMarkup(sourceText);
    if (!validation.valid) {
      const first = validation.issues[0];
      throw new Error(`Fix the markup before saving: line ${first.line}: ${first.message}`);
    }
    setSaveBusy(true);
    try {
      const res = await fetch(`${API_BASE_URL}/api/activities/${activity.id}/source`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          text: sourceText,
          expected_revision: Number.isInteger(savedSourceRevision) ? savedSourceRevision : 0,
          edit_lease_token: editLeaseTokenRef.current || undefined,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 423) {
        throw new Error(
          `${data?.owner_name || 'Another instructor'} is editing this activity. `
          + 'Your browser changes were not saved and are still available here.'
        );
      }
      if (res.status === 409) {
        const currentRevision = data?.current_revision;
        throw new Error(
          `This activity was saved elsewhere${Number.isInteger(currentRevision) ? ` as revision ${currentRevision}` : ''}. `
          + 'Your unsaved changes are still in this browser. Copy them, then reload the activity before trying again.'
        );
      }
      if (!res.ok) throw new Error(data?.error || `Save failed ${res.status}`);
      setActivity((prev) => ({
        ...(prev || {}),
        title: data?.title || prev?.title,
        content_text: sourceText,
        source_updated_at: data?.metadata?.source_updated_at
          ?? data?.source_updated_at
          ?? prev?.source_updated_at
          ?? null,
        source_revision: data?.metadata?.source_revision
          ?? data?.source_revision
          ?? prev?.source_revision
          ?? 0,
        source_origin: data?.metadata?.source_origin
          ?? data?.source_origin
          ?? prev?.source_origin
          ?? null,
        last_synced_at: data?.metadata?.last_synced_at
          ?? prev?.last_synced_at
          ?? null,
      }));
      setSavedSourceText(sourceText);
      if (sourceText !== editedText) {
        // Keep anything typed while the save was on its way.
        setRawText((current) => (current === editedText ? sourceText : current));
      }
      setSavedSourceRevision(Number(data?.metadata?.source_revision ?? data?.source_revision ?? savedSourceRevision ?? 0));
      setGroupsNotice(behindNotice(data?.groups_behind));
      setNotice(activity?.sheet_url
        ? 'Saved locally. Open Remote Copy to publish this version to Google.'
        : 'Saved.');
      setTimeout(() => setNotice(''), 1800);
      return data;
    } finally {
      setSaveBusy(false);
    }
  };

  // The text a version restore made current, already saved by the server.
  const showRestored = (data) => {
    const text = openForEditing(data.text, usedQuestionNames);
    setRawText(text);
    setSavedSourceText(text);
    setSavedSourceRevision(Number(data.source_revision));
    setVisualUndoStack([]);
    compileText(text);
    setActivity((prev) => ({
      ...(prev || {}),
      title: data.title || prev?.title,
      content_text: text,
      source_type: 'local',
      source_updated_at: data.source_updated_at,
      source_revision: data.source_revision,
      source_origin: data.source_origin,
    }));
    setGroupsNotice('');
  };

  const loadRemoteStatus = async () => {
    if (!activity?.id) return;
    setRemoteBusy(true);
    setRemoteError('');
    try {
      const res = await fetch(`${API_BASE_URL}/api/activities/${activity.id}/remote-status`, {
        credentials: 'include',
      });
      const data = await readJsonResponse(res);
      if (!res.ok) throw new Error(data?.error || 'Could not check the linked Google Doc.');
      setRemoteStatus(data);
    } catch (err) {
      setRemoteStatus(null);
      setRemoteError(err?.message || String(err));
    } finally {
      setRemoteBusy(false);
    }
  };

  const openRemoteSync = () => {
    setShowRemoteSync(true);
    loadRemoteStatus();
  };

  const copyLocalSource = async () => {
    try {
      // Sync status is calculated from the saved database copy, so publish the
      // same version rather than unsaved text still sitting in the editor.
      const savedLocalText = activity?.content_text ?? rawText;
      await navigator.clipboard.writeText(savedLocalText);
      setNotice('Local markup copied. Paste it into the Google Doc.');
      setTimeout(() => setNotice(''), 3000);
    } catch (err) {
      setRemoteError('Your browser did not allow copying. Select the Source tab and copy the markup manually.');
    }
  };

  const openRemoteDocument = () => {
    const url = remoteStatus?.remote?.url || activity?.sheet_url;
    if (!url) return;
    window.open(url, '_blank', 'noopener,noreferrer');
  };

  const importRemoteSource = async () => {
    if (!activity?.id || editLockedByAnotherUser) return;
    if (!window.confirm('Replace the local activity markup with the current Google Doc text? The text it replaces stays in History.')) return;
    setRemoteBusy(true);
    setRemoteError('');
    try {
      const res = await fetch(`${API_BASE_URL}/api/activities/${activity.id}/import-remote`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          expected_revision: Number.isInteger(savedSourceRevision) ? savedSourceRevision : 0,
          edit_lease_token: editLeaseTokenRef.current || undefined,
        }),
      });
      const data = await readJsonResponse(res);
      if (!res.ok) throw new Error(data?.error || 'Could not import the linked Google Doc.');
      const text = openForEditing(data.text || '', usedQuestionNames);
      setRawText(text);
      setSavedSourceText(text);
      setSavedSourceRevision(Number(data.source_revision ?? savedSourceRevision ?? 0));
      compileText(text);
      setActivity((prev) => ({
        ...(prev || {}),
        title: data.title || prev?.title,
        content_text: text,
        source_type: 'local',
        source_updated_at: data.source_updated_at || prev?.source_updated_at || null,
        source_revision: data.source_revision ?? prev?.source_revision ?? 0,
        source_origin: data.source_origin || 'google_import',
        last_synced_at: data.last_synced_at || prev?.last_synced_at || null,
      }));
      setNotice('Imported the current Google Doc into the local activity.');
      setTimeout(() => setNotice(''), 3000);
      await loadRemoteStatus();
    } catch (err) {
      setRemoteError(err?.message || String(err));
    } finally {
      setRemoteBusy(false);
    }
  };

  // Revising a whole activity happens outside the app now.
  //
  // The in-app version sent the document to a model and wrote back whatever
  // came out, which failed silently: a response that parsed cleanly and had
  // lost three sample answers was indistinguishable from one that had not. It
  // also gave the instructor one blind shot, when what actually works is a
  // conversation with a model they can see and push back on. So the app does
  // the two things it is uniquely placed to do -- hand over a correct briefing,
  // and refuse to write back a result that quietly loses work -- and stays out
  // of the middle.
  //
  // Per-question revision is untouched: it is small enough to review by eye and
  // cannot damage the rest of the document.

  const copyForLlm = async () => {
    setError('');
    const payload = buildLlmRevisionPrompt(rawText);
    try {
      await navigator.clipboard.writeText(payload);
      setCopyNotice('Copied. Paste it into your LLM, describe the change, then paste the result back below.');
    } catch (err) {
      console.error('Clipboard write failed:', err);
      // Clipboard access is refused in plenty of ordinary situations (an
      // insecure origin, a browser permission). Falling back to the source
      // pane beats telling the instructor their browser said no.
      setRightMode('edit');
      setCopyNotice('Your browser blocked the clipboard. The markup is in the Source pane -- select all and copy it there.');
    }
    setTimeout(() => setCopyNotice(''), 8000);
  };

  const duplicateActivity = async () => {
    if (!activity?.id || !classId) return;
    setError('');
    setRevisionBusy(true);
    try {
      const title = `${activity.title || 'Activity'} (copy)`;
      const name = `${slugifyActivityName(title) || 'activity_copy'}_${Date.now().toString(36)}`;
      const sourceText = rawText
        .replace(/^\\title\{[\s\S]*?\}\s*$/m, `\\title{${markupHeaderValue(title)}}`)
        .replace(/^\\name\{[\s\S]*?\}\s*$/m, `\\name{${name}}`);

      const response = await fetch(`${API_BASE_URL}/api/classes/${classId}/activities`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          name,
          title,
          source_type: 'local',
          content_text: sourceText,
          order_index: 0,
          createdBy: user?.id,
        }),
      });
      const data = await readJsonResponse(response);
      if (!response.ok) throw new Error(data?.error || 'Could not duplicate this activity.');
      setNotice(`Created "${title}". Opening the copy -- the original is untouched.`);
      navigate(`/creator/${data.id}`);
    } catch (err) {
      console.error('Duplicate failed:', err);
      setError(err?.message || String(err));
    } finally {
      setRevisionBusy(false);
    }
  };

  const reviewPastedRevision = () => {
    const text = extractMarkupFromPaste(pastedRevision);
    if (!text) {
      setError(pastedRevision.trim()
        ? 'That does not look like activity markup, so nothing was changed. This box takes the revised activity your LLM sends back. Click Copy for LLM, paste it into your LLM with your instructions, then paste its reply here.'
        : 'Paste the revised activity before reviewing it.');
      return;
    }
    setError('');
    setCopyNotice('');

    const parsed = parseActivityText(text);
    const diff = diffActivityStructure(rawText, text);

    const summary = [
      `${diff.counts.after.questions} questions in ${diff.counts.after.groups} groups`
      + ` (was ${diff.counts.before.questions} in ${diff.counts.before.groups}).`,
      ...(diff.additions.length ? [`${diff.additions.length} new question(s).`] : []),
    ];
    const warnings = diff.hasRemovals
      ? ['This revision removes:', ...describeRemovals(diff).map((line) => `  • ${line}`)]
      : [];

    setProposal({
      text,
      summary,
      warnings,
      issues: parsed.issues,
      blocks: parsed.blocks,
      generationStatus: 'pasted',
    });
    setFileContents(parsed.files);
    setPastedRevision('');
    setRightMode('preview');
    setMessages((prev) => [...prev, {
      role: 'assistant',
      text: diff.hasRemovals
        ? 'Pasted revision ready to review. It removes content -- check the list before accepting.'
        : 'Pasted revision ready to review. Nothing was removed.',
    }]);
  };

  const acceptProposal = async () => {
    if (!proposal?.text || hasProposalErrors) return;
    // A named activity must stay named: a revision that dropped every name
    // would put answers back on positions, under the wrong questions. Any
    // question the revision added gets a fresh name.
    if (questionEngine.isNamed(rawText) && !questionEngine.isNamed(proposal.text)) {
      setError('Revision not applied: it dropped the question names (\\question[1a]{...}) that keep students\' answers attached. Ask for the revision again, keeping the names.');
      return;
    }
    const acceptedText = nameQuestionsForEdit(proposal.text);
    // The path that carried the risk: a whole-draft revision replaces every
    // line, so anything the model quietly dropped goes with it.
    if (!confirmStructuralRemovals(rawText, acceptedText, 'accepting this revision')) {
      setError('Revision not applied. Nothing was removed.');
      return;
    }
    try {
      setError('');
      await saveSource(acceptedText);
      setRawText(acceptedText);
      compileText(acceptedText);
      setMessages((prev) => [...prev, { role: 'assistant', text: 'Revision accepted and saved.' }]);
      setProposal(null);
    } catch (err) {
      console.error('Accept proposal failed:', err);
      setError(err?.message || String(err));
    }
  };

  const openSandbox = async () => {
    if (!activity?.id || proposal) return;
    setSandboxBusy(true);
    setError('');
    try {
      await saveSource(rawText);
      const res = await fetch(`${API_BASE_URL}/api/activities/${activity.id}/sandbox-instance`, {
        method: 'POST',
        credentials: 'include',
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.instanceId) throw new Error(data?.error || 'Failed to open sandbox.');
      setSandboxUrl(`${window.location.origin}/run/${data.instanceId}?mode=creator_sandbox&embed=1&t=${Date.now()}`);
      setRightMode('sandbox');
    } catch (err) {
      console.error('Open sandbox failed:', err);
      setError(err?.message || String(err));
    } finally {
      setSandboxBusy(false);
    }
  };

  const openCreatorTestRun = async () => {
    if (!activity?.id || proposal) return;
    setSandboxBusy(true);
    setError('');
    try {
      await saveSource(rawText);
      const res = await fetch(`${API_BASE_URL}/api/activities/${activity.id}/sandbox-instance`, {
        method: 'POST',
        credentials: 'include',
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.instanceId) throw new Error(data?.error || 'Failed to open test run.');
      setSandboxUrl(`${window.location.origin}/run/${data.instanceId}?mode=creator_test&embed=1&t=${Date.now()}`);
      setRightMode('test-run');
    } catch (err) {
      console.error('Open creator test run failed:', err);
      setError(err?.message || String(err));
    } finally {
      setSandboxBusy(false);
    }
  };

  const selectRightMode = (mode) => {
    if (mode === 'sandbox') {
      openSandbox();
      return;
    }
    if (mode === 'test-run') {
      openCreatorTestRun();
      return;
    }
    setRightMode(mode);
  };

  /**
   * Ask before a write removes authored content. Returns true to proceed.
   *
   * Validation asks only whether markup is well formed; this asks whether it
   * still contains the work. Shared by every path that replaces the document
   * wholesale, because they all fail the same way: a result that parses
   * cleanly and is missing three sample answers looks exactly like one that is
   * not.
   *
   * Deliberately window.confirm rather than a styled modal. Its callers are
   * synchronous and return the text they write; making this async to await a
   * React modal would ripple through every write path and leave a gate that a
   * future path could forget to await. Against silent data loss, unbypassable
   * beats pretty.
   */
  const confirmStructuralRemovals = (beforeText, nextText, label) => {
    if (String(nextText) === String(beforeText)) return true;
    const diff = diffActivityStructure(beforeText, nextText);
    if (!diff.hasRemovals) return true;
    const detail = describeRemovals(diff).map((line) => `  \u2022 ${line}`).join('\n');
    return window.confirm(
      `${label ? `This change (${label})` : 'This change'} also removes:\n\n`
      + `${detail}\n\n`
      + 'Apply anyway?',
    );
  };

  // The quick fix for a question typed without a name into a named activity.
  const nameUnnamedQuestions = () => {
    if (proposal || editLockedByAnotherUser) return;
    const nextText = nameQuestionsForEdit(rawText);
    if (nextText === rawText) return;
    recordVisualEdit('naming questions');
    setRawText(nextText);
    setSandboxUrl('');
    compileText(nextText);
    setNotice('Named the questions that had no name.');
    setTimeout(() => setNotice(''), 2400);
  };
  const hasUnnamedQuestions = activeIssues.some((issue) => issue.code === 'unnamed');

  const applyVisualSource = (proposedText, label) => {
    // A question this change adds (an AI revision, say) gets a fresh name here.
    const nextText = nameQuestionsForEdit(proposedText);
    const validation = validateActivityMarkup(nextText);
    if (!validation.valid) {
      const first = validation.issues[0];
      setError(`Try Changes was not applied. Line ${first.line}: ${first.message}`);
      return rawText;
    }

    // Nothing may delete authored content without being told to. Every visual
    // write funnels through here -- inspector saves, starter-code edits, AI
    // question revisions, group and AI-block settings -- so one check here
    // covers all six of them.
    if (!confirmStructuralRemovals(rawText, nextText, label)) {
      setError('Change cancelled. Nothing was removed.');
      return rawText;
    }

    if (nextText !== rawText) {
      recordVisualEdit(label);
      setRawText(nextText);
      setSandboxUrl('');
      const parsed = compileText(nextText);
      // The replacement has a fresh source range after parsing. Keep the
      // selection's baseline in step with it so a second Try Changes is safe.
      captureSelectedComponentBaseline(
        nextText,
        findSelectableBlockByPreviewKey(parsed.blocks, selectedPreviewKey),
      );
    }
    return nextText;
  };

  const buildQuestionInspectorSource = () => {
    if (!selectedQuestionBlock || !questionInspectorDraft) return rawText;
    return serializeQuestionComponent(
      rawText,
      selectedQuestionBlock,
      questionInspectorDraft,
      selectedQuestionCodeBlock,
      starterCodeDraft,
    );
  };

  const applyQuestionInspectorChanges = () => {
    if (!selectedQuestionBlock || !questionInspectorDraft || proposal) return null;
    if (multipleChoiceValidation.errors.length) return null;
    return applyVisualSource(buildQuestionInspectorSource(), 'updating question settings');
  };

  const applyStarterCodeChanges = () => {
    if (!selectedQuestionCodeBlock || !selectedQuestionBlock || proposal) return null;
    if (!selectedComponentIsCurrent(selectedQuestionBlock)) return null;
    const nextText = serializeQuestionComponent(
      rawText,
      selectedQuestionBlock,
      questionInspectorDraft || buildQuestionInspectorDraft(selectedQuestionBlock),
      selectedQuestionCodeBlock,
      starterCodeDraft,
    );
    return applyVisualSource(nextText, `updating ${selectedQuestionCodeBlock.label} starter code`);
  };

  const removeResponseLines = () => {
    if (!selectedQuestionBlock || !questionInspectorDraft || proposal) return;
    if (!selectedComponentIsCurrent(selectedQuestionBlock)) return;
    const nextText = serializeQuestionComponent(rawText, selectedQuestionBlock, {
      ...questionInspectorDraft,
      responseLines: '',
    }, selectedQuestionCodeBlock, starterCodeDraft);
    if (nextText === rawText) return;
    const appliedText = applyVisualSource(nextText, 'removing response lines');
    if (appliedText === rawText) return;
    setQuestionInspectorDraft((prev) => ({ ...(prev || {}), responseLines: '' }));
    setNotice('Removed written response lines from this question.');
    setTimeout(() => setNotice(''), 1800);
  };

  const requestQuestionRevision = async () => {
    const revisionRequest = questionRevisionRequest.trim();
    const questionMarkup = getQuestionSource(rawText, selectedQuestionBlock);
    if (!revisionRequest || !questionMarkup || !activity?.id || !effectiveClassId || proposal) return;

    setQuestionRevisionBusy(true);
    setQuestionRevisionProposal(null);
    setError('');
    try {
      const group = blocks.find((block) => (
        block?.type === 'groupIntro' && block?.groupId === selectedQuestionBlock.groupId
      ));
      const res = await fetch(`${API_BASE_URL}/api/classes/${effectiveClassId}/creator-draft/${activity.id}/revise-question`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          request: questionRevisionRequest,
          // Sent without the question's [name]; it is put back on the proposal
          // below, so a revision can never rename the question.
          question_markup: activityGrammar.withQuestionName(questionMarkup, null),
          selected_model: draft.selected_model,
          group_title: htmlToEditorText(group?.content || ''),
        }),
      });
      const data = await readJsonResponse(res);
      if (!res.ok) throw new Error(data?.error || 'Question revision failed.');

      const proposedPlain = String(data?.proposedQuestionMarkup || data?.proposed_question_markup || '').trim();
      if (!proposedPlain) throw new Error('Question revision returned an empty proposal.');
      const proposedMarkup = activityGrammar.withQuestionName(
        proposedPlain,
        selectedQuestionBlock?.named ? selectedQuestionBlock.questionName : null,
      );
      setQuestionRevisionProposal({
        currentMarkup: questionMarkup,
        proposedMarkup,
        summary: Array.isArray(data?.summary) ? data.summary : [],
        warnings: Array.isArray(data?.warnings) ? data.warnings : [],
        generationStatus: String(data?.generation_status || 'unknown'),
        generationError: String(data?.generation_error || '').trim(),
      });
    } catch (err) {
      setError(err?.message || String(err));
    } finally {
      setQuestionRevisionBusy(false);
    }
  };

  // Trial Run → "Fix with AI": select the failed question, fill in the
  // revision request with what the trial found, and propose a revision once
  // the selection and request are in place. Apply/Discard work as usual.
  const fixQuestionFromTrial = ({ groupId, id, request }) => {
    const block = activeBlocks.find((b) => b?.type === 'question' && b.groupId === groupId && b.id === id);
    if (!block) {
      setError(`Question ${groupId}${id} is not in the current text.`);
      return;
    }
    setTrialOpen(false);
    setRightMode('preview');
    setShowPreviewInspector(true);
    setSelectedPreviewKey(block.previewKey);
    setNotice(`Trial Run: proposing a fix for question ${groupId}${id}. Review it under "AI Revise This Question" in the Question Panel.`);
    setTimeout(() => setNotice(''), 6000);
    setQuestionRevisionProposal(null);
    setQuestionRevisionRequest(request);
    setTrialFixTarget({ previewKey: block.previewKey, request });
  };

  useEffect(() => {
    if (!trialFixTarget || questionRevisionBusy) return;
    if (selectedQuestionBlock?.previewKey !== trialFixTarget.previewKey) return;
    if (questionRevisionRequest !== trialFixTarget.request) return;
    setTrialFixTarget(null);
    requestQuestionRevision();
  // requestQuestionRevision reads the state checked above.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [trialFixTarget, selectedQuestionBlock, questionRevisionRequest, questionRevisionBusy]);

  const applyQuestionRevision = () => {
    if (!selectedQuestionBlock || !questionRevisionProposal?.proposedMarkup || proposal) return;
    if (!selectedComponentIsCurrent(selectedQuestionBlock)) return;
    const sourceMeta = selectedQuestionBlock.sourceMeta;
    if (!sourceMeta?.questionLine || !sourceMeta?.endQuestionLine) return;

    const lines = String(rawText || '').split('\n');
    const proposedLines = questionRevisionProposal.proposedMarkup.split('\n');
    lines.splice(sourceMeta.questionLine - 1, sourceMeta.endQuestionLine - sourceMeta.questionLine + 1, ...proposedLines);
    const nextText = lines.join('\n');
    const appliedText = applyVisualSource(nextText, 'applying an AI question revision');
    if (appliedText === rawText) return;
    const parsed = parseActivityText(appliedText);
    selectInsertedQuestion(parsed, sourceMeta.questionLine);
    setQuestionRevisionProposal(null);
    setQuestionRevisionRequest('');
    setNotice('Applied AI revision to this question.');
    setTimeout(() => setNotice(''), 2400);
  };

  const applyQuestionGroupInspectorChanges = () => {
    if (!selectedQuestionGroupBlock || !questionGroupInspectorDraft || proposal) return null;
    const nextText = serializeQuestionGroupComponent(rawText, selectedQuestionGroupBlock, questionGroupInspectorDraft);
    return applyVisualSource(nextText, 'updating question group settings');
  };

  const applyAiInspectorChanges = () => {
    if (!selectedAiBlock || !aiInspectorDraft || proposal) return null;
    const nextText = serializeAiComponent(
      rawText,
      selectedAiBlock,
      aiInspectorDraft,
      runtimeModels.aiBlock,
    );
    return applyVisualSource(nextText, 'updating AI block settings');
  };

  const trySelectedPanelChanges = () => {
    if (editLockedByAnotherUser) {
      setError(`${editLease.ownerName || 'Another instructor'} is editing this activity. This editor is read-only until the lease is released or expires.`);
      return null;
    }
    const selectedComponent = selectedQuestionBlock || selectedQuestionGroupBlock || selectedAiBlock;
    if (selectedComponent && !selectedComponentIsCurrent(selectedComponent)) return null;

    let result = null;
    if (selectedQuestionBlock) {
      result = applyQuestionInspectorChanges();
      if (result !== null && result !== rawText) setQuestionPanelDirty(false);
    } else if (selectedQuestionGroupBlock) {
      result = applyQuestionGroupInspectorChanges();
      if (result !== null && result !== rawText) setQuestionGroupPanelDirty(false);
    } else if (selectedAiBlock) {
      result = applyAiInspectorChanges();
      if (result !== null && result !== rawText) setAiPanelDirty(false);
    }
    return result;
  };

  const hasPendingPanelChanges = (() => {
    if (proposal) return false;
    if (selectedQuestionBlock && questionInspectorDraft) {
      const codeChanged = !!selectedQuestionCodeBlock
        && String(starterCodeDraft || '') !== String(selectedQuestionCodeBlock.content || '');
      if (multipleChoiceValidation.errors.length) return false;
      return questionPanelDirty || codeChanged;
    }
    if (selectedQuestionGroupBlock && questionGroupInspectorDraft) {
      return questionGroupPanelDirty;
    }
    if (selectedAiBlock && aiInspectorDraft) {
      return aiPanelDirty;
    }
    return false;
  })();

  const saveVisualEditorChanges = async () => {
    if (proposal) return;
    setError('');
    try {
      await saveSource(rawText);
    } catch (err) {
      setError(err?.message || String(err));
    }
  };

  const requestNavigation = (destination) => {
    if (hasUnsavedChanges) {
      setPendingNavigation(destination);
      return;
    }
    navigate(destination);
  };

  const removeQuestionGroup = (groupId, { skipConfirmation = false } = {}) => {
    if (proposal) return;
    const group = blocks.find((block) => block?.type === 'groupIntro' && block?.groupId === groupId);
    const startLine = group?.sourceMeta?.groupLine;
    const endLine = group?.sourceMeta?.endGroupLine;
    if (!startLine || !endLine) return;

    if (!skipConfirmation && !window.confirm('Remove this question group and every question in it?')) return;

    // Name first: removing a group would otherwise renumber every later group.
    const baseText = nameQuestionsForEdit(rawText);
    const lines = String(baseText || '').split('\n');
    lines.splice(startLine - 1, endLine - startLine + 1);
    const nextText = lines.join('\n');
    recordVisualEdit('removing a question group');
    setRawText(nextText);
    setSandboxUrl('');
    setSelectedPreviewKey('');
    compileText(nextText);
    setNotice('Removed question group.');
    setTimeout(() => setNotice(''), 2400);
  };

  const removeSelectedQuestion = () => {
    if (!selectedQuestionBlock || proposal) return;
    const sourceMeta = selectedQuestionBlock.sourceMeta;
    if (!sourceMeta?.questionLine || !sourceMeta?.endQuestionLine) return;

    const questionsInGroup = blocks.filter((block) => (
      block?.type === 'question' && block?.groupId === selectedQuestionBlock.groupId
    ));
    if (questionsInGroup.length <= 1) {
      if (!window.confirm('This is the only question in its group. Remove the entire question group?')) return;
      removeQuestionGroup(selectedQuestionBlock.groupId, { skipConfirmation: true });
      return;
    }

    if (!window.confirm('Remove this question?')) return;

    // Name first: removing a question would otherwise reletter the rest.
    const baseText = nameQuestionsForEdit(rawText);
    const lines = String(baseText || '').split('\n');
    lines.splice(sourceMeta.questionLine - 1, sourceMeta.endQuestionLine - sourceMeta.questionLine + 1);
    const nextText = lines.join('\n');
    recordVisualEdit('removing a question');
    setRawText(nextText);
    setSandboxUrl('');
    setSelectedPreviewKey('');
    compileText(nextText);
    setNotice('Removed question.');
    setTimeout(() => setNotice(''), 2400);
  };

  const moveSelectedQuestion = (direction) => {
    if (!selectedQuestionBlock || proposal) return;
    const { index, questions } = selectedQuestionMoveState;
    const target = questions[index + direction];
    const sourceMeta = selectedQuestionBlock.sourceMeta;
    const targetMeta = target?.sourceMeta;
    if (!target || !sourceMeta?.questionLine || !sourceMeta?.endQuestionLine
      || !targetMeta?.questionLine || !targetMeta?.endQuestionLine) return;

    const baseText = nameQuestionsForEdit(rawText);
    const nextText = swapSourceRanges(baseText,
      { startLine: sourceMeta.questionLine, endLine: sourceMeta.endQuestionLine },
      { startLine: targetMeta.questionLine, endLine: targetMeta.endQuestionLine },
    );
    if (nextText === baseText) return;

    const parsed = compileText(nextText);
    recordVisualEdit(`moving a question ${direction < 0 ? 'up' : 'down'}`);
    setRawText(nextText);
    setSandboxUrl('');
    selectMovedQuestion(parsed, targetMeta.questionLine);
    setNotice(`Moved question ${direction < 0 ? 'up' : 'down'}.`);
    setTimeout(() => setNotice(''), 1800);
  };

  const moveSelectedQuestionGroup = (direction) => {
    if (!selectedQuestionGroupBlock || proposal) return;
    const { index, groups } = selectedGroupMoveState;
    const target = groups[index + direction];
    const sourceMeta = selectedQuestionGroupBlock.sourceMeta;
    const targetMeta = target?.sourceMeta;
    if (!target || !sourceMeta?.groupLine || !sourceMeta?.endGroupLine
      || !targetMeta?.groupLine || !targetMeta?.endGroupLine) return;

    const baseText = nameQuestionsForEdit(rawText);
    const nextText = swapSourceRanges(baseText,
      { startLine: sourceMeta.groupLine, endLine: sourceMeta.endGroupLine },
      { startLine: targetMeta.groupLine, endLine: targetMeta.endGroupLine },
    );
    if (nextText === baseText) return;

    const parsed = compileText(nextText);
    recordVisualEdit(`moving a question group ${direction < 0 ? 'up' : 'down'}`);
    setRawText(nextText);
    setSandboxUrl('');
    selectMovedQuestionGroup(parsed, targetMeta.groupLine);
    setNotice(`Moved question group ${direction < 0 ? 'up' : 'down'} within this section.`);
    setTimeout(() => setNotice(''), 1800);
  };

  return (
    <Container fluid className="creator-workbench px-3">
      <style>{`
        .creator-workbench { padding-top: 0.75rem; }
        .creator-shell {
          display: grid;
          grid-template-columns: minmax(320px, 410px) minmax(0, 1fr);
          gap: 12px;
          height: calc(100vh - 88px);
          min-height: 620px;
        }
        .creator-left,
        .creator-right {
          border: 1px solid #d9dee3;
          background: #fff;
          min-height: 0;
          display: flex;
          flex-direction: column;
        }
        .creator-panel-header {
          flex: 0 0 auto;
          min-height: 52px;
          padding: 0.75rem;
          border-bottom: 1px solid #e4e7ea;
          background: #f8f9fa;
        }
        .creator-panel-body {
          flex: 1 1 auto;
          min-height: 0;
          overflow: auto;
          padding: 0.75rem;
        }
        .creator-chat-log {
          min-height: 120px;
          max-height: 210px;
          overflow: auto;
          border: 1px solid #e3e6ea;
          background: #fbfbfc;
          padding: 0.5rem;
        }
        .creator-chat-message {
          border-bottom: 1px solid #eceff2;
          padding: 0.35rem 0;
          white-space: pre-wrap;
        }
        .creator-chat-message:last-child { border-bottom: 0; }
        .creator-markup-editor {
          display: block;
          flex: 1 1 auto;
          width: 100%;
          height: 100%;
          font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace;
          min-height: 0;
          resize: none;
          border: 0;
          border-radius: 0;
          line-height: 1.4;
          overflow: auto;
        }
        .creator-source-editor-wrap {
          display: flex;
          width: 100%;
          height: 100%;
          min-height: 0;
          overflow: hidden;
        }
        .creator-source-line-gutter {
          user-select: none;
          flex: 0 0 auto;
          padding: 0.5rem 0.5rem;
          background: #f3f3f3;
          border-right: 1px solid #ddd;
          color: #666;
          font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace;
          font-size: 0.9rem;
          line-height: 1.4;
          text-align: right;
          overflow: hidden;
          min-width: 3.25rem;
        }
        .creator-source-line-gutter div {
          height: 1.4em;
        }
        .creator-preview-surface {
          max-width: 980px;
          margin: 0 auto;
        }
        .creator-insert-slot {
          height: 14px;
          display: flex;
          align-items: center;
          justify-content: center;
          position: relative;
        }
        .creator-insert-slot::before {
          content: '';
          width: 100%;
          border-top: 1px dashed #c8d3df;
        }
        .creator-insert-button {
          position: absolute;
          z-index: 1;
          width: 24px;
          height: 24px;
          padding: 0;
          border-radius: 50%;
          background: #fff;
          display: inline-flex;
          align-items: center;
          justify-content: center;
          opacity: 0;
          transform: scale(0.85);
          transition: opacity 120ms ease, transform 120ms ease;
        }
        .creator-insert-slot:hover .creator-insert-button,
        .creator-insert-slot:focus-within .creator-insert-button {
          opacity: 1;
          transform: scale(1);
        }
        .creator-preview-layout {
          display: grid;
          grid-template-columns: minmax(0, 1fr);
          gap: 12px;
          align-items: start;
        }
        .creator-preview-toolbar {
          display: flex;
          justify-content: flex-end;
          margin-bottom: 0.75rem;
        }
        .creator-preview-inspector {
          border: 1px solid #d9dee3;
          border-radius: 10px;
          background: #fafbfc;
          padding: 0.9rem;
          position: sticky;
          top: 0;
          max-height: calc(100vh - 120px);
          overflow-y: auto;
        }
        @media (min-width: 1180px) {
          .creator-preview-layout {
            grid-template-columns: minmax(0, 1fr) 320px;
          }
        }
        .creator-sandbox-frame {
          width: 100%;
          height: 100%;
          border: 0;
          background: #fff;
        }
        .creator-issues-bar {
          border-top: 1px solid #d9dee3;
          background: #fffaf2;
        }
        .creator-issues-bar[data-severity="error"] {
          background: #fff6f6;
        }
        .creator-issue-item {
          white-space: pre-wrap;
          word-break: break-word;
        }
        @media (max-width: 900px) {
          .creator-shell {
            grid-template-columns: 1fr;
            height: auto;
          }
          .creator-left,
          .creator-right { min-height: 70vh; }
        }
      `}</style>

      <div className="d-flex align-items-center justify-content-between mb-2">
        <div>
          <h3 className="mb-0">{activity?.id ? `Edit: ${currentModeLabel}` : 'Create Activity'}</h3>
          <div className="text-muted small">
            {classInfo?.name || (effectiveClassId ? `Class ${effectiveClassId}` : 'New class activity')}
            {activity?.title ? ` · ${activity.title}` : ''}
            {activity?.source_updated_at
              ? ` · Activity version${activity?.source_revision ? ` ${activity.source_revision}` : ''}: ${formatLocalDateTime(activity.source_updated_at)}`
              : activity?.id ? ' · Activity version: not recorded yet' : ''}
          </div>
        </div>
        <div className="d-flex gap-2">
          {activity?.id ? (
            <Button variant="outline-primary" size="sm" onClick={() => setShowSettings(true)}>
              <GearFill className="me-1" /> Activity settings
            </Button>
          ) : null}
          <Button
            ref={tutorialRefs.classLink}
            variant="outline-secondary"
            size="sm"
            onClick={() => requestNavigation(effectiveClassId ? `/class/${effectiveClassId}` : '/manage-classes')}
          >
            <ArrowLeft className="me-1" /> Class
          </Button>
        </div>
      </div>

      {notice ? <Alert variant="info" className="py-2 mb-2">{notice}</Alert> : null}
      {groupsNotice ? (
        <Alert variant="info" className="py-2 mb-2" dismissible onClose={() => setGroupsNotice('')}>
          {groupsNotice}{' '}
          <Alert.Link as="button" type="button" className="btn btn-link p-0 align-baseline" onClick={() => setShowHistory(true)}>
            Move them to this version
          </Alert.Link>
        </Alert>
      ) : null}
      {error ? <Alert variant="danger" className="py-2 mb-2">{error}</Alert> : null}
      {editLockedByAnotherUser ? (
        <Alert variant="warning" className="py-2 mb-2">
          <strong>Read-only:</strong> {editLease.ownerName || 'Another instructor'} is editing this activity.
          {' '}Their editing lease expires automatically if they leave; then reload this page to begin editing.
        </Alert>
      ) : null}
      {editLease.status === 'error' ? (
        <Alert variant="warning" className="py-2 mb-2">
          Editing protection is unavailable: {editLease.message} Your save will still use revision-conflict protection.
        </Alert>
      ) : null}
      {activity?.id && (
        <Alert variant={isAssignmentDraft ? 'success' : isTestDraft ? 'warning' : 'secondary'} className="py-2 mb-2 d-flex align-items-center gap-2">
          <Badge bg={isAssignmentDraft ? 'success' : isTestDraft ? 'warning' : 'secondary'} text={isTestDraft ? 'dark' : undefined}>
            CURRENT MODE
          </Badge>
          <strong>{currentModeLabel}</strong>
          {isAssignmentDraft ? (
            <span className="small">All milestones are visible; students save drafts and submit the lab once at the end.</span>
          ) : null}
        </Alert>
      )}

      <div className="creator-shell">
        <section className="creator-left">
          <div className="creator-panel-header d-flex align-items-center justify-content-between">
            <div className="fw-semibold"><ChatDots className="me-2" />AI Builder</div>
            {activity?.id ? (
              <div className="d-flex align-items-center gap-2">
                <Badge bg={isAssignmentDraft ? 'success' : isTestDraft ? 'warning' : 'secondary'} text={isTestDraft ? 'dark' : undefined}>
                  {currentModeLabel}
                </Badge>
                <Badge bg="light" text="dark" className="border">Draft #{activity.id}</Badge>
              </div>
            ) : <Badge bg="secondary">Setup</Badge>}
          </div>
          <div className="creator-panel-body">
            {!activity?.id ? (
              <div>
                <Form.Group className="mb-3" ref={tutorialRefs.title}>
                  <Form.Label>Title</Form.Label>
                  <Form.Control
                    value={draft.title}
                    onChange={(event) => handleDraftChange('title', event.target.value)}
                    placeholder="Sorting Warmup"
                    autoFocus
                  />
                </Form.Group>

                <div className="row g-2 mb-3">
                  <div className="col-5">
                    <Form.Group ref={tutorialRefs.minutes}>
                      <Form.Label>Minutes</Form.Label>
                      <Form.Control
                        type="number"
                        min="1"
                        value={draft.duration_minutes}
                        onChange={(event) => handleDraftChange('duration_minutes', event.target.value)}
                      />
                    </Form.Group>
                  </div>
                  <div className="col-7">
                    <Form.Group>
                      <Form.Label>Mode</Form.Label>
                      <Form.Select value={draft.mode} onChange={(event) => handleDraftChange('mode', event.target.value)}>
                        <option value="group">Group</option>
                        <option value="demo">Demo</option>
                        <option value="test">Test</option>
                        <option value="assignment">Assignment</option>
                      </Form.Select>
                      <div className="text-muted small mt-1">
                        Assignment mode is for project-style labs and does not require section structure.
                      </div>
                    </Form.Group>
                  </div>
                </div>

                <Form.Group className="mb-3">
                  <Form.Label>Model</Form.Label>
                  <Form.Select value={draft.selected_model} onChange={(event) => handleDraftChange('selected_model', event.target.value)}>
                    {creatorModelChoices.map((option) => (
                      <option key={option.value} value={option.value}>{option.label}</option>
                    ))}
                  </Form.Select>
                </Form.Group>

                {!isSectionlessDraft ? (
                  <>
                    <Form.Group className="mb-3">
                      <Form.Label>Sections</Form.Label>
                      <div className="d-grid gap-1">
                        {majorSectionOptions.map((sectionName) => (
                          <Form.Check
                            key={sectionName}
                            type="checkbox"
                            id={`creator-section-${sectionName.replace(/\s+/g, '-').toLowerCase()}`}
                            label={sectionName}
                            checked={draft.major_sections.includes(sectionName)}
                            onChange={() => toggleMajorSection(sectionName)}
                          />
                        ))}
                      </div>
                    </Form.Group>

                    <div className="border rounded p-2 mb-3">
                      <Form.Check
                        type="checkbox"
                        id="creator-add-section-timers"
                        label="Add timers to sections"
                        checked={advancedDraft.include_timing}
                        onChange={(event) => setAdvancedDraft((prev) => ({
                          ...prev,
                          include_timing: event.target.checked,
                          timed_section_minutes: event.target.checked
                            ? allocateTimedSectionMinutes(draft.major_sections, draft.duration_minutes)
                            : prev.timed_section_minutes,
                        }))}
                      />
                      <div className="text-muted small mt-1">
                        Each timer is shared by the question groups in its section.
                      </div>
                      {advancedDraft.include_timing ? (
                        <div className="d-grid gap-2 mt-2">
                          {draft.major_sections.map((sectionName) => (
                            <div className="d-flex align-items-center gap-2" key={sectionName}>
                              <Form.Label className="mb-0 flex-grow-1" htmlFor={`create-timed-section-${sectionName.replace(/\s+/g, '-').toLowerCase()}`}>
                                {sectionName}
                              </Form.Label>
                              <Form.Control
                                id={`create-timed-section-${sectionName.replace(/\s+/g, '-').toLowerCase()}`}
                                type="number"
                                min="1"
                                step="1"
                                aria-label={`${sectionName} minutes`}
                                style={{ width: '5.5rem' }}
                                value={advancedDraft.timed_section_minutes?.[sectionName] || ''}
                                onChange={(event) => setAdvancedDraft((prev) => ({
                                  ...prev,
                                  timed_section_minutes: {
                                    ...prev.timed_section_minutes,
                                    [sectionName]: event.target.value,
                                  },
                                }))}
                              />
                              <span className="text-muted small">min</span>
                            </div>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  </>
                ) : null}

                <div className="row g-2 mb-2">
                  <div className="col-6">
                    <Form.Group controlId="draft-language">
                      <Form.Label>Language</Form.Label>
                      <Form.Control
                        value={advancedDraft.language}
                        placeholder={defaultLanguage}
                        onChange={(event) => setAdvancedDraft((prev) => ({ ...prev, language: event.target.value }))}
                      />
                    </Form.Group>
                  </div>
                  <div className="col-6">
                    <Form.Group controlId="draft-difficulty">
                      <Form.Label>Difficulty</Form.Label>
                      <Form.Select
                        value={advancedDraft.difficulty}
                        onChange={(event) => setAdvancedDraft((prev) => ({ ...prev, difficulty: event.target.value }))}
                      >
                        <option value="easy">Easy</option>
                        <option value="medium">Medium</option>
                        <option value="challenging">Challenging</option>
                      </Form.Select>
                    </Form.Group>
                  </div>
                </div>
                <Form.Check
                  className="mb-3"
                  type="checkbox"
                  id="draft-include-info"
                  label="Include info boxes"
                  checked={advancedDraft.include_info}
                  onChange={(event) => setAdvancedDraft((prev) => ({ ...prev, include_info: event.target.checked }))}
                />

                <Form.Group className="mb-3" ref={tutorialRefs.brief}>
                  <Form.Label>Activity Description</Form.Label>
                  <Form.Control
                    as="textarea"
                    rows={8}
                    value={draft.description}
                    onChange={(event) => handleDraftChange('description', event.target.value)}
                  />
                </Form.Group>

                <div className="d-flex flex-wrap gap-2">
                  <Button variant="success" onClick={() => createDraft()} disabled={createBusy || !classId}>
                    {createBusy ? <Spinner animation="border" size="sm" className="me-2" /> : <Stars className="me-2" />}
                    Create Draft
                  </Button>
                  <Button variant="outline-primary" onClick={createBlankActivity} disabled={createBusy || !classId}>
                    {createBusy ? <Spinner animation="border" size="sm" className="me-2" /> : <PencilSquare className="me-2" />}
                    Create Blank — No AI
                  </Button>
                  {isAssignmentDraft ? (
                    <Button variant="outline-success" onClick={() => createDraft({ useLabBoilerplate: true })} disabled={createBusy || !classId}>
                      {createBusy ? <Spinner animation="border" size="sm" className="me-2" /> : <PlusLg className="me-2" />}
                      Create Lab Boilerplate
                    </Button>
                  ) : null}
                </div>
                <div className="text-muted small mt-2">
                  <strong>Create Blank — No AI</strong> creates a local activity immediately, then opens Source so you can paste markup. It does not send a generation request.
                </div>
                {isAssignmentDraft ? (
                  <div className="text-muted small mt-2">
                    This creates a ready-to-edit sample lab without requiring a title or AI brief. It includes every supported lab building block.
                  </div>
                ) : null}
              </div>
            ) : (
              <div className="d-flex flex-column gap-3">
                <div className="creator-chat-log">
                  {messages.length ? messages.map((message, index) => (
                    <div className="creator-chat-message" key={`${message.role}-${index}`}>
                      <div className="small text-muted text-uppercase">{message.role === 'user' ? 'You' : 'AI'}</div>
                      <div>{message.text}</div>
                    </div>
                  )) : <div className="text-muted small">Nothing revised yet.</div>}
                </div>

                {proposal ? (
                  <Alert variant={hasProposalErrors ? 'danger' : 'warning'} className="mb-0">
                    <div className="fw-semibold mb-2">Pending proposal</div>
                    {proposal.summary?.length ? (
                      <ul className="mb-2 ps-3">
                        {proposal.summary.map((item, index) => <li key={`summary-${index}`}>{item}</li>)}
                      </ul>
                    ) : null}
                    {proposal.warnings?.length ? (
                      <div className="small mb-2">
                        {proposal.warnings.map((item, index) => <div key={`warning-${index}`}>{item}</div>)}
                      </div>
                    ) : null}
                    {hasProposalErrors ? (
                      <div className="small mb-2">Resolve parser errors before accepting this proposal.</div>
                    ) : null}
                    <div className="d-flex gap-2">
                      <Button size="sm" variant="success" onClick={acceptProposal} disabled={saveBusy || hasProposalErrors}>
                        <Check2 className="me-1" /> Accept
                      </Button>
                      <Button size="sm" variant="outline-secondary" onClick={() => setProposal(null)} disabled={saveBusy}>
                        <X className="me-1" /> Reject
                      </Button>
                    </div>
                  </Alert>
                ) : null}

                <Form.Group>
                  <Form.Label>Model for question revisions</Form.Label>
                  <Form.Select
                    value={draft.selected_model}
                    onChange={(event) => handleDraftChange('selected_model', event.target.value)}
                    disabled={revisionBusy || !!proposal}
                  >
                    {creatorModelChoices.map((option) => (
                      <option key={option.value} value={option.value}>{option.label}</option>
                    ))}
                  </Form.Select>
                </Form.Group>

                <div ref={tutorialRefs.revision} className="d-flex flex-column gap-2">
                  <div className="fw-semibold">Revise the whole activity with an LLM</div>
                  <div className="text-muted small">
                    Copy the activity together with a syntax briefing, work on it in whichever
                    LLM you prefer, then paste the result back here. Nothing is written to the
                    activity until you have seen what the revision removes.
                  </div>
                  <div className="d-flex flex-wrap gap-2">
                    <Button variant="primary" onClick={copyForLlm} disabled={!!proposal || !rawText.trim()}>
                      <Stars className="me-2" /> Copy for LLM
                    </Button>
                    <Button
                      variant="outline-secondary"
                      onClick={duplicateActivity}
                      disabled={revisionBusy || !!proposal || !activity?.id}
                    >
                      {revisionBusy ? <Spinner animation="border" size="sm" className="me-2" /> : <PlusLg className="me-2" />}
                      Duplicate First
                    </Button>
                  </div>
                  <div className="text-muted small">
                    <strong>Duplicate First</strong> makes a copy in this class and opens it, so a
                    big rewrite can be tried and test-run without touching the activity students
                    are using.
                  </div>
                  {copyNotice ? <div className="small text-success">{copyNotice}</div> : null}
                  <Form.Control
                    as="textarea"
                    rows={5}
                    placeholder="Paste the revised activity back here. Surrounding chatter and code fences are stripped automatically."
                    value={pastedRevision}
                    onChange={(event) => setPastedRevision(event.target.value)}
                    disabled={!!proposal}
                  />
                  <Button
                    variant="success"
                    onClick={reviewPastedRevision}
                    disabled={!!proposal || !pastedRevision.trim()}
                  >
                    <Check2 className="me-2" /> Review Pasted Revision
                  </Button>
                </div>
              </div>
            )}
          </div>
        </section>

        <section className="creator-right">
          <div className="creator-panel-header d-flex align-items-center justify-content-between gap-2">
            <div className="d-flex align-items-center gap-2">
              <ButtonGroup size="sm">
                <Button variant={rightMode === 'preview' ? 'primary' : 'outline-primary'} onClick={() => selectRightMode('preview')}>
                  <Eye className="me-1" /> Visual Editor
                </Button>
                <Button variant={rightMode === 'edit' ? 'primary' : 'outline-primary'} onClick={() => selectRightMode('edit')}>
                  <PencilSquare className="me-1" /> Source
                </Button>
                {!isTestDraft ? (
                  <Button
                    ref={tutorialRefs.sandbox}
                    variant={rightMode === 'sandbox' ? 'primary' : 'outline-primary'}
                    onClick={() => selectRightMode('sandbox')}
                    disabled={!activity?.id || !!proposal || sandboxBusy}
                  >
                    {sandboxBusy ? <Spinner animation="border" size="sm" className="me-1" /> : <PlayCircle className="me-1" />}
                    Sandbox
                  </Button>
                ) : null}
                {isTestDraft ? (
                  <Button
                    variant={rightMode === 'test-run' ? 'primary' : 'outline-primary'}
                    onClick={() => selectRightMode('test-run')}
                    disabled={!activity?.id || !!proposal || sandboxBusy}
                  >
                    {sandboxBusy ? <Spinner animation="border" size="sm" className="me-1" /> : <PlayCircle className="me-1" />}
                    Test Run
                  </Button>
                ) : null}
              </ButtonGroup>
              <Button
                size="sm"
                variant="outline-secondary"
                onClick={undoVisualEdit}
                disabled={!visualUndoStack.length || !!proposal || editLockedByAnotherUser}
                title={visualUndoStack.length ? `Undo ${visualUndoStack.at(-1)?.label}` : 'Nothing to undo'}
              >
                <ArrowCounterclockwise className="me-1" /> Undo
              </Button>
              <Button
                size="sm"
                variant="outline-success"
                onClick={() => setTrialOpen(true)}
                disabled={!rawText.trim() || !!proposal}
                title="Answer every question correctly, run the code, and grade it. Uses the text in the editor; nothing is saved."
              >
                <PlayCircle className="me-1" /> Trial Run
              </Button>
              {isAssignmentDraft ? (
                <Button
                  size="sm"
                  variant="outline-success"
                  onClick={loadLabBoilerplate}
                  disabled={!activity?.id || !!proposal || editLockedByAnotherUser}
                  title="Replace the current source in the editor with the comprehensive lab example"
                >
                  <PlusLg className="me-1" /> Lab Boilerplate
                </Button>
              ) : null}
              {proposal ? <Badge bg="warning" text="dark">Proposal</Badge> : null}
              {activeIssues.length ? <Badge bg={activeIssues.some((issue) => issue.severity === 'error') ? 'danger' : 'warning'}>{activeIssues.length} issue{activeIssues.length === 1 ? '' : 's'}</Badge> : <Badge bg="success">Clean</Badge>}
              {activity?.id ? (
                <Badge bg={hasUnsavedChanges ? 'warning' : 'secondary'} text={hasUnsavedChanges ? 'dark' : undefined}>
                  {hasUnsavedChanges ? 'Unsaved browser changes' : 'Saved'}
                </Badge>
              ) : null}
            </div>
            <div className="d-flex gap-2">
              {activity?.id && !isDemoCreator ? (
                <Button size="sm" variant="outline-secondary" onClick={() => setShowHistory(true)} title="Every saved version of this activity">
                  <ClockHistory className="me-1" /> History
                </Button>
              ) : null}
              {activity?.sheet_url ? (
                <Button size="sm" variant="outline-secondary" onClick={openRemoteSync} disabled={!!proposal || editLockedByAnotherUser}>
                  Remote Copy
                </Button>
              ) : null}
              <Button
                size="sm"
                variant="primary"
                disabled={!hasPendingPanelChanges || !!proposal || editLockedByAnotherUser || multipleChoiceValidation.errors.length > 0}
                onClick={trySelectedPanelChanges}
                title="Rebuild the selected component safely in this browser without saving to the database"
              >
                Try Changes
              </Button>
              <Button
                size="sm"
                variant="success"
                onClick={saveVisualEditorChanges}
                disabled={isDemoCreator || !activity?.id || saveBusy || !!proposal || editLockedByAnotherUser || !hasUnsavedChanges}
                title={hasMarkupErrors && firstMarkupError
                  ? `Save will explain the markup error at line ${firstMarkupError.line}.`
                  : 'Save this activity to the database'}
              >
                {saveBusy ? <Spinner animation="border" size="sm" className="me-1" /> : <Save className="me-1" />}
                Save
              </Button>
            </div>
          </div>
          <TrialRunModal
            show={trialOpen}
            onHide={() => setTrialOpen(false)}
            sourceText={rawText}
            features={runtimeFeatures}
            onFixQuestion={proposal || editLockedByAnotherUser ? null : fixQuestionFromTrial}
          />
          {isDemoCreator ? (
            <div className="px-3 py-2 border-top bg-light text-muted small">
              Creator demo mode: Save is disabled. Model choices are limited to the demo set.
            </div>
          ) : null}

          <div className="creator-panel-body p-0">
            {rightMode === 'preview' ? (
              <div className="p-3">
                {!activity?.id && !activeText ? (
                  <Alert variant="secondary" className="mb-0">Create a draft to edit it visually here.</Alert>
                ) : (
                  <>
                    <div className="creator-preview-toolbar">
                      <Button
                        size="sm"
                        variant={showPreviewInspector ? 'outline-secondary' : 'outline-primary'}
                        onClick={() => setShowPreviewInspector((prev) => !prev)}
                      >
                        {showPreviewInspector ? 'Hide Panel' : 'Show Panel'}
                      </Button>
                    </div>
                    <div className="creator-preview-layout">
                    <div className="creator-preview-surface">{renderedActivity}</div>
                    {showPreviewInspector ? (
                      <aside className="creator-preview-inspector">
                        <div className="d-flex align-items-start justify-content-between gap-2 mb-2">
                          <div className="fw-semibold">
                            {selectedAiBlock ? 'AI Panel' : (selectedQuestionGroupBlock ? 'Question Group Panel' : 'Question Panel')}
                          </div>
                          <Button
                            size="sm"
                            variant="link"
                            className="p-0 text-muted"
                            onClick={() => setShowPreviewInspector(false)}
                            aria-label="Hide question panel"
                          >
                            <X />
                          </Button>
                        </div>
                        {(selectedQuestionBlock || selectedQuestionGroupBlock || selectedAiBlock) ? (
                          <div className="border rounded bg-light p-2 mb-3">
                            <div className="small text-muted">
                              {hasPendingPanelChanges ? 'Panel changes are ready to try in this browser.' : 'Change a field to enable Try Changes.'}
                            </div>
                            <div className="small text-muted mt-1">Try Changes updates only this browser. Use the green Save button to write the activity to the database.</div>
                          </div>
                        ) : null}
                        {selectedQuestionGroupBlock ? (
                          <>
                            <div className="text-muted small mb-3 d-flex flex-wrap align-items-center gap-2">
                              <span>Group {selectedQuestionGroupBlock.groupId}</span>
                            </div>

                            <Form.Group className="mb-3">
                              <Form.Label>Group Title</Form.Label>
                              <Form.Control
                                value={questionGroupInspectorDraft?.title || ''}
                                disabled={!questionGroupInspectorDraft || !!proposal}
                                onChange={(event) => setQuestionGroupInspectorDraft((prev) => ({ ...(prev || {}), title: event.target.value }))}
                              />
                              <SettingNote tag="questiongroup">Students see it above the questions.</SettingNote>
                            </Form.Group>

                            <div className="border-top pt-3 mb-3">
                              <Form.Check
                                className="mb-2"
                                type="checkbox"
                                id="question-group-section-timer"
                                label="Add a section timer"
                                checked={questionGroupInspectorDraft?.sectionTimerEnabled === true}
                                disabled={!questionGroupInspectorDraft || !!proposal}
                                onChange={(event) => setQuestionGroupInspectorDraft((prev) => ({
                                  ...(prev || {}),
                                  sectionTimerEnabled: event.target.checked,
                                  sectionMinutes: event.target.checked && !prev?.sectionMinutes ? '10' : prev?.sectionMinutes,
                                }))}
                              />
                              {questionGroupInspectorDraft?.sectionTimerEnabled ? (
                                <Form.Group>
                                  <Form.Label className="small">Section timer (minutes)</Form.Label>
                                  <Form.Control
                                    type="number"
                                    min="1"
                                    step="1"
                                    value={questionGroupInspectorDraft?.sectionMinutes || ''}
                                    disabled={!questionGroupInspectorDraft || !!proposal}
                                    onChange={(event) => setQuestionGroupInspectorDraft((prev) => ({ ...(prev || {}), sectionMinutes: event.target.value }))}
                                  />
                                </Form.Group>
                              ) : null}
                              <SettingNote tag="section{Title}{minutes}">
                                The time belongs to the section, and its question groups share it. In a group activity it
                                decides when a group may go on. Default: five minutes for each question group.
                              </SettingNote>
                            </div>

                            <div className="d-flex gap-2">
                              <Button
                                size="sm"
                                variant="outline-secondary"
                                onClick={() => {
                                  setQuestionGroupInspectorDraftState(buildQuestionGroupInspectorDraft(selectedQuestionGroupBlock, rawText));
                                  setQuestionGroupPanelDirty(false);
                                }}
                                disabled={!selectedQuestionGroupBlock}
                              >
                                Reset
                              </Button>
                            </div>

                            <div className="border-top mt-3 pt-3">
                              <div className="text-muted small mb-2">Reorder within this section</div>
                              <div className="d-flex gap-2">
                                <Button
                                  size="sm"
                                  variant="outline-secondary"
                                  disabled={!!proposal || selectedGroupMoveState.index <= 0}
                                  onClick={() => moveSelectedQuestionGroup(-1)}
                                >
                                  <ArrowUp className="me-1" /> Move Up
                                </Button>
                                <Button
                                  size="sm"
                                  variant="outline-secondary"
                                  disabled={!!proposal || selectedGroupMoveState.index < 0 || selectedGroupMoveState.index >= selectedGroupMoveState.groups.length - 1}
                                  onClick={() => moveSelectedQuestionGroup(1)}
                                >
                                  <ArrowDown className="me-1" /> Move Down
                                </Button>
                              </div>
                            </div>

                            {selectedQuestionCodeBlock ? (
                              <div className="border-top mt-3 pt-3">
                                <div className="fw-semibold mb-2">{selectedQuestionCodeBlock.label} Starter Code</div>
                                <Form.Control
                                  as="textarea"
                                  rows={10}
                                  value={starterCodeDraft}
                                  spellCheck={false}
                                  disabled={!!proposal}
                                  className="creator-question-code-editor"
                                  onChange={(event) => setStarterCodeDraft(event.target.value)}
                                />
                                <Button size="sm" className="mt-2" variant="outline-primary" disabled={!!proposal} onClick={applyStarterCodeChanges}>
                                  Try Code Changes
                                </Button>
                              </div>
                            ) : null}

                            <div className="border-top mt-3 pt-3">
                              <Button
                                size="sm"
                                variant="outline-danger"
                                disabled={!!proposal}
                                onClick={() => removeQuestionGroup(selectedQuestionGroupBlock.groupId)}
                              >
                                <Trash className="me-1" /> Remove Question Group
                              </Button>
                            </div>
                          </>
                        ) : !selectedQuestionBlock ? (
                          !selectedAiBlock ? (
                            <div className="text-muted small">
                              Click a question or AI block in the Visual Editor to inspect and refine it without editing raw source.
                            </div>
                          ) : (
                            <>
                              <div className="text-muted small mb-3">
                                AI learning tool · group {selectedAiBlock.groupId}
                                {selectedAiBlock.parentQuestionId ? ` · legacy question ${selectedAiBlock.parentQuestionId}` : ''}
                              </div>

                              <Form.Group className="mb-3">
                                <Form.Label>Mode</Form.Label>
                                <Form.Select
                                  value={aiInspectorDraft?.mode || 'explain'}
                                  disabled={!aiInspectorDraft || !!proposal}
                                  onChange={(event) => setAiInspectorDraft((prev) => ({ ...(prev || {}), mode: event.target.value }))}
                                >
                                  <option value="explain">Explain</option>
                                  <option value="critique">Critique</option>
                                  <option value="testgen">Testgen</option>
                                  <option value="generate">Generate</option>
                                </Form.Select>
                                <div className="border rounded bg-light p-2 mt-2">
                                  <div className="small fw-semibold mb-1">Mode guide</div>
                                  <div className="d-flex flex-column gap-2">
                                    {INLINE_AI_MODE_GUIDE.map((entry) => (
                                      <div
                                        key={entry.value}
                                        className={`d-flex align-items-start gap-2 small ${aiInspectorDraft?.mode === entry.value ? 'fw-semibold' : ''}`}
                                      >
                                        <Badge bg={aiInspectorDraft?.mode === entry.value ? 'primary' : 'light'} text={aiInspectorDraft?.mode === entry.value ? undefined : 'dark'} className="border">
                                          {entry.label}
                                        </Badge>
                                        <span className="text-muted">{entry.description}</span>
                                      </div>
                                    ))}
                                  </div>
                                </div>
                              </Form.Group>

                              <Form.Group className="mb-3">
                                <Form.Label>AI Model</Form.Label>
                                <Form.Select
                                  value={aiInspectorDraft?.model || ''}
                                  disabled={!aiInspectorDraft || !!proposal}
                                  onChange={(event) => setAiInspectorDraft((prev) => ({ ...(prev || {}), model: event.target.value }))}
                                >
                                  {modelMenuOptions(runtimeModels.aiBlock, aiInspectorDraft?.model).map((option) => (
                                    <option key={option.value} value={option.value}>{option.label}</option>
                                  ))}
                                </Form.Select>
                                <div className="text-muted small mt-1">Used only for this AI interaction.</div>
                              </Form.Group>

                              <Form.Group className="mb-3">
                                <Form.Label>Title</Form.Label>
                                <Form.Control
                                  value={aiInspectorDraft?.title || ''}
                                  disabled={!aiInspectorDraft || !!proposal}
                                  onChange={(event) => setAiInspectorDraft((prev) => ({ ...(prev || {}), title: event.target.value }))}
                                />
                              </Form.Group>

                              <Form.Group className="mb-3">
                                <Form.Label>Student Prompt</Form.Label>
                                <Form.Control
                                  as="textarea"
                                  rows={4}
                                  value={aiInspectorDraft?.prompt || ''}
                                  disabled={!aiInspectorDraft || !!proposal}
                                  onChange={(event) => setAiInspectorDraft((prev) => ({ ...(prev || {}), prompt: event.target.value }))}
                                />
                              </Form.Group>

                              <Form.Group className="mb-3">
                                <Form.Label>Guardrail</Form.Label>
                                <Form.Control
                                  as="textarea"
                                  rows={4}
                                  value={aiInspectorDraft?.guardrail || ''}
                                  disabled={!aiInspectorDraft || !!proposal}
                                  onChange={(event) => setAiInspectorDraft((prev) => ({ ...(prev || {}), guardrail: event.target.value }))}
                                />
                              </Form.Group>

                              <Form.Group className="mb-3">
                                <Form.Label>Context Sources</Form.Label>
                                <Form.Control
                                  value={aiInspectorDraft?.contextSources || ''}
                                  placeholder="current-question,current-code,student-response"
                                  disabled={!aiInspectorDraft || !!proposal}
                                  onChange={(event) => setAiInspectorDraft((prev) => ({ ...(prev || {}), contextSources: event.target.value }))}
                                />
                                {!selectedAiBlock?.sourceMeta?.contextLine ? (
                                  <div className="text-muted small mt-1">Applying will add a new `\\aicontext` line to this AI block.</div>
                                ) : null}
                              </Form.Group>

                              <Form.Group className="mb-3">
                                <Form.Label>Input Rows</Form.Label>
                                <Form.Control
                                  type="number"
                                  min="2"
                                  value={aiInspectorDraft?.inputRows || 4}
                                  disabled={!aiInspectorDraft || !!proposal}
                                  onChange={(event) => setAiInspectorDraft((prev) => ({ ...(prev || {}), inputRows: event.target.value }))}
                                />
                              </Form.Group>

                              <div className="d-flex gap-2">
                                <Button
                                  size="sm"
                                  variant="outline-secondary"
                                  onClick={() => {
                                    setAiInspectorDraftState(buildAiInspectorDraft(selectedAiBlock));
                                    setAiPanelDirty(false);
                                  }}
                                  disabled={!selectedAiBlock}
                                >
                                  Reset
                                </Button>
                              </div>

                              <div className="text-muted small mt-3">
                                This phase adds the authoring shell for `\\ai` blocks in the Visual Editor. Live AI execution comes next.
                              </div>
                            </>
                          )
                        ) : (
                          <>
                            <div className="text-muted small mb-3">
                              {selectedQuestionBlock.label} · group {selectedQuestionBlock.groupId}
                            </div>

                            <div className="d-flex flex-wrap gap-2 mb-3">
                              <Button
                                size="sm"
                                variant="outline-success"
                                disabled={!activity?.id || !!proposal || sandboxBusy}
                                onClick={openCreatorTestRun}
                              >
                                {sandboxBusy ? <Spinner animation="border" size="sm" className="me-1" /> : <PlayCircle className="me-1" />}
                                Open Test Run
                              </Button>
                            </div>
                            <div className="text-muted small mb-3">
                              Opens a creator-only test run for this question so you can check grading behavior and refine the rubric below.
                            </div>

                            {selectedQuestionBlock?.scores ? (
                              <div className="border rounded bg-light p-2 mb-3">
                                <div className="fw-semibold small mb-1">Current scoring</div>
                                <div className="d-flex flex-wrap gap-2 small">
                                  {[
                                    ['response', 'Written'],
                                    ['code', 'Code'],
                                    ['output', 'Output'],
                                  ].map(([key, label]) => {
                                    const score = selectedQuestionBlock?.scores?.[key];
                                    if (!score || !Number.isFinite(Number(score.points))) return null;
                                    const points = Number(score.points);
                                    return (
                                      <span key={`score-summary-${key}`} className="badge bg-light text-muted border">
                                        {label}: {points} pt{points !== 1 ? 's' : ''}
                                      </span>
                                    );
                                  })}
                                </div>
                              </div>
                            ) : null}

                            <Form.Group className="mb-3">
                              <Form.Label>Question Text</Form.Label>
                              <Form.Control
                                as="textarea"
                                rows={4}
                                value={questionInspectorDraft?.prompt || ''}
                                disabled={!questionInspectorDraft || !!proposal}
                                onChange={(event) => setQuestionInspectorDraft((prev) => ({ ...(prev || {}), prompt: event.target.value }))}
                              />
                            </Form.Group>

                            <Form.Group className="mb-3">
                              <Form.Label>Sample Answer</Form.Label>
                              <Form.Control
                                as="textarea"
                                rows={3}
                                value={questionInspectorDraft?.sampleResponse || ''}
                                disabled={!questionInspectorDraft || !!proposal}
                                onChange={(event) => setQuestionInspectorDraft((prev) => ({ ...(prev || {}), sampleResponse: event.target.value }))}
                              />
                              <SettingNote tag="sampleresponses">A good answer. The AI looks for its main ideas. Students can open it in the review. Default: not set.</SettingNote>
                            </Form.Group>

                            <Form.Group className="mb-3">
                              <Form.Label>Feedback Guidance</Form.Label>
                              <Form.Control
                                as="textarea"
                                rows={3}
                                value={questionInspectorDraft?.feedbackPrompt || ''}
                                disabled={!questionInspectorDraft || !!proposal}
                                onChange={(event) => setQuestionInspectorDraft((prev) => ({ ...(prev || {}), feedbackPrompt: event.target.value }))}
                              />
                              <SettingNote tag="feedbackprompt">Name the ideas that matter most, or write none to keep the AI out of this question. Default: not set.</SettingNote>
                            </Form.Group>

                            <Form.Group className="mb-3">
                              <Form.Label>Follow-up Prompt</Form.Label>
                              <Form.Control
                                as="textarea"
                                rows={3}
                                value={questionInspectorDraft?.followupPrompt || ''}
                                disabled={!questionInspectorDraft || !!proposal}
                                onChange={(event) => setQuestionInspectorDraft((prev) => ({ ...(prev || {}), followupPrompt: event.target.value }))}
                              />
                              <SettingNote tag="followupprompt">A question the AI may ask next, or none to keep the AI out of this question. Default: not set.</SettingNote>
                            </Form.Group>

                            <Form.Group className="mb-3">
                              <Form.Label>Question Type (research)</Form.Label>
                              <Form.Select
                                value={questionInspectorDraft?.questionType || ''}
                                disabled={!questionInspectorDraft || !!proposal}
                                onChange={(event) => setQuestionInspectorDraft((prev) => ({ ...(prev || {}), questionType: event.target.value }))}
                              >
                                <option value="">Not set</option>
                                {QUESTION_TYPE_OPTIONS.map(([value, label]) => (
                                  <option key={value} value={value}>{label}</option>
                                ))}
                              </Form.Select>
                              <SettingNote tag="questiontype">Used only by Research Statistics; students never see it.</SettingNote>
                            </Form.Group>

                            <Form.Group className="mb-3" controlId="question-thinking">
                              <Form.Label>Kind of Thinking (research)</Form.Label>
                              <Form.Select
                                value={questionInspectorDraft?.cognitiveTag || ''}
                                disabled={!questionInspectorDraft || !!proposal}
                                onChange={(event) => setQuestionInspectorDraft((prev) => ({ ...(prev || {}), cognitiveTag: event.target.value }))}
                              >
                                <option value="">Not set</option>
                                {COGNITIVE_TAG_OPTIONS.map(([value, label]) => (
                                  <option key={value} value={value}>{label}</option>
                                ))}
                              </Form.Select>
                              <SettingNote tag="cognitivetag">Used only by Research Statistics; students never see it.</SettingNote>
                            </Form.Group>

                            {normalizedDraftMode === 'group' ? (
                              <div className="border-top pt-3 mb-3">
                                <div className="fw-semibold mb-1">Feedback</div>
                                <div className="text-muted small mb-2">
                                  Questions in a group are checked together, so these two count for the whole question group.
                                </div>
                                <Form.Group className="mb-3" controlId="question-praise">
                                  <Form.Label>Praise well-reasoned answers</Form.Label>
                                  <Form.Select
                                    value={questionAiMode.praise}
                                    disabled={!questionInspectorDraft || !!proposal}
                                    onChange={(event) => setQuestionInspectorDraft((prev) => ({ ...(prev || {}), aiMode: writeAiMode(prev?.aiMode, { praise: event.target.value }) }))}
                                  >
                                    <option value="">Same as the activity ({activityAiMode.praise === 'off' ? 'off' : 'on'})</option>
                                    <option value="on">On</option>
                                    <option value="off">Off</option>
                                  </Form.Select>
                                  <SettingNote tag={`aimode{${questionAiMode.praise === 'off' ? 'no-positive' : 'positive'}}`}>
                                    One short sentence about what was good.
                                  </SettingNote>
                                </Form.Group>
                                <Form.Check
                                  type="switch"
                                  id="question-lenient"
                                  label="Lighter check"
                                  checked={questionAiMode.lenient || activityAiMode.lenient}
                                  disabled={!questionInspectorDraft || !!proposal || activityAiMode.lenient}
                                  onChange={(event) => setQuestionInspectorDraft((prev) => ({ ...(prev || {}), aiMode: writeAiMode(prev?.aiMode, { lenient: event.target.checked }) }))}
                                />
                                <SettingNote tag="aimode{lenient}">
                                  {activityAiMode.lenient
                                    ? 'Already on for the whole activity.'
                                    : 'Only the most central idea is needed. Default: off.'}
                                </SettingNote>
                              </div>
                            ) : null}

                            <div className="border-top mt-3 pt-3 mb-3">
                              <div className="fw-semibold mb-2">Scoring Rubric</div>
                              <div className="text-muted small mb-3">
                                These score bands are used when the question is graded in test mode. Edit them here to tune the grading for this question. Leave points blank or set them to 0 to remove a band.
                              </div>

                              {[
                                ['response', 'Written response', 'responseScorePoints', 'responseScoreInstructions'],
                                ['code', 'Code', 'codeScorePoints', 'codeScoreInstructions'],
                                ['output', 'Output', 'outputScorePoints', 'outputScoreInstructions'],
                              ].map(([type, label, pointsKey, instructionsKey]) => (
                                <div key={`rubric-${type}`} className="border rounded p-2 mb-2">
                                  <div className="fw-semibold mb-2">{label}</div>
                                  <Form.Group className="mb-2">
                                    <Form.Label className="small mb-1">Points</Form.Label>
                                    <Form.Control
                                      type="number"
                                      min="0"
                                      step="1"
                                      value={questionInspectorDraft?.[pointsKey] ?? ''}
                                      disabled={!questionInspectorDraft || !!proposal}
                                      onChange={(event) => setQuestionInspectorDraft((prev) => ({
                                        ...(prev || {}),
                                        [pointsKey]: event.target.value,
                                      }))}
                                    />
                                  </Form.Group>
                                  <Form.Group>
                                    <Form.Label className="small mb-1">Rubric notes</Form.Label>
                                    <Form.Control
                                      as="textarea"
                                      rows={2}
                                      value={questionInspectorDraft?.[instructionsKey] || ''}
                                      disabled={!questionInspectorDraft || !!proposal}
                                      onChange={(event) => setQuestionInspectorDraft((prev) => ({
                                        ...(prev || {}),
                                        [instructionsKey]: event.target.value,
                                      }))}
                                    />
                                  </Form.Group>
                                </div>
                              ))}
                            </div>

                            <Form.Group className="mb-3">
                              <Form.Check
                                type="switch"
                                id="question-multiple-choice"
                                label="Multiple-choice response"
                                checked={!!questionInspectorDraft?.multipleChoiceEnabled}
                                disabled={!questionInspectorDraft || !!proposal}
                                onChange={(event) => setQuestionInspectorDraft((prev) => ({
                                  ...(prev || {}),
                                  multipleChoiceEnabled: event.target.checked,
                                  responseLines: event.target.checked ? '' : prev?.responseLines,
                                }))}
                              />
                              <div className="text-muted small mt-1">
                                Choose single-select for one answer or multi-select for survey checkboxes.
                              </div>
                            </Form.Group>

                            {questionInspectorDraft?.multipleChoiceEnabled ? (
                              <div className="border rounded p-2 mb-3 bg-light">
                                <Form.Group className="mb-3">
                                  <Form.Label>Selection type</Form.Label>
                                  <Form.Select
                                    value={questionInspectorDraft?.multipleChoiceSelectionMode || 'single'}
                                    disabled={!!proposal}
                                    onChange={(event) => setQuestionInspectorDraft((prev) => ({
                                      ...(prev || {}),
                                      multipleChoiceSelectionMode: event.target.value,
                                      multipleChoiceAnswer: event.target.value === 'multiple' ? '' : prev?.multipleChoiceAnswer,
                                      multipleChoiceChoices: (prev?.multipleChoiceChoices || []).map((choice) => (
                                        event.target.value === 'multiple' ? { ...choice, points: null } : choice
                                      )),
                                    }))}
                                  >
                                    <option value="single">Choose one answer</option>
                                    <option value="multiple">Select all that apply (survey)</option>
                                  </Form.Select>
                                </Form.Group>
                                {questionInspectorDraft?.multipleChoiceSelectionMode !== 'multiple' ? (
                                <Form.Group className="mb-2">
                                  <Form.Label>Legacy Answer Key <span className="text-muted small">(optional; leave blank for surveys or choice-level scoring)</span></Form.Label>
                                  <Form.Control
                                    value={questionInspectorDraft?.multipleChoiceAnswer || ''}
                                    disabled={!!proposal}
                                    onChange={(event) => setQuestionInspectorDraft((prev) => ({
                                      ...(prev || {}),
                                      multipleChoiceAnswer: event.target.value,
                                    }))}
                                  />
                                </Form.Group>
                                ) : null}
                                <Form.Label className="mb-1">Choices</Form.Label>
                                {(questionInspectorDraft?.multipleChoiceChoices || []).map((choice, index) => (
                                  <div className="d-flex gap-2 mb-2" key={`multiple-choice-option-${index}`}>
                                    <Form.Control
                                      value={choice?.value ?? choice ?? ''}
                                      aria-label={`Choice ${index + 1}`}
                                      disabled={!!proposal}
                                      onChange={(event) => setQuestionInspectorDraft((prev) => {
                                        const choices = [...(prev?.multipleChoiceChoices || [])];
                                        choices[index] = { ...(typeof choices[index] === 'object' ? choices[index] : {}), value: event.target.value };
                                        return { ...(prev || {}), multipleChoiceChoices: choices };
                                      })}
                                    />
                                    {questionInspectorDraft?.multipleChoiceSelectionMode !== 'multiple' ? <Form.Control
                                      type="number"
                                      min="0"
                                      step="1"
                                      placeholder="Survey"
                                      value={choice?.points ?? ''}
                                      aria-label={`Points for choice ${index + 1}`}
                                      disabled={!!proposal}
                                      style={{ maxWidth: '6.5rem' }}
                                      onChange={(event) => setQuestionInspectorDraft((prev) => {
                                        const choices = [...(prev?.multipleChoiceChoices || [])];
                                        const rawPoints = event.target.value;
                                        choices[index] = {
                                          ...(typeof choices[index] === 'object' ? choices[index] : { value: choices[index] }),
                                          points: rawPoints === '' ? null : Number.parseInt(rawPoints, 10),
                                        };
                                        return { ...(prev || {}), multipleChoiceChoices: choices };
                                      })}
                                    /> : null}
                                    <Button
                                      size="sm"
                                      variant="outline-danger"
                                      disabled={!!proposal || (questionInspectorDraft?.multipleChoiceChoices?.length || 0) <= 2}
                                      onClick={() => setQuestionInspectorDraft((prev) => ({
                                        ...(prev || {}),
                                        multipleChoiceChoices: (prev?.multipleChoiceChoices || []).filter((_, choiceIndex) => choiceIndex !== index),
                                      }))}
                                      aria-label={`Remove choice ${index + 1}`}
                                    >
                                      <Trash />
                                    </Button>
                                  </div>
                                ))}
                                <Button
                                  size="sm"
                                  variant="outline-secondary"
                                  disabled={!!proposal}
                                  onClick={() => setQuestionInspectorDraft((prev) => ({
                                    ...(prev || {}),
                                    multipleChoiceChoices: [...(prev?.multipleChoiceChoices || []), { value: `Option ${(prev?.multipleChoiceChoices?.length || 0) + 1}`, points: null }],
                                  }))}
                                >
                                  <PlusLg className="me-1" /> Add Choice
                                </Button>
                                {multipleChoiceValidation.errors.length ? (
                                  <div className="text-danger small mt-2">
                                    {multipleChoiceValidation.errors.map((message) => <div key={message}>{message}</div>)}
                                  </div>
                                ) : null}
                                <div className="text-muted small mt-2">
                                  Leave every points field blank for a survey. To self-score a test question, give every choice a whole-number point value; partial credit is supported.
                                </div>
                              </div>
                            ) : null}

                            {!questionInspectorDraft?.multipleChoiceEnabled ? (
                            <Form.Group className="mb-3">
                              <Form.Label>Response Lines</Form.Label>
                              <Form.Control
                                type="number"
                                min="1"
                                placeholder="No written response"
                                value={questionInspectorDraft?.responseLines ?? ''}
                                disabled={!questionInspectorDraft || !!proposal}
                                onChange={(event) => setQuestionInspectorDraft((prev) => ({ ...(prev || {}), responseLines: event.target.value }))}
                              />
                              <div className="d-flex gap-2 mt-2">
                                {selectedQuestionBlock?.sourceMeta?.textResponseLine ? (
                                  <Button size="sm" variant="outline-danger" disabled={!!proposal} onClick={removeResponseLines}>
                                    Remove Response Lines
                                  </Button>
                                ) : (
                                  <Button
                                    size="sm"
                                    variant="outline-secondary"
                                    disabled={!questionInspectorDraft || !!proposal}
                                    onClick={() => setQuestionInspectorDraft((prev) => ({ ...(prev || {}), responseLines: prev?.responseLines || 3 }))}
                                  >
                                    Add Response Lines
                                  </Button>
                                )}
                              </div>
                              <SettingNote tag="textresponse">
                                The height of the answer box. Leave it blank for no written answer, as in a code question.
                              </SettingNote>
                              <Form.Check
                                className="mt-3"
                                type="switch"
                                id="question-ask-questions"
                                label="Students write questions, not answers"
                                checked={questionInspectorDraft?.responseMode === 'questions'}
                                disabled={!questionInspectorDraft || !!proposal}
                                onChange={(event) => setQuestionInspectorDraft((prev) => ({ ...(prev || {}), responseMode: event.target.checked ? 'questions' : 'answer' }))}
                              />
                              <SettingNote tag="responsemode{questions}">For example, questions to ask a patient. Default: off.</SettingNote>
                            </Form.Group>
                            ) : null}

                            <div className="d-flex gap-2">
                              <Button
                                size="sm"
                                variant="outline-secondary"
                                onClick={() => {
                                  setQuestionInspectorDraftState(buildQuestionInspectorDraft(selectedQuestionBlock));
                                  setQuestionPanelDirty(false);
                                }}
                                disabled={!selectedQuestionBlock}
                              >
                                Reset
                              </Button>
                            </div>

                            <div className="border-top mt-3 pt-3">
                              <div className="fw-semibold mb-2">AI Revise This Question</div>
                              <Form.Control
                                as="textarea"
                                rows={3}
                                placeholder="Describe the change you want—for example, make the prompt more concrete or add a misconception check."
                                value={questionRevisionRequest}
                                disabled={questionRevisionBusy || !!proposal}
                                onChange={(event) => setQuestionRevisionRequest(event.target.value)}
                              />
                              <Button
                                size="sm"
                                className="mt-2"
                                variant="outline-primary"
                                disabled={!questionRevisionRequest.trim() || questionRevisionBusy || !!proposal}
                                onClick={requestQuestionRevision}
                              >
                                {questionRevisionBusy ? <Spinner animation="border" size="sm" className="me-1" /> : <Stars className="me-1" />}
                                Propose Revision
                              </Button>

                              {questionRevisionProposal ? (
                                <div className="mt-3">
                                  {questionRevisionProposal.summary?.length ? (
                                    <div className="small mb-2">
                                      <div className="fw-semibold">Proposed changes</div>
                                      <ul className="mb-0 ps-3">
                                        {questionRevisionProposal.summary.map((item, index) => <li key={`${index}-${item}`}>{item}</li>)}
                                      </ul>
                                    </div>
                                  ) : null}
                                  <div className="text-muted small mb-1">Proposed activity output</div>
                                  <div className="border rounded bg-light p-2 creator-question-proposal-preview">
                                    {proposedQuestionPreview}
                                  </div>
                                  {questionRevisionProposal.warnings?.length ? (
                                    <Alert variant="warning" className="py-2 mt-2 mb-2">
                                      {questionRevisionProposal.warnings.join(' ')}
                                    </Alert>
                                  ) : null}
                                  {questionRevisionProposal.generationStatus !== 'generated' ? (
                                    <Alert variant="secondary" className="small py-2 mb-2">
                                      <div><strong>Revision diagnostics</strong> — status: {questionRevisionProposal.generationStatus}</div>
                                      {questionRevisionProposal.generationError ? (
                                        <div className="text-break mt-1">{questionRevisionProposal.generationError}</div>
                                      ) : null}
                                    </Alert>
                                  ) : null}
                                  <div className="d-flex gap-2 mt-2">
                                    <Button
                                      size="sm"
                                      variant="primary"
                                      onClick={applyQuestionRevision}
                                      disabled={questionRevisionProposal.proposedMarkup.trim() === questionRevisionProposal.currentMarkup.trim()}
                                    >
                                      Apply Revision
                                    </Button>
                                    <Button size="sm" variant="outline-secondary" onClick={() => setQuestionRevisionProposal(null)}>Discard</Button>
                                  </div>
                                </div>
                              ) : null}
                            </div>

                            <div className="border-top mt-3 pt-3">
                              <div className="text-muted small mb-2">Reorder within this question group</div>
                              <div className="d-flex gap-2">
                                <Button
                                  size="sm"
                                  variant="outline-secondary"
                                  disabled={!!proposal || selectedQuestionMoveState.index <= 0}
                                  onClick={() => moveSelectedQuestion(-1)}
                                >
                                  <ArrowUp className="me-1" /> Move Up
                                </Button>
                                <Button
                                  size="sm"
                                  variant="outline-secondary"
                                  disabled={!!proposal || selectedQuestionMoveState.index < 0 || selectedQuestionMoveState.index >= selectedQuestionMoveState.questions.length - 1}
                                  onClick={() => moveSelectedQuestion(1)}
                                >
                                  <ArrowDown className="me-1" /> Move Down
                                </Button>
                              </div>
                            </div>

                            <div className="border-top mt-3 pt-3">
                              <div className="text-muted small mb-2">Remove</div>
                              <div className="d-flex flex-wrap gap-2">
                                <Button
                                  size="sm"
                                  variant="outline-danger"
                                  disabled={!!proposal}
                                  onClick={removeSelectedQuestion}
                                >
                                  <Trash className="me-1" /> Remove Question
                                </Button>
                                <Button
                                  size="sm"
                                  variant="outline-danger"
                                  disabled={!!proposal}
                                  onClick={() => removeQuestionGroup(selectedQuestionBlock.groupId)}
                                >
                                  <Trash className="me-1" /> Remove Question Group
                                </Button>
                              </div>
                            </div>

                            <div className="text-muted small mt-3">
                              This phase can now edit existing question metadata and add the common missing question lines when needed.
                            </div>
                          </>
                        )}
                      </aside>
                    ) : null}
                    </div>
                  </>
                )}
              </div>
            ) : null}

            {rightMode === 'edit' ? (
              <div className="creator-source-editor-wrap">
                <div className="creator-source-line-gutter" ref={sourceGutterRef} aria-hidden="true">
                  {Array.from({ length: sourceLineCount }, (_, index) => (
                    <div key={index}>{index + 1}</div>
                  ))}
                </div>
                <Form.Control
                  as="textarea"
                  className="creator-markup-editor"
                  value={activeText}
                  readOnly={!!proposal || editLockedByAnotherUser}
                  spellCheck={false}
                  ref={sourceTextareaRef}
                  onScroll={() => {
                    if (sourceGutterRef.current && sourceTextareaRef.current) {
                      sourceGutterRef.current.scrollTop = sourceTextareaRef.current.scrollTop;
                    }
                  }}
                  onChange={(event) => {
                    setRawText(event.target.value);
                    setSandboxUrl('');
                    setVisualUndoStack([]);
                  }}
                />
              </div>
            ) : null}

            {rightMode === 'sandbox' || rightMode === 'test-run' ? (
              sandboxUrl ? (
                <iframe
                  title={rightMode === 'test-run' ? 'Creator test run' : 'Creator sandbox'}
                  className="creator-sandbox-frame"
                  src={sandboxUrl}
                />
              ) : (
                <div className="p-3"><Alert variant="secondary">{rightMode === 'test-run' ? 'Test run is not open.' : 'Sandbox is not open.'}</Alert></div>
              )
            ) : null}
          </div>

          {activeIssues.length ? (
            <div
              className="creator-issues-bar px-2 py-2 d-flex align-items-center justify-content-between gap-2"
              data-severity={activeIssues.some((issue) => issue.severity === 'error') ? 'error' : 'warning'}
            >
              <div className="small text-truncate">
                <strong>{activeIssues.some((issue) => issue.severity === 'error') ? 'Parser errors' : 'Parser warnings'}</strong>
                <span className="text-muted"> · {activeIssues.length} issue{activeIssues.length === 1 ? '' : 's'}</span>
                <span className="ms-2">
                  {typeof activeIssues[0]?.line === 'number' ? `Line ${activeIssues[0].line}: ` : ''}
                  {activeIssues[0]?.message}
                </span>
              </div>
              <div className="d-flex gap-2 flex-shrink-0">
                {hasUnnamedQuestions && !proposal ? (
                  <Button size="sm" variant="primary" onClick={nameUnnamedQuestions} disabled={editLockedByAnotherUser}>
                    Name Questions
                  </Button>
                ) : null}
                <Button size="sm" variant="outline-secondary" onClick={() => setRightMode('edit')}>
                  Open Source
                </Button>
                <Button size="sm" variant="outline-secondary" onClick={() => setShowIssuesModal(true)}>
                  View All
                </Button>
              </div>
            </div>
          ) : null}
        </section>
      </div>

      <Modal show={!!insertTarget} onHide={() => setInsertTarget(null)} centered>
        <Modal.Header closeButton>
          <Modal.Title>Add {insertTarget?.kind === 'group' ? 'Question Group' : 'Question'}</Modal.Title>
        </Modal.Header>
        <Modal.Body>
          <p className="text-muted small">Choose the kind of starter question to insert.</p>
          <div className="d-grid gap-2">
            {[
              ['written', 'Written Response', 'A text-response question with sample-answer and feedback fields.'],
              ['multiplechoice', 'Multiple Choice', 'A single-answer question with editable answer choices.'],
              ['python', 'Python', 'An editable local Python block.'],
              ['pythonremote', 'Python Remote', 'An editable remote Python block.'],
              ['pythonturtle', 'Python Turtle', 'An editable turtle canvas and Python block.'],
              ['cpp', 'C++', 'An editable C++ code block.'],
              ['ai', 'AI-Assisted Question', 'A text response paired with an inline AI coach block.'],
            ].map(([questionType, title, description]) => (
              <Button
                key={questionType}
                variant="outline-primary"
                className="text-start"
                onClick={() => {
                  if (insertTarget?.kind === 'group') {
                    insertStarterQuestionGroup(insertTarget.block, insertTarget.placement, questionType);
                  } else {
                    insertStarterQuestion(insertTarget?.block, insertTarget?.placement, questionType);
                  }
                  setInsertTarget(null);
                }}
              >
                <div className="fw-semibold">{title}</div>
                <div className="small text-muted">{description}</div>
              </Button>
            ))}
          </div>
        </Modal.Body>
      </Modal>

      <ActivitySettingsModal
        show={showSettings}
        onHide={() => setShowSettings(false)}
        sourceText={rawText}
        defaultLanguage={defaultLanguage}
        readOnly={!!proposal || editLockedByAnotherUser}
        onApply={(next) => applyVisualSource(next, 'changing the activity settings')}
      />
      <Modal show={showIssuesModal} onHide={() => setShowIssuesModal(false)} size="lg" centered scrollable>
        <Modal.Header closeButton>
          <Modal.Title>
            {activeIssues.some((issue) => issue.severity === 'error') ? 'Parser Errors' : 'Parser Warnings'}
          </Modal.Title>
        </Modal.Header>
        <Modal.Body>
          <div className="d-flex justify-content-end mb-3">
            <Button size="sm" variant="outline-secondary" onClick={() => {
              setShowIssuesModal(false);
              setRightMode('edit');
            }}>
              Open Source
            </Button>
          </div>
          {activeIssues.map((issue, index) => (
            <Alert
              key={`creator-issue-modal-${index}`}
              variant={issue.severity === 'error' ? 'danger' : 'warning'}
              className="creator-issue-item py-2 px-3 mb-2"
            >
              <strong>{String(issue.severity || '').toUpperCase()}</strong>
              {typeof issue.line === 'number' ? ` line ${issue.line}` : ''}: {issue.message}
            </Alert>
          ))}
        </Modal.Body>
      </Modal>
      <VersionHistoryModal
        show={showHistory}
        onHide={() => setShowHistory(false)}
        activityId={activity?.id}
        revision={savedSourceRevision}
        leaseToken={() => editLeaseTokenRef.current}
        blocked={editLockedByAnotherUser
          ? 'Someone else is editing this activity, so a version cannot be restored now.'
          : hasUnsavedChanges ? 'Save or undo your changes before restoring a version.' : ''}
        onRestored={showRestored}
        onMoved={() => setGroupsNotice('')}
      />
      <Modal show={showRemoteSync} onHide={() => setShowRemoteSync(false)} centered>
        <Modal.Header closeButton>
          <Modal.Title>Remote Google Doc</Modal.Title>
        </Modal.Header>
        <Modal.Body>
          <p className="text-muted">
            Google is read-only from coLearn-AI. You can copy the local markup to paste into the Doc, or explicitly import the Doc into this activity.
          </p>
          {remoteBusy ? <div className="text-muted">Checking the linked Google Doc…</div> : null}
          {remoteError ? <Alert variant="danger" className="py-2">{remoteError}</Alert> : null}
          {remoteStatus ? (
            <>
              <div className="border rounded p-3 mb-3">
                <div>
                  <strong>Local version:</strong>{' '}
                  {remoteStatus.local?.revision ? `revision ${remoteStatus.local.revision} · ` : ''}
                  {remoteStatus.local?.updated_at ? formatLocalDateTime(remoteStatus.local.updated_at) : 'not recorded yet'}
                  {remoteStatus.local?.origin ? ` · ${remoteStatus.local.origin === 'google_import' ? 'imported from Google' : 'saved in Creator'}` : ''}
                </div>
                <div><strong>Google Doc version:</strong> {remoteStatus.remote?.updated_at ? formatLocalDateTime(remoteStatus.remote.updated_at) : 'unknown'}</div>
                <div className="mt-2"><strong>Status:</strong> {
                  ({
                    in_sync: 'Markup matches',
                    local_newer: 'Local markup is newer',
                    remote_newer: 'Google Doc markup is newer',
                    conflict: 'Both local markup and the Google Doc changed since their last sync',
                    remote_only: 'Only the Google Doc has markup',
                    different_unknown: 'Markup differs; timestamps are unavailable',
                  })[remoteStatus.comparison?.state] || 'Could not compare versions'
                }</div>
              </div>
              {remoteStatus.comparison?.state === 'local_newer' ? (
                <Alert variant="info" className="py-2">
                  <strong>Publish your local edit manually:</strong> copy the local markup, open the Google Doc in your own Google account, replace its contents, then return here and refresh the status.
                </Alert>
              ) : null}
              {remoteStatus.comparison?.state === 'remote_newer' ? (
                <Alert variant="warning" className="py-2 mb-3">
                  Google has changed since the local copy. Use <strong>Import Remote</strong> to bring that version into the database before editing locally.
                </Alert>
              ) : null}
              {remoteStatus.comparison?.state === 'conflict' ? (
                <Alert variant="danger" className="py-2 mb-3">
                  Do not import automatically: both copies changed after their last match. Open the Google Doc and preserve the local markup before choosing which copy should win.
                </Alert>
              ) : null}
              <div className="small text-muted">{remoteStatus.remote?.title || activity?.sheet_url}</div>
            </>
          ) : null}
        </Modal.Body>
        <Modal.Footer className="justify-content-between">
          <Button variant="outline-secondary" onClick={loadRemoteStatus} disabled={remoteBusy}>
            {remoteStatus?.comparison?.state === 'local_newer' ? 'I pasted into Google — Refresh' : 'Refresh status'}
          </Button>
          <div className="d-flex gap-2">
            <Button variant="outline-primary" onClick={copyLocalSource} disabled={!rawText}>Copy Local Markup</Button>
            <Button variant="outline-primary" onClick={openRemoteDocument}>Open Remote</Button>
            <Button
              variant="warning"
              onClick={importRemoteSource}
              disabled={remoteBusy || editLockedByAnotherUser || remoteStatus?.comparison?.state === 'conflict'}
              title={remoteStatus?.comparison?.state === 'conflict' ? 'Resolve the conflict deliberately before importing.' : undefined}
            >
              Import Remote
            </Button>
          </div>
        </Modal.Footer>
      </Modal>
      <Modal show={!!pendingNavigation} onHide={() => setPendingNavigation(null)} centered backdrop="static">
        <Modal.Header>
          <Modal.Title>Unsaved activity changes</Modal.Title>
        </Modal.Header>
        <Modal.Body>
          You have changes in this browser that have not been saved to the activity. Save them, discard them, or keep editing.
        </Modal.Body>
        <Modal.Footer>
          <Button variant="outline-secondary" onClick={() => setPendingNavigation(null)}>Keep Editing</Button>
          <Button
            variant="outline-danger"
            onClick={() => {
              setRawText(savedSourceText);
              compileText(savedSourceText);
              setVisualUndoStack([]);
              navigate(pendingNavigation);
            }}
          >
            Discard Changes
          </Button>
          <Button
            variant="success"
            disabled={saveBusy}
            onClick={async () => {
              try {
                await saveSource(rawText);
                navigate(pendingNavigation);
              } catch (err) {
                setError(err?.message || 'Could not save before leaving.');
              }
            }}
          >
            Save Changes
          </Button>
        </Modal.Footer>
      </Modal>
      <CreatorTutorialOverlay
        phase={creatorTutorial.phase}
        refs={tutorialRefs}
        demoMode={isDemoCreator}
        onQuit={creatorTutorial.quit}
        onFinishSetup={creatorTutorial.finishSetup}
      />
    </Container>
  );
}
