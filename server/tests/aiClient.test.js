'use strict';

// The shared AI module (ai/client.js): which provider answers, how a request is
// put to Claude, what happens when a model fails, and what is recorded. No call
// leaves the machine: both providers and the database are stand-ins.

const test = require('node:test');
const assert = require('node:assert/strict');

Object.assign(process.env, {
  OPENAI_API_KEY: 'unit-openai',
  ANTHROPIC_API_KEY: 'unit-anthropic',
  AI_PROVIDER: 'anthropic',
  AI_MODEL: 'claude-opus-5-6',
  AI_MODEL_CHOICES: 'claude-opus-5-6,claude-sonnet-5-6,gpt-6-luna',
  AI_FALLBACK_MODEL: 'gpt-6-luna',
  AI_MONTHLY_BUDGET: '100',
});

const db = require('../db');
const { runAi, openai, __testHooks } = require('../ai/client');
const usage = require('../ai/usage');
const { estimateCost, typicalCheckCost, modelLabel } = require('../ai/pricing');
const { evaluateCode } = require('../ai/controller');
const { gradeTestQuestion } = require('../ai/grading');

const GOOD = '{"accepted":true,"feedback":null,"error_line":null,"error_reason":null}';
const claudeReply = (text, extra = {}) => ({
  stop_reason: 'end_turn',
  content: [{ type: 'thinking', thinking: '' }, { type: 'text', text }],
  usage: { input_tokens: 1000, cache_read_input_tokens: 3000, cache_creation_input_tokens: 1000, output_tokens: 500 },
  ...extra,
});

let claude; // (request, options) => reply
let gpt;
let monthSoFar;
let chosen;
let claudeCalls;
let gptCalls;
let saved;
const originalQuery = db.query;

test.beforeEach(() => {
  claudeCalls = [];
  gptCalls = [];
  saved = [];
  monthSoFar = 0;
  chosen = null;
  claude = () => claudeReply(GOOD);
  gpt = () => ({ choices: [{ message: { content: GOOD }, finish_reason: 'stop' }], usage: { prompt_tokens: 5000, completion_tokens: 500 } });
  usage.__testHooks.reset();
  __testHooks.clients.anthropic = {
    messages: { create: async (request, options) => { claudeCalls.push(request); return claude(request, options); } },
  };
  openai.chat.completions.create = async (request, options) => { gptCalls.push(request); return gpt(request, options); };
  db.query = async (sql, params) => {
    if (/SUM\(cost_usd\), 0/.test(sql)) return [[{ cost: monthSoFar }]];
    if (/FROM activity_instances WHERE id/.test(sql)) return [[{ course_id: 7, activity_id: 9 }]];
    if (/FROM activity_ai_models/.test(sql)) return [chosen ? [{ model: chosen }] : []];
    if (/INSERT INTO ai_usage/.test(sql)) {
      const [courseId, activityId, instanceId, job, provider, model, input, cached, written, output, cost, , outcome, isFallback] = params;
      saved.push({ courseId, activityId, instanceId, job, provider, model, input, cached, written, output, cost, outcome, isFallback });
    }
    return [[]];
  };
});
test.after(() => { db.query = originalQuery; });

const settled = () => new Promise((resolve) => { setTimeout(resolve, 5); });
const ask = (extra = {}) => runAi({
  job: 'answer_check',
  model: 'claude-opus-5-6',
  request: (model) => ({
    model,
    messages: [{ role: 'system', content: 'Rules' }, { role: 'user', content: 'Answer' }],
    max_completion_tokens: 700,
    response_format: { type: 'json_object' },
  }),
  json: true,
  instanceId: 42,
  ...extra,
});

test('a claude model goes to Anthropic, with the request put its way', async () => {
  const schema = { type: 'object', additionalProperties: false, required: ['accepted'], properties: { accepted: { type: 'boolean' } } };
  const reply = await ask({ schema, claudeEffort: 'low', cacheSystem: true });
  assert.equal(reply.usable, true);
  assert.equal(gptCalls.length, 0);
  assert.deepEqual(claudeCalls, [{
    model: 'claude-opus-5-6',
    max_tokens: 4000, // thinking needs more room than the 700 set for short replies
    system: [{ type: 'text', text: 'Rules', cache_control: { type: 'ephemeral' } }],
    messages: [{ role: 'user', content: 'Answer' }],
    output_config: { effort: 'low', format: { type: 'json_schema', schema } },
  }]);
});

test('a gpt model goes to OpenAI with the request unchanged', async () => {
  await ask({ model: 'gpt-6-luna' });
  assert.equal(claudeCalls.length, 0);
  assert.deepEqual(gptCalls, [{
    model: 'gpt-6-luna',
    messages: [{ role: 'system', content: 'Rules' }, { role: 'user', content: 'Answer' }],
    max_completion_tokens: 700,
    response_format: { type: 'json_object' },
  }]);
});

test('a Responses request, its schema and the effort setting are translated too', () => {
  const request = __testHooks.toClaudeRequest(
    { model: 'claude-opus-5-6', instructions: 'S', input: 'U', max_output_tokens: 9000, text: { format: { type: 'json_schema', schema: { type: 'object' } } } },
    { effort: 'none', claudeEffort: 'medium' }
  );
  assert.equal(request.system[0].text, 'S');
  assert.equal('cache_control' in request.system[0], false);
  assert.deepEqual(request.messages, [{ role: 'user', content: 'U' }]);
  assert.equal(request.max_tokens, 9000);
  assert.deepEqual(request.output_config, { effort: 'low', format: { type: 'json_schema', schema: { type: 'object' } } });
});

test('each call is recorded with tokens and cost, under its course and activity', async () => {
  await ask();
  await settled();
  assert.deepEqual(saved, [{
    courseId: 7, activityId: 9, instanceId: 42, job: 'answer_check', provider: 'anthropic', model: 'claude-opus-5-6',
    input: 5000, cached: 3000, written: 1000, output: 500,
    cost: (1000 * 4 + 1000 * 4 * 1.25 + 3000 * 0.2 + 500 * 20) / 1e6,
    outcome: 'ok', isFallback: 0,
  }]);
});

for (const [name, reply, outcome] of [
  ['fails', () => { throw Object.assign(new Error('overloaded'), { status: 529 }); }, 'error'],
  ['declines, even with a partial answer', () => claudeReply(GOOD, { stop_reason: 'refusal' }), 'refused'],
  ['breaks its reply format', () => claudeReply(GOOD, { stop_reason: 'schema_enforcement_failed' }), 'unusable'],
  ['replies without JSON', () => claudeReply('Looks fine to me.'), 'unusable'],
  ['runs out of tokens', () => claudeReply('{"accepted":tr', { stop_reason: 'max_tokens' }), 'limit'],
]) {
  test(`the fallback model answers when Claude ${name}`, async () => {
    claude = reply;
    const result = await ask();
    assert.equal(result.usable, true);
    assert.equal(result.model, 'gpt-6-luna');
    await settled();
    assert.deepEqual(saved.map((r) => [r.model, r.outcome, r.isFallback]), [['claude-opus-5-6', outcome, 0], ['gpt-6-luna', 'ok', 1]]);
  });
}

test('a slow model is dropped after its time limit', async () => {
  claude = (_request, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(new Error('aborted')));
    setTimeout(() => {}, 500); // keep the test alive while waiting
  });
  const result = await ask({ timeoutMs: 20 });
  assert.equal(result.model, 'gpt-6-luna');
  await settled();
  assert.equal(saved[0].outcome, 'timeout');
});

test('when both models fail the error is thrown', async () => {
  claude = () => { throw new Error('first'); };
  gpt = () => { throw new Error('second'); };
  await assert.rejects(ask(), /first/);
});

test('a used-up budget moves group feedback to the fallback model; at 80% it does not', async () => {
  monthSoFar = 85;
  assert.equal((await ask()).model, 'claude-opus-5-6');
  assert.equal((await usage.budgetStatus()).state, 'warning');
  usage.__testHooks.reset();
  monthSoFar = 100;
  assert.equal((await ask()).model, 'gpt-6-luna');
  assert.equal(claudeCalls.length, 1);
});

test('a missing usage table does not stop a check', async () => {
  db.query = async () => { throw Object.assign(new Error('no table'), { code: 'ER_NO_SUCH_TABLE' }); };
  assert.equal((await ask()).usable, true);
  assert.equal(await usage.modelForRun(42), 'claude-opus-5-6');
});

const checkCode = () => evaluateCode({ questionText: 'Print hi.', studentCode: 'print("hi")', codeVersion: '1a', instanceId: 42, lang: 'python' });

test('group checks use the model chosen for the activity, from the next check', async () => {
  await checkCode();
  chosen = 'claude-sonnet-5-6';
  await checkCode();
  chosen = 'model-no-longer-offered';
  await checkCode();
  assert.deepEqual(claudeCalls.map((r) => r.model), ['claude-opus-5-6', 'claude-sonnet-5-6', 'claude-opus-5-6']);
});

test('a code check nobody could do says so instead of passing quietly', async () => {
  claude = () => { throw new Error('down'); };
  gpt = () => { throw new Error('down'); };
  assert.equal((await checkCode()).unavailable, true);
});

const gradeOne = (extra) => gradeTestQuestion({
  questionText: 'Explain.', scores: { response: { points: 5 } }, responseText: 'Because.', instanceId: 42, ...extra,
});

test('tests are graded by one model only: no choice, no budget switch, no fallback', async () => {
  chosen = 'claude-sonnet-5-6';
  monthSoFar = 500;
  claude = () => claudeReply('{"responseScore":4,"responseFeedback":"Good."}');
  const graded = await gradeOne();
  assert.equal(graded.responseScore, 4);
  assert.deepEqual(graded.aiTokens, { used: 500, limit: 4000 });
  assert.equal(claudeCalls[0].model, 'claude-opus-5-6');

  claude = () => { throw new Error('down'); };
  const failed = await gradeOne();
  assert.equal(failed.gradingFailed, true);
  assert.match(failed.responseFeedback, /regrade/);
  assert.equal(gptCalls.length, 0);
});

test('a practice check may use the fallback', async () => {
  claude = () => { throw new Error('down'); };
  gpt = () => ({ choices: [{ message: { content: '{"responseScore":3,"responseFeedback":"What comes next?"}' }, finish_reason: 'stop' }] });
  assert.equal((await gradeOne({ practice: { attemptNumber: 1 } })).responseScore, 3);
});

test('costs, and a price set in server/.env', () => {
  assert.equal(typicalCheckCost('claude-opus-5-6'), 0.03);
  assert.equal(estimateCost('some-new-model', { inputTokens: 10 }), null);
  const env = { AI_PRICES: 'some-new-model:1/0.1/2, gpt-6-luna:3/1/4' };
  assert.equal(estimateCost('some-new-model', { inputTokens: 1e6, outputTokens: 1e6 }, env), 3);
  assert.equal(estimateCost('gpt-6-luna', { inputTokens: 1e6, cachedTokens: 1e6 }, env), 1);
  assert.equal(modelLabel('claude-opus-5-6'), 'Claude Opus 5.6');
  assert.equal(modelLabel('gpt-6.1-terra'), 'GPT-6.1 Terra');
});
