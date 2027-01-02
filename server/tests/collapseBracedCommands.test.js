const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { collapseBracedCommands, TAG_START } = require('../../shared/collapseBracedCommands.cjs');
const { parseTestQuestionsFromLines, redactMultipleChoiceAnswers } = require('../activity_instances/testQuestions');
const { extractActivityResearchMeta } = require('../../shared/activityResearchMeta.cjs');

// A test with a one-line key and a key whose answer spans two lines, written
// the way authors write program output.
const QUIZ = [
  '\\title{Quiz}',
  '\\mode{test}',
  '\\questiongroup{Pairs}',
  '\\question{What does this code print?}',
  '\\multiplechoice{green and blue, on separate lines}',
  '\\choice{red, green, and blue, each on its own line}',
  '\\choice{green and blue, on separate lines}',
  '\\endmultiplechoice',
  '\\score{1,response}',
  '\\endscore',
  '\\endquestion',
  '\\question{What does this code print?}',
  '\\multiplechoice{HQ',
  '40.7}',
  '\\choice{HQ',
  '-74}',
  '\\choice{HQ',
  '40.7}',
  '\\choice{40.7',
  '-74}',
  '\\choice{Nothing; a pair cannot hold another pair}',
  '\\endmultiplechoice',
  '\\score{1,response}',
  '\\endscore',
  '\\endquestion',
  '\\endquestiongroup',
];

test('collapseBracedCommands joins a command whose braces span lines', () => {
  assert.deepEqual(
    collapseBracedCommands(['\\choice{HQ', '40.7}', 'plain {text', '\\choice{one}']),
    ['\\choice{HQ\n40.7}', 'plain {text', '\\choice{one}']
  );
});

test('grading reads a two-line answer key and its two-line choices', () => {
  const [oneLine, twoLine] = parseTestQuestionsFromLines(QUIZ);

  assert.equal(oneLine.multipleChoice.correctAnswer, 'green and blue, on separate lines');
  assert.equal(oneLine.multipleChoice.choices.length, 2);

  // The page saves the clicked choice as "HQ\n40.7"; the key must be that text.
  assert.equal(twoLine.multipleChoice.correctAnswer, 'HQ\n40.7');
  assert.deepEqual(
    twoLine.multipleChoice.choices.map((c) => c.value),
    ['HQ\n-74', 'HQ\n40.7', '40.7\n-74', 'Nothing; a pair cannot hold another pair']
  );
});

test('answer-key redaction removes a two-line key', () => {
  const redacted = redactMultipleChoiceAnswers(QUIZ);
  const keys = redacted.filter((line) => line.trim().startsWith('\\multiplechoice{'));
  assert.deepEqual(keys, ['\\multiplechoice{}', '\\multiplechoice{}']);
  assert.ok(!redacted.some((line) => line.trim() === '40.7}'), 'no leftover key line');
  assert.ok(redacted.includes('\\choice{HQ\n40.7}'), 'choices are kept');
});

test('research metadata counts a two-line key as graded, not a survey', () => {
  const { questions } = extractActivityResearchMeta(QUIZ);
  const surveys = [...questions.values()].map((q) => q.isSurvey);
  assert.deepEqual(surveys, [false, false]);
});

test('the page joins lines with this same module, not a copy', () => {
  const page = fs.readFileSync(
    path.join(__dirname, '../../client/src/utils/parseSheet.jsx'),
    'utf8'
  );
  assert.ok(page.includes("from '../../../shared/collapseBracedCommands.cjs'"), 'page imports the shared joiner');
  assert.ok(!page.includes('function collapseBracedCommands'), 'page has no copy of its own');
});

test('a named question line is joined like an unnamed one', () => {
  assert.ok(TAG_START.test('\\question[2a]{What'));
  assert.deepEqual(
    collapseBracedCommands(['\\question[2a]{What does', 'this print?}', '\\endquestion']),
    ['\\question[2a]{What does\nthis print?}', '\\endquestion']
  );
});
