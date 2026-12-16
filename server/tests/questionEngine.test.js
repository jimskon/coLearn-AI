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
