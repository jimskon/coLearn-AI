'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

process.env.OPENAI_API_KEY = process.env.OPENAI_API_KEY || 'test-key';

const { buildStudentResponsePrompt } = require('../ai/controller');

// A wrong answer sent back with "Yes—the Reverse: line contains..." looked like
// approval to the group, who then could not tell why they were not moving on.
// A revise message must make clear the answer is not done and give a hint;
// with positive feedback on, it also names what the group got right.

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

test('with \\aimode{positive}, it names what the group got right first', async () => {
  assert.match(await ruleFor({ activityAiMode: 'positive' }), /Name one specific thing the group got right/);
  assert.doesNotMatch(await ruleFor({ activityAiMode: '', questionAiMode: '' }), /got right/);
});
