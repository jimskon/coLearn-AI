'use strict';

// Coaching of a group on one question group: keeps its clock, asks the AI for
// notes (notes.js), lets the rules choose the reply (rules.js), and stores both.

const db = require('../db');
const { plannedSeconds, extraSeconds, stageOf, tickSeconds } = require('./clock');
const { chooseReply, strengthOf, countPresent, isQuickSmallChange } = require('./rules');
const { takeNotes } = require('./notes');
const { fetchClassGuidance, getActivityFeedbackLanguage } = require('../ai/controller');

const parse = (json) => { try { return json ? JSON.parse(json) : null; } catch { return null; } };

const SELECT_ROW = `
  SELECT cg.*, u.name AS reply_for_name,
         TIMESTAMPDIFF(MICROSECOND, cg.last_tick_at, UTC_TIMESTAMP(3)) / 1000000 AS since_tick,
         TIMESTAMPDIFF(MICROSECOND, cg.last_activity_at, UTC_TIMESTAMP(3)) / 1000000 AS since_activity,
         TIMESTAMPDIFF(MICROSECOND, cg.last_check_at, UTC_TIMESTAMP(3)) / 1000000 AS since_check
    FROM coaching_groups cg
    LEFT JOIN users u ON u.id = cg.reply_for
   WHERE cg.activity_instance_id = ?`;

const seconds = (value) => (value == null ? null : Number(value));

/** What the page may know about a question group. */
function publicState(row) {
  const used = Number(row.active_seconds);
  const planned = Number(row.planned_seconds);
  const stage = stageOf(used, planned);
  return {
    groupNum: Number(row.group_num),
    stage,
    usedSeconds: Math.round(used),
    plannedSeconds: planned,
    moveOnSeconds: planned + extraSeconds(planned),
    canContinue: stage !== 'early' || Number(row.can_continue) === 1,
    reply: row.reply_kind && row.reply_kind !== 'none'
      ? { kind: row.reply_kind, text: row.reply_text, forName: row.reply_for_name || null }
      : null,
    finished: !!row.finished_by,
  };
}

async function start(instanceId, groupNum, plan) {
  const sectionKey = plan?.sectionKey || null;
  const [[{ used }]] = await db.query(
    `SELECT COALESCE(SUM(active_seconds), 0) AS used FROM coaching_groups
      WHERE activity_instance_id = ? AND section_key = ? AND group_num < ?`,
    [instanceId, sectionKey, groupNum]
  );
  await db.query(
    `INSERT IGNORE INTO coaching_groups
       (activity_instance_id, group_num, section_key, planned_seconds, last_tick_at, last_activity_at)
     VALUES (?, ?, ?, ?, UTC_TIMESTAMP(3), UTC_TIMESTAMP(3))`,
    [instanceId, groupNum, sectionKey, plannedSeconds({ ...plan, usedEarlierSeconds: Number(used) })]
  );
}

/** Bring the clock up to date, starting it when the question group is new. */
async function touch(instanceId, groupNum, plan, active) {
  const [[run]] = await db.query(
    `SELECT ai.section_timer_paused AS paused, cg.group_num AS known
       FROM activity_instances ai
       LEFT JOIN coaching_groups cg ON cg.activity_instance_id = ai.id AND cg.group_num = ?
      WHERE ai.id = ?`,
    [groupNum, instanceId]
  );
  if (!run) return null;
  // Added on its own, before the transaction: several pages may do this at once.
  if (run.known == null) await start(instanceId, groupNum, plan);

  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const [[row]] = await conn.query(`${SELECT_ROW} AND cg.group_num = ? FOR UPDATE`, [instanceId, groupNum]);
    // Pages still on a question group the others have left do not add to it.
    const add = row.finished_by ? 0 : tickSeconds({
      sinceTick: seconds(row.since_tick), sinceActivity: seconds(row.since_activity),
      active, paused: Number(run.paused) === 1,
    });
    await conn.query(
      `UPDATE coaching_groups
          SET active_seconds = active_seconds + ?, last_tick_at = UTC_TIMESTAMP(3),
              last_activity_at = IF(?, UTC_TIMESTAMP(3), last_activity_at)
        WHERE activity_instance_id = ? AND group_num = ?`,
      [add, active ? 1 : 0, instanceId, groupNum]
    );
    await conn.commit();
    return { ...row, active_seconds: Number(row.active_seconds) + add };
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}

async function tick(instanceId, { groupNum, plan, active }) {
  const row = await touch(instanceId, groupNum, plan, active);
  return row && publicState(row);
}

/** Every question group's reply, for a page that was just opened. */
async function listStates(instanceId) {
  const [rows] = await db.query(`${SELECT_ROW} ORDER BY cg.group_num`, [instanceId]);
  return rows.map(publicState);
}

// A question for the group goes to somebody who was not typing.
async function someoneElse(instanceId, userId) {
  const [members] = await db.query(
    `SELECT gm.student_id AS id, u.name FROM group_members gm JOIN users u ON u.id = gm.student_id
      WHERE gm.activity_instance_id = ? AND gm.connected = 1 AND gm.student_id <> ?`,
    [instanceId, userId]
  );
  return members.length ? members[Math.floor(Math.random() * members.length)] : null;
}

const hasFlag = (mode, flag) => String(mode || '').toLowerCase().split(',').some((item) => item.trim() === flag);

/** \aimode: the questions' own settings win over the activity's; praise is on unless switched off. */
function wantsPraise({ activityAiMode, questions }) {
  const own = questions.map((q) => q.aiMode)
    .filter((mode) => hasFlag(mode, 'positive') || hasFlag(mode, 'no-positive'));
  return !(own.length ? own : [activityAiMode]).some((mode) => hasFlag(mode, 'no-positive'));
}

/**
 * Decide the reply to a submission. `before` is what is known from earlier
 * checks: { answers, notes, secondsSince, followUpAsked, lastReply }.
 */
async function decide(input, { stage, trigger, usedShare, before }) {
  const answers = Object.fromEntries(input.questions.map((q) =>
    // Code written beside a text answer is part of the work: changing only that is a change.
    [q.qid, q.codeChanged ? `${q.answer}\n${q.codeContext}` : q.answer]));
  const flat = (map) => (map ? input.questions.map((q) => map[q.qid] ?? '').join('\n') : null);
  const unchanged = before.answers != null && flat(before.answers) === flat(answers);
  const leaving = trigger !== 'check';
  const quickSmallChange = isQuickSmallChange({
    before: flat(before.answers), after: flat(answers), secondsSince: before.secondsSince,
  });

  if (unchanged && before.notes && strengthOf(before.notes.questions) === 'strong') {
    // Nothing new to judge: they talked over the follow-up question, or go on.
    const reply = chooseReply({
      notes: { ...before.notes, asked: null }, stage, trigger, followUpAsked: true, positive: wantsPraise(input),
    });
    return { ...reply, notes: before.notes, answers, strength: 'strong' };
  }
  const purpose = leaving ? 'leaving' : quickSmallChange ? 'guess' : stage === 'early' ? 'early' : 'up';
  const notes = await takeNotes({
    ...input,
    language: getActivityFeedbackLanguage(input.language),
    classGuidance: await fetchClassGuidance(input.instanceId),
    lenient: [input.activityAiMode, ...input.questions.map((q) => q.aiMode)].some((mode) => hasFlag(mode, 'lenient')),
    earlier: before.notes,
    lastReply: before.lastReply,
    purpose,
  });

  const reply = chooseReply({
    notes, stage, trigger, usedShare, quickSmallChange,
    progressed: !!notes && !!before.notes && countPresent(notes.questions) > countPresent(before.notes.questions),
    followUpAsked: before.followUpAsked,
    positive: wantsPraise(input),
  });
  return { ...reply, notes, answers, strength: notes ? strengthOf(notes.questions) : null };
}

/** Per question: is anything still open? Empty when the AI could not review the answers. */
function openByQuestion(notes) {
  return Object.fromEntries((notes?.questions || []).map((q) => [q.qid, strengthOf([q]) !== 'strong']));
}

/**
 * A submission. trigger: 'check' (Submit), 'continue' (their Continue button) or
 * 'time' (the page noticed that the extra time is used). The server's own clock
 * decides whether the last two are allowed yet.
 */
async function check(input) {
  const { instanceId, groupNum, userId } = input;
  const row = await touch(instanceId, groupNum, input.plan, true);
  if (!row) return null;

  const state = publicState(row);
  let { trigger } = input;
  if (trigger === 'time' && state.stage !== 'over') trigger = 'check';
  if (trigger === 'continue' && !state.canContinue) trigger = 'check';

  const result = await decide(input, {
    stage: state.stage, trigger, usedShare: state.usedSeconds / state.plannedSeconds,
    before: {
      answers: parse(row.last_answers), notes: parse(row.notes), secondsSince: seconds(row.since_check),
      followUpAsked: Number(row.follow_up_asked) === 1, lastReply: row.reply_text,
    },
  });

  const helper = result.kind === 'follow_up' ? await someoneElse(instanceId, userId) : null;
  const finishedBy = result.advance ? (trigger === 'check' ? 'strong' : trigger) : null;
  const notesJson = result.notes ? JSON.stringify(result.notes) : null;
  await db.query(
    `UPDATE coaching_groups
        SET checks = checks + 1, last_check_at = UTC_TIMESTAMP(3), last_answers = COALESCE(?, last_answers),
            notes = COALESCE(?, notes), reply_kind = ?, reply_text = ?, reply_for = ?, can_continue = ?,
            follow_up_asked = GREATEST(follow_up_asked, ?), finished_by = ?,
            finished_at = IF(? IS NULL, NULL, UTC_TIMESTAMP(3))
      WHERE activity_instance_id = ? AND group_num = ?`,
    // Answers and notes belong together: keep the old pair when there are no new notes.
    [notesJson && JSON.stringify(result.answers), notesJson, result.kind, result.text, helper?.id ?? null, result.canContinue ? 1 : 0,
      result.kind === 'follow_up' ? 1 : 0, finishedBy, finishedBy, instanceId, groupNum]
  );
  await db.query(
    `INSERT INTO coaching_replies
       (activity_instance_id, group_num, created_at, check_trigger, stage, active_seconds, planned_seconds,
        strength, reply_kind, reply_text, notes)
     VALUES (?, ?, UTC_TIMESTAMP(3), ?, ?, ?, ?, ?, ?, ?, ?)`,
    [instanceId, groupNum, trigger, state.stage, row.active_seconds, row.planned_seconds,
      result.strength, result.kind, result.text, notesJson]
  );

  const next = publicState({
    ...row, can_continue: result.canContinue ? 1 : 0, reply_kind: result.kind, reply_text: result.text,
    reply_for_name: helper?.name ?? null, finished_by: finishedBy,
  });
  global.emitCoaching?.(instanceId, next);
  return { advance: result.advance, forced: result.advance && trigger !== 'check', open: openByQuestion(result.notes), state: next };
}

/** An author trying a question: the same reply, but nothing is stored and the clock stands still. */
async function preview(input) {
  const before = input.previous || {};
  const result = await decide(input, {
    stage: 'early', trigger: input.trigger, usedShare: 0,
    before: {
      answers: before.answers || null, notes: before.notes || null, secondsSince: null,
      followUpAsked: !!before.followUpAsked, lastReply: before.lastReply || null,
    },
  });
  return {
    advance: result.advance,
    forced: result.advance && input.trigger !== 'check',
    open: openByQuestion(result.notes),
    state: {
      groupNum: input.groupNum, stage: 'early', canContinue: true, finished: result.advance,
      reply: result.kind === 'none' ? null : { kind: result.kind, text: result.text, forName: null },
    },
    previous: {
      answers: result.notes ? result.answers : before.answers, notes: result.notes || before.notes, lastReply: result.text,
      followUpAsked: before.followUpAsked || result.kind === 'follow_up',
    },
  };
}

/** Forget the coaching of cleared runs. */
async function clearCoaching(conn, instanceIds) {
  try {
    await conn.query('DELETE FROM coaching_groups WHERE activity_instance_id IN (?)', [instanceIds]);
    await conn.query('DELETE FROM coaching_replies WHERE activity_instance_id IN (?)', [instanceIds]);
  } catch (err) {
    // Without migration 029 there is no coaching to clear.
    if (err?.code !== 'ER_NO_SUCH_TABLE') throw err;
  }
}

module.exports = { tick, check, preview, listStates, clearCoaching, wantsPraise, publicState };
