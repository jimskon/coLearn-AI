import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

// parseSheet.jsx needs a bundler. Only the reading part is tested, so whatever
// it draws with (React, the code editors, the terminal) is left out.
const drawing = {
  name: 'no-drawing',
  enforce: 'pre',
  resolveId: (id, from) => (from && (/^[^./]/.test(id) || /components\/|\.jsx$/.test(id)) ? '\0drawing' : null),
  load: (id) => (id === '\0drawing' ? 'export default {};' : null),
};

let parser;
async function loadParser() {
  if (parser) return parser;
  const result = await build({
    configFile: false,
    logLevel: 'silent',
    root: fileURLToPath(new URL('..', import.meta.url)),
    esbuild: { jsx: 'automatic' },
    plugins: [drawing],
    build: {
      write: false,
      minify: false,
      lib: { entry: 'src/utils/parseSheet.jsx', formats: ['es'] },
      rollupOptions: { shimMissingExports: true },
    },
  });
  const { code } = [result].flat()[0].output[0];
  parser = await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
  return parser;
}

test('line numbers are those of the source, also after a tag of several lines', async () => {
  const { parseSheetToBlocks } = await loadParser();
  const lines = String.raw`\title{Lists}
\activitycontext{First line.
Second line.
Third line.}
\questiongroup{A}
\question[1a]{Two
lines?}
\sampleresponses{Yes,
two.}
\textresponse{2}
\python
print(1)
\endpython
\endquestion
\endquestiongroup
\bogusmode{x}
\textresponse{3}`.split('\n');
  const { blocks, issues } = parseSheetToBlocks(lines, { returnIssues: true });
  const at = (n) => lines[n - 1];

  const group = blocks.find((block) => block.type === 'groupIntro').sourceMeta;
  assert.equal(at(group.groupLine), '\\questiongroup{A}');
  assert.equal(at(group.endGroupLine), '\\endquestiongroup');

  const question = blocks.find((block) => block.type === 'question');
  assert.equal(question.questionName, '1a');
  assert.equal(at(question.sourceMeta.questionLine), '\\question[1a]{Two');
  assert.equal(at(question.sourceMeta.endQuestionLine), '\\endquestion');
  assert.equal(at(question.sourceMeta.sampleLines[0]), '\\sampleresponses{Yes,');
  assert.equal(at(question.sourceMeta.textResponseLine), '\\textresponse{2}');

  for (const issue of issues.filter((entry) => entry.context)) {
    assert.ok(at(issue.line).startsWith(issue.context.split('\n')[0]), issue.message);
  }
});

test('points with the rubric in braces count, and never show in the question', async () => {
  const { parseSheetToBlocks } = await loadParser();
  const read = (...score) => {
    const { blocks, issues } = parseSheetToBlocks(['\\title{Q}', '\\mode{test}', '\\questiongroup{A}', '\\question{Which?}',
      ...score, '\\textresponse{2}', '\\endquestion', '\\endquestiongroup'], { returnIssues: true });
    const { prompt, scores, responseLines } = blocks.find((block) => block.type === 'question');
    return { prompt, scores, responseLines, issues: issues.map((issue) => issue.message) };
  };
  const block = read('\\score{4,code}', '2 points: range(5).', '2 points: {72}.', '\\endscore');
  assert.equal(block.scores.code.points, 4);
  assert.deepEqual(block.issues, []);
  assert.deepEqual(read('\\score{4,code}{2 points: range(5).', '2 points: {72}.}'), block);

  for (const wrong of ['\\score{four,code}{the answer}', '\\endscore']) {
    const { prompt, issues } = read(wrong);
    assert.equal(prompt, 'Which?');
    assert.equal(issues.length, 2, 'the line, and a test without points');
  }
});

test('the text for the editor keeps its formatting tags', async () => {
  const { parseSheetToBlocks } = await loadParser();
  const { blocks } = parseSheetToBlocks(String.raw`\questiongroup{Use \texttt{append}}
\question{What does \texttt{fruits[4]} do?}
\text{More to read.}
\sampleresponses{An \textbf{error}.}
\feedbackprompt{Look for \texttt{IndexError}.}
\endquestion
\ai{explain}
\aiprompt{Ask about \texttt{pop}.}
\endai
\endquestiongroup`.split('\n'), { returnIssues: true });
  const written = (type) => blocks.find((block) => block.type === type).written;
  assert.deepEqual(written('groupIntro'), { title: 'Use \\texttt{append}' });
  assert.deepEqual(written('question'), {
    prompt: 'What does \\texttt{fruits[4]} do?',
    sample: 'An \\textbf{error}.',
    feedback: 'Look for \\texttt{IndexError}.',
  });
  assert.deepEqual(written('ai'), { prompt: 'Ask about \\texttt{pop}.' });
});
