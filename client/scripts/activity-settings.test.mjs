import test from 'node:test';
import assert from 'node:assert/strict';
import {
  readActivitySettings, readAiMode, settingProblem, writeActivitySettings, writeAiMode,
} from '../src/utils/activitySettings.js';
import { serializeQuestionComponent, serializeQuestionGroupComponent } from '../src/utils/creatorComponentSerialization.js';

const source = String.raw`\title{Lists}
\mode{group}
% a note to myself
\studentlevel{First year}
\activitycontext{Lists in Python,
with \texttt{append} and {braces}}
\aimode{lenient, brief}
\retries{2}

\questiongroup{Indexing}
\question{Why?}
\aimode{no-positive}
\textresponse{2}
\endquestion
\pythondisplay
\language{not a header}
\endpythondisplay
\endquestiongroup`;

test('settings typed by hand are read, also over several lines', () => {
  assert.deepEqual(readActivitySettings(source), {
    mode: 'group',
    language: '',
    studentLevel: 'First year',
    activityContext: 'Lists in Python,\nwith \\texttt{append} and {braces}',
    aiCodeGuidance: '',
    aiMode: 'lenient, brief',
  });
  assert.equal(readActivitySettings('').mode, 'group');
  assert.equal(readActivitySettings('\\title{Quiz}\n\\test').mode, 'test');
});

test('nothing changes when no setting changes', () => {
  assert.equal(writeActivitySettings(source, readActivitySettings(source)), source);
});

test('a change touches only the lines of that setting', () => {
  assert.equal(
    writeActivitySettings(source, { activityContext: 'Short' }),
    source.replace(/\\activitycontext\{[\s\S]*?braces\}\}/, '\\activitycontext{Short}'),
  );
  assert.equal(writeActivitySettings(source, { studentLevel: '' }), source.replace('\\studentlevel{First year}\n', ''));
});

test('a new setting goes after the earlier ones, never into code or a question', () => {
  assert.equal(
    writeActivitySettings(source, { language: 'Swedish' }),
    source.replace('\\mode{group}\n', '\\mode{group}\n\\language{Swedish}\n'),
  );
  assert.equal(writeActivitySettings('\\questiongroup{A}', { aiMode: 'lenient' }), '\\aimode{lenient}\n\\questiongroup{A}');
});

test('changing the type replaces the old \\test tag', () => {
  assert.equal(writeActivitySettings('\\title{Quiz}\n\\test\nx', { mode: 'group' }), '\\title{Quiz}\n\\mode{group}\nx');
});

test('\\aimode settings change one at a time and keep other values', () => {
  assert.deepEqual(readAiMode('lenient, brief'), { praise: '', lenient: true });
  assert.equal(writeAiMode('lenient, brief', { praise: 'off' }), 'no-positive,lenient,brief');
  assert.equal(writeAiMode('no-positive', { praise: '' }), '');
  assert.equal(writeAiMode('positive', { lenient: true }), 'positive,lenient');
});

test('unmatched braces are refused', () => {
  assert.equal(settingProblem('a {b} c'), '');
  assert.ok(settingProblem('a {b'));
  assert.ok(settingProblem('a } {'));
});

const block = { aiMode: 'no-positive', sourceMeta: { questionLine: 11, endQuestionLine: 14 } };
const edits = (more) => ({ prompt: 'Why?', responseLines: '2', aiMode: 'no-positive', cognitiveTag: '', ...more });

test('question settings are kept, changed, added and removed', () => {
  assert.equal(serializeQuestionComponent(source, block, edits()), source);
  assert.equal(
    serializeQuestionComponent(source, block, edits({ aiMode: 'positive' })),
    source.replace('\\aimode{no-positive}', '\\aimode{positive}'),
  );
  assert.equal(serializeQuestionComponent(source, block, edits({ aiMode: '' })), source.replace('\\aimode{no-positive}\n', ''));
  assert.equal(
    serializeQuestionComponent(source, block, edits({ cognitiveTag: 'applied' })),
    source.replace('\\endquestion\n', '\\cognitivetag{applied}\n\\endquestion\n'),
  );
});

test('an old \\retries line in a group stays when the group is edited', () => {
  const old = '\\questiongroup{A}\n\\retries{3}\n\\question{Q}\n\\endquestion\n\\endquestiongroup';
  const group = { sourceMeta: { groupLine: 1, endGroupLine: 5, retriesLine: 2 } };
  assert.equal(serializeQuestionGroupComponent(old, group, { title: 'B' }), old.replace('{A}', '{B}'));
});

test('a playground, the older name for a demo, reads as a demo and is not rewritten by other changes', () => {
  const source = '\\title{Try it}\n\\mode{playground}\nx';
  assert.equal(readActivitySettings(source).mode, 'demo');
  assert.equal(writeActivitySettings(source, readActivitySettings(source)), source);
  assert.equal(writeActivitySettings(source, { mode: 'group' }), '\\title{Try it}\n\\mode{group}\nx');
});
