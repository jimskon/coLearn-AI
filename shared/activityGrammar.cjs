/*
 * The activity markup grammar. Single authority.
 *
 * Every part of the system that needs to know what a tag is, how it closes, or
 * where it may appear reads it from here. Before this file the language had six
 * independent definitions -- the runtime parser, the save-gate validator, the
 * visual-editor serializer (twice: a managed-tag set and its own code regexes),
 * the inspector's code-block finder, and the text the AI is taught -- and they
 * disagreed. A document could parse correctly and still be refused by the save
 * gate, which is what made \pythonremote ... \endpython unsaveable.
 *
 * Rules of the road:
 *   - Add a tag HERE first. Consumers derive their behaviour from this file.
 *   - Nothing downstream may hardcode a tag list. If it needs one, export it.
 *   - Completeness is a safety property, not a nicety: the visual editor deletes
 *     question-body content it does not recognise, so a tag missing from this
 *     file is a tag the editor will silently destroy.
 *
 * Deliberately NOT covered: prose documentation and examples. MarkUp.md stays
 * hand-written and is reviewed against this file by a human. This file owns the
 * normative facts only -- which tags exist, how they pair, where they may sit.
 */
(function attachActivityGrammar(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.coLearnActivityGrammar = api;
}(typeof globalThis !== 'undefined' ? globalThis : this, function factory() {

  const VERSION = 1;

  // ---------------------------------------------------------------------------
  // Code blocks
  //
  // One canonical closer per language family: \endpython closes anything opened
  // with \python*, \endcpp closes anything opened with \cpp*. The longer
  // historical spellings stay valid on read.
  //
  // Family-level rather than a universal bare \end on purpose. Closing by name
  // is what lets the validator say "\endpython closes a python block, but
  // question opened at line 12 is still open"; a bare terminator would pop
  // whatever was on top and leave nothing to compare. Collapsing WITHIN a family
  // costs nothing, because code blocks are leaves and never nest inside one
  // another. Crossing families still errors -- \endcpp on a python block is a
  // real mistake.
  // ---------------------------------------------------------------------------
  const CODE_FAMILIES = {
    python: {
      canonicalCloser: 'endpython',
      members: ['python', 'pythonremote', 'pythonturtle', 'pythondisplay'],
    },
    cpp: {
      canonicalCloser: 'endcpp',
      members: ['cpp', 'cppdisplay'],
    },
  };

  // ---------------------------------------------------------------------------
  // Paired container blocks. `closeTag` is what must terminate them.
  // `scope` records where the block may legally appear, for the validator and
  // for future authoring help.
  // ---------------------------------------------------------------------------
  const CONTAINERS = {
    questiongroup:  { closeTag: '\\endquestiongroup',  scope: 'root' },
    question:       { closeTag: '\\endquestion',       scope: 'questiongroup' },
    ai:             { closeTag: '\\endai',             scope: 'questiongroup' },
    score:          { closeTag: '\\endscore',          scope: 'question' },
    multiplechoice: { closeTag: '\\endmultiplechoice', scope: 'question' },
    file:           { closeTag: '\\endfile',           scope: 'root' },
    table:          { closeTag: '\\endtable',          scope: 'any' },
  };

  // ---------------------------------------------------------------------------
  // Single-line tags, by the scope they belong to. At most one of each per scope.
  // ---------------------------------------------------------------------------
  const SINGLETONS = {
    root: [
      'title', 'name', 'mode', 'language', 'studentlevel',
      'activitycontext', 'aicodeguidance', 'aimode', 'test',
    ],
    question: [
      'responsemode', 'textresponse', 'sampleresponses',
      'feedbackprompt', 'followupprompt', 'aimode', 'questiontype', 'cognitivetag',
    ],
    ai: [
      'aimodel', 'aititle', 'aiprompt', 'aiguardrail', 'aicontext', 'aiinput',
    ],
  };

  // Question-scope tags the visual editor's inspector owns: it strips these from
  // the body and re-emits them from its own state. Everything else in a question
  // body must be preserved verbatim.
  // `aimode`, `questiontype` and `cognitivetag` are not in this list although
  // they have controls: the serializer keeps the original line verbatim (even
  // an unknown value) unless the control for it is changed.
  const MANAGED_QUESTION_TAGS = SINGLETONS.question.filter(
    (tag) => tag !== 'aimode' && tag !== 'questiontype' && tag !== 'cognitivetag'
  );

  // ---------------------------------------------------------------------------
  // Tags that may appear inline in prose, or repeat freely within their parent.
  // These are never "managed" -- an editor must carry them through untouched.
  // ---------------------------------------------------------------------------
  const INLINE_TAGS = [
    'section',    // \section{Title}{minutes?} - structural, but single-line
    'text',       // free prose block
    'info',       // info bubble
    'image', 'link',
    'mono', 'texttt',
    'item',       // list item, inside \begin{itemize}/\begin{enumerate}
    'row',        // table row, inside \table
    'choice',     // inside \multiplechoice
    'retries',    // \retries{n}
    'include',    // pulls in another source document
    'tresponse',  // legacy alias retained for older activities
  ];

  // ---------------------------------------------------------------------------
  // Closed value sets. Kept here so the validator, the editor's dropdowns and
  // the AI's instructions cannot drift apart on what is allowed.
  // ---------------------------------------------------------------------------
  const ENUMS = {
    mode: ['group', 'test', 'assignment', 'practice', 'demo'],
    scoreType: ['response', 'code', 'output'],
    responsemode: ['questions'],
    // Optional research category for a question. Absent = 'unknown'.
    questiontype: [
      'code_writing', 'code_reading', 'output_prediction', 'debugging',
      'conceptual_explanation', 'application_problem_solving', 'reflection', 'other',
    ],
    // Optional research tag for the kind of thinking a question asks for,
    // alongside its type. Absent = 'unknown'.
    cognitivetag: ['conceptual', 'mechanistic', 'applied', 'evaluative', 'other'],
  };

  // Comma-separated AI-evaluation flags. `aimode` may occur once in the
  // activity preamble and once in an individual question. A question value
  // overrides the activity value. When neither is supplied, these defaults
  // apply: praise for well-reasoned answers and normal evaluation
  // strictness. Additional flags may be added without changing the markup
  // form.
  const COMMA_LIST_VALUES = {
    aimode: {
      values: ['positive', 'no-positive', 'brief', 'lenient'],
      default: ['positive'],
      scopes: ['root', 'question'],
    },
  };

  // ===========================================================================
  // Derived lookups
  // ===========================================================================
  const familyByMember = new Map();
  const familyByCloser = new Map();

  Object.entries(CODE_FAMILIES).forEach(([family, spec]) => {
    familyByCloser.set(spec.canonicalCloser, family);
    spec.members.forEach((member) => {
      familyByMember.set(member, family);
      familyByCloser.set(`end${member}`, family);
    });
  });

  const bare = (tag) => String(tag || '').trim().replace(/^\\/, '').toLowerCase();

  /** Family a block name belongs to, or null if it is not a code block. */
  function familyOfBlock(blockName) {
    return familyByMember.get(bare(blockName)) || null;
  }

  /** Family a closing tag belongs to, or null if it does not close a code block. */
  function familyOfCloser(closerTag) {
    return familyByCloser.get(bare(closerTag)) || null;
  }

  /** True when this closing tag may close this block. */
  function closesBlock(closerTag, blockName) {
    const family = familyOfCloser(closerTag);
    return !!family && family === familyOfBlock(blockName);
  }

  /** The closer that should be WRITTEN for a block, e.g. '\\endpython'. */
  function canonicalCloserFor(blockName) {
    const family = familyOfBlock(blockName);
    return family ? `\\${CODE_FAMILIES[family].canonicalCloser}` : null;
  }

  /** Every closing tag accepted on read. */
  function acceptedClosers() {
    return Array.from(familyByCloser.keys()).map((tag) => `\\${tag}`);
  }

  function isCodeBlock(blockName) {
    return familyByMember.has(bare(blockName));
  }

  const codeMembers = Array.from(familyByMember.keys()).join('|');
  const CODE_OPEN_RE = new RegExp(`^\\\\(${codeMembers})(?:\\{[^}]*\\})?\\s*$`, 'i');
  const CODE_CLOSE_RE = new RegExp(
    `^\\\\(${Array.from(familyByCloser.keys()).join('|')})\\s*$`,
    'i',
  );

  /** Does this line open a code block? */
  function isCodeOpenLine(line) {
    return CODE_OPEN_RE.test(String(line || '').trim());
  }

  /** Does this line close a code block (any accepted spelling)? */
  function isCodeCloseLine(line) {
    return CODE_CLOSE_RE.test(String(line || '').trim());
  }

  /** Closing tag for a container block, e.g. closeTagFor('question'). */
  function closeTagFor(containerName) {
    return CONTAINERS[bare(containerName)]?.closeTag || null;
  }

  function isContainer(name) {
    return Object.prototype.hasOwnProperty.call(CONTAINERS, bare(name));
  }

  // \question{prompt} or \question[2a]{prompt}. The bracketed name, when
  // given, is the question's stable name: its answers are stored under it, so
  // it stays the same when the question moves. Without one, the name is the
  // question's position (group number + letter), as it always was.
  const QUESTION_OPEN = /^\\question(?:\[([^\]\n{}]*)\])?\{/;
  // A number, then one or two lowercase letters: 2a, 3c, 2aa. Same shape as a
  // positional name, so every key pattern that accepts one accepts the other.
  const QUESTION_NAME = /^[1-9][0-9]*[a-z]{1,2}$/;

  /**
   * Read a question's opening line. Returns null when the line does not open
   * a question; otherwise { named, name, plain }: named is whether brackets
   * were written, name their trimmed text (null when not named), and plain the
   * line without the brackets ("\\question{...}"), for readers of the prompt.
   */
  function questionOpen(line) {
    const trimmed = String(line || '').trim();
    const match = trimmed.match(QUESTION_OPEN);
    if (!match) return null;
    const named = match[1] !== undefined;
    return {
      named,
      name: named ? match[1].trim() : null,
      plain: `\\question${trimmed.slice(match[0].length - 1)}`,
    };
  }

  function isQuestionName(name) {
    return QUESTION_NAME.test(String(name ?? ''));
  }

  /**
   * The same question markup with its opening line given this name (or no
   * name, for null). Used to carry a name through edits that rewrite the
   * question, so they never rename it by accident.
   */
  function withQuestionName(markup, name) {
    const lines = String(markup ?? '').split('\n');
    const index = lines.findIndex((l) => l.trim() !== '');
    if (index < 0) return String(markup ?? '');
    const opened = questionOpen(lines[index]);
    if (!opened) return String(markup ?? '');
    const indent = lines[index].match(/^\s*/)[0];
    const body = opened.plain.slice('\\question'.length);
    lines[index] = `${indent}\\question${name ? `[${name}]` : ''}${body}`;
    return lines.join('\n');
  }

  /** The command name in a line, without the backslash: '\\score{2,code}' -> 'score'. */
  function commandName(line) {
    const match = String(line || '').trim().match(/^\\([a-zA-Z]+)/);
    return match ? match[1].toLowerCase() : '';
  }

  const SCORE_LINE = /^\\score\{(\d+)\s*,\s*([^{}]+?)\}\s*(?:\{([\s\S]*)\})?\s*$/i;

  /**
   * Reads a line that gives a question its points; null for any other line.
   * The rubric follows on the next lines up to \endscore, or in a second pair
   * of braces: \score{1,response}{1 point: names the loop}. `rubric` is null in
   * the first form: the block is still open.
   */
  function scoreCommand(line) {
    const match = String(line || '').trim().match(SCORE_LINE);
    if (!match) return null;
    return {
      points: Number.parseInt(match[1], 10),
      type: match[2].trim().toLowerCase(),
      rubric: match[3] === undefined ? null : match[3].trim(),
    };
  }

  /**
   * Every tag the language defines. Used to tell a tag we simply do not know
   * from one we deliberately drop -- the distinction the visual editor needs in
   * order to stop deleting things.
   */
  function allTags() {
    const tags = new Set();
    Object.keys(CONTAINERS).forEach((name) => {
      tags.add(name);
      tags.add(bare(CONTAINERS[name].closeTag));
    });
    familyByMember.forEach((_family, member) => tags.add(member));
    familyByCloser.forEach((_family, closer) => tags.add(closer));
    Object.values(SINGLETONS).forEach((list) => list.forEach((tag) => tags.add(tag)));
    INLINE_TAGS.forEach((tag) => tags.add(tag));
    return tags;
  }

  function isKnownTag(nameOrLine) {
    const name = nameOrLine.includes('\\') ? commandName(nameOrLine) : bare(nameOrLine);
    return allTags().has(name);
  }

  // Older spellings of a mode. Activities written with them keep working.
  const MODE_ALIASES = { normal: 'group', playground: 'demo' };

  /** The mode an authored \mode{...} value stands for, or null when there is none like it. */
  function canonicalMode(rawMode) {
    const mode = String(rawMode || '').trim().toLowerCase();
    const known = Object.hasOwn(MODE_ALIASES, mode) ? MODE_ALIASES[mode] : mode;
    return ENUMS.mode.includes(known) ? known : null;
  }

  return {
    VERSION,

    // Definitions
    CODE_FAMILIES,
    CONTAINERS,
    SINGLETONS,
    MANAGED_QUESTION_TAGS,
    INLINE_TAGS,
    ENUMS,
    canonicalMode,
    scoreCommand,
    COMMA_LIST_VALUES,

    // Code blocks
    familyOfBlock,
    familyOfCloser,
    closesBlock,
    canonicalCloserFor,
    acceptedClosers,
    isCodeBlock,
    isCodeOpenLine,
    isCodeCloseLine,

    // Containers
    closeTagFor,
    isContainer,

    // Questions
    QUESTION_OPEN,
    questionOpen,
    isQuestionName,
    withQuestionName,

    // Utilities
    commandName,
    allTags,
    isKnownTag,
  };
}));
