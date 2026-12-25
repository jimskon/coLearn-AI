'use strict';

// AI use per call (table ai_usage) and the model an instructor chose for an
// activity (table activity_ai_models). Counts, times and costs only: never a
// prompt, an answer or a student.
//
// Nothing here may stop a Check: when a table is missing (migration 028 not run
// yet) or the database fails, calls go on without records.

const db = require('../db');
const { getAiModels, isModelUsable } = require('../utils/runtimeFeatures');
const { recordAuditEvent } = require('../utils/auditLogger');
const { estimateCost, modelLabel, typicalCheckCost } = require('./pricing');

const CHECK_JOBS = ['answer_check', 'code_check'];
const WARN_AT = 0.8;
const MONTH_CACHE_MS = 60 * 1000;

const warned = new Set();
function tolerate(err, what) {
  if (warned.has(what)) return;
  warned.add(what);
  const hint = err?.code === 'ER_NO_SUCH_TABLE' ? ' (run the database migrations: 028)' : '';
  console.warn(`[ai-usage] ${what} failed${hint}:`, err?.message || err);
}

const positiveId = (value) => {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
};

// ---------- which activity a run belongs to ----------

const runCache = new Map();

/** { courseId, activityId } of a run; nulls when there is none. */
async function runContext(instanceId) {
  const id = positiveId(instanceId);
  if (!id) return { courseId: null, activityId: null };
  if (runCache.has(id)) return runCache.get(id);
  try {
    const [rows] = await db.query('SELECT course_id, activity_id FROM activity_instances WHERE id = ?', [id]);
    const context = { courseId: positiveId(rows?.[0]?.course_id), activityId: positiveId(rows?.[0]?.activity_id) };
    if (context.activityId) {
      if (runCache.size > 5000) runCache.clear();
      runCache.set(id, context);
    }
    return context;
  } catch (err) {
    tolerate(err, 'reading the run');
    return { courseId: null, activityId: null };
  }
}

// ---------- the model chosen for an activity ----------

/** The instructor's choice, or null. A model no longer offered counts as none. */
async function chosenModel(courseId, activityId) {
  if (!positiveId(courseId) || !positiveId(activityId)) return null;
  const { choices } = getAiModels();
  if (choices.length < 2) return null;
  try {
    const [rows] = await db.query(
      'SELECT model FROM activity_ai_models WHERE course_id = ? AND activity_id = ?',
      [courseId, activityId]
    );
    const model = rows?.[0]?.model;
    return choices.includes(model) ? model : null;
  } catch (err) {
    tolerate(err, 'reading the chosen model');
    return null;
  }
}

/** The model for a run's group feedback: the instructor's choice, else the server's default. */
async function modelForRun(instanceId) {
  const { courseId, activityId } = await runContext(instanceId);
  return (await chosenModel(courseId, activityId)) || getAiModels().feedback;
}

async function saveChosenModel({ courseId, activityId, model, userId }) {
  await db.query(
    `INSERT INTO activity_ai_models (course_id, activity_id, model, set_by_user_id)
     VALUES (?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE model = VALUES(model), set_by_user_id = VALUES(set_by_user_id)`,
    [courseId, activityId, model, userId]
  );
}

// ---------- monthly budget ----------

/** The provider's billing month: first day, 00:00 UTC. */
function monthStart(now = new Date()) {
  return `${now.toISOString().slice(0, 7)}-01 00:00:00`;
}

function monthlyBudget(env = process.env) {
  const n = Number(String(env?.AI_MONTHLY_BUDGET ?? '').replace(/[$,\s]/g, ''));
  return Number.isFinite(n) && n > 0 ? n : null;
}

let month = { start: '', cost: 0, readAt: 0 };

/** Estimated dollars this server has used this month, all activities. */
async function monthCost() {
  const start = monthStart();
  if (month.start === start && Date.now() - month.readAt < MONTH_CACHE_MS) return month.cost;
  try {
    const [rows] = await db.query('SELECT COALESCE(SUM(cost_usd), 0) AS cost FROM ai_usage WHERE created_at >= ?', [start]);
    month = { start, cost: Number(rows?.[0]?.cost) || 0, readAt: Date.now() };
  } catch (err) {
    tolerate(err, 'reading the month');
    month = { start, cost: month.start === start ? month.cost : 0, readAt: Date.now() };
  }
  return month.cost;
}

/** { budget, cost, state: 'none' | 'ok' | 'warning' | 'used_up' } */
async function budgetStatus() {
  const budget = monthlyBudget();
  const cost = await monthCost();
  if (!budget) return { budget: null, cost, state: 'none' };
  const state = cost >= budget ? 'used_up' : cost >= budget * WARN_AT ? 'warning' : 'ok';
  if (state !== 'ok') noteBudget(state, budget, cost);
  return { budget, cost, state };
}

const noted = new Set();
function noteBudget(state, budget, cost) {
  const key = `${monthStart()} ${state}`;
  if (noted.has(key)) return;
  noted.add(key);
  console.warn(`[ai-budget] ${state}: about $${cost.toFixed(2)} of $${budget} this month`);
  void recordAuditEvent('ai_budget', { details: { state, budget, cost: Number(cost.toFixed(2)) } });
}

// ---------- recording ----------

/** Saves one call. Never throws, and callers need not wait for it. */
async function recordUsage({
  job, model, provider, instanceId = null, courseId = null, activityId = null,
  inputTokens = 0, cachedTokens = 0, cacheWriteTokens = 0, outputTokens = 0,
  durationMs = 0, outcome = 'ok', isFallback = false,
}) {
  try {
    const run = await runContext(instanceId);
    const cost = estimateCost(model, { inputTokens, cachedTokens, cacheWriteTokens, outputTokens });
    if (cost && month.start === monthStart()) month.cost += cost;
    await db.query(
      `INSERT INTO ai_usage
         (created_at, course_id, activity_id, activity_instance_id, job, provider, model,
          input_tokens, cached_tokens, cache_write_tokens, output_tokens, cost_usd,
          duration_ms, outcome, is_fallback)
       VALUES (UTC_TIMESTAMP(), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        run.courseId || positiveId(courseId), run.activityId || positiveId(activityId), positiveId(instanceId),
        job, provider, model, inputTokens, cachedTokens, cacheWriteTokens, outputTokens, cost,
        Math.round(durationMs), outcome, isFallback ? 1 : 0,
      ]
    );
  } catch (err) {
    tolerate(err, 'saving a call');
  }
}

// ---------- for the pages ----------

const toUsage = (row = {}) => ({
  checks: Number(row.checks) || 0,
  tokens: Number(row.tokens) || 0,
  cost: Number(row.cost) || 0,
  // Some calls used a model whose price is not known, so cost is too low.
  costIncomplete: Number(row.unpriced) > 0,
});

/** Use so far in one activity of a course: in total and per run. */
async function activityUsage(courseId, activityId) {
  try {
    const [rows] = await db.query(
      `SELECT activity_instance_id AS instanceId,
              SUM(job IN (?) AND outcome = 'ok') AS checks,
              SUM(input_tokens + output_tokens) AS tokens,
              SUM(cost_usd) AS cost,
              SUM(cost_usd IS NULL AND input_tokens + output_tokens > 0) AS unpriced,
              SUM(is_fallback) AS fallbacks
         FROM ai_usage
        WHERE course_id = ? AND activity_id = ?
        GROUP BY activity_instance_id`,
      [CHECK_JOBS, courseId, activityId]
    );
    const total = { checks: 0, tokens: 0, cost: 0, unpriced: 0 };
    const runs = {};
    let fallbacks = 0;
    for (const row of rows || []) {
      for (const key of Object.keys(total)) total[key] += Number(row[key]) || 0;
      fallbacks += Number(row.fallbacks) || 0;
      if (row.instanceId) runs[row.instanceId] = toUsage(row);
    }
    return { available: true, total: toUsage(total), runs, fallbacks };
  } catch (err) {
    tolerate(err, 'reading the activity');
    return { available: false, total: toUsage(), runs: {}, fallbacks: 0 };
  }
}

const describeModel = (model) => ({
  model,
  label: modelLabel(model),
  costPerCheck: typicalCheckCost(model),
  usable: isModelUsable(model),
});

module.exports = {
  runContext, chosenModel, modelForRun, saveChosenModel,
  monthlyBudget, monthStart, budgetStatus,
  recordUsage, activityUsage, describeModel,
  __testHooks: { reset: () => { runCache.clear(); month = { start: '', cost: 0, readAt: 0 }; noted.clear(); } },
};
