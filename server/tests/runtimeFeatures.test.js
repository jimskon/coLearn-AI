const test = require('node:test');
const assert = require('node:assert/strict');

const {
  getRuntimeFeatures,
  getRuntimeFeatureConfig,
  getAiModels,
  pickModel,
  modelProvider,
  isModelUsable,
  isReasoningModel,
  envReasoningEffort,
} = require('../utils/runtimeFeatures');

test('getRuntimeFeatures returns known defaults when env is empty', () => {
  assert.deepEqual(getRuntimeFeatures({}), {
    remoteCpp: false,
    remotePython: false,
  });
});

test('getRuntimeFeatures merges RUNTIME_FEATURE_* flags', () => {
  assert.deepEqual(getRuntimeFeatures({
    RUNTIME_FEATURE_REMOTE_CPP: '1',
    RUNTIME_FEATURE_REMOTE_PYTHON: 'true',
    RUNTIME_FEATURE_SOMETHING_ELSE: 'yes',
  }), {
    remoteCpp: true,
    remotePython: true,
    somethingElse: true,
  });
});

test('getRuntimeFeatureConfig wraps features for API responses', () => {
  assert.deepEqual(getRuntimeFeatureConfig({
    RUNTIME_FEATURE_REMOTE_CPP: '0',
    RUNTIME_FEATURE_REMOTE_PYTHON: '1',
  }), {
    features: {
      remoteCpp: false,
      remotePython: true,
    },
    // Deployment defaults ride alongside the switches: values the client needs
    // before it has parsed an activity. Unset here, so language is English.
    defaults: {
      language: 'English',
    },
    // Model menus (AI_BLOCK_MODELS, CREATOR_MODELS); unset, so the defaults.
    models: {
      aiBlock: ['gpt-6-luna', 'gpt-4o-mini'],
      creator: ['gpt-6-luna', 'gpt-6.1-terra'],
    },
  });
});

test('AI models come from server/.env; unlisted models use the first', () => {
  const env = {
    OPENAI_MODEL: 'model-a',
    AI_BLOCK_MODELS: ' model-b, model-c ,model-b',
  };
  const models = getAiModels(env);
  assert.equal(models.feedback, 'model-a');
  assert.equal(models.grading, 'model-a'); // falls back to OPENAI_MODEL
  assert.deepEqual(models.aiBlock, ['model-b', 'model-c']);
  assert.equal(pickModel('model-c', models.aiBlock), 'model-c');
  assert.equal(pickModel('retired-model', models.aiBlock), 'model-b');
  assert.equal(isReasoningModel('gpt-4o-mini'), false);
  assert.equal(isReasoningModel('gpt-6-luna'), true);
  assert.equal(envReasoningEffort('E', 'low', {}), 'low');
  assert.equal(envReasoningEffort('E', 'low', { E: '' }), '');
  assert.equal(envReasoningEffort('E', '', { E: 'bogus' }), '');
});

test('without AI_* settings everything stays on OpenAI', () => {
  assert.deepEqual(getAiModels({ OPENAI_API_KEY: 'k', ANTHROPIC_API_KEY: 'k' }), {
    provider: 'openai',
    feedback: 'gpt-6-luna',
    choices: ['gpt-6-luna'], // one choice: no menu
    grading: 'gpt-6-luna',
    aiBlock: ['gpt-6-luna', 'gpt-4o-mini'],
    creator: ['gpt-6-luna', 'gpt-6.1-terra'],
    fallback: '',
  });
});

test('AI_PROVIDER=anthropic moves every job to Claude; the OPENAI_* models are ignored', () => {
  const env = {
    OPENAI_API_KEY: 'k', ANTHROPIC_API_KEY: 'k', AI_PROVIDER: 'anthropic',
    OPENAI_MODEL: 'gpt-6-luna', OPENAI_GRADING_MODEL: 'gpt-6.1-terra',
  };
  const models = getAiModels(env);
  assert.equal(models.feedback, 'claude-opus-5-6');
  assert.equal(models.grading, 'claude-opus-5-6');
  assert.deepEqual(models.choices, ['claude-opus-5-6', 'claude-sonnet-5-6', 'claude-haiku-5-5']);
  assert.equal(models.aiBlock[0], 'claude-opus-5-6');
  assert.equal(models.creator[0], 'claude-opus-5-6');
});

test('changing AI_PROVIDER alone switches, even with the other provider in AI_MODEL', () => {
  const env = { OPENAI_API_KEY: 'k', ANTHROPIC_API_KEY: 'k', AI_MODEL: 'claude-sonnet-5-6', AI_PROVIDER: 'openai' };
  assert.equal(getAiModels(env).feedback, 'gpt-6-luna');
  assert.equal(getAiModels({ ...env, AI_PROVIDER: '' }).feedback, 'claude-sonnet-5-6');
});

test('the choices mix providers but leave out models without a key', () => {
  const env = {
    ANTHROPIC_API_KEY: 'k', AI_PROVIDER: 'anthropic', AI_MODEL: 'claude-sonnet-5-6',
    AI_MODEL_CHOICES: 'claude-opus-5-6, claude-sonnet-5-6, gpt-6-luna',
  };
  assert.deepEqual(getAiModels(env).choices, ['claude-sonnet-5-6', 'claude-opus-5-6']);
  assert.deepEqual(getAiModels({ ...env, OPENAI_API_KEY: 'k' }).choices, ['claude-sonnet-5-6', 'claude-opus-5-6', 'gpt-6-luna']);
  assert.equal(modelProvider('claude-opus-5-6'), 'anthropic');
  assert.equal(isModelUsable('gpt-6-luna', { OPENAI_API_KEY: 'test-key' }), false);
  assert.equal(isModelUsable('', { OPENAI_API_KEY: 'k' }), false);
});
