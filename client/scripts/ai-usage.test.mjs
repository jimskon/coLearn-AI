import test from 'node:test';
import assert from 'node:assert/strict';
import { formatTokens, formatCost, modelOptionLabel, usageText, monthText } from '../src/utils/aiUsage.js';

test('tokens and costs are short and readable', () => {
  assert.equal(formatTokens(950), '950 tokens');
  assert.equal(formatTokens(462100), '462k tokens');
  assert.equal(formatTokens(999700), '1.0M tokens');
  assert.equal(formatCost(0), 'about $0.00');
  assert.equal(formatCost(0.0007), 'under $0.01');
  assert.equal(formatCost(2.5), 'about $2.50');
});

test('a model choice shows what one check costs', () => {
  assert.equal(modelOptionLabel({ label: 'Claude Opus 5.6', costPerCheck: 0.03 }), 'Claude Opus 5.6 – about 3¢ a check');
  assert.equal(modelOptionLabel({ label: 'Claude Sonnet 5.6', costPerCheck: 0.015 }), 'Claude Sonnet 5.6 – about 1.5¢ a check');
  assert.equal(modelOptionLabel({ label: 'GPT-6 Luna', costPerCheck: 0.00075 }), 'GPT-6 Luna – under 1¢ a check');
  assert.equal(modelOptionLabel({ label: 'New', costPerCheck: null }), 'New');
});

test('usage and month lines', () => {
  assert.equal(usageText({ checks: 84, tokens: 462000, cost: 2.5 }), '84 checks · 462k tokens · about $2.50');
  assert.equal(usageText({ checks: 1, tokens: 5500, cost: 0, costIncomplete: true }), '1 check · 6k tokens · cost not known');
  assert.equal(usageText(undefined), 'No AI use yet');
  assert.equal(monthText({ name: 'December', cost: 142.6, budget: 300 }), 'December: $143 of $300');
  assert.equal(monthText({ name: 'December', cost: 5, budget: null }), 'December: $5');
  assert.equal(monthText(null), '');
});
