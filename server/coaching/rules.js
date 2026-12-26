'use strict';

// The AI only takes notes on an answer (notes.js). These fixed rules choose what
// the group is told and whether it goes on. Pure functions.

const QUICK_SECONDS = 45;      // a resubmit sooner than this...
const SMALL_CHANGE = 0.15;     // ...that changes less of the text than this is a guess
const FAST_SHARE = 0.5;        // a strong answer sooner than this gets a follow-up question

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

// When the AI wrote no review, one is made from its notes.
function reviewFromNotes(notes) {
  const open = notes.questions.flatMap(openIdeas).map((idea) => idea.idea);
  return [notes.good, ...open].filter(Boolean).join(' ');
}

/**
 * @param trigger 'check', 'continue' (their button) or 'time' (extra time used)
 * @returns {{kind, text, advance, canContinue}} kind: 'unavailable', 'praise',
 *   'none', 'follow_up', 'question', 'talk', 'step_back', 'nudge' or 'review'
 */
function chooseReply({ notes, stage, trigger, quickSmallChange = false, progressed = false,
  followUpAsked = false, usedShare = 0, positive = true }) {
  const leaving = trigger === 'continue' || trigger === 'time';
  if (!notes) {
    return { kind: 'unavailable', text: null, advance: leaving, canContinue: true };
  }

  const strength = strengthOf(notes.questions);
  const praise = positive && notes.wellReasoned && notes.good
    ? { kind: 'praise', text: notes.good }
    : { kind: 'none', text: null };

  // Nobody leaves unfinished work without hearing what was good and what was not.
  if (leaving) {
    return strength === 'strong'
      ? { ...praise, advance: true, canContinue: true }
      : { kind: 'review', text: notes.review || reviewFromNotes(notes), advance: true, canContinue: true };
  }

  if (strength === 'strong') {
    if (notes.asked && notes.reply) {
      return { kind: 'question', text: notes.reply, advance: false, canContinue: true };
    }
    const fast = stage === 'early' && usedShare < FAST_SHARE;
    if (fast && !followUpAsked && notes.followUp) {
      return { kind: 'follow_up', text: notes.followUp, advance: false, canContinue: true };
    }
    return { ...praise, advance: true, canContinue: true };
  }

  const canContinue = stage !== 'early';
  if (notes.asked && notes.reply) return { kind: 'question', text: notes.reply, advance: false, canContinue };
  if (quickSmallChange && !progressed) return { kind: 'step_back', text: notes.next, advance: false, canContinue };
  return { kind: strength === 'little' ? 'talk' : 'nudge', text: notes.next, advance: false, canContinue };
}

module.exports = { chooseReply, openIdeas, strengthOf, countPresent, changedShare, isQuickSmallChange };
