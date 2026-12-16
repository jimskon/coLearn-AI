/*
 * Activity facts needed for research statistics, read from activity markup.
 *
 * Question ids follow client/src/utils/parseSheet.jsx exactly: the question
 * group number (1-based, counted across the whole activity) followed by a
 * letter per \question within that group ("2b"). The response trace stores
 * answers under these ids, so this numbering must not drift from the parser.
 *
 * Plain CommonJS with no dependencies beyond the grammar, so the server and
 * tests can use it directly.
 */
const grammar = require('./activityGrammar.cjs');
const { collapseBracedCommands } = require('./collapseBracedCommands.cjs');
const { outlineActivity } = require('./questionEngine.cjs');

const QUESTION_TYPES = new Set(grammar.ENUMS.questiontype);
const COGNITIVE_TAGS = new Set(grammar.ENUMS.cognitivetag);

function braceArgs(line) {
  const args = [];
  const re = /\{([^{}]*)\}/g;
  let match;
  while ((match = re.exec(line))) args.push(match[1]);
  return args;
}

/**
 * @param {string[]|string} source  activity markup (lines or text)
 * @returns {{
 *   questions: Map<string, {qid, groupNum, letter, sectionIndex, questionType, cognitiveTag, hasCode, isSurvey, source}>,
 *   groups: Array<{groupNum, sectionIndex, intro}>,
 *   sections: Array<{index, title, minutes}>,
 *   plannedMinutes: number|null,
 * }}
 */
function extractActivityResearchMeta(source) {
  // Join multi-line commands as the page does, so a two-line answer key counts.
  const lines = collapseBracedCommands(Array.isArray(source) ? source : String(source || '').split(/\r?\n/));
  // Which lines start a group or a question, and each question's name, come
  // from the question engine: the numbering every stored answer uses.
  const outline = outlineActivity(lines, { collapsed: true });
  const groupLines = new Set(outline.groups.map((g) => g.line));
  const questionAtLine = new Map(outline.questions.map((q) => [q.line, q]));

  const questions = new Map();
  const groups = [];
  const sections = [];
  let sectionIndex = null;
  let current = null; // question being read
  let mc = null; // { correct, scored } for the current \multiplechoice

  const finishQuestion = () => {
    if (!current) return;
    current.isSurvey = !!mc && !mc.correct && !mc.scored && mc.choices >= 2;
    current.source = current.sourceLines.join('\n').trim();
    delete current.sourceLines;
    questions.set(current.qid, current);
    current = null;
    mc = null;
  };

  for (let idx = 0; idx < lines.length; idx += 1) {
    const raw = lines[idx];
    const lineNo = idx + 1;
    const line = String(raw || '').trim();
    // Raw markup of the current question, and of each group's text before its
    // first question (shown with response histories for coding answers).
    if (current) current.sourceLines.push(String(raw ?? ''));
    else if (groups.length && groups[groups.length - 1].collectingIntro) groups[groups.length - 1].introLines.push(String(raw ?? ''));
    if (!line.startsWith('\\')) continue;

    if (/^\\section\*?\{/.test(line)) {
      const [title = '', minutes] = braceArgs(line);
      const parsed = Number(String(minutes ?? '').trim());
      sections.push({
        index: sections.length,
        title: title.trim(),
        minutes: Number.isFinite(parsed) && parsed > 0 ? parsed : null,
      });
      sectionIndex = sections.length - 1;
      continue;
    }

    // Check \questiongroup and \questiontype before \question: all share a prefix.
    if (groupLines.has(lineNo)) {
      finishQuestion();
      groups.push({ groupNum: groups.length + 1, sectionIndex, introLines: [], collectingIntro: true });
      continue;
    }

    if (/^\\questiontype\{/.test(line)) {
      const value = String(braceArgs(line)[0] || '').trim().toLowerCase();
      if (current && QUESTION_TYPES.has(value)) current.questionType = value;
      continue;
    }

    if (/^\\cognitivetag\{/.test(line)) {
      const value = String(braceArgs(line)[0] || '').trim().toLowerCase();
      if (current && COGNITIVE_TAGS.has(value)) current.cognitiveTag = value;
      continue;
    }

    if (questionAtLine.has(lineNo)) {
      const engineQuestion = questionAtLine.get(lineNo);
      finishQuestion();
      const group = groups[groups.length - 1];
      if (group?.collectingIntro) {
        group.introLines.pop(); // this \question line
        group.collectingIntro = false;
      }
      current = {
        qid: engineQuestion.name,
        groupNum: engineQuestion.group,
        letter: engineQuestion.letter,
        sectionIndex,
        questionType: 'unknown',
        cognitiveTag: 'unknown',
        hasCode: false,
        isSurvey: false,
        sourceLines: [String(raw ?? '')],
      };
      continue;
    }

    if (/^\\endquestion\b/.test(line)) {
      finishQuestion();
      continue;
    }

    if (!current) continue;

    if (grammar.isCodeOpenLine(line)) {
      current.hasCode = true;
      continue;
    }

    if (/^\\multiplechoice\{/.test(line)) {
      const value = String(braceArgs(line)[0] || '').trim();
      // \multiplechoice{multiple} is an ungraded select-all survey, not an answer key.
      mc = { correct: value.toLowerCase() === 'multiple' ? '' : value, scored: false, choices: 0 };
      continue;
    }

    if (mc && /^\\choice\{/.test(line)) {
      mc.choices += 1;
      if (braceArgs(line).length >= 2) mc.scored = true;
    }
  }
  finishQuestion();

  for (const g of groups) {
    g.intro = g.introLines.join('\n').trim();
    delete g.introLines;
    delete g.collectingIntro;
  }
  const timed = sections.filter((s) => s.minutes != null);
  return {
    questions,
    groups,
    sections,
    plannedMinutes: timed.length ? timed.reduce((sum, s) => sum + s.minutes, 0) : null,
  };
}

module.exports = { extractActivityResearchMeta, QUESTION_TYPES, COGNITIVE_TAGS };
