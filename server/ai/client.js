'use strict';

// Every AI call goes through runAi(), whichever provider answers it.
//
// A caller describes its request the way OpenAI takes it. A model named claude-*
// is sent to Anthropic instead, with the request translated here. runAi() also
//   - records tokens, time and estimated cost (usage.js);
//   - asks AI_FALLBACK_MODEL when the model fails, declines, or replies with
//     something unusable, and when the monthly budget is used up;
//   - records replies that were cut off by an output-token limit.
//
// Models, keys and budget are set in server/.env; see README, "AI models".

require('dotenv').config();
const OpenAI = require('openai');
const { default: Anthropic } = require('@anthropic-ai/sdk');
const { getAiModels, modelProvider, isModelUsable } = require('../utils/runtimeFeatures');
const { recordAiTokenLimit, chatHitLimit, responseHitLimit } = require('../utils/auditLogger');
const { recordUsage, budgetStatus } = require('./usage');

// ---------- clients ----------

const UNAVAILABLE_FEEDBACK =
  'AI feedback is temporarily unavailable. Please review your response and try again, or continue when that option is available.';

// With no usable OpenAI key, group feedback gets this stand-in, so everything
// around the call (validation, gibberish checks, retry counts) still runs. It
// never approves an answer: it returns the normal revise shape, and the retry
// gate offers Continue. Only calls with `stubReply` may use it.
function createStubOpenAI() {
  return {
    chat: {
      completions: {
        create: async () => ({
          choices: [{
            message: {
              content: JSON.stringify({
                decision: 'revise',
                feedback: UNAVAILABLE_FEEDBACK,
                revision_requirement: 'Provide a response that addresses the question.',
                revision_severity: 'normal',
              }),
            },
          }],
        }),
      },
    },
    responses: {
      create: async () => ({ output_text: '', status: 'completed', output: [] }),
    },
  };
}

// Tests swap methods on this object to stand in for the model.
const openai = isModelUsable('gpt')
  ? new OpenAI({ apiKey: process.env.OPENAI_API_KEY })
  : createStubOpenAI();

const testClients = { anthropic: null };
let anthropicClient = null;
function getAnthropic() {
  if (testClients.anthropic) return testClients.anthropic;
  if (!anthropicClient) anthropicClient = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  return anthropicClient;
}

// ---------- OpenAI ----------

function responseText(response) {
  const text = String(response?.output_text || '').trim();
  if (text) return text;
  // Some API/SDK versions return only the output array.
  return (Array.isArray(response?.output) ? response.output : [])
    .flatMap((item) => (Array.isArray(item?.content) ? item.content : []))
    .filter((part) => part?.type === 'output_text' && typeof part.text === 'string')
    .map((part) => part.text.trim())
    .filter(Boolean)
    .join('\n')
    .trim();
}

async function askOpenAi(api, request, options) {
  if (api === 'responses') {
    const response = await openai.responses.create(request, options);
    const usage = response?.usage;
    return {
      text: responseText(response),
      hitLimit: responseHitLimit(response),
      refused: response?.status === 'incomplete' && response?.incomplete_details?.reason === 'content_filter',
      limit: request.max_output_tokens,
      usage: usage && {
        inputTokens: usage.input_tokens || 0,
        cachedTokens: usage.input_tokens_details?.cached_tokens || 0,
        outputTokens: usage.output_tokens || 0,
      },
    };
  }
  const chat = await openai.chat.completions.create(request, options);
  const message = chat?.choices?.[0]?.message;
  const usage = chat?.usage;
  return {
    text: String(message?.content ?? '').trim(),
    hitLimit: chatHitLimit(chat),
    refused: !!message?.refusal || chat?.choices?.[0]?.finish_reason === 'content_filter',
    limit: request.max_completion_tokens ?? request.max_tokens,
    usage: usage && {
      inputTokens: usage.prompt_tokens || 0,
      cachedTokens: usage.prompt_tokens_details?.cached_tokens || 0,
      outputTokens: usage.completion_tokens || 0,
    },
  };
}

// ---------- Anthropic ----------

// Claude's thinking counts against the output limit, and the limits in
// server/.env were chosen for shorter replies, so a Claude call never gets
// less than this. It is a ceiling: only tokens actually used are charged.
const CLAUDE_MIN_OUTPUT_TOKENS = 4000;
const CLAUDE_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);

function claudeEffort(setting, fallback) {
  if (CLAUDE_EFFORTS.has(setting)) return setting;
  return setting === 'none' || setting === 'minimal' ? 'low' : fallback;
}

/** An OpenAI-style request (Chat Completions or Responses) as a Claude request. */
function toClaudeRequest(request, { effort = '', claudeEffort: defaultEffort = 'medium', claudeMinTokens, schema, cacheSystem }) {
  const messages = request.messages || [
    { role: 'system', content: request.instructions },
    { role: 'user', content: request.input },
  ];
  const system = messages.filter((m) => m.role === 'system').map((m) => m.content).filter(Boolean).join('\n\n');
  const limit = request.max_completion_tokens ?? request.max_tokens ?? request.max_output_tokens;
  const jsonSchema = schema || request.text?.format?.schema;

  return {
    model: request.model,
    max_tokens: Math.max(limit || 0, claudeMinTokens || CLAUDE_MIN_OUTPUT_TOKENS),
    ...(system ? {
      system: [{ type: 'text', text: system, ...(cacheSystem ? { cache_control: { type: 'ephemeral' } } : {}) }],
    } : {}),
    messages: messages.filter((m) => m.role !== 'system').map(({ role, content }) => ({ role, content })),
    output_config: {
      effort: claudeEffort(effort, defaultEffort),
      ...(jsonSchema ? { format: { type: 'json_schema', schema: jsonSchema } } : {}),
    },
  };
}

async function askClaude(request, options) {
  const message = await getAnthropic().messages.create(request, options);
  const usage = message?.usage;
  const cachedTokens = usage?.cache_read_input_tokens || 0;
  const cacheWriteTokens = usage?.cache_creation_input_tokens || 0;
  const stop = message?.stop_reason;
  // A declined reply may hold a partial answer: never use it.
  const discard = stop === 'refusal' || stop === 'schema_enforcement_failed';
  return {
    text: discard ? '' : (message?.content || [])
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('')
      .trim(),
    hitLimit: stop === 'max_tokens',
    refused: stop === 'refusal',
    limit: request.max_tokens,
    usage: usage && {
      inputTokens: (usage.input_tokens || 0) + cachedTokens + cacheWriteTokens,
      cachedTokens,
      cacheWriteTokens,
      outputTokens: usage.output_tokens || 0,
    },
  };
}

// ---------- one call, with fallback ----------

/** The JSON object in a reply (which may be fenced or have text around it), as text, or null. */
function jsonObjectText(text) {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  const candidate = text.slice(start, end + 1);
  try {
    JSON.parse(candidate);
    return candidate;
  } catch {
    return null;
  }
}

class AiNotConfiguredError extends Error {
  constructor(model) {
    super(`No API key is set in server/.env for the AI model ${model}.`);
    this.code = 'AI_NOT_CONFIGURED';
  }
}

async function attempt(model, opts, isFallback) {
  const provider = modelProvider(model);
  if (!isModelUsable(model) && !(opts.stubReply && provider === 'openai')) throw new AiNotConfiguredError(model);

  const request = opts.request(model);
  // Covers the library's own retries too, so a caller never waits longer.
  const timeoutMs = typeof opts.timeoutMs === 'function' ? opts.timeoutMs(model) : opts.timeoutMs;
  const options = timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : undefined;
  const startedAt = Date.now();
  const record = (outcome, usage = {}) => void recordUsage({
    job: opts.job, model, provider, outcome, isFallback,
    instanceId: opts.instanceId, courseId: opts.courseId, activityId: opts.activityId,
    durationMs: Date.now() - startedAt, ...usage,
  });

  let reply;
  try {
    reply = provider === 'anthropic'
      ? await askClaude(toClaudeRequest(request, opts), options)
      : await askOpenAi(opts.api || 'chat', request, options);
  } catch (err) {
    record(options?.signal.aborted ? 'timeout' : 'error');
    throw err;
  }

  const json = opts.json ? jsonObjectText(reply.text) : null;
  const usable = !reply.refused && (opts.json ? !!json : !!reply.text);
  if (reply.usage) {
    record(reply.refused ? 'refused' : usable ? 'ok' : reply.hitLimit ? 'limit' : 'unusable', reply.usage);
  }
  if (reply.hitLimit && opts.limitSetting) {
    recordAiTokenLimit({
      setting: opts.limitSetting, limit: reply.limit, model, where: opts.where,
      req: opts.req, activityInstanceId: opts.instanceId,
    });
  }
  return {
    ...reply,
    text: json || reply.text,
    usable,
    model,
    provider,
    outputTokens: reply.usage?.outputTokens || null,
  };
}

/**
 * Ask the AI once.
 *
 *   job            what the call is for (ai_usage.job)
 *   model          which model
 *   request        (model) => OpenAI-style request
 *   api            'chat' (Chat Completions, the default) or 'responses'
 *   json           the reply must hold a JSON object
 *   schema         JSON schema of the reply (enforced by Claude only)
 *   effort         *_REASONING_EFFORT setting; claudeEffort is used when it is blank
 *   claudeMinTokens, cacheSystem   see toClaudeRequest
 *   timeoutMs      give up on a model after this long; a number or (model) => number
 *   allowFallback  false: only ever this model
 *   stubReply      with no OpenAI key, reply "unavailable" instead of failing
 *   limitSetting, where, req       for the output-limit log
 *   instanceId, courseId, activityId   what the use is counted under
 *
 * Returns { text, usable, hitLimit, refused, limit, model, provider,
 * outputTokens }. Check `usable`: false means no model gave a proper reply.
 * Throws when every model failed.
 */
async function runAi(opts) {
  const { fallback } = getAiModels();
  const spare = opts.allowFallback !== false && isModelUsable(fallback) && fallback !== opts.model ? fallback : null;

  let models = [opts.model, ...(spare ? [spare] : [])];
  if (spare && (await budgetStatus()).state === 'used_up') models = [spare];

  let unusable = null;
  let failure = null;
  for (const model of models) {
    try {
      const reply = await attempt(model, opts, model !== opts.model);
      if (reply.usable) return reply;
      unusable ||= reply;
      console.warn('[ai] no usable reply', { job: opts.job, model, refused: reply.refused, hitLimit: reply.hitLimit });
    } catch (err) {
      failure ||= err;
      console.error('[ai] call failed', { job: opts.job, model, status: err?.status, error: err?.message });
    }
  }
  if (unusable) return unusable;
  throw failure;
}

module.exports = {
  runAi,
  openai,
  UNAVAILABLE_FEEDBACK,
  AiNotConfiguredError,
  __testHooks: { clients: testClients, toClaudeRequest, jsonObjectText },
};
