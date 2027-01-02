/*
 * The question engine: the one reading of activity markup that finds question
 * groups and questions and names them.
 *
 * Every stored answer is keyed by its question's name ("2a", "2acode1",
 * "2atable0cell1_2"), so the run page, grading, research and the editor must
 * all number questions identically. Before this module there were four
 * separate copies of the numbering rule, and they disagreed on edge cases
 * (markup inside code blocks, \score bodies, \file bodies), which shifted
 * research data and test grading. Everything now reads names from here.
 *
 * The rules follow client/src/utils/parseSheet.jsx (parseSheetToBlocks), the
 * reader that created every key already stored, check for check and in the
 * same order:
 *   - multi-line braced commands are joined first (collapseBracedCommands);
 *   - an open \score{n,type} body swallows every line up to \endscore
 *     (\score{n,type}{rubric} is complete in itself);
 *   - display blocks (\pythondisplay, \cppdisplay) and code bodies (\cpp,
 *     \python, \pythonremote, \pythonturtle) swallow their lines, with the
 *     page's quirks kept: a \cpp line inside any code body opens a new C++
 *     block, and a display opener inside a code body opens a display block;
 *   - "\questiongroup{" starts group N+1 and resets the letter to "a";
 *   - "\question{" takes the next letter in the current group, even outside
 *     a group (it then reuses the previous group's number, as the page does);
 *   - code cells inside a question are numbered 1, 2, ... in source order
 *     across languages; tables inside a question are numbered 0, 1, ...
 * A question written \question[2a]{...} is named 2a wherever it sits, so
 * moving it does not change its answers' keys; the letter (its position) is
 * still reported for display. Names are a number and one or two lowercase
 * letters, unique in the activity, and once any question is named all must
 * be (otherwise a later-added unnamed question could take a moved question's
 * name); breaking these rules is reported as a "name" issue.
 *
 * An unnamed question's name is the group number followed by the letter, e.g. "2b". The 27th
 * question in a group has no letter in the page today; the engine names it
 * "{" exactly as the page does and reports it, so nothing already stored is
 * renamed.
 *
 * Line-scanned rather than fully parsed, so it never fails: problems come
 * back as issues and numbering continues.
 */
(function attachQuestionEngine(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.coLearnQuestionEngine = api;
}(typeof globalThis !== 'undefined' ? globalThis : this, function factory() {
  const hasRequire = typeof require === 'function';
  const grammar = hasRequire
    ? require('./activityGrammar.cjs')
    : (typeof globalThis !== 'undefined' ? globalThis.coLearnActivityGrammar : null);
  const collapse = hasRequire
    ? require('./collapseBracedCommands.cjs')
    : (typeof globalThis !== 'undefined' ? globalThis.coLearnCollapseBracedCommands : null);

  const PYTHON_FAMILY = new Set(['python', 'pythonturtle', 'pythonremote']);

  // Same patterns as parseSheet.jsx; \python is case-sensitive there, the
  // remote and turtle forms are not.
  const CPP_OPEN = /^\\cpp(?:\{(\d+)\})?$/;
  const PYTHON_OPEN = /^\\python(?:\{([^}]*)\})?$/;
  const PYTHON_REMOTE_OPEN = /^\\pythonremote(?:\{([^}]*)\})?$/i;
  const PYTHON_TURTLE_OPEN = /^\\pythonturtle(?:\{([^}]*)\})?$/i;
  const DISPLAY_OPEN = /^\\(python|cpp)display(?:\{([^}]*)\})?$/i;
  const DISPLAY_CLOSE = /^\\end(python|cpp)display$/i;
  const MULTIPLE_CHOICE_OPEN = /^\\multiplechoice\{([\s\S]*?)\}\s*$/;

  function displayCommand(trimmed) {
    const open = trimmed.match(DISPLAY_OPEN);
    if (open) return { kind: 'open', type: `${open[1].toLowerCase()}display` };
    const close = trimmed.match(DISPLAY_CLOSE);
    if (close) return { kind: 'close', type: `${close[1].toLowerCase()}display` };
    return null;
  }

  function toLines(source) {
    if (Array.isArray(source)) return source.map((line) => String(line ?? ''));
    return String(source ?? '').replace(/\r\n?/g, '\n').split('\n');
  }

  /** The name of the question at this position: group number + letter. */
  function positionalName(groupNumber, letterIndex) {
    return `${groupNumber}${String.fromCharCode(97 + letterIndex)}`;
  }

  /**
   * Read activity markup and return its question outline.
   *
   * @param {string|string[]} source  markup text, or its lines
   * @param {{collapsed?: boolean}} [options]  collapsed: lines are already
   *   joined by collapseBracedCommands (default false: join them here)
   * @returns {{
   *   groups: Array<{number:number, line:number}>,
   *   questions: Array<{name:string, named:boolean, positionalName:string,
   *     group:number, letter:string, line:number, inGroup:boolean,
   *     codeCells:Array<{index:number, lang:string}>, tables:number}>,
   *   issues: Array<{level:string, line:number, message:string, kind?:'name',
   *     code?:'bad-name'|'unnamed'|'duplicate-name'}>
   * }}  line numbers count the joined lines from 1, as the page does
   */
  function outlineActivity(source, options = {}) {
    const raw = toLines(source);
    const lines = options.collapsed ? raw : collapse.collapseBracedCommands(raw);

    const groups = [];
    const questions = [];
    const issues = [];

    let groupNumber = 0;
    let letterIndex = 0;
    let inGroup = false;

    // What the page calls currentQuestion: an open question, a standalone
    // table (the page parks it in the same slot), or nothing.
    let open = null; // { kind: 'question', record, hasChoice } | { kind: 'table', hasChoice }
    let field = 'prompt';
    let displayType = null;
    let inScore = false;
    let inChoice = false;
    let inAi = false;

    for (let idx = 0; idx < lines.length; idx += 1) {
      const lineNo = idx + 1;
      const trimmed = lines[idx].trim();

      // A command whose brace is never closed swallows the lines after it.
      // The page then shows neither the headings nor the questions it ate.
      if (lines[idx].includes('\n')) {
        for (const part of lines[idx].split('\n').slice(1)) {
          const swallowed = part.trim().match(/^\\(questiongroup|question)[{[]/);
          if (swallowed) {
            issue('error', lineNo, `An unclosed brace on this command swallows a later \\${swallowed[1]} heading: "${part.trim().slice(0, 60)}". Close the brace so it shows.`);
          }
        }
      }

      if (trimmed === '\\test') continue;

      if (inScore && open) {
        if (trimmed === '\\endscore') inScore = false;
        continue;
      }

      // Single-line commands the page handles before code blocks.
      if (trimmed.startsWith('\\include{') || trimmed.startsWith('\\info{')) continue;

      const display = displayCommand(trimmed);
      if (display?.kind === 'open') {
        field = display.type;
        displayType = display.type;
        continue;
      }
      if (displayType && grammar.closesBlock(trimmed, displayType)) {
        displayType = null;
        field = 'prompt';
        continue;
      }
      if (display?.kind === 'close') {
        if (displayType === display.type) displayType = null;
        field = 'prompt';
        continue;
      }
      if (displayType) {
        if (trimmed === '\\endquestion' || trimmed === '\\endquestiongroup') {
          displayType = null; // closed by the page; the line is read below
        } else {
          continue;
        }
      }

      if (CPP_OPEN.test(trimmed)) {
        field = 'cpp';
        if (open?.kind === 'question') addCodeCell(open.record, 'cpp');
        continue;
      }
      if (grammar.familyOfCloser(trimmed) === 'cpp') {
        if (grammar.closesBlock(trimmed, field)) field = 'prompt';
        continue;
      }
      if (field === 'cpp') continue;

      const pythonKind = PYTHON_OPEN.test(trimmed) ? 'python'
        : PYTHON_REMOTE_OPEN.test(trimmed) ? 'pythonremote'
          : PYTHON_TURTLE_OPEN.test(trimmed) ? 'pythonturtle'
            : null;
      if (pythonKind) {
        field = pythonKind;
        if (open?.kind === 'question') addCodeCell(open.record, 'python');
        continue;
      }
      if (grammar.familyOfCloser(trimmed) === 'python') {
        if (grammar.closesBlock(trimmed, field)) field = 'prompt';
        continue;
      }
      if (PYTHON_FAMILY.has(field)) continue;

      if (trimmed.startsWith('\\questiongroup{')) {
        if (inGroup) issue('warn', lineNo, 'Nested \\questiongroup: is an \\endquestiongroup missing?');
        groupNumber += 1;
        letterIndex = 0;
        inGroup = true;
        groups.push({ number: groupNumber, line: lineNo });
        continue;
      }

      if (trimmed === '\\endquestiongroup') {
        if (!inGroup) issue('error', lineNo, '\\endquestiongroup without a matching \\questiongroup');
        inAi = false;
        if (inChoice && open) open.hasChoice = true;
        inChoice = false;
        inGroup = false;
        // The page leaves an unclosed question open across the group's end.
        continue;
      }

      const opened = grammar.questionOpen(trimmed);
      if (opened) {
        if (!inGroup) issue('error', lineNo, '\\question outside any \\questiongroup');
        if (letterIndex >= 26) {
          issue('error', lineNo, `More than 26 questions in group ${groupNumber}; this question has no letter.`);
        }
        const positional = positionalName(groupNumber, letterIndex);
        let name = positional;
        if (opened.named) {
          if (grammar.isQuestionName(opened.name)) {
            name = opened.name;
          } else {
            issue('error', lineNo, `"${opened.name}" is not a question name. A name is a number and one or two lowercase letters, like 2a, 3c or 2aa. Until it is fixed, this question is named ${positional} by its position.`, 'name', 'bad-name');
          }
        }
        const record = {
          name,
          named: opened.named,
          positionalName: positional,
          group: groupNumber,
          letter: String.fromCharCode(97 + letterIndex),
          line: lineNo,
          inGroup,
          codeCells: [],
          tables: 0,
        };
        letterIndex += 1;
        questions.push(record);
        open = { kind: 'question', record, hasChoice: false };
        continue;
      }

      if (inChoice) {
        if (trimmed === '\\endmultiplechoice') {
          inChoice = false;
          if (open) open.hasChoice = true;
          continue;
        }
        if (trimmed === '\\endquestion' || trimmed === '\\endquestiongroup') {
          inChoice = false;
          if (open) open.hasChoice = true;
        } else {
          continue; // \choice lines and anything else are swallowed
        }
      }

      if (trimmed.startsWith('\\multiplechoice')) {
        if (open && !open.hasChoice && MULTIPLE_CHOICE_OPEN.test(trimmed)) inChoice = true;
        continue;
      }
      if (trimmed === '\\endmultiplechoice' || trimmed.startsWith('\\choice')) continue;

      if (trimmed === '\\endquestion') {
        if (!open) {
          issue('error', lineNo, '\\endquestion without a matching \\question');
          continue;
        }
        inAi = false;
        open = null;
        continue;
      }

      if (trimmed.startsWith('\\ai{')) {
        if (inGroup) inAi = true;
        continue;
      }
      if (trimmed === '\\endai') {
        inAi = false;
        continue;
      }
      if (inAi) continue;

      const score = open && grammar.scoreCommand(trimmed);
      if (score) {
        inScore = score.rubric === null;
        continue;
      }

      if (trimmed.startsWith('\\table{')) {
        if (open?.kind === 'question') open.record.tables += 1;
        else open = { kind: 'table', hasChoice: false };
        continue;
      }
      if (trimmed === '\\endtable') {
        if (open?.kind === 'table') open = null;
        continue;
      }
    }

    if (open?.kind === 'question') {
      issue('error', open.record.line, `Question ${open.record.name} is never closed with \\endquestion.`);
    }

    checkNames(questions, issue);
    return { groups, questions, issues };

    function addCodeCell(record, lang) {
      record.codeCells.push({ index: record.codeCells.length + 1, lang });
    }

    function issue(level, line, message, kind, code) {
      issues.push(kind ? { level, line, message, kind, code } : { level, line, message });
    }
  }

  /**
   * Every answer key the run page can store for a question: its name, one per
   * code cell, and one per table cell position (row/column counts are not in
   * the outline, so table keys are matched by prefix).
   */
  function answerKeyPrefixes(question) {
    const keys = [question.name];
    for (const cell of question.codeCells) keys.push(`${question.name}code${cell.index}`);
    for (let t = 0; t < question.tables; t += 1) keys.push(`${question.name}table${t}cell`);
    return keys;
  }

  /** Number of question groups, as the run page counts them (at least 1). */
  function countGroups(source, options) {
    const { groups } = outlineActivity(source, options);
    return groups.length > 0 ? groups.length : 1;
  }

  // Names must be unique, and once any question is named all must be. Only
  // checked when some question is named: unnamed activities are as before.
  function checkNames(questions, issue) {
    if (!questions.some((q) => q.named)) return;
    for (const q of questions) {
      if (!q.named) {
        issue('error', q.line, `This question has no name, but others in this activity do. Once any question is named, all must be: write \\question[name]{...}. Until then it is named ${q.name} by its position, which can clash with a moved question.`, 'name', 'unnamed');
      }
    }
    const firstLine = new Map();
    for (const q of questions) {
      if (firstLine.has(q.name)) {
        issue('error', q.line, `The question name ${q.name} is already used on line ${firstLine.get(q.name)}. Each name must be unique: answers are stored under it.`, 'name', 'duplicate-name');
      } else {
        firstLine.set(q.name, q.line);
      }
    }
  }

  // Letter sequences in order: a ... z, aa, ab ... zz.
  function* letterSequence() {
    const abc = 'abcdefghijklmnopqrstuvwxyz';
    for (const a of abc) yield a;
    for (const a of abc) for (const b of abc) yield a + b;
  }

  /** The first name for this group number not in `taken`: 2a, 2b, ... 2zz. */
  function freshName(groupNumber, taken) {
    const number = Math.max(1, Number(groupNumber) || 1);
    for (const letters of letterSequence()) {
      const name = `${number}${letters}`;
      if (!taken.has(name)) return name;
    }
    return null;
  }

  /** Does any question in this activity carry a name? */
  function isNamed(text) {
    return outlineActivity(text).questions.some((q) => q.named);
  }

  /**
   * Give every unnamed question a name, in the author's text.
   *
   * - An activity with no named questions is named by position: each question
   *   gets the name it already has (2a, 2b, ...), so no stored answer's key
   *   changes. Only a position that is not a valid name (a question before
   *   the first group, or past the 26th in a group) gets a fresh one.
   * - In an activity that is already named, an unnamed question is new: it
   *   gets a fresh name for its group, never one in use in the text or in
   *   `usedNames` (names that already hold stored answers), so it can never
   *   pick up a removed question's answers.
   * Named questions are never changed, even when their names are bad or
   * repeated: those are reported for the author to settle.
   *
   * Only question lines change, in place, so every line number stays valid.
   *
   * @param {string} text  activity markup
   * @param {{usedNames?: Iterable<string>}} [options]
   * @returns {{text: string, assigned: Array<{line:number, name:string}>}}
   *   line: the 1-based line of the author's text that was named
   */
  function nameQuestions(text, options = {}) {
    const rawLines = toLines(text);
    const { lines, starts } = collapse.collapseWithStarts(rawLines);
    const { questions } = outlineActivity(lines, { collapsed: true });
    const alreadyNamed = questions.some((q) => q.named);

    const taken = new Set([...(options.usedNames || [])].map(String));
    questions.forEach((q) => { if (q.named || !alreadyNamed) taken.add(q.name); });

    const assigned = [];
    const seenPositional = new Set();
    for (const q of questions) {
      if (q.named) continue;
      let name;
      if (!alreadyNamed && grammar.isQuestionName(q.name) && !seenPositional.has(q.name)) {
        name = q.name; // its current key
        seenPositional.add(name);
      } else {
        name = freshName(q.group, taken);
      }
      if (!name) continue;
      taken.add(name);
      const index = starts[q.line - 1];
      rawLines[index] = grammar.withQuestionName(rawLines[index], name);
      assigned.push({ line: index + 1, name });
    }
    // Nothing to name: hand back the text exactly as given.
    if (!assigned.length) return { text: Array.isArray(text) ? text.join('\n') : String(text ?? ''), assigned };
    return { text: rawLines.join('\n'), assigned };
  }

  /**
   * The question names in stored answer keys: "2a" from "2a", "2acode1",
   * "2aFM", "2atable0cell1_2". Used as nameQuestions' usedNames.
   */
  function namesInAnswerKeys(keys) {
    const names = new Set();
    for (const key of keys || []) {
      const match = String(key || '').match(/^([1-9][0-9]*[a-z]{1,2}?)(?=$|[A-Z0-9_]|code\d|table\d|output|attempts)/);
      if (match) names.add(match[1]);
    }
    return [...names].sort();
  }

  return {
    isNamed,
    nameQuestions,
    namesInAnswerKeys,
    freshName,
    outlineActivity,
    answerKeyPrefixes,
    countGroups,
    positionalName,
  };
}));
