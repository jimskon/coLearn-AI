'use strict';

// What an AI call costs, in US dollars per million tokens. Only an estimate for
// the pages: the provider's bill is exact. Prices checked December 2026; change
// or add one with AI_PRICES in server/.env (see README, "AI models").
//
//   AI_PRICES=model:input/cached/output, another-model:input/cached/output

const PRICES = Object.freeze({
  'claude-fable-5-2': { input: 8, cached: 0.2, output: 40 },
  'claude-opus-5-6': { input: 4, cached: 0.2, output: 20 },
  'claude-opus-5-5': { input: 4, cached: 0.2, output: 20 },
  'claude-sonnet-5-6': { input: 2, cached: 0.1, output: 10 },
  'claude-sonnet-5-5': { input: 2, cached: 0.1, output: 10 },
  'claude-haiku-5-5': { input: 0.1, cached: 0.01, output: 0.5 },
  'gpt-6.1-terra': { input: 1, cached: 0.05, output: 5 },
  'gpt-6-luna': { input: 0.1, cached: 0.01, output: 0.5 },
  'gpt-4o-mini': { input: 0.15, cached: 0.075, output: 0.6 },
});

// Anthropic charges a quarter more than input for text it stores for reuse.
const CACHE_WRITE_FACTOR = 1.25;
// One Check in a group activity: the prompt, and a short reply with its thinking.
const TYPICAL_CHECK = Object.freeze({ inputTokens: 5000, outputTokens: 500 });

function envPrices(env = process.env) {
  const prices = {};
  for (const entry of String(env?.AI_PRICES ?? '').split(',')) {
    const match = entry.trim().match(/^(\S+?)\s*:\s*([\d.]+)\s*\/\s*([\d.]+)\s*\/\s*([\d.]+)$/);
    if (!match) continue;
    const [input, cached, output] = match.slice(2).map(Number);
    if ([input, cached, output].every(Number.isFinite)) prices[match[1]] = { input, cached, output };
  }
  return prices;
}

function modelPrice(model, env = process.env) {
  return envPrices(env)[model] || PRICES[model] || null;
}

/**
 * Dollars for one call, or null when the model's price is not known.
 * inputTokens is the whole prompt; cachedTokens and cacheWriteTokens are the
 * parts of it read from and written to the provider's cache.
 */
function estimateCost(model, { inputTokens = 0, cachedTokens = 0, cacheWriteTokens = 0, outputTokens = 0 }, env = process.env) {
  const price = modelPrice(model, env);
  if (!price) return null;
  const fresh = Math.max(0, inputTokens - cachedTokens - cacheWriteTokens);
  return (fresh * price.input
    + cacheWriteTokens * price.input * CACHE_WRITE_FACTOR
    + cachedTokens * price.cached
    + outputTokens * price.output) / 1e6;
}

const typicalCheckCost = (model, env = process.env) => estimateCost(model, TYPICAL_CHECK, env);

const NAME_PARTS = { gpt: 'GPT', mini: 'mini' };

/** 'claude-opus-5-6' -> 'Claude Opus 5.6'; 'gpt-6-luna' -> 'GPT-6 Luna'. */
function modelLabel(model) {
  const words = String(model || '').split('-').map((w) => NAME_PARTS[w] || w.charAt(0).toUpperCase() + w.slice(1));
  return words.join(' ')
    .replace(/(\d) (?=\d+\b)/g, '$1.')
    .replace(/^GPT /, 'GPT-');
}

module.exports = { estimateCost, typicalCheckCost, modelPrice, modelLabel };
