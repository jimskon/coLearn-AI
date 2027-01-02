const test = require('node:test');
const assert = require('node:assert/strict');

const { outlineActivity, answerKeyPrefixes, countGroups } = require('../../shared/questionEngine.cjs');

const names = (text) => outlineActivity(text).questions.map((q) => q.name);

test('numbers questions by group and letter', () => {
  const text = [
    '\\questiongroup{One}',
    '\\question{A}', '\\endquestion',
    '\\question{B}', '\\endquestion',
    '\\endquestiongroup',
    '\\questiongroup{Two}',
    '\\question{C}', '\\endquestion',
    '\\endquestiongroup',
  ].join('\n');
  assert.deepEqual(names(text), ['1a', '1b', '2a']);
  assert.equal(countGroups(text), 2);
});

test('joins multi-line question prompts before numbering', () => {
  const text = '\\questiongroup{G}\n\\question{first line\nsecond line}\n\\endquestion\n\\question{x}\n\\endquestion\n\\endquestiongroup';
  const { questions } = outlineActivity(text);
  assert.deepEqual(questions.map((q) => [q.name, q.line]), [['1a', 2], ['1b', 4]]);
});

test('code cells are numbered across languages in source order', () => {
  const text = [
    '\\questiongroup{G}',
    '\\question{Q}',
    '\\python', 'print(1)', '\\endpython',
    '\\cpp', 'int main(){}', '\\endcpp',
    '\\pythonturtle{400,300}', 'pass', '\\endpythonturtle',
    '\\endquestion',
    '\\endquestiongroup',
  ].join('\n');
  const [q] = outlineActivity(text).questions;
  assert.deepEqual(q.codeCells, [
    { index: 1, lang: 'python' },
    { index: 2, lang: 'cpp' },
    { index: 3, lang: 'python' },
  ]);
  assert.deepEqual(answerKeyPrefixes(q), ['1a', '1acode1', '1acode2', '1acode3']);
});

test('markup inside code and display blocks is not counted', () => {
  const text = [
    '\\questiongroup{G}',
    '\\question{Real}',
    '\\python', '# \\question{not a question}', '\\question{also not}', '\\endpython',
    '\\endquestion',
    '\\pythondisplay', '\\questiongroup{not a group}', '\\endpythondisplay',
    '\\question{Second}', '\\endquestion',
    '\\endquestiongroup',
  ].join('\n');
  const outline = outlineActivity(text);
  assert.deepEqual(outline.questions.map((q) => q.name), ['1a', '1b']);
  assert.equal(outline.groups.length, 1);
});

test('a \\python line inside a C++ body is C++ code, but \\cpp opens a new block', () => {
  const text = [
    '\\questiongroup{G}',
    '\\question{Q}',
    '\\cpp', '\\python', '\\question{inside cpp}', '\\endcpp',
    '\\endquestion',
    '\\endquestiongroup',
  ].join('\n');
  const [q] = outlineActivity(text).questions;
  assert.deepEqual(names(text), ['1a']);
  assert.deepEqual(q.codeCells, [{ index: 1, lang: 'cpp' }]);
});

test('a \\score body swallows every line up to \\endscore', () => {
  const text = [
    '\\questiongroup{G}',
    '\\question{Q}',
    '\\score{5,response}', '\\question{inside score}', '\\endscore',
    '\\endquestion',
    '\\question{After}', '\\endquestion',
    '\\endquestiongroup',
  ].join('\n');
  assert.deepEqual(names(text), ['1a', '1b']);
});

test('a question inside a \\file body still counts, as on the page', () => {
  const text = [
    '\\questiongroup{G}',
    '\\question{Q}',
    '\\file{notes.txt}', '\\endquestion', '\\question{in file}', '\\endfile',
    '\\endquestion',
    '\\endquestiongroup',
  ].join('\n');
  assert.deepEqual(names(text), ['1a', '1b']);
});

test('tables inside a question are counted; a standalone table is not a question', () => {
  const text = [
    '\\questiongroup{G}',
    '\\table{Standalone}', '\\row{a}{b}', '\\endtable',
    '\\question{Q}',
    '\\table{T0}', '\\endtable',
    '\\table{T1}', '\\endtable',
    '\\endquestion',
    '\\endquestiongroup',
  ].join('\n');
  const outline = outlineActivity(text);
  assert.deepEqual(outline.questions.map((q) => [q.name, q.tables]), [['1a', 2]]);
  assert.deepEqual(answerKeyPrefixes(outline.questions[0]), ['1a', '1atable0cell', '1atable1cell']);
});

test('lines inside an open multiple choice are swallowed until it ends', () => {
  const text = [
    '\\questiongroup{G}',
    '\\question{Q}',
    '\\multiplechoice{b}', '\\choice{a}', '\\table{swallowed}', '\\choice{b}', '\\endmultiplechoice',
    '\\endquestion',
    '\\endquestiongroup',
  ].join('\n');
  const [q] = outlineActivity(text).questions;
  assert.equal(q.tables, 0);
});

test('a question outside any group reuses the previous group number and is reported', () => {
  const text = [
    '\\questiongroup{G}', '\\question{A}', '\\endquestion', '\\endquestiongroup',
    '\\question{Stray}', '\\endquestion',
  ].join('\n');
  const outline = outlineActivity(text);
  assert.deepEqual(outline.questions.map((q) => [q.name, q.inGroup]), [['1a', true], ['1b', false]]);
  assert.ok(outline.issues.some((i) => /outside any/.test(i.message)));
});

test('more than 26 questions in a group is reported, and names follow the page', () => {
  const lines = ['\\questiongroup{G}'];
  for (let i = 0; i < 27; i += 1) lines.push(`\\question{Q${i}}`, '\\endquestion');
  lines.push('\\endquestiongroup');
  const outline = outlineActivity(lines.join('\n'));
  assert.equal(outline.questions[25].name, '1z');
  assert.equal(outline.questions[26].name, '1{');
  assert.ok(outline.issues.some((i) => /More than 26/.test(i.message)));
});

test('\\questiontype and other \\question-prefixed commands are not questions', () => {
  const text = '\\questiongroup{G}\n\\question{A}\n\\questiontype{recall}\n\\endquestion\n\\endquestiongroup';
  assert.deepEqual(names(text), ['1a']);
});

test('an activity with no groups counts as one group', () => {
  assert.equal(countGroups('just text'), 1);
});

test('a heading swallowed by an unclosed brace is reported and not counted, as on the page', () => {
  const text = [
    '\\questiongroup{One}',
    '\\question{A}',
    '\\sampleresponses{never closed',
    '\\endquestion',
    '\\endquestiongroup',
    '\\questiongroup{Two}',
    '\\question{B}', '\\endquestion',
    '\\endquestiongroup',
  ].join('\n');
  const outline = outlineActivity(text);
  assert.equal(outline.groups.length, 1);
  assert.ok(outline.issues.some((i) => /swallows a later \\questiongroup/.test(i.message)));
});

// ---- Named questions: \question[2a]{...} ----

const { questionOpen, withQuestionName, isQuestionName } = require('../../shared/activityGrammar.cjs');
const { extractActivityResearchMeta } = require('../../shared/activityResearchMeta.cjs');
const { inventoryActivity } = require('../../shared/activityStructureDiff.cjs');
const { parseTestQuestionsFromLines } = require('../activity_instances/testQuestions');

// The same activity before and after question 1b is moved to the front of
// group 2, with every question named.
const NAMED_BEFORE = [
  '\\questiongroup{One}',
  '\\question[1a]{First}', '\\endquestion',
  '\\question[1b]{Second}', '\\python', 'print(1)', '\\endpython', '\\endquestion',
  '\\endquestiongroup',
  '\\questiongroup{Two}',
  '\\question[2a]{Third}', '\\endquestion',
  '\\endquestiongroup',
].join('\n');
const NAMED_AFTER = [
  '\\questiongroup{One}',
  '\\question[1a]{First}', '\\endquestion',
  '\\endquestiongroup',
  '\\questiongroup{Two}',
  '\\question[1b]{Second}', '\\python', 'print(1)', '\\endpython', '\\endquestion',
  '\\question[2a]{Third}', '\\endquestion',
  '\\endquestiongroup',
].join('\n');

test('a named question keeps its name, and its code cell key, when moved', () => {
  const before = outlineActivity(NAMED_BEFORE);
  const after = outlineActivity(NAMED_AFTER);
  assert.deepEqual(before.questions.map((q) => q.name), ['1a', '1b', '2a']);
  assert.deepEqual(after.questions.map((q) => q.name), ['1a', '1b', '2a']);
  const moved = after.questions.find((q) => q.name === '1b');
  assert.equal(moved.group, 2);
  assert.equal(moved.letter, 'a'); // its position, for display
  assert.equal(moved.positionalName, '2a');
  assert.ok(answerKeyPrefixes(moved).includes('1bcode1'));
  assert.deepEqual(after.issues, []);
});

test('without brackets nothing changes: names are positions', () => {
  const plain = NAMED_AFTER.replace(/\\question\[[^\]]*\]/g, '\\question');
  const outline = outlineActivity(plain);
  assert.deepEqual(outline.questions.map((q) => q.name), ['1a', '2a', '2b']);
  assert.ok(outline.questions.every((q) => !q.named));
  assert.deepEqual(outline.issues, []);
});

test('bad, duplicate and missing names are reported as name issues', () => {
  const text = [
    '\\questiongroup{One}',
    '\\question[1a]{A}', '\\endquestion',
    '\\question[1a]{B}', '\\endquestion',
    '\\question[Q3]{C}', '\\endquestion',
    '\\question{D}', '\\endquestion',
    '\\endquestiongroup',
  ].join('\n');
  const { questions, issues } = outlineActivity(text);
  const nameIssues = issues.filter((i) => i.kind === 'name');
  assert.ok(nameIssues.some((i) => i.line === 4 && /already used on line 2/.test(i.message)));
  assert.ok(nameIssues.some((i) => i.line === 6 && /not a question name/.test(i.message)));
  assert.ok(nameIssues.some((i) => i.line === 8 && /has no name/.test(i.message)));
  // A bad name falls back to the position so the page still works.
  assert.equal(questions[2].name, '1c');
});

test('the server readers use names: research, structure diff, test questions', () => {
  const research = [...extractActivityResearchMeta(NAMED_AFTER).questions.values()];
  assert.deepEqual(research.map((q) => [q.qid, q.groupNum]), [['1a', 1], ['1b', 2], ['2a', 2]]);
  assert.deepEqual([...inventoryActivity(NAMED_AFTER).questions.keys()], ['1a', '1b', '2a']);
  const tq = parseTestQuestionsFromLines(NAMED_AFTER.split('\n'));
  assert.deepEqual(tq.map((q) => [q.name, q.questionText.split(' ')[0]]), [['1a', 'First'], ['1b', 'Second'], ['2a', 'Third']]);
});

test('question line helpers', () => {
  assert.deepEqual(questionOpen('  \\question[ 2a ]{Hi}'), { named: true, name: '2a', plain: '\\question{Hi}' });
  assert.deepEqual(questionOpen('\\question{Hi}'), { named: false, name: null, plain: '\\question{Hi}' });
  assert.equal(questionOpen('\\questiongroup{G}'), null);
  assert.equal(questionOpen('\\questiontype{code}'), null);
  assert.ok(isQuestionName('2a') && isQuestionName('12aa'));
  assert.ok(!isQuestionName('2') && !isQuestionName('a2') && !isQuestionName('2A') && !isQuestionName('2abc') && !isQuestionName('02a'));
  const q = '\\question{Old}\n\\python\nx\n\\endpython\n\\endquestion';
  assert.equal(withQuestionName(q, '3b').split('\n')[0], '\\question[3b]{Old}');
  assert.equal(withQuestionName(withQuestionName(q, '3b'), null), q);
  assert.equal(withQuestionName('not a question', '3b'), 'not a question');
});

// ---- Naming questions in the author's text ----

const { nameQuestions, namesInAnswerKeys } = require('../../shared/questionEngine.cjs');

test('naming an unnamed activity keeps every key: names are the positions', () => {
  const text = [
    '\\questiongroup{One}',
    '  \\question{First', 'over two lines}', '\\python', '\\question{not a question}', '\\endpython', '\\endquestion',
    '\\question{Second}', '\\endquestion',
    '\\endquestiongroup',
    '\\questiongroup{Two}',
    '\\question{Third}', '\\endquestion',
    '\\endquestiongroup',
  ].join('\n');
  const before = outlineActivity(text).questions.map((q) => q.name);
  const { text: named, assigned } = nameQuestions(text, { usedNames: ['1a', '2a', '7c'] });
  assert.deepEqual(assigned, [{ line: 2, name: '1a' }, { line: 8, name: '1b' }, { line: 12, name: '2a' }]);
  const lines = named.split('\n');
  assert.equal(lines[1], '  \\question[1a]{First');
  assert.equal(lines[4], '\\question{not a question}'); // inside code: untouched
  assert.equal(lines.length, text.split('\n').length);
  const after = outlineActivity(named);
  assert.deepEqual(after.questions.map((q) => q.name), before);
  assert.ok(after.questions.every((q) => q.named));
  assert.deepEqual(after.issues, []);
});

test('a new question in a named activity gets a fresh, never-used name', () => {
  const text = [
    '\\questiongroup{One}',
    '\\question[1a]{A}', '\\endquestion',
    '\\question{New}', '\\endquestion',
    '\\question[1c]{C}', '\\endquestion',
    '\\endquestiongroup',
  ].join('\n');
  // 1b holds answers from a question that was removed: not reused.
  const { text: named, assigned } = nameQuestions(text, { usedNames: ['1a', '1b', '1c'] });
  assert.deepEqual(assigned, [{ line: 4, name: '1d' }]);
  assert.deepEqual(outlineActivity(named).questions.map((q) => q.name), ['1a', '1d', '1c']);
  assert.deepEqual(outlineActivity(named).issues, []);
});

test('naming leaves named questions alone, even bad or repeated ones', () => {
  const text = '\\questiongroup{G}\n\\question[1a]{A}\n\\endquestion\n\\question[1a]{Copy}\n\\endquestion\n\\endquestiongroup';
  assert.equal(nameQuestions(text).text, text);
  assert.deepEqual(nameQuestions(text).assigned, []);
});

test('a position that is not a valid name gets a fresh one', () => {
  const lines = ['\\questiongroup{G}'];
  for (let i = 0; i < 27; i += 1) lines.push(`\\question{Q${i}}`, '\\endquestion');
  lines.push('\\endquestiongroup');
  const { assigned } = nameQuestions(lines.join('\n'));
  assert.equal(assigned.length, 27);
  assert.equal(assigned[25].name, '1z');
  assert.equal(assigned[26].name, '1aa');
});

test('names in stored answer keys', () => {
  assert.deepEqual(
    namesInAnswerKeys(['1a', '1acode1', '1aFM', '1btable0cell0_1', '2ab', '2abS', '3state', 'attempt:2', 'testTotalScore', '1sS', 'file:x.py']),
    ['1a', '1b', '1s', '2ab']
  );
});

test('test questions: research tags are not part of the text the grader reads', () => {
  const tq = parseTestQuestionsFromLines([
    '\\questiongroup{G}',
    '\\question{What does x hold?}',
    '\\questiontype{code_reading}',
    '\\cognitivetag{mechanistic}',
    '\\endquestion',
    '\\endquestiongroup',
  ]);
  assert.equal(tq.length, 1);
  assert.doesNotMatch(tq[0].questionText, /questiontype|cognitivetag/);
  assert.match(tq[0].questionText, /What does x hold\?/);
});

test('isNamed tells an activity with question names from one without', () => {
  const { isNamed, nameQuestions } = require('../../shared/questionEngine.cjs');
  const text = '\\questiongroup{G}\n\\question{A}\n\\endquestion\n\\endquestiongroup';
  assert.equal(isNamed(text), false);
  assert.equal(isNamed(nameQuestions(text).text), true);
  assert.equal(isNamed(''), false);
  // Named once, always the same: opening and saving again changes nothing.
  const named = nameQuestions(text).text;
  assert.equal(nameQuestions(named).text, named);
});

test('a \\score line with its rubric in braces swallows nothing', () => {
  const text = [
    '\\questiongroup{G}',
    '\\question{Q}', '\\score{5,response}{Full marks for', 'the loop}', '\\cpp', '\\endcpp', '\\endquestion',
    '\\question{After}', '\\endquestion',
    '\\endquestiongroup',
  ].join('\n');
  assert.deepEqual(names(text), ['1a', '1b']);
  assert.equal(outlineActivity(text).questions[0].codeCells.length, 1);
});
