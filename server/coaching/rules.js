'use strict';

// The AI only takes notes on the answers (notes.js). These fixed rules choose what
// the group is told about each question and whether it goes on. Pure functions.

const QUICK_SECONDS = 45;      // a resubmit sooner than this...
const SMALL_CHANGE = 0.15;     // ...that changes less of the text than this is a guess
const FAST_SHARE = 0.5;        // a strong answer sooner than this gets a follow-up question
const MAX_EARLIER = 20;        // earlier remarks kept with a question

const isOpen = (idea) => idea.status !== 'present';

/** The main ideas a question's answer lacks or has wrong, and any other wrong ones. */
function openIdeas(question) {
  return (question.ideas || []).filter((idea) => (idea.main ? isOpen(idea) : idea.status === 'wrong'));
}

/** 'strong', 'partial' or 'little', for the whole question group. */
function strengthOf(questions) {
  const barelyTried = (q) => q.effort !== 'real' && openIdeas(q).length > 0
    && !q.ideas.some((idea) => idea.main && !isOpen(idea));
  if (questions.some(barelyTried)) return 'little';
  return questions.some((q) => openIdeas(q).length > 0) ? 'partial' : 'strong';
}

function countPresent(questions) {
  return questions.reduce((n, q) => n + (q.ideas || []).filter((idea) => !isOpen(idea)).length, 0);
}

const normalize = (text) => String(text ?? '').toLowerCase().replace(/\s+/g, ' ').trim();

// Shared start and end cover the usual case: one word or line edited in place.
function changedShare(before, after) {
  const a = normalize(before);
  const b = normalize(after);
  const longest = Math.max(a.length, b.length);
  if (!longest || a === b) return 0;
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end += 1;
  return (longest - start - end) / longest;
}

/** A quick resubmit with hardly any change: trying things on the AI, not thinking. */
function isQuickSmallChange({ before, after, secondsSince }) {
  if (before == null || secondsSince == null || secondsSince >= QUICK_SECONDS) return false;
  return changedShare(before, after) < SMALL_CHANGE;
}

const isDone = (question) => openIdeas(question).length === 0;

// When the AI wrote no review, one is made from its notes.
const reviewOf = (question) => question.review
  || [question.good, ...openIdeas(question).map((idea) => idea.idea)].filter(Boolean).join(' ');

/**
 * What is said about one question: { kind, text }.
 * `old` is what was said before, `keep` whether that still stands.
 */
function remarkOn(question, { old, keep, leaving, positive }) {
  if (isDone(question)) {
    if (!leaving && !keep && question.asked && question.reply) return { kind: 'question', text: question.reply };
    // Said once; later checks of the other questions do not reword it.
    if (old?.kind === 'done' && old.text) return { kind: 'done', text: old.text };
    // After work on it, or the talk about it, they hear what was good.
    const praised = positive && question.good && (question.wellReasoned || old?.open || old?.kind === 'follow_up');
    return { kind: 'done', text: praised ? question.good : null };
  }
  if (leaving) return { kind: 'review', text: reviewOf(question) || null };
  if (keep && old?.open && old.text) return { kind: old.kind, text: old.text };
  if (question.asked && question.reply) return { kind: 'question', text: question.reply };
  return { kind: 'work', text: question.next || null };
}

/** The remark with its place in the conversation about the question. */
function withEarlier(question, remark, old) {
  const same = !!old && old.text === remark.text;
  const earlier = [...(old?.earlier || []), ...(old?.text && !same ? [old.text] : [])].slice(-MAX_EARLIER);
  return { ...remark, open: !isDone(question), isNew: !!remark.text && !same, earlier };
}

/** Everything the group is told, as one text, for the records. */
function asOneText(questions) {
  const told = Object.entries(questions).filter(([, remark]) => remark.text);
  return told.map(([qid, { text }]) => (Object.keys(questions).length > 1 ? `${qid}: ${text}` : text)).join('\n') || null;
}

/**
 * @param trigger 'check', 'continue' (their button) or 'time' (extra time used)
 * @param told what was said at the last check, by question
 * @param unchanged the questions whose remark still stands: same answer, other questions changed
 * @param positive whether to praise a question's good answer
 * @returns {{kind, text, advance, canContinue, questions}} questions, by qid:
 *   { kind, text, open, isNew, earlier }, kind 'work', 'question', 'follow_up',
 *   'done' or 'review'. The reply's own kind sums them up: 'unavailable', 'praise',
 *   'none', 'follow_up', 'question', 'talk', 'step_back', 'nudge' or 'review'.
 */
function chooseReply({ notes, stage, trigger, quickSmallChange = false, progressed = false,
  followUpAsked = false, usedShare = 0, told = {}, unchanged = [], positive = () => true }) {
  const leaving = trigger === 'continue' || trigger === 'time';
  if (!notes) {
    return { kind: 'unavailable', text: null, advance: leaving, canContinue: true, questions: null };
  }

  const remarks = Object.fromEntries(notes.questions.map((question) => [question.qid, remarkOn(question, {
    old: told[question.qid], keep: unchanged.includes(question.qid), leaving, positive: positive(question.qid),
  })]));
  const reply = (kind, { advance = false, canContinue = true } = {}) => {
    const questions = Object.fromEntries(notes.questions.map((question) =>
      [question.qid, withEarlier(question, remarks[question.qid], told[question.qid])]));
    return { kind, text: kind === 'none' ? null : asOneText(questions), advance, canContinue, questions };
  };
  const strength = strengthOf(notes.questions);
  const answered = Object.values(remarks).some(({ kind }) => kind === 'question');

  // Nobody leaves unfinished work without hearing what was good and what was not.
  if (leaving && strength !== 'strong') return reply('review', { advance: true });

  if (strength === 'strong') {
    if (answered) return reply('question');
    const fast = stage === 'early' && usedShare < FAST_SHARE;
    if (!leaving && fast && !followUpAsked && notes.followUp) {
      const about = remarks[notes.followUpQid] ? notes.followUpQid : notes.questions.at(-1).qid;
      remarks[about] = { kind: 'follow_up', text: notes.followUp };
      return reply('follow_up');
    }
    return reply(Object.values(remarks).some(({ text }) => text) ? 'praise' : 'none', { advance: true });
  }

  const canContinue = stage !== 'early';
  if (answered) return reply('question', { canContinue });
  if (quickSmallChange && !progressed) return reply('step_back', { canContinue });
  return reply(strength === 'little' ? 'talk' : 'nudge', { canContinue });
}

module.exports = { chooseReply, openIdeas, strengthOf, countPresent, changedShare, isQuickSmallChange };
