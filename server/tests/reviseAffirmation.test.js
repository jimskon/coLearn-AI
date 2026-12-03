'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

process.env.OPENAI_API_KEY = process.env.OPENAI_API_KEY || 'test-key';

const { buildStudentResponsePrompt } = require('../ai/controller');

// A wrong answer sent back with "Yes—the Reverse: line contains..." looked like
// approval to the group, who then could not tell why they were not moving on.
// A revise message must make clear the answer is not done and give a hint;
// it says specifically what the group got right, then scaffolds the rest.

const BASE = {
  questionText: 'Predict the output.',
  studentAnswer: 'It prints not found.',
  feedbackPrompt: 'Expect index 0.',
  guidance: '',
  classGuidance: '',
  instanceId: null,
  qid: '1a',
};

const ruleFor = async (overrides = {}) => {
  const { sys } = await buildStudentResponsePrompt({ ...BASE, ...overrides });
  return sys.split('\n').find((line) => line.startsWith('REVISE MESSAGE RULE')) || '';
};

test('a revise message must give a hint and not read as approval', async () => {
  const rule = await ruleFor();
  assert.match(rule, /hint or question/);
  assert.match(rule, /'Yes'/);
});

test('with or without \\aimode{positive}, it says what is right, then scaffolds', async () => {
  for (const mode of ['positive', '']) {
    const rule = await ruleFor({ activityAiMode: mode, questionAiMode: '' });
    assert.match(rule, /first say specifically which part is right/);
    assert.match(rule, /hint or question/);
  }
});

test('hints may not offer the right answer as one of the choices', async () => {
  const { sys } = await buildStudentResponsePrompt({ ...BASE });
  const rule = sys.split('\n').find((line) => line.startsWith('HINT GIVEAWAY RULE')) || '';
  assert.match(rule, /one of two or more options/);
  assert.match(rule, /point to something the student can examine or try/);
});

test('revise may not ask for something the answer already states', async () => {
  const { sys } = await buildStudentResponsePrompt({ ...BASE });
  const rule = sys.split('\n').find((line) => line.startsWith('ALREADY-MET RULE')) || '';
  assert.match(rule, /already states that idea anywhere, in any wording, order, or notation/);
  assert.match(rule, /return decision=accepted/);
});
